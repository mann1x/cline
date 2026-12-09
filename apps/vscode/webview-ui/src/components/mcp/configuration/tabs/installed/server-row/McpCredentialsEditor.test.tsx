import type { McpServer } from "@shared/mcp"
import { redactMcpServerConfig } from "@shared/mcp-credentials"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
	update: vi.fn(async (_request: unknown) => ({ mcpServers: [] })),
	setMcpServers: vi.fn(),
}))

vi.mock("@/context/ExtensionStateContext", () => ({ useExtensionState: () => ({ setMcpServers: mocks.setMcpServers }) }))
vi.mock("@/services/grpc-client", () => ({ McpServiceClient: { updateMcpServerCredentials: mocks.update } }))
// The toolkit's text field is a web component; a plain input stands in for it.
vi.mock("@vscode/webview-ui-toolkit/react", () => ({
	VSCodeTextField: ({
		children,
		value,
		onChange,
		placeholder,
		type,
		disabled,
	}: {
		children?: React.ReactNode
		value?: string
		onChange?: (event: { target: { value: string } }) => void
		placeholder?: string
		type?: string
		disabled?: boolean
	}) => (
		<label>
			{children}
			<input
				aria-label={String(children)}
				disabled={disabled}
				onChange={(event) => onChange?.({ target: { value: event.target.value } })}
				placeholder={placeholder}
				type={type}
				value={value}
			/>
		</label>
	),
}))

import McpCredentialsEditor from "./McpCredentialsEditor"

/** As the webview gets it: through the redaction. */
function remote(headers: Record<string, string>): McpServer {
	return {
		name: "api",
		status: "connected",
		config: redactMcpServerConfig(JSON.stringify({ url: "https://mcp.example/mcp", headers })),
	}
}

function open(server: McpServer) {
	render(<McpCredentialsEditor server={server} />)
	fireEvent.click(screen.getByText(/^Edit headers|^Add headers/))
}

describe("editing an MCP server's credentials (mann1x/cline#120)", () => {
	beforeEach(() => vi.clearAllMocks())

	it("shows the names and never a saved value", () => {
		const { container } = render(
			<McpCredentialsEditor server={remote({ Authorization: "Bearer sk-live", "X-Team": "${env:TEAM}" })} />,
		)
		fireEvent.click(screen.getByText("Edit headers (2)"))
		expect(screen.getByLabelText("Authorization")).toHaveProperty("value", "")
		expect(screen.getByLabelText("Authorization")).toHaveProperty("type", "password")
		expect(screen.getByLabelText("X-Team")).toHaveProperty("placeholder", "${env:TEAM}")
		expect(container.innerHTML).not.toContain("sk-live")
	})

	it("sends only what changed: a replaced value, a removal, an addition", async () => {
		open(remote({ Authorization: "Bearer old", "X-Team": "t", "X-Keep": "k" }))
		fireEvent.change(screen.getByLabelText("Authorization"), { target: { value: "Bearer new" } })
		fireEvent.click(screen.getByTitle("Remove X-Team"))
		fireEvent.click(screen.getByText("Add a header"))
		fireEvent.change(screen.getByLabelText("Name"), { target: { value: "X-Api-Key" } })
		fireEvent.change(screen.getByLabelText("Value"), { target: { value: "k-1" } })
		fireEvent.click(screen.getByText("Save and reconnect"))
		await waitFor(() => expect(mocks.update).toHaveBeenCalledTimes(1))
		expect(mocks.update).toHaveBeenCalledWith({
			serverName: "api",
			clearAll: false,
			changes: [{ name: "Authorization", value: "Bearer new" }, { name: "X-Team" }, { name: "X-Api-Key", value: "k-1" }],
		})
		expect(mocks.setMcpServers).toHaveBeenCalled()
	})

	it("refuses a name that cannot be a header, without asking the extension", () => {
		open(remote({}))
		fireEvent.click(screen.getByText("Add a header"))
		fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Bad Name" } })
		fireEvent.change(screen.getByLabelText("Value"), { target: { value: "x" } })
		fireEvent.click(screen.getByText("Save and reconnect"))
		expect(screen.getByText('"Bad Name" cannot be a header name.')).toBeTruthy()
		expect(mocks.update).not.toHaveBeenCalled()
	})

	it("clears all of them", async () => {
		open(remote({ Authorization: "Bearer old" }))
		fireEvent.click(screen.getByText("Clear all"))
		await waitFor(() => expect(mocks.update).toHaveBeenCalledWith({ serverName: "api", clearAll: true, changes: [] }))
	})

	it("edits the environment of a server Cerebriline starts", () => {
		render(
			<McpCredentialsEditor
				server={{
					name: "local",
					status: "connected",
					config: redactMcpServerConfig(JSON.stringify({ command: "npx", env: { API_KEY: "k" } })),
				}}
			/>,
		)
		expect(screen.getByText("Edit environment variables (1)")).toBeTruthy()
	})
})
