/**
 * The tools a profile may switch off, and what each one costs to offer.
 *
 * The tool schemas are a fixed price: they are serialized into every request
 * before a single message exists, and compaction cannot touch one token of
 * them. Measured on a 65,536-token window, the system prompt and the schemas
 * together ran 21,000-24,000 tokens -- about a third of the window gone before
 * the conversation starts, of which the prompt itself is 1,607. Dropping a
 * tool is the only thing that buys that room back, and the number beside each
 * one is what it buys.
 *
 * Listed: the tools that are always there, and the ones a Features switch
 * turns on that a provider may still want to drop -- pipelines, the task
 * graph, restore_file (Checkpoints) -- drawn disabled with the reason while
 * the feature is off. Every other tool a conversation is sent is shown by the
 * panel from the recorded surface, with the setting that sends it.
 *
 * Originally only the tools that are always there were listed. A tool that exists because
 * some other thing is configured -- `generate_image` needs an image endpoint,
 * `skills` needs a skills executor, `spawn_agent` needs a free delegation slot
 * -- already has a switch, and a second one that does nothing until the first
 * is on would be a control that lies about what it does. MCP tools are absent
 * for a different reason: they are per server in the MCP panel, and their
 * names are only known once a server has answered.
 *
 * The token figures are measured, not estimated by hand, and
 * `tool-selection.test.ts` rebuilds every tool and fails when one drifts. They
 * are what this build offers; the authoritative per-session figure, MCP
 * included, is the manifest each session writes to `cline-tools.json`.
 */
/**
 * What a tool does to the workspace, which is the axis a reader is actually
 * scanning along.
 *
 * Twelve switches in one flat column, ordered by price, meant the only way to
 * find a tool was to read every label -- and the question being asked is never
 * "what is the most expensive tool", it is "can this profile still edit
 * files". Grouping answers that question at a glance; the price stays beside
 * each entry because it is still what the decision costs.
 *
 * `other` is deliberately not "misc": both members do arbitrary things to the
 * outside world -- a shell and a browser -- so it is the group whose contents
 * warrant the most thought, not the leftovers.
 */
export type ToolGroup = "read" | "write" | "check" | "plan" | "other"

/** The groups in the order the panel shows them, least dangerous first. */
export const TOOL_GROUPS: readonly {
	readonly id: ToolGroup
	readonly label: string
	/** One line under the heading, for what the group is for. */
	readonly summary: string
}[] = [
	{
		id: "read",
		label: "Read",
		summary: "Find and read things. None of them change anything.",
	},
	{
		id: "write",
		label: "Write",
		summary: "Change files. Switching both off makes the profile read-only.",
	},
	{
		id: "check",
		label: "Check",
		summary: "Ask the tooling about the code rather than reading the bytes.",
	},
	{
		id: "plan",
		label: "Plan",
		summary: "Track the work as it goes. Nothing outside the conversation changes.",
	},
	{
		id: "other",
		label: "Other",
		summary: "Arbitrary effects outside the workspace. Worth the most thought, not the least.",
	},
]

export interface SelectableTool {
	/** The registered tool name, which is what a profile stores. */
	readonly name: string
	/** What the panel calls it. */
	readonly label: string
	/** Why someone would keep it, in one line. */
	readonly summary: string
	/** Serialized name + description + schema, in tokens at 4 chars each. */
	readonly tokens: number
	/** Which heading it appears under. */
	readonly group: ToolGroup
	/**
	 * A Features switch the tool also needs. The one exception to listing only
	 * unconditional tools (owner's ruling, 2026-11-26): pipelines are switched
	 * on globally and then off per connection, so the entry is here, and drawn
	 * disabled with this reason while the feature is off -- never as a switch
	 * that does nothing.
	 */
	readonly requires?: {
		readonly feature: "pipelinesEnabled" | "taskGraphEnabled" | "enableCheckpointsSetting"
		readonly label: string
		/** The feature's value while the state does not say (it defaults on). */
		readonly defaultOn?: boolean
	}
	/**
	 * The tools the row stands for, when it is not one tool: the task graph is
	 * switched whole (stored as its row's name, which core reads) and priced
	 * as the sum of its tools.
	 */
	readonly members?: readonly string[]
}

export const SELECTABLE_TOOLS: readonly SelectableTool[] = [
	{
		name: "editor",
		label: "editor",
		summary: "Writes files: ranged replacements, whole-file writes and creations.",
		tokens: 1987,
		group: "write",
	},
	{
		name: "read_files",
		label: "read_files",
		summary: "Reads files, several at once, with line ranges and revisions.",
		tokens: 1019,
		group: "read",
	},
	{
		name: "ask_lsp",
		label: "ask_lsp",
		summary: "Definitions, references and hovers from the language servers already installed.",
		tokens: 978,
		group: "check",
	},
	{
		name: "check_file",
		label: "check_file",
		summary: "The editor's own diagnostics for a file, plus the project's lint command.",
		tokens: 849,
		group: "check",
	},
	{
		name: "debug_snapshot",
		label: "debug_snapshot",
		summary: "The paused program's call stack, variables, breakpoints and Debug Console. Reads only.",
		tokens: 316,
		group: "check",
	},
	{
		name: "grep",
		label: "grep",
		summary: "Regex search across the workspace.",
		tokens: 765,
		group: "read",
	},
	{
		name: "browser",
		label: "browser",
		summary: "Drives a real Chrome: loads a page, clicks, types and reads the console.",
		tokens: 938,
		group: "other",
	},
	{
		name: "render_image",
		label: "render_image",
		summary: "Draws HTML, SVG or a Mermaid diagram the model writes into an image file.",
		tokens: 694,
		group: "other",
	},
	{
		name: "transform_image",
		label: "transform_image",
		summary: "Resizes, crops and converts an image file, .ico and .icns included.",
		tokens: 549,
		group: "other",
	},
	{
		name: "sed",
		label: "sed",
		summary: "Stream edits, with a preview mode and an in-place mode.",
		tokens: 686,
		group: "write",
	},
	{
		name: "run_commands",
		label: "run_commands",
		summary: "Runs shell commands in the workspace terminal.",
		tokens: 1753,
		group: "other",
	},
	{
		name: "search_codebase",
		label: "search_codebase",
		summary: "Semantic search over the indexed workspace.",
		tokens: 482,
		group: "read",
	},
	{
		name: "awk",
		label: "awk",
		summary: "Field-oriented extraction over text, read-only.",
		tokens: 442,
		group: "read",
	},
	{
		name: "list_files",
		label: "list_files",
		summary: "Lists a directory or finds files by glob, without a shell.",
		tokens: 399,
		group: "read",
	},
	{
		name: "fetch_web_content",
		label: "fetch_web_content",
		summary: "Fetches a URL and returns its text.",
		tokens: 320,
		group: "read",
	},
	{
		name: "restore_file",
		label: "restore_file",
		summary: "Puts a file back to an earlier version of it from this conversation.",
		tokens: 742,
		group: "write",
		requires: { feature: "enableCheckpointsSetting", label: "Features → Checkpoints", defaultOn: true },
	},
	{
		name: "task_graph",
		label: "task_plan · task_update · task_view",
		summary: "The conversation's task board: plans the work as tasks with dependencies and tracks them.",
		tokens: 1120,
		group: "plan",
		requires: { feature: "taskGraphEnabled", label: "Features → Tasks", defaultOn: true },
		members: ["task_plan", "task_update", "task_view"],
	},
	{
		name: "pipeline",
		label: "pipeline",
		summary: "Writes, tests and runs pipelines in the background. Switch it off for a model that cannot handle them.",
		tokens: 451,
		group: "other",
		requires: { feature: "pipelinesEnabled", label: "Features → Pipelines" },
	},
]

/** What the whole selectable set costs when every one of them is offered. */
export const SELECTABLE_TOOLS_TOTAL_TOKENS = SELECTABLE_TOOLS.reduce((total, tool) => total + tool.tokens, 0)

/**
 * The read-limit threshold a profile that says nothing gets.
 *
 * Kept equal to core's `MAX_READ_REFUSAL_CHARS` by `tool-selection.test.ts`,
 * because this one is only here so the panel can show the default in a
 * placeholder without the webview importing the runtime. A copy that drifts
 * would put a number on screen that no session uses.
 */
export const DEFAULT_READ_LIMIT_CHARS = 24_000

/**
 * Who sends a tool this panel has no switch for, in the words of the setting
 * that does. The panel lists every tool a conversation was sent (core's
 * recorded surface), and one it cannot switch is shown with this, priced
 * like the rest: leaving it out made the section say 10.6k for a request
 * whose schemas cost 24.5k (pandorum, 2026-12-05).
 */
const GOVERNORS: readonly { readonly match: (name: string) => boolean; readonly label: string }[] = [
	{ match: (name) => name.startsWith("subagent_"), label: "Features → Subagents (one tool per agent file)" },
	{
		match: (name) =>
			[
				"spawn_agent",
				"spawn_swarm",
				"create_agent",
				"agents_status",
				"stop_agents",
				"resume_agent",
				"compact_agents",
				"requeue_agent",
				"restart_agent",
				"retry_failed",
				"await_agents",
				"message_agents",
			].includes(name),
		label: "Features → Subagents",
	},
	{ match: (name) => name.startsWith("team_"), label: "Features → Teammates" },
	{ match: (name) => name === "extract_document", label: "Features → Document Reader" },
	{ match: (name) => name === "skills", label: "Installed skills" },
	{ match: (name) => name === "search_library" || name.endsWith("_library") || name.startsWith("library_"), label: "Library" },
	{ match: (name) => ["recall", "remember", "forget"].includes(name), label: "Memory" },
	{ match: (name) => name === "image_generation", label: "Image generation" },
	{ match: (name) => name.startsWith("remote_"), label: "Remote terminals" },
]

/** The setting that sends a tool this panel cannot switch; "Always sent" for one nothing switches. */
export function toolGovernor(name: string): string {
	return GOVERNORS.find((entry) => entry.match(name))?.label ?? "Always sent"
}

/** A tool as a conversation on this provider was sent it (core's ToolSurface row). */
export interface SurfaceTool {
	readonly name: string
	readonly tokens: number
	readonly source: "builtin" | "mcp"
	readonly server?: string
}

/** What core recorded for the provider's last conversation. */
export interface ToolSurface {
	readonly at: string
	readonly providerId: string
	readonly modelId: string
	/** The characters per token the tools were counted at (the session's calibrated ratio). */
	readonly charsPerToken?: number
	readonly tools: readonly SurfaceTool[]
}

/** What each tool was measured at when the provider's last conversation was sent it. */
export function measuredToolPrices(surface: ToolSurface | undefined): Map<string, number> {
	return new Map((surface?.tools ?? []).map((tool) => [tool.name, tool.tokens]))
}

/**
 * What a catalogue figure (4 characters per token) is worth at the ratio the
 * provider's conversation was measured at: the same text, counted the way
 * the rest of the surface was. On pandorum's model that ratio was about 2.9,
 * so a catalogue figure read a third low beside the measured ones.
 */
export function catalogueScale(surface: ToolSurface | undefined): number {
	const ratio = surface?.charsPerToken
	return ratio && ratio > 0 ? 4 / ratio : 1
}

/**
 * A selectable row's price: as measured when it was last sent, the
 * catalogue's figure otherwise (switched off, or nothing recorded), scaled
 * to the measured ratio when there is one. A row that stands for several
 * tools is measured only when all of them were.
 */
export function selectableToolPrice(tool: SelectableTool, measured: ReadonlyMap<string, number>, scale = 1): number {
	const catalogue = Math.round(tool.tokens * scale)
	if (!tool.members) return measured.get(tool.name) ?? catalogue
	const parts = tool.members.map((name) => measured.get(name))
	return parts.every((part) => part !== undefined) ? parts.reduce((total: number, part) => total + (part ?? 0), 0) : catalogue
}

/** Whether a row's Features switch is off, reading a missing value as the feature's default. */
export function selectableToolFeatureOff(tool: SelectableTool, state: Readonly<Record<string, unknown>>): boolean {
	return tool.requires !== undefined && (state[tool.requires.feature] ?? tool.requires.defaultOn === true) !== true
}

/**
 * The recorded tools this panel has no switch for: the ones another setting
 * sends, and the MCP servers' tools.
 */
export function surfaceExtras(surface: ToolSurface | undefined): { governed: SurfaceTool[]; mcp: SurfaceTool[] } {
	const switchable = new Set(SELECTABLE_TOOLS.flatMap((tool) => [tool.name, ...(tool.members ?? [])]))
	const tools = surface?.tools ?? []
	return {
		governed: tools.filter((tool) => tool.source !== "mcp" && !switchable.has(tool.name)),
		mcp: tools.filter((tool) => tool.source === "mcp"),
	}
}

/**
 * What the built-in tool schemas of a request on this provider cost: the
 * switchable tools that are on, priced as measured, plus the ones other
 * settings send. The context-window warning and the Tools section's total
 * both read this, so the two never disagree.
 */
export function builtinToolSchemaTokens(input: {
	surface: ToolSurface | undefined
	disabled: ReadonlySet<string>
	state: Readonly<Record<string, unknown>>
}): number {
	const measured = measuredToolPrices(input.surface)
	const scale = catalogueScale(input.surface)
	const offered = SELECTABLE_TOOLS.filter(
		(tool) => !input.disabled.has(tool.name) && !selectableToolFeatureOff(tool, input.state),
	).reduce((total, tool) => total + selectableToolPrice(tool, measured, scale), 0)
	return offered + surfaceExtras(input.surface).governed.reduce((total, tool) => total + tool.tokens, 0)
}
