import { readFile, stat } from "node:fs/promises"
import {
	createAskLspTool,
	createBrowserTool,
	createDebugSnapshotTool,
	createJevTool,
	createLibraryTools,
	createListFilesTool,
	createMcpTools,
	createMediaTools,
	createMemoryTools,
	createRemoteTerminalTools,
	createRenderImageTool,
	createSddTools,
	createTransformImageTool,
	createWebScrapeTools,
	type MediaSessionProvider,
} from "@cline/core"
import type { AgentTool, AgentToolContext } from "@cline/shared"
import { createVscodeBrowserDriver, createVscodeRenderDriver, isBrowserToolEnabled } from "@/hosts/vscode/browser-support"
import { loadDocumentForDiagnostics, resolveLintCommand, runLintCommand } from "@/hosts/vscode/check-file-support"
import { createVscodeCodeIntelProvider } from "@/hosts/vscode/code-intel-support"
import { captureDebugSnapshot } from "@/hosts/vscode/debug/debug-support"
import { writeGeneratedImage } from "@/hosts/vscode/image-generation-support"
import { createVscodeWorkspaceLister } from "@/hosts/vscode/list-files-support"
import { remoteTerminalMirror } from "@/hosts/vscode/remote-terminal-mirror"
import type { VscodeTerminalManager } from "@/hosts/vscode/terminal/VscodeTerminalManager"
import type { McpHub } from "@/services/mcp/McpHub"
import { resolveMcpServerTimeoutMs } from "@/services/mcp/timeout"
import { Logger } from "@/shared/services/Logger"
import { createCheckFileTool } from "./check-file-tool"
import { isJevConfigured, readJevEndpoint } from "./jev-config"
import { readLibraryImageDescriber, readLibraryToolsConfig, readMemoryToolsConfig, readScrapeConfig } from "./library-config"
import { probeMediaServer, readLeadMediaProvider } from "./media-endpoint-config"
import { readMediaToolsConfig } from "./media-tools-config"
import { readQaCredentials } from "./qa-credentials-store"
import {
	readRemoteTerminalsConfig,
	recordRemoteWorkspace,
	rediscoverRemoteTerminals,
	refreshRemoteTerminalDiscovery,
	sweepRemoteWorkspaces,
} from "./remote-terminals-config"
import type { SdkForegroundCommandCoordinator } from "./sdk-foreground-command-coordinator"
import { createVscodeLmMcpTools } from "./vscode-lm-mcp-tools"
import { createVscodeRunCommandsTool, VSCODE_FOREGROUND_RUN_COMMANDS_TIMEOUT_MS } from "./vscode-run-commands-tool"

interface McpToolDescriptor {
	name: string
	description?: string
	inputSchema: Record<string, unknown>
}

export class McpHubToolProvider {
	constructor(private readonly mcpHub: McpHub) {}

	async listTools(serverName: string): Promise<readonly McpToolDescriptor[]> {
		const servers = this.mcpHub.getServers()
		const server = servers.find((entry) => entry.name === serverName)
		if (!server) {
			Logger.warn(`[McpHubToolProvider] Server not found: ${serverName}`)
			return []
		}

		return (server.tools ?? []).map((tool) => ({
			name: tool.name,
			description: tool.description ?? undefined,
			inputSchema: (tool.inputSchema as Record<string, unknown>) ?? {
				type: "object",
				properties: {},
			},
		}))
	}

	async callTool(request: {
		serverName: string
		toolName: string
		arguments?: Record<string, unknown>
		context?: AgentToolContext
	}): Promise<unknown> {
		const ulid = `sdk-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`
		return this.mcpHub.callTool(request.serverName, request.toolName, request.arguments ?? {}, ulid, request.context?.signal)
	}
}

export interface VscodeExtraToolsOptions {
	cwd?: string
	/**
	 * Lazy factory for the VscodeTerminalManager.
	 * When provided, the custom `run_commands` tool replaces the SDK's
	 * built-in version with foreground/background terminal support.
	 */
	getTerminalManager?: () => VscodeTerminalManager
	/** Current VS Code terminal execution mode, captured when the session tools are built. */
	vscodeTerminalExecutionMode?: "vscodeTerminal" | "backgroundExec"
	/** Registry of in-flight foreground executions for "Proceed While Running". */
	foregroundCommands?: SdkForegroundCommandCoordinator
	/** Files read this session; see `ListFilesToolOptions.getReadPaths`. */
	getReadPaths?: () => string[]
	/** Drop what the session knows of a file a tool rewrote; see `WebScrapeToolOptions.onWrote`. */
	forgetReads?: (absolutePath: string) => void
	/**
	 * The provider this session runs on. A media tool may be served by it: an
	 * opencoti or xOllama that generates images needs no second endpoint.
	 */
	sessionProvider?: MediaSessionProvider
}

function isFile(absolutePath: string): Promise<boolean> {
	return stat(absolutePath).then(
		(found) => found.isFile(),
		() => false,
	)
}

export async function createVscodeExtraTools(mcpHub: McpHub, options?: VscodeExtraToolsOptions): Promise<AgentTool[]> {
	const provider = new McpHubToolProvider(mcpHub)
	const mcpTools = await Promise.all(
		mcpHub.getServers().map(async (server) => {
			try {
				return await createMcpTools({
					serverName: server.name,
					provider,
					// Keep the tool wrapper timeout in agreement with the MCP
					// request timeout: both derive from the server's config.
					timeoutMs: resolveMcpServerTimeoutMs(server.config),
				})
			} catch (error) {
				Logger.warn(
					`[VscodeRuntimeTools] Failed to load tools from MCP server "${server.name}": ${
						error instanceof Error ? error.message : String(error)
					}`,
				)
				return []
			}
		}),
	)

	// The MCP servers VS Code is running, which Cerebriline did not start and in one
	// important case could not: a server that refuses dynamic client
	// registration cannot be authenticated from here at all, and VS Code
	// already holds a token for it. Failure to read them is not failure to
	// build a session, so this never throws.
	const vscodeLmTools = await createVscodeLmMcpTools().catch((error) => {
		Logger.warn(
			`[VscodeRuntimeTools] Failed to adopt VS Code's MCP tools: ${error instanceof Error ? error.message : String(error)}`,
		)
		return [] as AgentTool[]
	})

	// No completion tool is exposed: the agent simply ends its turn with a text
	// response, and the turn-end inference in message-translator.ts styles that
	// final text as the completion feedback row.
	const tools: AgentTool[] = [...mcpTools.flat(), ...vscodeLmTools]

	// `check_file` needs no configuration and no terminal, so it is always
	// present: the shell commands it exists to displace are always available
	// too, and a tool that is only sometimes there is one a model learns not to
	// rely on.
	tools.push(
		createCheckFileTool({
			cwd: options?.cwd ?? process.cwd(),
			loadDocument: loadDocumentForDiagnostics,
			resolveLintCommand,
			runLintCommand,
		}),
	)

	// `ask_lsp` is likewise unconditional. It answers from whichever language
	// servers the user already has; a language nobody installed support for
	// returns nothing, which is a cheaper failure than the tool being absent.
	tools.push(
		createAskLspTool({
			cwd: options?.cwd ?? process.cwd(),
			provider: createVscodeCodeIntelProvider(),
			// The tool moved into core so both hosts share it; the logger did
			// not, so it is handed over rather than imported.
			onError: (message, error) => Logger.error(`${message}:`, error),
		}),
	)

	// `list_files` is unconditional for the same reason as the other two, and
	// for one more: the thing it displaces is a shell command that already
	// works. A model that finds the tool missing does not go without — it runs
	// `dir /s`, which is exactly the unscoped search this exists to prevent.
	tools.push(
		createListFilesTool({
			cwd: options?.cwd ?? process.cwd(),
			createLister: createVscodeWorkspaceLister,
			getReadPaths: options?.getReadPaths,
		}),
	)

	// `debug_snapshot` reads the program being debugged. Unconditional like
	// the three above: it costs nothing until called, answers "no debug
	// session" when there is none, and a profile drops it in the Tools section
	// like any other switchable tool.
	tools.push(createDebugSnapshotTool({ cwd: options?.cwd ?? process.cwd(), capture: captureDebugSnapshot }))

	// `browser` is on unless the user turned it off, and the reflex it displaces
	// is asking the user whether the page works — so it is present by default,
	// like the other two. Chrome is not launched until the model calls it, so a
	// session that never browses costs nothing for having had the tool.
	if (isBrowserToolEnabled()) {
		tools.push(
			createBrowserTool({
				cwd: options?.cwd ?? process.cwd(),
				createDriver: createVscodeBrowserDriver,
				onError: (message, error) => Logger.error(`${message}:`, error),
			}),
		)
	} else {
		Logger.log("[VscodeRuntimeTools] browser tool omitted; cline.browserTool is false")
	}

	// `render_image` draws what the model writes (HTML, SVG, Mermaid) in the
	// same Chrome, started for the render and closed after it. It needs no
	// endpoint and no model, which is why it is here and not with the media
	// tools: it is the tool for a screen or a diagram on a machine with no
	// image model at all, and on one that has it, for anything with words in it.
	tools.push(
		createRenderImageTool({
			cwd: options?.cwd ?? process.cwd(),
			createDriver: createVscodeRenderDriver,
			writeFile: writeGeneratedImage,
			onError: (message, error) => Logger.error(`${message}:`, error),
		}),
	)

	// `transform_image` is the same Chrome put to a second use: it decodes
	// every format a page shows and encodes the ones that matter, so resizing,
	// cropping and converting need no image library and no shell command.
	tools.push(
		createTransformImageTool({
			cwd: options?.cwd ?? process.cwd(),
			createDriver: createVscodeRenderDriver,
			fileExists: isFile,
			writeFile: writeGeneratedImage,
			onError: (message, error) => Logger.error(`${message}:`, error),
		}),
	)

	// `generate_image` is the one tool here that is off by default, because it
	// is the one with nowhere to go by default: there is no image endpoint on a
	// machine until someone stands one up, and a tool that always fails is
	// worse than an absent one. Offered as soon as an endpoint and a model are
	// configured, and not before. Where it goes is the Images tab's answer: the
	// session's own opencoti or xOllama when the tab says so and it draws, the
	// typed endpoint otherwise. A typed endpoint that is down is offered all the
	// same: it may be started on request, and the box is the off switch.
	//
	// All five media tools are built by core from one configuration, which is
	// the three tabs read by `readMediaToolsConfig`. The CLI calls the same
	// builder with a configuration from a file, so the hosts cannot disagree
	// about which tools a setting makes. Read again per call: a tab can change
	// mid-session, and the probe behind the resolution is cached.
	tools.push(
		...(await createMediaTools({
			cwd: options?.cwd ?? process.cwd(),
			getConfig: readMediaToolsConfig,
			provider: options?.sessionProvider ?? readLeadMediaProvider(),
			probe: probeMediaServer,
			readFile: (absolutePath) => readFile(absolutePath),
			writeFile: writeGeneratedImage,
			// `generate_icon` draws with the endpoint and writes with the browser.
			createRenderDriver: createVscodeRenderDriver,
			fileExists: isFile,
			onError: (message, error) => Logger.error(`${message}:`, error),
			log: (message) => Logger.log(`[VscodeRuntimeTools] ${message}`),
		})),
	)

	// Remote terminals: Open Terminal machines registered in Open WebUI, when
	// the Remote terminals tab is on and names at least one. Commands, reads and
	// writes there answer to the same approval toggles as their local
	// counterparts (`sdk-tool-policies.ts`). Each session works in a folder of
	// its own on each machine; a deleted conversation's folders are removed by
	// the sweep after the tab's retention period.
	// The machines come from Open WebUI's own list (with the tab's rows over
	// it): refreshed here, briefly, so a machine added there is in this
	// session's list; `discover` asks again for a name the list lacks.
	if (readRemoteTerminalsConfig()) {
		await refreshRemoteTerminalDiscovery({ timeoutMs: 3000 }).catch(() => undefined)
	}
	tools.push(
		...createRemoteTerminalTools({
			getConfig: readRemoteTerminalsConfig,
			discover: rediscoverRemoteTerminals,
			// What the model does on each machine streams into a read-only tab
			// per machine in the Terminal panel.
			onActivity: (event) => remoteTerminalMirror().handle(event),
			// `remote_copy` copies inside the session's workspace folder only.
			getLocalRoot: () => options?.cwd ?? process.cwd(),
			onWorkspace: recordRemoteWorkspace,
			onError: (message, error) => Logger.error(`${message}:`, error),
			log: (message) => Logger.log(`[VscodeRuntimeTools] ${message}`),
		}),
	)
	void sweepRemoteWorkspaces().catch((error) => Logger.error("[RemoteTerminals] sweep failed:", error))

	// `sdd`, the spec-driven engine, when any of the spec-driven skills is
	// turned on: the skills say how to work that way, the tool keeps the plan
	// and the order of the work.
	tools.push(
		...createSddTools({
			cwd: options?.cwd ?? process.cwd(),
			onError: (message, error) => Logger.error(`${message}:`, error),
			log: (message) => Logger.log(`[VscodeRuntimeTools] ${message}`),
		}),
	)

	// The Library's tools, when the Library panel has it on: search and list
	// always, and the librarian's when that skill is on. They work on keywords
	// alone; the Embedding tab adds search by meaning. Whether it is on is read
	// again on every call, like the media tabs.
	tools.push(
		...createLibraryTools({
			cwd: options?.cwd ?? process.cwd(),
			getConfig: readLibraryToolsConfig,
			getDescribeImages: readLibraryImageDescriber,
			onError: (message, error) => Logger.error(`${message}:`, error),
			log: (message) => Logger.log(`[VscodeRuntimeTools] ${message}`),
		}),
	)

	// `web_scrape` for any task, when scraping is set up under Features,
	// allowed in the API configuration, and not kept for the librarian: search,
	// map, read, and a crawl that writes a site's pages into the workspace.
	// It does not need the Library.
	tools.push(
		...createWebScrapeTools({
			cwd: options?.cwd ?? process.cwd(),
			getScrape: readScrapeConfig,
			onError: (message, error) => Logger.error(`${message}:`, error),
			...(options?.forgetReads ? { onWrote: options.forgetReads } : {}),
			log: (message) => Logger.log(`[VscodeRuntimeTools] ${message}`),
		}),
	)

	// Memory's three tools, when the Memory panel has it on: what the model
	// keeps from one task to the next, per project and for all of them.
	tools.push(
		...createMemoryTools({
			cwd: options?.cwd ?? process.cwd(),
			getConfig: readMemoryToolsConfig,
			onError: (message, error) => Logger.error(`${message}:`, error),
			log: (message) => Logger.log(`[VscodeRuntimeTools] ${message}`),
		}),
	)

	// `jev` is off by default for a different reason from `generate_image`: it
	// sends parts of the conversation to a hosted, paid service, so it is the
	// user's box and key, both, that offer it.
	if (isJevConfigured()) {
		tools.push(
			createJevTool({
				getEndpoint: readJevEndpoint,
				onError: (message, error) => Logger.error(`${message}:`, error),
			}),
		)
	}

	// Add the custom run_commands tool when a terminal manager is available.
	// This replaces the SDK's built-in run_commands, which is suppressed via
	// tool executor capabilities in VscodeSessionHost.
	if (options?.getTerminalManager) {
		const executionMode = options.vscodeTerminalExecutionMode ?? "vscodeTerminal"
		tools.push(
			createVscodeRunCommandsTool({
				cwd: options.cwd ?? process.cwd(),
				getTerminalManager: options.getTerminalManager,
				bashTimeoutMs: executionMode === "vscodeTerminal" ? VSCODE_FOREGROUND_RUN_COMMANDS_TIMEOUT_MS : undefined,
				vscodeTerminalExecutionMode: executionMode,
				foregroundCommands: options.foregroundCommands,
				qaCredentials: readQaCredentials,
			}),
		)
		Logger.log(
			`[VscodeRuntimeTools] Added custom run_commands tool (mode=${executionMode}, timeoutMs=${executionMode === "vscodeTerminal" ? VSCODE_FOREGROUND_RUN_COMMANDS_TIMEOUT_MS : "default"})`,
		)
	}

	Logger.log(`[VscodeRuntimeTools] Prepared ${tools.length} VSCode extra tools`)
	return tools
}
