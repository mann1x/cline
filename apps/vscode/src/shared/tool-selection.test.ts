import { describe, expect, it } from "vitest"
// The real core, by path: this suite's `@cline/core` is a stub whose tools
// carry no descriptions, and a drift test measured against a stub measures
// nothing. `dist` rather than `src` because `dist` is what the vsix bundles,
// so this compares the catalog against the build that ships.
import {
	createAskLspTool,
	createBrowserTool,
	createBuiltinTools,
	createCheckFileTool,
	createDebugSnapshotTool,
	createListFilesTool,
	createPipelineTool,
	createRenderImageTool,
	createRestoreFileTool,
	createTransformImageTool,
	MAX_READ_REFUSAL_CHARS,
	PipelineSession,
} from "../../node_modules/@cline/core/dist/index.js"
import { createTaskGraphTools, TaskGraphStore } from "../../node_modules/@cline/taskboard/dist/index.js"
import { DEFAULT_READ_LIMIT_CHARS, SELECTABLE_TOOLS, TOOL_GROUPS } from "./tool-selection"

/**
 * Rebuild every selectable tool and measure it.
 *
 * The catalog carries a token figure per tool so the panel can say what
 * switching one off buys, and a hand-written number in a file nobody rebuilds
 * is a number that rots. This is what stops it: a description or a schema that
 * grows past a few percent fails here, and the fix is to write down what the
 * tool now costs.
 */
/** Only the three fields that go on the wire; the executors are irrelevant here. */
interface WireTool {
	name: string
	description?: string
	inputSchema?: unknown
}

function buildEveryTool(): WireTool[] {
	const stub = { cwd: process.cwd(), onError: () => {} }
	return [
		...createBuiltinTools({
			cwd: process.cwd(),
			enableReadFiles: true,
			enableSearch: true,
			enableBash: true,
			enableWebFetch: true,
			enableEditor: true,
			enableGrep: true,
			enableSed: true,
			enableAwk: true,
			// run_commands describes the shell that will run the commands, so
			// its size follows the platform: the PowerShell text a Windows host
			// gets by default is ~9% shorter than the POSIX one the catalog was
			// measured on (483 vs 529 tokens). Unpinned, this test measured the
			// CI runner rather than the catalog and failed on windows-latest
			// only. Pin the shell the catalog describes.
			shell: "/bin/bash",
		}),
		createCheckFileTool({ cwd: stub.cwd }),
		createAskLspTool({ ...stub, provider: { readLine: async () => undefined } as never }),
		createDebugSnapshotTool({ cwd: stub.cwd, capture: async () => ({}) as never }),
		createListFilesTool({ ...stub, createLister: async () => ({ roots: () => [] }) as never }),
		createBrowserTool({ ...stub, createDriver: async () => ({}) as never }),
		createRenderImageTool({ ...stub, createDriver: async () => ({}) as never, writeFile: async () => {} }),
		createTransformImageTool({
			...stub,
			createDriver: async () => ({}) as never,
			fileExists: async () => true,
			writeFile: async () => {},
		}),
		// Conditional (Features → Pipelines), listed with `requires` by ruling.
		createPipelineTool(new PipelineSession({ workspaceRoot: stub.cwd, sessionId: "s", tools: () => [] }), stub.cwd),
		// Conditional (Features → Checkpoints and Features → Tasks), listed
		// with `requires`; the task graph's three tools as one row.
		createRestoreFileTool({ controller: {} as never }),
		...createTaskGraphTools(new TaskGraphStore()),
	]
}

/** What a provider serializes: everything else stays on this side of the wire. */
function wireTokens(tool: WireTool): number {
	const serialized = JSON.stringify({
		name: tool.name,
		description: tool.description,
		inputSchema: tool.inputSchema,
	})
	return Math.ceil(serialized.length / 4)
}

describe("the selectable tool catalog", () => {
	const built = new Map(buildEveryTool().map((tool) => [tool.name, tool] as const))

	it("names a tool that exists for every entry", () => {
		for (const entry of SELECTABLE_TOOLS) {
			for (const name of entry.members ?? [entry.name]) {
				expect(built.has(name), `no tool named ${name}`).toBe(true)
			}
		}
	})

	it("lists every unconditional tool", () => {
		// The other direction: a tool added to the always-on set has to appear in
		// the panel, or it is a cost nobody can decline. A conditional tool does
		// not belong here -- see the module's own comment for why -- so this
		// compares against what an unconditional build produces.
		const listed = new Set(SELECTABLE_TOOLS.flatMap((entry) => entry.members ?? [entry.name]))
		for (const name of built.keys()) {
			expect(listed.has(name), `${name} is built unconditionally but not selectable`).toBe(true)
		}
	})

	it("records what each tool actually costs", () => {
		// Every drifted entry in one failure, so one run says what to write down.
		const drifted: string[] = []
		for (const entry of SELECTABLE_TOOLS) {
			const tools = (entry.members ?? [entry.name]).map((name) => built.get(name))
			if (tools.some((tool) => !tool)) {
				continue
			}
			const measured = tools.reduce((total, tool) => total + wireTokens(tool as WireTool), 0)
			// Five percent: enough that a reworded sentence does not fail the
			// build, tight enough that a new parameter or a rewritten
			// description does.
			if (Math.abs(measured - entry.tokens) / entry.tokens >= 0.05) {
				drifted.push(`${entry.name} is ${measured} tokens, catalog says ${entry.tokens}`)
			}
		}
		expect(drifted).toEqual([])
	})

	// The panel renders one block per entry in TOOL_GROUPS and filters the
	// catalog into it. A tool whose group no block matches is dropped from the
	// UI while staying in the profile -- switched on, costing its tokens, with
	// no switch to turn it off.
	it("gives every tool a group the panel renders", () => {
		const known = new Set(TOOL_GROUPS.map((group) => group.id))
		for (const entry of SELECTABLE_TOOLS) {
			expect(known.has(entry.group), `${entry.name} is in group ${entry.group}`).toBe(true)
		}
	})

	// The other direction: an empty group would print a heading and a blurb
	// over nothing.
	it("has at least one tool in every group it offers", () => {
		for (const group of TOOL_GROUPS) {
			const members = SELECTABLE_TOOLS.filter((entry) => entry.group === group.id)
			expect(members.length, `group ${group.id} is empty`).toBeGreaterThan(0)
		}
	})

	// The panel shows this in a placeholder as "the default". A copy that
	// drifted from the runtime's would put a number on screen no session uses.
	it("shows the threshold the runtime actually applies", () => {
		expect(DEFAULT_READ_LIMIT_CHARS).toBe(MAX_READ_REFUSAL_CHARS)
	})
})
