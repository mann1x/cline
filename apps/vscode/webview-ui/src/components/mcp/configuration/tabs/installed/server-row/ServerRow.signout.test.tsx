import type { McpServer } from "@shared/mcp"
import { fireEvent, render, screen } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({ signOut: vi.fn(async (_request: unknown) => ({})) }))

vi.mock("@/context/ExtensionStateContext", () => ({
	useExtensionState: () => ({ setMcpServers: vi.fn(), remoteConfigSettings: {}, mcpServers: [] }),
}))
vi.mock("@/services/grpc-client", () => ({ McpServiceClient: { signOutMcpServer: mocks.signOut } }))

import ServerRow from "./ServerRow"

const SIGN_OUT = "Sign out of this server (to sign in with other credentials)"

function server(overrides: Partial<McpServer>): McpServer {
	return {
		name: "notion",
		config: JSON.stringify({ type: "streamableHttp", url: "https://mcp.example/mcp" }),
		status: "connected",
		tools: [],
		resources: [],
		resourceTemplates: [],
		...overrides,
	} as McpServer
}

describe("signing out from the collapsed server row (mann1x/cline#120)", () => {
	beforeEach(() => vi.clearAllMocks())

	it("offers it for a server signed in with OAuth, and signs that server out", () => {
		render(<ServerRow server={server({ oauthRequired: true, oauthAuthStatus: "authenticated" })} />)
		fireEvent.click(screen.getByTitle(SIGN_OUT))
		expect(mocks.signOut).toHaveBeenCalledWith({ value: "notion" })
	})

	it("does not offer it where there is no sign-in to end", () => {
		const { rerender } = render(<ServerRow server={server({ oauthRequired: false })} />)
		expect(screen.queryByTitle(SIGN_OUT)).toBeNull()
		rerender(
			<ServerRow server={server({ oauthRequired: true, oauthAuthStatus: "unauthenticated", status: "disconnected" })} />,
		)
		expect(screen.queryByTitle(SIGN_OUT)).toBeNull()
	})
})
