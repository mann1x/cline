import { SELECTABLE_TOOLS, TOOL_GROUPS } from "@shared/tool-selection"
import { act, fireEvent, render, screen } from "@testing-library/react"
import type { ReactNode } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { ToolsSection } from "./ToolsSection"

type Config = { tools?: { disabled?: string[]; readLimitEnabled?: boolean; readLimitChars?: number } }

const mocks = vi.hoisted(() => ({
	write: vi.fn(),
	config: { current: {} as Config },
	state: { current: { pipelinesEnabled: true } as { pipelinesEnabled?: boolean } },
	surface: { current: "" },
}))

// What core recorded for the provider's last conversation; "" for none.
vi.mock("@/services/grpc-client", () => ({
	ModelsServiceClient: {
		readToolSurface: vi.fn(async () => ({ value: mocks.surface.current })),
	},
}))

vi.mock("@/context/ExtensionStateContext", () => ({
	useExtensionState: () => mocks.state.current,
}))

// The host round trip behind the hook: the panel does not see its own write
// until the answer comes back, so anything clicked in between is composed from
// the list as it stood before.
vi.mock("@/hooks/useProviderConfig", async () => {
	const { useCallback, useState } = await import("react")
	return {
		useProviderConfig: () => {
			const [config, setConfig] = useState<Config>(mocks.config.current)
			const write = useCallback(async (patch: Config) => {
				mocks.write(patch)
				await Promise.resolve()
				setConfig((previous) => ({ ...previous, ...(patch.tools !== undefined ? { tools: patch.tools } : {}) }))
			}, [])
			return { config, write }
		},
	}
})

vi.mock("@/components/ui/label", () => ({
	Label: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}))
vi.mock("@/components/ui/switch", () => ({
	Switch: ({
		checked,
		disabled,
		onCheckedChange,
		id,
	}: {
		checked?: boolean
		disabled?: boolean
		onCheckedChange?: (v: boolean) => void
		id?: string
	}) => (
		<input
			checked={checked ?? false}
			data-testid={id}
			disabled={disabled}
			onChange={(event) => onCheckedChange?.(event.target.checked)}
			type="checkbox"
		/>
	),
}))

/**
 * The panel ships collapsed, so almost every test here is about what is inside
 * it. Opening it is a click on the only button rendered while it is shut.
 */
function renderExpanded() {
	const result = render(<ToolsSection providerId="ollama" />)
	fireEvent.click(screen.getByRole("button"))
	return result
}

describe("the tools section", () => {
	beforeEach(() => {
		mocks.write.mockReset()
		mocks.write.mockResolvedValue(undefined)
		mocks.config.current = {}
		mocks.state.current = { pipelinesEnabled: true }
		mocks.surface.current = ""
	})

	it("offers every tool when the profile names none", () => {
		renderExpanded()

		expect((screen.getByTestId("tool-grep") as HTMLInputElement).checked).toBe(true)
		expect((screen.getByTestId("tool-editor") as HTMLInputElement).checked).toBe(true)
	})

	it("writes the tool the user switched off", async () => {
		renderExpanded()

		fireEvent.click(screen.getByTestId("tool-grep"))

		expect(mocks.write).toHaveBeenCalledWith({ tools: { disabled: ["grep"] } })
		await act(async () => {})
	})

	it("keeps the first switch off when a second is flipped in the same round trip", async () => {
		renderExpanded()

		// Both inside one round trip. Composed from the config rather than from
		// what was last sent, the second write would carry only `awk` and put
		// `grep` back -- the fault the PolyKV section was reported for.
		fireEvent.click(screen.getByTestId("tool-grep"))
		fireEvent.click(screen.getByTestId("tool-awk"))

		expect(mocks.write).toHaveBeenLastCalledWith({ tools: { disabled: ["awk", "grep"] } })
		await act(async () => {})
	})

	it("switches a tool back on by dropping it from the list", async () => {
		mocks.config.current = { tools: { disabled: ["grep", "awk"] } }
		renderExpanded()
		expect((screen.getByTestId("tool-grep") as HTMLInputElement).checked).toBe(false)

		fireEvent.click(screen.getByTestId("tool-grep"))

		expect(mocks.write).toHaveBeenCalledWith({ tools: { disabled: ["awk"] } })
		await act(async () => {})
	})

	it("shows what the selection costs without being opened", () => {
		mocks.config.current = { tools: { disabled: ["editor"] } }
		// As a fresh install shows it: Pipelines is off by default, and its
		// tool is priced only once the feature is on.
		mocks.state.current = { pipelinesEnabled: false }
		render(<ToolsSection providerId="ollama" />)

		// The editor is about a fifth of the tokens on offer, so dropping it has
		// to move the number the panel prints. Both figures move when a tool
		// joins the catalog or its description is reworded: `render_image` and
		// `transform_image` did, and so did `check_file` at 849 tokens, and so did
		// read_files, ask_lsp and browser re-measured in 4.100.277, and so did
		// sed at 686 in 4.100.289, and so did browser at 828 in 4.100.299 (its
		// browser list), and in 4.100.317 restore_file and the task graph joined
		// (both on by default) and run_commands and browser were re-measured,
		// and debug_snapshot joined at 316.
		const total = screen.getByTestId("tools-section-total").textContent ?? ""
		expect(total).toContain("12.1k of 14.0k tokens")
		// Nothing recorded yet: said to be an estimate on the header itself.
		expect(total).toContain("(estimate)")
		// On the collapsed header, deliberately: the price is the reason to
		// open the section, so it cannot be behind it.
		expect(screen.queryByTestId("tool-editor")).toBeNull()
	})

	// The read limit defaults to on: a model that reads a whole file pays for
	// it in every later request, because a tool result is re-sent for the rest
	// of the run. A capable model paginates on its own and does not need it.
	it("has the read limit on for a profile that says nothing", () => {
		renderExpanded()

		expect((screen.getByTestId("tool-read-limit") as HTMLInputElement).checked).toBe(true)
		expect(screen.getByLabelText(/Read size limit/)).toBeTruthy()
	})

	it("stores only the off switch, never the default", async () => {
		renderExpanded()

		await act(async () => {
			fireEvent.click(screen.getByTestId("tool-read-limit"))
		})
		expect(mocks.write).toHaveBeenCalledWith({ tools: { disabled: [], readLimitEnabled: false } })

		// And back on: the field is dropped rather than written as `true`, so an
		// untouched profile and one that chose the default stay the same thing.
		await act(async () => {
			fireEvent.click(screen.getByTestId("tool-read-limit"))
		})
		expect(mocks.write).toHaveBeenLastCalledWith({ tools: { disabled: [] } })
	})

	// The section is written whole. A switch that carried only its own field
	// would clear the other one, which is how this panel's sibling sections
	// each lost a setting before they were written to compose at call time.
	it("keeps the tool selection when the read limit changes", async () => {
		mocks.config.current = { tools: { disabled: ["awk"] } }
		renderExpanded()

		await act(async () => {
			fireEvent.click(screen.getByTestId("tool-read-limit"))
		})

		expect(mocks.write).toHaveBeenCalledWith({ tools: { disabled: ["awk"], readLimitEnabled: false } })
	})

	it("keeps the read limit when a tool is switched off", async () => {
		mocks.config.current = { tools: { readLimitChars: 30_000 } }
		renderExpanded()

		await act(async () => {
			fireEvent.click(screen.getByTestId("tool-grep"))
		})

		expect(mocks.write).toHaveBeenCalledWith({ tools: { disabled: ["grep"], readLimitChars: 30_000 } })
	})

	it("hides the threshold when the limit is off, since it applies to nothing", () => {
		mocks.config.current = { tools: { readLimitEnabled: false } }
		renderExpanded()

		expect((screen.getByTestId("tool-read-limit") as HTMLInputElement).checked).toBe(false)
		expect(screen.queryByLabelText(/Read size limit/)).toBeNull()
	})
})

/**
 * Twelve switches and a summary line each made this the longest thing in the
 * API tab. Collapsed, and grouped by what a tool does to the workspace, because
 * the question a reader arrives with is "can this profile still write files",
 * not "which tool is dearest".
 */
describe("the tools section, shut", () => {
	beforeEach(() => {
		mocks.write.mockReset()
		mocks.write.mockResolvedValue(undefined)
		mocks.config.current = {}
		mocks.state.current = { pipelinesEnabled: true }
	})

	it("starts collapsed", () => {
		render(<ToolsSection providerId="ollama" />)

		expect(screen.getByRole("button").getAttribute("aria-expanded")).toBe("false")
		expect(screen.queryByTestId("tool-grep")).toBeNull()
		expect(screen.queryByTestId("tool-read-limit")).toBeNull()
	})

	it("says how many are off without being opened", () => {
		mocks.config.current = { tools: { disabled: ["awk", "sed"] } }
		render(<ToolsSection providerId="ollama" />)

		expect(screen.getByRole("button").textContent).toContain("(2 off)")
	})

	it("says nothing about the count when none are off", () => {
		render(<ToolsSection providerId="ollama" />)

		expect(screen.getByRole("button").textContent).not.toContain("off)")
	})

	it("opens and shuts again", () => {
		render(<ToolsSection providerId="ollama" />)

		fireEvent.click(screen.getByRole("button"))
		expect(screen.getByTestId("tool-grep")).toBeTruthy()

		fireEvent.click(screen.getByRole("button"))
		expect(screen.queryByTestId("tool-grep")).toBeNull()
	})
})

describe("the tools section, grouped", () => {
	beforeEach(() => {
		mocks.write.mockReset()
		mocks.write.mockResolvedValue(undefined)
		mocks.config.current = {}
		mocks.state.current = { pipelinesEnabled: true }
		mocks.surface.current = ""
	})

	it("puts every selectable tool under exactly one heading", () => {
		// The catalog and the panel cannot disagree about what is on screen: a
		// tool with a group nothing renders would vanish from the UI while
		// staying in the profile, which is the silent half of this feature.
		renderExpanded()

		for (const tool of SELECTABLE_TOOLS) {
			expect(screen.getByTestId(`tool-row-${tool.name}`), `${tool.name} is not rendered`).toBeTruthy()
		}
	})

	it("shows the groups least-dangerous first", () => {
		const { container } = renderExpanded()

		const text = container.textContent ?? ""
		const order = TOOL_GROUPS.map((group) => text.indexOf(group.label))
		expect(order.every((index) => index >= 0)).toBe(true)
		expect([...order]).toEqual([...order].sort((a, b) => a - b))
	})

	it("prices each group on its own", () => {
		// The per-group figure is what makes "switching both write tools off
		// buys 2.5k" answerable without arithmetic across twelve rows.
		mocks.config.current = { tools: { disabled: ["editor"] } }
		renderExpanded()

		// editor is 1,987 of the write group's 3,415; sed (686) and
		// restore_file (742) are the 1,428 left.
		expect(screen.getByTestId("tool-group-total-write").textContent).toContain("1.4k of 3.4k")
		// And a group it does not belong to is untouched (check_file, ask_lsp, debug_snapshot).
		expect(screen.getByTestId("tool-group-total-check").textContent).toContain("2.1k of 2.1k")
	})

	it("bands alternate rows inside a group, starting unshaded", () => {
		renderExpanded()

		const stripe = "bg-(--vscode-textBlockQuote-background)"
		for (const group of TOOL_GROUPS) {
			const inGroup = SELECTABLE_TOOLS.filter((tool) => tool.group === group.id)
			inGroup.forEach((tool, index) => {
				const row = screen.getByTestId(`tool-row-${tool.name}`)
				expect(row.className.includes(stripe), `${tool.name} banding`).toBe(index % 2 === 1)
			})
		}
	})

	it("draws a tool whose feature is off as off and disabled, says why, and leaves it out of the price and the count", () => {
		const pipeline = SELECTABLE_TOOLS.find((tool) => tool.name === "pipeline")
		expect(pipeline?.requires?.feature).toBe("pipelinesEnabled")
		const before = (() => {
			const { unmount } = render(<ToolsSection providerId="ollama" />)
			const text = screen.getByTestId("tools-section-total").textContent ?? ""
			unmount()
			return text
		})()
		mocks.state.current = { pipelinesEnabled: false }
		renderExpanded()

		const toggle = screen.getByTestId("tool-pipeline") as HTMLInputElement
		expect(toggle.checked).toBe(false)
		expect(toggle.disabled).toBe(true)
		expect(screen.getByTestId("tool-requires-pipeline").textContent).toContain("Needs Features → Pipelines")
		expect(screen.queryByText(/off\)/)).toBeNull()
		expect(screen.getByTestId("tools-section-total").textContent).not.toBe(before)
	})

	it("offers it like any other tool once the feature is on", () => {
		renderExpanded()

		const toggle = screen.getByTestId("tool-pipeline") as HTMLInputElement
		expect(toggle.checked).toBe(true)
		expect(toggle.disabled).toBe(false)
		expect(screen.queryByTestId("tool-requires-pipeline")).toBeNull()
	})

	it("lists every tool the last conversation was sent, priced as measured, with the setting that sends the rest", async () => {
		// The shape of pandorum's request of 2026-12-05 13:51, cut down.
		mocks.surface.current = JSON.stringify({
			at: "2026-12-05T12:51:37.639Z",
			providerId: "ollama",
			modelId: "omnimerge-v6",
			charsPerToken: 4,
			tools: [
				{ name: "run_commands", tokens: 1858, source: "builtin" },
				{ name: "subagent_researcher", tokens: 1555, source: "builtin" },
				{ name: "restore_file", tokens: 689, source: "builtin" },
				{ name: "task_plan", tokens: 486, source: "builtin" },
				{ name: "freecad__create_object", tokens: 1770, source: "mcp", server: "freecad" },
				{ name: "freecad__get_view", tokens: 377, source: "mcp", server: "freecad" },
			],
		})
		renderExpanded()
		await act(async () => {})

		// Measured, not the catalogue's figure.
		expect(screen.getByTestId("tool-row-run_commands").textContent).toContain("1.9k")
		expect(screen.getByTestId("tool-governed-subagent_researcher").textContent).toContain("Features → Subagents")
		// Switched here (Features → Checkpoints, Features → Tasks), not "sent by other settings".
		expect(screen.getByTestId("tool-row-restore_file").textContent).toContain("689")
		expect(screen.queryByTestId("tool-governed-restore_file")).toBeNull()
		expect(screen.queryByTestId("tool-governed-task_plan")).toBeNull()
		expect(screen.getByTestId("tool-group-total-governed").textContent).toBe("1.6k")
		expect(screen.getByTestId("tool-mcp-freecad").textContent).toContain("2 tools")
		expect(screen.getByTestId("tool-group-total-mcp").textContent).toBe("2.1k")
		// The header is what a request costs: the governed and MCP tools are in it.
		// task_graph keeps the catalogue figure: only one of its three tools was recorded.
		const switchable = SELECTABLE_TOOLS.filter((tool) => !["run_commands", "restore_file"].includes(tool.name)).reduce(
			(total, tool) => total + tool.tokens,
			0,
		)
		const sent = switchable + 1858 + 689 + 1555 + 1770 + 377
		expect(screen.getByTestId("tools-section-total").textContent).toBe(
			`${(sent / 1000).toFixed(1)}k of ${(sent / 1000).toFixed(1)}k tokens`,
		)
		expect(screen.getByTestId("tools-surface-source").textContent).toContain("omnimerge-v6")
	})

	it("says when nothing has been recorded yet", async () => {
		renderExpanded()
		await act(async () => {})
		expect(screen.getByTestId("tools-surface-source").textContent).toContain(
			"no conversation on this provider has been recorded yet",
		)
		expect(screen.queryByTestId("tool-group-governed")).toBeNull()
	})

	it("draws the task graph and restore_file off, with the feature that sends them, while that feature is off", () => {
		mocks.state.current = { pipelinesEnabled: true, taskGraphEnabled: false, enableCheckpointsSetting: false } as never
		renderExpanded()
		expect((screen.getByTestId("tool-task_graph") as HTMLInputElement).disabled).toBe(true)
		expect(screen.getByTestId("tool-requires-task_graph").textContent).toContain("Needs Features → Tasks")
		expect(screen.getByTestId("tool-requires-restore_file").textContent).toContain("Needs Features → Checkpoints")
	})

	it("offers both by default, since both features default on", () => {
		renderExpanded()
		expect((screen.getByTestId("tool-task_graph") as HTMLInputElement).checked).toBe(true)
		expect((screen.getByTestId("tool-restore_file") as HTMLInputElement).checked).toBe(true)
	})

	it("prices a tool the conversation was not sent at the conversation's ratio, not the catalogue's", async () => {
		// pandorum's model counted 2.9 characters per token where the catalogue counts 4.
		mocks.config.current = { tools: { disabled: ["editor"] } }
		mocks.surface.current = JSON.stringify({
			at: "2026-12-05T14:09:41.738Z",
			providerId: "ollama",
			modelId: "omnimerge-v6",
			charsPerToken: 2.9,
			tools: [{ name: "run_commands", tokens: 2415, source: "builtin" }],
		})
		renderExpanded()
		await act(async () => {})
		const editor = SELECTABLE_TOOLS.find((tool) => tool.name === "editor")?.tokens ?? 0
		expect(screen.getByTestId("tool-row-editor").textContent).toContain(`${((editor * 4) / 2.9 / 1000).toFixed(1)}k`)
		expect(screen.getByTestId("tools-section-total").textContent).not.toContain("estimate")
	})
})
