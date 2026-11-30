import { ActionMetadata } from "./types"

export const ACTION_METADATA: ActionMetadata[] = [
	{
		id: "readFiles",
		label: "Read files",
		shortName: "Read",
		icon: "codicon-search",
	},
	{
		id: "editFiles",
		label: "Edit files",
		shortName: "Edit",
		icon: "codicon-edit",
	},
	{
		id: "executeSafeCommands",
		label: "Execute commands",
		shortName: "Commands",
		icon: "codicon-terminal",
	},
	{
		id: "useBrowser",
		label: "Fetch web content",
		shortName: "Web Fetch",
		icon: "codicon-globe",
	},
	{
		id: "useBrowserTool",
		label: "Use the browser",
		shortName: "Browser",
		icon: "codicon-browser",
	},
	{
		id: "useMcp",
		label: "Use MCP servers",
		shortName: "MCP",
		icon: "codicon-server",
		// The toggle is a gate, not a grant (sdk-tool-policies.ts): with REA
		// installed and this on, every REA call still asked (2026-11-30).
		info: "Approves only the MCP tools you have ticked. Tick a tool with Auto-approve on its row in the MCP panel, or on its approval card. A tool that is not ticked always asks.",
	},
]
