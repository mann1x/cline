import { fireEvent, render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import { HubMeshSection, type HubMeshStatus, parseHubAddress } from "../MessagingSettingsSection"

const base: HubMeshStatus = { enabled: true, listening: true, port: 38117, name: "pandorum", id: "fp", peers: [] }

describe("the Hub card's other hubs", () => {
	it("reads an address with or without a port", () => {
		expect(parseHubAddress(" 192.168.1.20 ")).toEqual({ host: "192.168.1.20" })
		expect(parseHubAddress("solidpc:39000")).toEqual({ host: "solidpc", port: 39000 })
		expect(parseHubAddress("[fe80::1]:38117")).toEqual({ host: "fe80::1", port: 38117 })
		expect(parseHubAddress("")).toBeUndefined()
	})

	it("shows the code on show and lists the peers with Remove", () => {
		const run = vi.fn(async () => true)
		render(
			<HubMeshSection
				busy={false}
				mesh={{
					...base,
					pairCode: { code: "1234 5678", expiresAt: Date.now() + 5 * 60_000 },
					peers: [
						{
							id: "p1",
							name: "solidpc",
							address: "192.168.178.2",
							port: 38117,
							inbound: true,
							outbound: true,
							reachable: true,
							lastSeenAt: Date.now() - 3 * 60_000,
							addedAt: "",
						},
						{
							id: "p2",
							name: "eleven2go",
							address: "192.168.178.40",
							inbound: true,
							outbound: true,
							reachable: false,
							addedAt: "",
						},
					],
				}}
				run={run}
			/>,
		)
		expect(screen.getByText("1234 5678")).toBeTruthy()
		expect(screen.getByLabelText("Copy the pairing code")).toBeTruthy()
		expect(screen.getByText(/seen 3 min ago/)).toBeTruthy()
		expect(screen.getByText(/not answering/)).toBeTruthy()
		fireEvent.click(screen.getByTitle(/Remove solidpc/))
		expect(run).toHaveBeenCalledWith({ op: "hub-mesh", verb: "remove", id: "p1" })
	})

	it("keeps what is typed across a status refresh", () => {
		const run = vi.fn(async () => true)
		const { rerender } = render(<HubMeshSection busy={false} mesh={base} run={run} />)
		const field = screen.getByPlaceholderText("192.168.1.20 or host:38117") as HTMLInputElement
		fireEvent.input(field, { target: { value: "10.0.0.5" } })
		rerender(<HubMeshSection busy={false} mesh={{ ...base, port: 38117 }} run={run} />)
		expect((screen.getByPlaceholderText("192.168.1.20 or host:38117") as HTMLInputElement).value).toBe("10.0.0.5")
	})
})
