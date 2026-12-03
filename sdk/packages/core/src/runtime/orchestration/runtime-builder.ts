import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DEFAULT_MAX_NO_TOOL_CALL_NUDGES,
	setToolIntentGuardEnabled,
} from "@cline/agents";
import { supportsModelTool } from "@cline/llms";
import type {
	AgentTool,
	BasicLogger,
	ITelemetryService,
	ModelTool,
	RuntimeConfigExtensionKind,
	TeamTeammateSpec,
} from "@cline/shared";
import {
	hasRuntimeConfigExtension,
	resolveMcpTimeoutSeconds,
} from "@cline/shared";
import { nanoid } from "nanoid";
import type { AgentPluginPackageMcpServer } from "../../extensions/agent-plugin";
import {
	combineUserInstructionConfigServices,
	createUserInstructionConfigService,
	type UserInstructionConfigService,
} from "../../extensions/config";
import {
	isPolykvWorkerProvider,
	polykvPoolsConfirmed,
	readPolykvCapacity,
} from "../../extensions/context/polykv-session";
import {
	createDefaultMcpServerClientFactory,
	createMcpCallTool,
	createMcpTools,
	hasMcpSettingsFile,
	InMemoryMcpManager,
	isOnCallMcpServer,
	registerMcpServersFromSettingsFile,
	resolveDefaultMcpSettingsPath,
} from "../../extensions/mcp";
import {
	createBuiltinTools,
	DEFAULT_MODEL_TOOL_ROUTING_RULES,
	type QaCredential,
	type ReadReceipts,
	type RunCommandExecutionController,
	resolveToolPresetName,
	resolveToolRoutingConfig,
	type SkillsExecutorWithMetadata,
	type ToolExecutors,
	ToolPresets,
	type ToolRoutingRule,
} from "../../extensions/tools";
import { semanticSearchForAgent } from "../../extensions/tools/code-search";
import { createPlanModeCommandGuardExtension } from "../../extensions/tools/command-guard-extension";
import { DefaultToolNames } from "../../extensions/tools/constants";
import {
	type DocumentExtractExecutorOptions,
	documentReaderExecutorOptions,
} from "../../extensions/tools/executors/document-extract";
import {
	AgentTeamsRuntime,
	agentEndpointKey,
	agentSlotLimitsByEndpoint,
	bootstrapAgentTeams,
	createAgentNodePlacement,
	createAgentSlotGateRegistry,
	createDelegatedAgentConfigProvider,
	type DelegatedAgentConnectionConfig,
	delegationCanRunInParallel,
	sessionAgentNodes,
	type TeamEvent,
} from "../../extensions/tools/team";
import {
	admissionFromCapacity,
	createAgentAdmissionController,
} from "../../extensions/tools/team/agent-admission";
import {
	createReadAgentReportTool,
	READ_AGENT_REPORT_TOOL_NAME,
} from "../../extensions/tools/team/agent-reports";
import { roundsCompletionGuard } from "../../extensions/tools/team/agent-rounds";
import { createAgentsStatusTool } from "../../extensions/tools/team/agent-status";
import type { ConfiguredAgentConfig } from "../../extensions/tools/team/configured-agent-config";
import { loadConfiguredAgentConfigs } from "../../extensions/tools/team/configured-agent-config";
import { createConfiguredAgentTools } from "../../extensions/tools/team/configured-agent-tool";
import { createCreateAgentTool } from "../../extensions/tools/team/create-agent-tool";
import {
	commandSandboxOf,
	type DelegatedSandboxes,
	type DelegatedWorkspace,
	handbackNote,
} from "../../extensions/tools/team/delegated-sandboxes";
import { delegatedAgentTools } from "../../extensions/tools/team/delegated-tools";
import {
	createLeadAgentTools,
	TEAMMATE_CONTROL_TOOL_NAMES,
} from "../../extensions/tools/team/lead-agent-tools";
import type { TeammateWorkspaceHooks } from "../../extensions/tools/team/multi-agent";
import { configuredAgentKey } from "../../extensions/tools/team/spawn-agent-tool";
import {
	filterDisabledTools,
	isModelToolEnabledGlobally,
	resolveDisabledToolNames,
} from "../../services/global-settings";
import { createLocalTeamStore } from "../../services/storage/team-store";
import type { CoreAgentMode, CoreSessionConfig } from "../../types/config";
import { createLeadConfinement } from "../sandbox/agent-sandbox";
import { resolveSandboxBinaries } from "../sandbox/sandbox-binaries";
import type {
	RuntimeBuilder,
	RuntimeBuilderInput,
	BuiltRuntime as RuntimeEnvironment,
} from "./session-runtime";
import { TeamPersistenceWriter } from "./team-persistence-writer";

function hasConfigExtension(
	extensions: ReadonlyArray<RuntimeConfigExtensionKind> | undefined,
	kind: RuntimeConfigExtensionKind,
): boolean {
	return hasRuntimeConfigExtension(extensions, kind);
}

function isToolEnabledByPolicies(
	toolName: string,
	toolPolicies: CoreSessionConfig["toolPolicies"],
): boolean {
	const globalPolicy = toolPolicies?.["*"] ?? {};
	const toolPolicy = toolPolicies?.[toolName] ?? {};
	return (
		{
			...globalPolicy,
			...toolPolicy,
		}.enabled !== false
	);
}

function filterToolsByPolicies(
	tools: AgentTool[],
	toolPolicies: CoreSessionConfig["toolPolicies"],
): AgentTool[] {
	return tools.filter((tool) =>
		isToolEnabledByPolicies(tool.name, toolPolicies),
	);
}

function filterAvailableTools(
	tools: AgentTool[],
	toolPolicies: CoreSessionConfig["toolPolicies"],
): AgentTool[] {
	return filterDisabledTools(filterToolsByPolicies(tools, toolPolicies));
}

/**
 * The file-read refusal threshold this configuration asks for.
 *
 * `undefined` leaves the executor's own default in place. `Infinity` is the
 * off switch: past the threshold a read is refused rather than truncated, and
 * a configuration that turns it off is asking for the older behaviour, where
 * an oversized window comes back cut at `MAX_READ_OUTPUT_CHARS` instead.
 *
 * It is a per-profile setting because it is a per-model judgement. A capable
 * model paginates without being made to and the refusal only costs it a turn;
 * a smaller one reads whole files and pays for them in every later request,
 * because a tool result is re-sent for the rest of the run.
 */
function resolveFileReadMaxChars(
	tools: { readLimitEnabled?: boolean; readLimitChars?: number } | undefined,
): number | undefined {
	if (tools?.readLimitEnabled === false) {
		return Number.POSITIVE_INFINITY;
	}
	const chars = tools?.readLimitChars;
	return typeof chars === "number" && Number.isFinite(chars) && chars > 0
		? Math.floor(chars)
		: undefined;
}

/**
 * Fold the profile's tool selection into the session's tool policies.
 *
 * Expressed as policies rather than as a filter of its own because the
 * policies are already applied everywhere a tool can enter a session --
 * including `loadConfiguredMcpTools`, whose tools are the bulk of what a
 * profile on a small window needs to drop. A second filter would have to be
 * remembered at each of those sites, and the one that was forgotten would be
 * the MCP one.
 *
 * Only ever withholds. A profile cannot switch on a tool the session did not
 * build, and it should not be able to: whether `generate_image` exists is
 * answered by whether an image endpoint is configured, and a profile that
 * claimed otherwise would be a switch that does nothing.
 */
function withProfileToolSelection(
	toolPolicies: CoreSessionConfig["toolPolicies"],
	disabled: readonly string[] | undefined,
): CoreSessionConfig["toolPolicies"] {
	if (!disabled?.length) {
		return toolPolicies;
	}
	const next: NonNullable<CoreSessionConfig["toolPolicies"]> = {
		...(toolPolicies ?? {}),
	};
	for (const name of disabled) {
		const toolName = name.trim();
		if (!toolName) {
			continue;
		}
		next[toolName] = { ...(next[toolName] ?? {}), enabled: false };
	}
	return next;
}

const CONFIGURED_AGENT_TOOL_NAME_ALIASES: Record<string, string> = {
	apply_diff: "editor",
	attempt_completion: "submit_and_exit",
	bash: "run_commands",
	execute_command: "run_commands",
	list_code_definition_names: "search_codebase",
	list_files: "run_commands",
	read_file: "read_files",
	replace_in_file: "editor",
	search_files: "search_codebase",
	use_skill: "skills",
	write_to_file: "editor",
};

function resolveConfiguredAgentToolName(toolName: string): string {
	const normalized = toolName.trim().toLowerCase();
	return CONFIGURED_AGENT_TOOL_NAME_ALIASES[normalized] ?? normalized;
}

function filterToolsForConfiguredAgent(
	tools: AgentTool[],
	agent: ConfiguredAgentConfig,
): AgentTool[] {
	if (agent.tools === undefined) {
		return tools;
	}

	const allowedToolNames = new Set(
		agent.tools.map(resolveConfiguredAgentToolName),
	);
	if (agent.skills !== undefined) {
		allowedToolNames.add("skills");
	}
	return tools.filter((tool) => allowedToolNames.has(tool.name));
}

export function createTeamName(): string {
	return `team-${nanoid(5)}`;
}

function createBuiltinToolsList(
	cwd: string,
	providerId: string,
	mode: CoreAgentMode,
	modelId: string,
	toolRoutingRules: ToolRoutingRule[] | undefined,
	toolPolicies: CoreSessionConfig["toolPolicies"],
	skillsExecutor?: SkillsExecutorWithMetadata,
	executorOverrides?: Partial<ToolExecutors>,
	telemetry?: ITelemetryService,
	qaCredentials?: QaCredential[],
	runCommandExecutionController?: RunCommandExecutionController,
	readReceipts?: ReadReceipts,
	fileReadMaxChars?: number,
	/**
	 * Set for a delegated agent (a configured agent or a teammate); the lead's
	 * own tools never pass it. With a workspace, the file tools resolve through
	 * the agent's private overlay and none of the lead's executor overrides
	 * apply; `run_commands` is offered only when the workspace allows it (a
	 * launcher for this platform, and agent commands enabled). Without one, the
	 * lead's executors and never a shell: an unsandboxed command would run
	 * straight against the real workspace (escape-critical).
	 */
	delegated?: { workspace?: DelegatedWorkspace },
	/** The session's document reader settings and vision model, when the tool is on. */
	extractDocument?: DocumentExtractExecutorOptions,
	/**
	 * The lead's command confinement (`leadSandboxConfine`), when on. Never
	 * applied to a delegated agent, whose workspace brings its own launcher.
	 */
	leadWrapSpawn?: ReturnType<typeof createLeadConfinement>,
	/** With confinement: where the file tools may write, as the commands. */
	writeRoots?: readonly string[],
): AgentTool[] {
	const preset = ToolPresets[resolveToolPresetName({ mode })];
	const toolRoutingConfig = resolveToolRoutingConfig(
		providerId,
		modelId,
		mode,
		toolRoutingRules ?? DEFAULT_MODEL_TOOL_ROUTING_RULES,
	);

	return filterAvailableTools(
		createBuiltinTools({
			cwd,
			telemetry,
			qaCredentials,
			// A delegated agent writes its overlay; only the lead's confinement
			// holds the file tools to the launcher's folders.
			...(writeRoots?.length && !delegated?.workspace ? { writeRoots } : {}),
			executorOptions: delegated?.workspace
				? {
						// The overlay and the launcher-rooted shell. Not the lead's
						// read receipts: this agent's reads are not the lead's.
						...delegated.workspace.executorOptions,
						...(extractDocument ? { extractDocument } : {}),
						...(fileReadMaxChars !== undefined
							? { fileRead: { maxReadChars: fileReadMaxChars } }
							: {}),
					}
				: {
						bash: {
							executionController: runCommandExecutionController,
							...(leadWrapSpawn ? { wrapSpawn: leadWrapSpawn } : {}),
						},
						// One registry for every tool that reads or writes a file.
						// Without this the host's reader records into its own and
						// `grep`/`sed`/`awk` guard against a registry nothing ever
						// writes to.
						...(readReceipts ? { receipts: readReceipts } : {}),
						...(extractDocument ? { extractDocument } : {}),
						...(fileReadMaxChars !== undefined
							? { fileRead: { maxReadChars: fileReadMaxChars } }
							: {}),
					},
			...preset,
			enableSkills: !!skillsExecutor,
			...toolRoutingConfig,
			// The preset allows it; the session's policies say whether it is on.
			// Resolved here rather than left to the filter below, so that
			// read_files knows whether it can point a PDF at it.
			enableExtractDocument:
				preset.enableExtractDocument === true &&
				isToolEnabledByPolicies(
					DefaultToolNames.EXTRACT_DOCUMENT,
					toolPolicies,
				),
			// Last, so it beats both the mode preset and any model routing rule
			// that re-enables run_commands: a delegated agent whose workspace
			// cannot launch a command gets no shell, or it escapes to the real
			// workspace (escape-critical). The lead never passes `delegated`.
			...(delegated && !delegated.workspace?.allowCommands
				? { enableBash: false }
				: {}),
			executors: {
				...(skillsExecutor
					? {
							skills: skillsExecutor,
						}
					: {}),
				// The lead's disk-backed overrides would re-point a sandboxed
				// agent's tools at the real workspace.
				// The code search is the exception: it only reads, and reads
				// through the agent's own copy.
				...(delegated?.workspace
					? executorOverrides?.semanticSearch
						? {
								semanticSearch: semanticSearchForAgent(
									executorOverrides.semanticSearch,
									delegated.workspace.executorOptions.overlay,
								),
							}
						: {}
					: (executorOverrides ?? {})),
			},
		}),
		toolPolicies,
	);
}

function isSkillsToolEnabledForSession(input: {
	cwd: string;
	providerId: string;
	mode: CoreAgentMode;
	modelId: string;
	toolRoutingRules?: ToolRoutingRule[];
	toolPolicies?: CoreSessionConfig["toolPolicies"];
	toolExecutors?: Partial<ToolExecutors>;
	readReceipts?: ReadReceipts;
}): boolean {
	return createBuiltinToolsList(
		input.cwd,
		input.providerId,
		input.mode,
		input.modelId,
		input.toolRoutingRules,
		input.toolPolicies,
		SKILLS_PROBE_EXECUTOR,
		input.toolExecutors,
		// No telemetry and no credentials: this builds a throwaway tool list only
		// to ask whether `skills` is in it. Handing it secrets would put them in a
		// closure nothing ever calls.
	).some((tool) => tool.name === "skills");
}

const SKILLS_PROBE_EXECUTOR = (async () => "") as SkillsExecutorWithMetadata;

async function loadConfiguredMcpTools(options: {
	logger?: BasicLogger;
	includeSettings: boolean;
	agentPluginServers?: ReadonlyArray<AgentPluginPackageMcpServer>;
	/** Left off for this session only (a chat's /new card). */
	disabledServers?: readonly string[];
}): Promise<{
	tools: AgentTool[];
	shutdown?: () => Promise<void>;
}> {
	const settingsPath = resolveDefaultMcpSettingsPath();
	const hasSettings =
		options.includeSettings && hasMcpSettingsFile({ filePath: settingsPath });
	if (!hasSettings && !options.agentPluginServers?.length) {
		return { tools: [] };
	}

	const settingsClientFactory = createDefaultMcpServerClientFactory({
		settingsPath,
	});
	const agentPluginClientFactory = createDefaultMcpServerClientFactory({
		restrictConfiguredHeadersToOrigin: true,
	});
	const manager = new InMemoryMcpManager({
		clientFactory: (registration) =>
			registration.metadata?.source === "agent-plugin"
				? agentPluginClientFactory(registration)
				: settingsClientFactory(registration),
	});

	let registrations: Awaited<
		ReturnType<typeof registerMcpServersFromSettingsFile>
	> = [];
	if (hasSettings) {
		try {
			registrations = await registerMcpServersFromSettingsFile(manager, {
				filePath: settingsPath,
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			options.logger?.log(
				`[mcp] Failed to load MCP settings, skipping settings-backed MCP tools: ${message}`,
			);
		}
	}

	const registeredNames = new Set(registrations.map((entry) => entry.name));
	for (const agentPluginServer of options.agentPluginServers ?? []) {
		const registration = agentPluginServer.registration;
		if (registeredNames.has(registration.name)) {
			options.logger?.log(
				`[agent-plugins] MCP server '${registration.name}' conflicts with an existing server and was skipped.`,
				{ severity: "error" },
			);
			continue;
		}
		try {
			await manager.registerServer(registration);
			registrations.push(registration);
			registeredNames.add(registration.name);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			options.logger?.log(
				`[agent-plugins] Failed to register MCP server '${registration.name}', skipping: ${message}`,
				{ severity: "error" },
			);
		}
	}

	if (registrations.length === 0) {
		await manager.dispose().catch(() => {});
		return { tools: [] };
	}

	const sessionOff = new Set(options.disabledServers ?? []);
	const enabled = registrations.filter(
		(r) => r.disabled !== true && !sessionOff.has(r.name),
	);
	// On call: the tools stay out of the request, reached through mcp_call.
	const onCall = enabled.filter(isOnCallMcpServer);
	const listed = enabled.filter((r) => !isOnCallMcpServer(r));
	const results = await Promise.allSettled(
		listed.map((r) =>
			createMcpTools({
				serverName: r.name,
				provider: manager,
				// Keep the tool wrapper timeout in agreement with the MCP
				// request timeout: both derive from the server's registration.
				timeoutMs: resolveMcpTimeoutSeconds(r.timeoutSeconds) * 1000,
			}),
		),
	);
	const tools: AgentTool[] = [];
	for (const [i, result] of results.entries()) {
		if (result.status === "fulfilled") {
			tools.push(...result.value);
		} else {
			const message =
				result.reason instanceof Error
					? result.reason.message
					: String(result.reason);
			options.logger?.log(
				`[mcp] Failed to load tools from MCP server "${listed[i].name}", skipping: ${message}`,
			);
		}
	}
	if (onCall.length > 0) {
		tools.push(
			createMcpCallTool({
				provider: manager,
				servers: onCall.map((r) => ({
					name: r.name,
					timeoutMs: resolveMcpTimeoutSeconds(r.timeoutSeconds) * 1000,
				})),
			}),
		);
	}

	return {
		tools,
		shutdown: async () => {
			await manager.dispose();
		},
	};
}

/** A configured agent's workspace key: one per call. */
function configuredAgentSandboxKey(toolCallId: string): string {
	return `configured:${toolCallId}`;
}

/** A teammate's workspace key: one per teammate, for its lifetime. */
function teammateSandboxKey(agentId: string): string {
	return `teammate:${agentId}`;
}

/** The team runtime's end of a teammate's workspace lifecycle. */
function teammateWorkspaceHooks(
	sandboxes: () => DelegatedSandboxes,
): TeammateWorkspaceHooks {
	return {
		handBack: (agentId) =>
			sandboxes().handBack(teammateSandboxKey(agentId), agentId),
		release: async (agentId) => {
			await sandboxes().close(teammateSandboxKey(agentId), agentId);
		},
	};
}

function shutdownTeamRuntime(
	teamRuntime: AgentTeamsRuntime | undefined,
	reason: string,
): void {
	if (!teamRuntime) {
		return;
	}
	// Every queued and running run first, and the retry timer with them: a
	// queued run left behind was dispatched by the aborted run's end, after
	// the session had ended.
	try {
		teamRuntime.cancelOutstandingWork(
			`${RUNTIME_SHUTDOWN_REASON_PREFIX}${reason}`,
		);
	} catch {
		// Best-effort; each teammate's shutdown below cancels its own too.
	}
	for (const teammateId of teamRuntime.getTeammateIds()) {
		try {
			teamRuntime.shutdownTeammate(
				teammateId,
				`${RUNTIME_SHUTDOWN_REASON_PREFIX}${reason}`,
			);
		} catch {
			// Best-effort shutdown for all teammates.
		}
	}
}

/**
 * Marks a teammate shutdown the runtime did on its way down, whatever the
 * host called the reason: the teammate is kept, to come back with the
 * session. Hosts pass reasons no list here names.
 */
const RUNTIME_SHUTDOWN_REASON_PREFIX = "runtime_shutdown:";

/**
 * Whether a teammate's shutdown was the session going down (kept for
 * restore) rather than the lead removing it. No reason is the lead's: the
 * tool's `reason` is optional, and a model leaves it out.
 */
function isRuntimeLifecycleShutdownReason(reason: string | undefined): boolean {
	if (reason === undefined) {
		return false;
	}
	if (reason.startsWith(RUNTIME_SHUTDOWN_REASON_PREFIX)) {
		return true;
	}
	switch (reason) {
		case "session_stop":
		case "session_complete":
		case "session_error":
		case "session_manager_dispose":
		case "cli_run_shutdown":
		case "cli_interactive_shutdown":
		case "cli_interactive_startup_cancelled":
		case "provider_change":
		case "acp_shutdown":
		case "hub_server_stop":
		case "vscode_webview_dispose":
			return true;
		default:
			return false;
	}
}

/**
 * The nodes this session places agents on, priority 0 included when
 * "Use PolyKV agents as Priority 0" is on. Every reader of the node list
 * goes through here, so the delegation gate and the swarm offer see the
 * nodes agents are actually placed on.
 */
export function resolveSessionAgentNodes(
	config: CoreSessionConfig,
): NonNullable<CoreSessionConfig["agentNodes"]> {
	return sessionAgentNodes({
		providerId: config.providerId,
		modelId: config.modelId,
		agentNodes: (config.agentNodes ?? []).map((node) => ({
			...node,
			connection: node.connection as Partial<DelegatedAgentConnectionConfig>,
		})),
		polykvAgentsPriorityZero: config.polykvAgentsPriorityZero,
		overflowCapacity: config.maxConcurrentAgents,
		lead: {
			apiKey: config.apiKey,
			baseUrl: config.baseUrl,
			headers: config.headers,
			providerConfig: config.providerConfig,
			knownModels: config.knownModels,
			thinking: config.thinking,
			reasoningEffort: config.reasoningEffort,
			thinkingBudgetTokens: config.thinkingBudgetTokens,
			maxTokensPerTurn: config.maxTokensPerTurn,
			maxToolResultChars: config.maxToolResultChars,
			staleReadRewrites: config.staleReadRewrites,
			toolResultFormat: config.toolResultFormat,
			temperature: config.temperature,
		},
	}) as NonNullable<CoreSessionConfig["agentNodes"]>;
}

/**
 * What to tell a model that calls a delegation tool this session withholds.
 *
 * The rejection it got before named every tool on offer and no cause, so it
 * read as a transient failure and the same call came back. This says why, what
 * to do instead, and that asking again will not change the answer.
 */
export function describeWithheldDelegationTools(input: {
	offered: readonly string[];
	subagentsEnabled: boolean;
	serialised: boolean;
	multipleNodes: boolean;
}): Record<string, string> {
	const offered = new Set(input.offered);
	const withheld = ["spawn_agent", "spawn_swarm"].filter(
		(name) => !offered.has(name),
	);
	if (withheld.length === 0) {
		return {};
	}
	let why: string;
	if (!input.subagentsEnabled) {
		why = "sub-agents are switched off in this session's settings.";
	} else if (input.serialised) {
		why = `${
			input.multipleNodes
				? "every configured node serves 1 request at a time"
				: "this endpoint serves 1 request at a time"
		}, so a spawned agent would run after you rather than beside you.`;
	} else {
		return {};
	}
	const configured = input.offered.filter((name) =>
		name.startsWith("subagent_"),
	);
	const instead =
		configured.length > 0
			? `Do the work yourself, or hand one job at a time to a configured agent: ${configured.join(", ")}.`
			: "Do the work yourself.";
	const remedy = input.subagentsEnabled
		? `Only the user can change this, by raising the profile's parallel sessions${input.multipleNodes ? " or a node's capacity" : ""}.`
		: "Only the user can change this, in the settings.";
	const reasons: Record<string, string> = {};
	for (const name of withheld) {
		reasons[name] =
			`${why} ${instead} Do not call ${name} again in this session; it will be refused the same way. ${remedy}`;
	}
	return reasons;
}

function normalizeConfig(
	config: CoreSessionConfig,
): Required<
	Pick<
		CoreSessionConfig,
		| "mode"
		| "enableTools"
		| "enableSpawnAgent"
		| "enableAgentTeams"
		| "disableMcpSettingsTools"
		| "disabledMcpServers"
		| "yolo"
		| "missionLogIntervalSteps"
		| "missionLogIntervalMs"
		| "sessionId"
	>
> {
	const preset = ToolPresets[resolveToolPresetName({ mode: config.mode })];
	return {
		sessionId: config.sessionId || "",
		mode:
			config.mode === "plan" ? "plan" : config.mode === "yolo" ? "yolo" : "act",
		enableTools: config.enableTools !== false,
		enableSpawnAgent:
			config.enableSpawnAgent ?? preset.enableSpawnAgent ?? true,
		// The team tools exist to run agents beside one another. With one
		// request at a time and nowhere else to put an agent there is no
		// beside, so they are withheld rather than offered and silently
		// serialised -- see {@link delegationCanRunInParallel}, which asks the
		// endpoint AND the nodes, because a second node is a second place to
		// run and answers the question on its own. The host's flag does not
		// turn them back on: this is what the servers do, not what anyone
		// prefers.
		//
		// And only when the host asks for them. Unset fell back to the mode
		// preset, which says true for act and plan: every SDK, hub and
		// connector session that said nothing carried eighteen team tools
		// (~2.9k tokens) in every request, where VS Code and the CLI are off
		// until their Teammates setting is on.
		enableAgentTeams:
			delegationCanRunInParallel({
				maxConcurrentAgents: config.maxConcurrentAgents,
				nodes: resolveSessionAgentNodes(config),
			}) && config.enableAgentTeams === true,
		disableMcpSettingsTools: config.disableMcpSettingsTools === true,
		disabledMcpServers: config.disabledMcpServers ?? [],
		yolo: config.yolo === true,
		missionLogIntervalSteps:
			typeof config.missionLogIntervalSteps === "number" &&
			Number.isFinite(config.missionLogIntervalSteps)
				? config.missionLogIntervalSteps
				: 3,
		missionLogIntervalMs:
			typeof config.missionLogIntervalMs === "number" &&
			Number.isFinite(config.missionLogIntervalMs)
				? config.missionLogIntervalMs
				: 120000,
	};
}

export class DefaultRuntimeBuilder implements RuntimeBuilder {
	private readonly teamRuntimeEntries = new Map<
		string,
		{
			runtime?: AgentTeamsRuntime;
			delegatedAgentConfigProvider: ReturnType<
				typeof createDelegatedAgentConfigProvider
			>;
		}
	>();

	async build(input: RuntimeBuilderInput): Promise<RuntimeEnvironment> {
		const {
			config,
			hooks,
			extensions,
			logger,
			telemetry,
			createSpawnTool,
			createSwarmTool,
			onTeamRestored,
			userInstructionService: sharedUserInstructionService,
			configExtensions,
			toolExecutors,
		} = input;
		const onTeamEvent = input.onTeamEvent ?? (() => {});
		const normalized = normalizeConfig(config);
		const modelTools: ModelTool[] = [];
		if (
			normalized.enableTools &&
			normalized.mode !== "yolo" &&
			isModelToolEnabledGlobally("web_search") &&
			supportsModelTool(
				{ providerId: config.providerId, modelId: config.modelId },
				"web_search",
			)
		) {
			modelTools.push({ name: "web_search" });
		}
		if (
			normalized.enableTools &&
			supportsModelTool(
				{ providerId: config.providerId, modelId: config.modelId },
				"image_generation",
			)
		) {
			modelTools.push({ name: "image_generation", outputFormat: "png" });
		}
		const workspaceConfigRoot = config.workspaceRoot ?? config.cwd;
		// `extract_document` is in every mode's preset but offered only where the
		// session turns it on. Withheld here, at the one policy set the lead's
		// tools, configured agents and teammates are all filtered by, so no
		// delegated path can acquire it on its own.
		const effectiveToolPolicies = withProfileToolSelection(
			input.toolPolicies ?? config.toolPolicies,
			config.enableExtractDocument === true
				? config.providerConfig?.tools?.disabled
				: [
						...(config.providerConfig?.tools?.disabled ?? []),
						DefaultToolNames.EXTRACT_DOCUMENT,
					],
		);
		const fileReadMaxChars = resolveFileReadMaxChars(
			config.providerConfig?.tools,
		);
		const globallyDisabledToolNames = resolveDisabledToolNames();
		const tools: AgentTool[] = [];
		const effectiveTeamName = config.teamName?.trim() || createTeamName();
		const teamStoreKey = config.sessionId?.trim() || effectiveTeamName;
		const configuredAgents = normalized.enableSpawnAgent
			? loadConfiguredAgentConfigs({
					workspaceRoot: workspaceConfigRoot,
				})
			: { configs: [], errors: [], searchPaths: [] };
		const configuredAgentsNeedSkills = configuredAgents.configs.some(
			(agent) => agent.skills !== undefined,
		);
		const rulesEnabled = hasConfigExtension(configExtensions, "rules");
		const rootSkillsEnabled = hasConfigExtension(configExtensions, "skills");
		const needsSkillsConfigService =
			rootSkillsEnabled || configuredAgentsNeedSkills;
		const workflowsEnabled = hasConfigExtension(configExtensions, "workflows");
		const pluginsEnabled = hasConfigExtension(configExtensions, "plugins");
		const userInstructionsEnabled =
			rulesEnabled || rootSkillsEnabled || workflowsEnabled;
		let teamToolsRegistered = false;
		const ownedUserInstructionServices: UserInstructionConfigService[] = [];
		let userInstructionService = sharedUserInstructionService;
		let mcpShutdown: (() => Promise<void>) | undefined;

		for (const error of configuredAgents.errors) {
			(logger ?? config.logger)?.log?.(
				`[agents] Failed to load agent config at ${error.path}: ${error.error.message}`,
			);
		}

		// Said whichever way it went, and said only when subagents are on. Zero
		// agent files is not an error -- nothing is wrong, there is just nothing
		// to offer -- so without this the feature is silent in exactly the case
		// where a user is wondering why nothing happens.
		if (normalized.enableSpawnAgent) {
			(logger ?? config.logger)?.log?.(
				configuredAgents.configs.length > 0
					? `[agents] ${configuredAgents.configs.length} configured agent(s): ${configuredAgents.configs
							.map((agent) => agent.name)
							.join(", ")}`
					: `[agents] No configured agents found. Looked in: ${configuredAgents.searchPaths.join(", ") || "(no search path)"}`,
			);

			// A profile is usually deleted long after the agent naming it was
			// written, and nothing rewrites the agent file. Left to itself that
			// surfaces as a failed delegation halfway through a task, which
			// reads as the subagent being broken rather than as configuration
			// that went stale. Said here instead, before anything calls it.
			const danglingProfiles = configuredAgents.configs.filter(
				(agent) =>
					agent.profile !== undefined &&
					config.resolveProfileConnection?.(agent.profile) === undefined,
			);
			for (const agent of danglingProfiles) {
				const available = config.listProfileNames?.() ?? [];
				(logger ?? config.logger)?.log?.(
					`[agents] "${agent.name}" names the API configuration profile "${agent.profile}", which no longer exists, and will fail when called. ` +
						(available.length > 0
							? `Available profiles: ${available.join(", ")}.`
							: "This host has no saved profiles."),
					{ severity: "warn" },
				);
			}
		}

		if (
			!userInstructionService &&
			(userInstructionsEnabled || configuredAgentsNeedSkills)
		) {
			userInstructionService = createUserInstructionConfigService({
				skills: needsSkillsConfigService
					? {
							workspacePath: workspaceConfigRoot,
							includePluginSkills: pluginsEnabled,
							pluginSkillDirectories: pluginsEnabled
								? input.pluginSkillDirectories
								: undefined,
							pluginPaths: config.pluginPaths,
							cwd: config.cwd,
							agentPluginSkills: pluginsEnabled
								? input.agentPluginSkills
								: undefined,
						}
					: { workspacePath: workspaceConfigRoot },
				rules: { workspacePath: config.cwd },
				workflows: { workspacePath: config.cwd },
			});
			ownedUserInstructionServices.push(userInstructionService);
		} else if (
			userInstructionService &&
			pluginsEnabled &&
			input.agentPluginSkills?.length &&
			(userInstructionsEnabled || configuredAgentsNeedSkills)
		) {
			const agentPluginInstructionService = createUserInstructionConfigService({
				skills: {
					directories: [],
					agentPluginSkills: input.agentPluginSkills,
				},
				rules: { directories: [] },
				workflows: { directories: [] },
			});
			ownedUserInstructionServices.push(agentPluginInstructionService);
			userInstructionService = combineUserInstructionConfigServices([
				userInstructionService,
				agentPluginInstructionService,
			]);
		}

		if (userInstructionService) {
			await userInstructionService.start().catch(() => {});
		}

		const registerSkillsTool =
			normalized.enableTools &&
			rootSkillsEnabled &&
			Boolean(userInstructionService) &&
			userInstructionService?.hasConfiguredSkills(config.skills) === true &&
			isSkillsToolEnabledForSession({
				cwd: config.cwd,
				providerId: config.providerId,
				mode: normalized.mode,
				modelId: config.modelId,
				toolRoutingRules: config.toolRoutingRules,
				toolPolicies: effectiveToolPolicies,
				toolExecutors,
			});

		const userInstructionPlugin =
			userInstructionService && userInstructionsEnabled
				? userInstructionService.createExtension({
						includeRules: rulesEnabled,
						includeSkills: rootSkillsEnabled,
						includeWorkflows: workflowsEnabled,
						registerSkillsTool,
						allowedSkillNames: config.skills,
					})
				: undefined;
		// Plan mode keeps run_commands for read-only investigation; this
		// beforeTool hook is the hard backstop that rejects file-editing
		// commands before approval/execution. Registered as an extension so it
		// rides the shared hook merge for the lead agent, host-provided
		// run_commands replacements (e.g. the VS Code terminal tool), and
		// delegated sub-agents alike. Mode switches rebuild the runtime, so
		// the guard appears/disappears with the mode.
		const planModeCommandGuard =
			normalized.mode === "plan" && normalized.enableTools
				? createPlanModeCommandGuardExtension({
						telemetry: telemetry ?? config.telemetry,
					})
				: undefined;
		const injectedExtensions = [
			userInstructionPlugin,
			planModeCommandGuard,
		].filter((extension) => extension !== undefined);
		const runtimeExtensions =
			injectedExtensions.length > 0
				? [...(extensions ?? config.extensions ?? []), ...injectedExtensions]
				: (extensions ?? config.extensions);

		if (normalized.enableTools) {
			tools.push(
				...createBuiltinToolsList(
					config.cwd,
					config.providerId,
					normalized.mode,
					config.modelId,
					config.toolRoutingRules,
					effectiveToolPolicies,
					undefined,
					toolExecutors,
					telemetry ?? config.telemetry,
					config.qaCredentials,
					input.runCommandExecutionController,
					input.readReceipts,
					fileReadMaxChars,
					undefined,
					documentReaderExecutorOptions(config),
					createLeadConfinement({
						enabled: config.leadSandboxConfine === true,
						workspaceRoot: config.workspaceRoot ?? config.cwd,
						extraRoots: config.leadSandboxExtraRoots,
						binaries: resolveSandboxBinaries(config.sandboxBinariesDir),
						tempRoot: join(tmpdir(), "cerebriline-sandbox-tmp"),
					}),
					config.leadSandboxConfine === true
						? [
								config.workspaceRoot ?? config.cwd,
								...(config.leadSandboxExtraRoots ?? []),
								join(tmpdir(), "cerebriline-sandbox-tmp"),
							]
						: undefined,
				),
			);
			const agentPluginMcpServers = pluginsEnabled
				? input.agentPluginMcpServers
				: undefined;
			if (
				!normalized.disableMcpSettingsTools ||
				agentPluginMcpServers?.length
			) {
				const mcpRuntime = await loadConfiguredMcpTools({
					logger: config.logger,
					includeSettings: !normalized.disableMcpSettingsTools,
					agentPluginServers: agentPluginMcpServers,
					disabledServers: normalized.disabledMcpServers,
				});
				tools.push(...mcpRuntime.tools);
				mcpShutdown = mcpRuntime.shutdown;
			}
		}

		let teamRuntime: AgentTeamsRuntime | undefined;
		const teamStore = normalized.enableAgentTeams
			? createLocalTeamStore()
			: undefined;
		const restoredTeam = teamStore?.loadRuntime(teamStoreKey);
		const restoredTeamState = restoredTeam?.state;
		const restoredTeammateSpecs = restoredTeam?.teammates ?? [];
		const teammateSpecs = new Map(
			restoredTeammateSpecs.map((spec) => [spec.agentId, spec] as const),
		);
		const teamPersistence = teamStore
			? new TeamPersistenceWriter({
					teamKey: teamStoreKey,
					store: teamStore,
					source: () => teamRuntime,
					teammates: () => Array.from(teammateSpecs.values()),
					onError: (error) =>
						(logger ?? config.logger)?.log?.(
							`[team] failed to persist team state: ${
								error instanceof Error ? error.message : String(error)
							}`,
						),
				})
			: undefined;
		const registryKey = config.sessionId || effectiveTeamName;
		let leadAgentInstance:
			| {
					addTools: (tools: AgentTool[]) => void;
			  }
			| undefined;
		let pendingLeadTeamTools: AgentTool[] = [];
		let restoredStateHydratedIntoRuntime = false;
		// A connection of their own, when the host gave them one. Only the fields
		// it actually names are taken: an override that says which model to call
		// and nothing else still inherits the session's sampler and thinking
		// budget, which is the sensible reading of a tab where those were left
		// alone. Those same fields are then pinned, so the connection updates the
		// host pushes for the session's model do not move the agents back onto it.
		const agentsConnection = config.delegatedAgentConnection;
		// One registry for the session, so every spawn path shares the bound and
		// agents on one endpoint queue together wherever they were spawned from.
		// The host's per-endpoint bounds ride along, so an agent whose profile
		// points at another server is held to that server's count and not to the
		// lead's.
		// The engine's own answer, for the one endpoint that has one.
		//
		// A saturated pool refuses with 429 + Retry-After, and the retry
		// middleware waits that out -- but the better move is not to send a
		// request that will be refused. `/capacity` says directly how many more
		// the pool will take, which is the contract the reference fan-out node
		// bounds its rounds by. The read is bounded inside `readPolykvCapacity`
		// because on c7 it FOLDS the engine's admission learner; see the note
		// there before adding another caller.
		// `agentsConnection` rather than `agentsOverrides`, which is derived
		// from it below: the two carry the same provider and base URL, and this
		// has to be built before the registry it is handed to.
		const polykvEndpointKey = agentEndpointKey({
			providerId: agentsConnection?.providerId ?? config.providerId,
			baseUrl: agentsConnection?.baseUrl ?? config.baseUrl,
		});
		const polykvProviderConfig = config.providerConfig;
		const polykvAdmission =
			// opencoti, or an xOllama model whose engine the client drives:
			// `readPolykvCapacity` resolves the engine and answers nothing
			// where there is none, which admits as before.
			polykvProviderConfig && isPolykvWorkerProvider(polykvProviderConfig)
				? createAgentAdmissionController({
						capacity: async () =>
							admissionFromCapacity(
								await readPolykvCapacity({
									sessionId: config.sessionId,
									providerConfig: polykvProviderConfig,
									logger: logger ?? config.logger,
								}),
							),
						...((logger ?? config.logger)
							? { logger: (logger ?? config.logger) as never }
							: {}),
					})
				: undefined;
		const agentSlotGates = createAgentSlotGateRegistry(
			config.maxConcurrentAgents,
			agentSlotLimitsByEndpoint(config.agentSlotLimits),
			polykvAdmission
				? (key) => (key === polykvEndpointKey ? polykvAdmission : undefined)
				: undefined,
			// One agent at a time waits for admission, and only where PolyKV
			// admits: a pools-confirmed engine. Elastic slots without pools,
			// llama.cpp and Ollama take their agents together.
			polykvProviderConfig && isPolykvWorkerProvider(polykvProviderConfig)
				? (key) =>
						key === polykvEndpointKey
							? () => polykvPoolsConfirmed(polykvProviderConfig)
							: undefined
				: undefined,
		);
		// Spread, not a field list: the list here copied seven fields and
		// dropped the tab's thinking, temperature and output cap, so the lead's
		// won (2026-09-23). The host includes a key only when the tab means it,
		// and a present key -- even one set to undefined -- is what pins it
		// against the session's pushes below.
		const agentsOverrides: Partial<DelegatedAgentConnectionConfig> =
			agentsConnection ? { ...agentsConnection } : {};
		// The nodes, when the profile names any. Built after the registry so a
		// node can take its endpoint's own gate from it, and handed to the
		// delegated config provider below, which is the one thing every spawn
		// path already reads.
		// Spread, not a field list. This was four named fields, and when the
		// host started sending `label` the mapping silently dropped it -- the
		// chat went on printing storage keys (`on primary`) while every test
		// passed, because they hand the placement a label directly and none of
		// them comes through here. A list of fields to copy is a list that goes
		// stale on the next field; the only part that needs naming is the cast,
		// which is the one thing the two shapes genuinely disagree about.
		const agentNodes = resolveSessionAgentNodes(config).map((node) => ({
			...node,
			connection: node.connection as Partial<DelegatedAgentConnectionConfig>,
		}));
		const delegatedAgentConfigProvider = createDelegatedAgentConfigProvider(
			{
				providerId: config.providerId,
				modelId: config.modelId,
				distinctId: input.distinctId,
				sessionId: config.sessionId,
				cwd: config.cwd,
				apiKey: config.apiKey ?? "",
				baseUrl: config.baseUrl,
				headers: config.headers,
				providerConfig: config.providerConfig,
				knownModels: config.knownModels,
				thinking: config.thinking,
				reasoningEffort: config.reasoningEffort,
				thinkingBudgetTokens: config.thinkingBudgetTokens,
				maxTokensPerTurn: config.maxTokensPerTurn,
				maxToolResultChars: config.maxToolResultChars,
				staleReadRewrites: config.staleReadRewrites,
				toolResultFormat: config.toolResultFormat,
				temperature: config.temperature,
				maxIterations: config.maxIterations,
				// How each agent's struggle supervisor knows a turn that ran out
				// its thinking budget, as the swarm's workers already did.
				...(config.compaction?.cappedThinkingBudgetMessage
					? {
							thinkingBudgetMessage:
								config.compaction.cappedThinkingBudgetMessage,
						}
					: {}),
				hooks,
				extensions: runtimeExtensions,
				logger: logger ?? config.logger,
				telemetry: input.telemetry ?? config.telemetry,
				workspaceMetadata: config.workspaceMetadata,
				// The context pipeline, which every field list between the host
				// and here had been dropping: without it a delegated agent runs
				// with no compaction and no thinking cap at all.
				createPrepareTurn: input.createDelegatedPrepareTurn,
				condenseDiscardedReasoning: input.condenseDiscardedReasoning,
				onLoopCut: input.onDelegatedLoopCut,
				// One gate for the spawn paths that do all read this provider -- the
				// team runtime, the lead's `spawn_agent`, and a sub-agent spawning
				// its own -- and the registry beside it for the one that does not.
				// The session's endpoint takes its gate from the same registry, so a
				// configured agent left on the session's connection queues with the
				// free-form sub-agents rather than beside them.
				slotGate: agentSlotGates.for(
					agentEndpointKey({
						providerId: agentsOverrides.providerId ?? config.providerId,
						baseUrl: agentsOverrides.baseUrl ?? config.baseUrl,
					}),
				),
				slotGates: agentSlotGates,
				...agentsOverrides,
			},
			Object.keys(agentsOverrides) as (keyof DelegatedAgentConnectionConfig)[],
		);
		// Every spawn path reads the provider above, so this is where the nodes
		// reach them all at once.
		//
		// No per-endpoint gate on top of the node's capacity. Two nodes that
		// resolve to one base URL are two lanes on that server -- two of its
		// slots -- and the endpoint gate is one object per provider+baseUrl,
		// so applying it made every node capacity decorative and ran three
		// agents on one opencoti strictly one at a time. How much that server
		// will take at once is its own answer, and its refusal is the backstop.
		const nodePlacement = createAgentNodePlacement({
			nodes: agentNodes,
			base: delegatedAgentConfigProvider,
		});
		if (nodePlacement) {
			delegatedAgentConfigProvider.setNodePlacement?.(nodePlacement);
			(logger ?? config.logger)?.log(
				`[Agents] ${agentNodes.length} agent node(s): ${agentNodes
					.map(
						(node) =>
							`${node.id} p${node.priority} x${
								Number.isFinite(node.capacity) ? node.capacity : "uncapped"
							} ${
								node.connection.providerId ?? config.providerId
							}/${node.connection.modelId ?? config.modelId}`,
					)
					.join(", ")}`,
			);
		}
		if (agentsConnection) {
			(logger ?? config.logger)?.log(
				`[Agents] Delegated agents run on provider=${agentsConnection.providerId} model=${agentsConnection.modelId}, not the session's`,
			);
		}
		// Tools that are simply absent are their own kind of confusion, so the
		// one place that knows why says so -- in the log here, and to the model
		// when it calls one anyway (`unavailableToolReasons` below).
		const delegationSerialised = !delegationCanRunInParallel({
			maxConcurrentAgents: config.maxConcurrentAgents,
			nodes: resolveSessionAgentNodes(config),
		});
		if (
			!delegationCanRunInParallel({
				maxConcurrentAgents: config.maxConcurrentAgents,
				nodes: resolveSessionAgentNodes(config),
			}) &&
			(config.enableSpawnAgent !== false || config.enableAgentTeams !== false)
		) {
			(logger ?? config.logger)?.log(
				`[Agents] spawn_agent and the team tools are withheld: ${
					(config.agentNodes?.length ?? 0) > 1
						? "every configured node serves 1 request at a time"
						: "this endpoint serves 1 request at a time"
				}, so a delegated agent would run after the agent that spawned it rather than beside it. Raise the profile's parallel sessions${
					(config.agentNodes?.length ?? 0) > 1 ? " or a node's capacity" : ""
				} to offer them.`,
			);
		}
		// Kept by name as well as registered, so a `spawn_agent` batch entry can
		// run as one of them (`agents[].type`).
		let configuredAgentTools: AgentTool[] = [];
		let buildConfiguredAgentTools:
			| ((agents: readonly ConfiguredAgentConfig[]) => AgentTool[])
			| undefined;
		// Which agent each open configured-agent workspace belongs to, for the
		// attribution of its revisions.
		const configuredAgentNames = new Map<string, string>();
		if (normalized.enableSpawnAgent) {
			// Offered to the lead only, and gated with the subagents it creates:
			// writing an agent file is pointless in a session that cannot run one,
			// and a subagent that could write agents is a recursion nobody asked
			// for.
			tools.push(
				...filterAvailableTools(
					[createCreateAgentTool({ workspaceRoot: workspaceConfigRoot })],
					effectiveToolPolicies,
				),
			);
			// Kept, so the person's `/agent` and `/delegate` can run an agent
			// written after the session started (SessionRuntime.readConfiguredAgents).
			buildConfiguredAgentTools = (agents) =>
				filterAvailableTools(
					createConfiguredAgentTools({
						configProvider: delegatedAgentConfigProvider,
						agents: [...agents],
						...(config.sessionId ? { sessionId: config.sessionId } : {}),
						// So a node that could not run an agent leaves a
						// line: the agent is re-queued and succeeds, so the
						// run looks clean and the bad node is otherwise
						// invisible.
						logger: logger ?? config.logger,
						// An agent naming a second provider needs that provider's
						// own credentials and base URL, and only the host knows
						// where its provider store is.
						resolveProviderConnection: config.resolveProviderConnection,
						resolveProfileConnection: config.resolveProfileConnection,
						listProfileNames: config.listProfileNames,
						createSubAgentTools: async (agent, _agentInput, context) => {
							if (!normalized.enableTools) {
								return [];
							}
							// One workspace per call, keyed on the call: without a
							// call id there is nothing to hand it back by, so no
							// workspace -- and then no shell.
							const sandboxes = input.delegatedSandboxes?.();
							const key = context.toolCallId
								? configuredAgentSandboxKey(context.toolCallId)
								: undefined;
							const workspace =
								sandboxes && key ? await sandboxes.open(key) : undefined;
							if (key && workspace) {
								configuredAgentNames.set(key, agent.name);
							}
							return filterToolsForConfiguredAgent(
								delegatedAgentTools(
									createBuiltinToolsList(
										config.cwd,
										agent.providerId ?? config.providerId,
										normalized.mode,
										agent.modelId ?? config.modelId,
										config.toolRoutingRules,
										effectiveToolPolicies,
										agent.skills !== undefined &&
											userInstructionService?.createSkillsExecutor
											? userInstructionService.createSkillsExecutor(
													agent.skills,
												)
											: undefined,
										toolExecutors,
										telemetry ?? config.telemetry,
										config.qaCredentials,
										input.runCommandExecutionController,
										input.readReceipts,
										fileReadMaxChars,
										{ workspace },
										documentReaderExecutorOptions(config),
									),
									config.extraTools,
								),
								agent,
							);
						},
						hookErrorMode: config.hookErrorMode,
						toolPolicies: effectiveToolPolicies,
						requestToolApproval: input.requestToolApproval,
						// Its check runs under its own launcher, in its overlay;
						// with none it is reported as not run.
						commandSandboxFor: (toolCallId) =>
							toolCallId
								? commandSandboxOf(
										input.delegatedSandboxes?.(),
										configuredAgentSandboxKey(toolCallId),
									)
								: undefined,
						onSubAgentEvent: input.onSubAgentEvent,
						onSubAgentStart: input.onSubAgentStart,
						onSubAgentProgress: input.onSubAgentProgress,
						// The agent's changes go back to the lead as revisions and its
						// overlay is disposed before anyone reads the result, so the
						// note naming them is in the answer the lead is handed.
						onSubAgentEnd: async (context) => {
							const key = context.toolCallId
								? configuredAgentSandboxKey(context.toolCallId)
								: undefined;
							const sandboxes = input.delegatedSandboxes?.();
							if (key && sandboxes?.has(key)) {
								const name = configuredAgentNames.get(key) ?? "agent";
								configuredAgentNames.delete(key);
								const handed = await sandboxes.close(key, name);
								if (context.result && typeof context.result.text === "string") {
									context.result.text += handbackNote(
										context.result.text,
										context.result.finishReason,
										name,
										handed,
									);
								}
							}
							await input.onSubAgentEnd?.(context);
						},
						// However the call ended -- including before the agent
						// started, which `onSubAgentEnd` never sees.
						onSubAgentSettled: async (context) => {
							if (!context.toolCallId) {
								return;
							}
							const key = configuredAgentSandboxKey(context.toolCallId);
							configuredAgentNames.delete(key);
							await input.delegatedSandboxes?.().close(key, context.name);
						},
					}),
					effectiveToolPolicies,
				);
			if (configuredAgents.configs.length > 0) {
				configuredAgentTools = buildConfiguredAgentTools(
					configuredAgents.configs,
				);
				tools.push(...configuredAgentTools);
			}
		}
		if (!this.teamRuntimeEntries.has(registryKey)) {
			this.teamRuntimeEntries.set(registryKey, {
				delegatedAgentConfigProvider,
			});
		}

		const ensureTeamRuntime = (): AgentTeamsRuntime | undefined => {
			if (!normalized.enableAgentTeams) {
				return undefined;
			}

			const registryEntry = this.teamRuntimeEntries.get(registryKey) ?? {
				delegatedAgentConfigProvider,
			};
			this.teamRuntimeEntries.set(registryKey, registryEntry);
			teamRuntime = registryEntry.runtime;

			if (!teamRuntime) {
				teamRuntime = new AgentTeamsRuntime({
					teamName: effectiveTeamName,
					leadAgentId: config.sessionId || "lead",
					// A teammate's task is registered under the lead's session, for
					// the lead's controls and its row's stop.
					sessionId: config.sessionId,
					// The team runtime has always had a bound of its own; until now it
					// was a hardcoded 2 that no caller ever set, which is the wrong
					// number on a one-slot server and on a ten-slot one alike. `0` is
					// the host saying admission control decides, so the counting bound
					// stands down rather than becoming the thing that refuses a run.
					maxConcurrentRuns:
						config.maxConcurrentAgents === 0
							? Number.POSITIVE_INFINITY
							: config.maxConcurrentAgents,
					missionLogIntervalSteps: normalized.missionLogIntervalSteps,
					missionLogIntervalMs: normalized.missionLogIntervalMs,
					// A live teammate is pushed the session's connection as the
					// provider takes it: the Agents tab's pinned fields stay.
					acceptTeammateConnectionUpdates: (overrides) =>
						delegatedAgentConfigProvider.acceptedConnectionUpdates?.(
							overrides,
						) ?? overrides,
					...(input.delegatedSandboxes
						? {
								teammateWorkspaces: teammateWorkspaceHooks(
									input.delegatedSandboxes,
								),
							}
						: {}),
					onStateDirty: () => teamPersistence?.markStateDirty(),
					onTeamEvent: (event: TeamEvent) => {
						onTeamEvent(event);
						if (teamPersistence) {
							if (
								event.type === "teammate_spawned" &&
								event.teammate?.rolePrompt
							) {
								const spec: TeamTeammateSpec = {
									agentId: event.agentId,
									rolePrompt: event.teammate.rolePrompt,
									modelId: event.teammate.modelId,
									maxIterations: event.teammate.maxIterations,
									...(event.teammate.temperature !== undefined
										? { temperature: event.teammate.temperature }
										: {}),
									...(event.teammate.seed !== undefined
										? { seed: event.teammate.seed }
										: {}),
									...(event.teammate.seedRandom ? { seedRandom: true } : {}),
									...(event.teammate.temperatureBase !== undefined
										? { temperatureBase: event.teammate.temperatureBase }
										: {}),
									...(event.teammate.temperatureRange !== undefined
										? { temperatureRange: event.teammate.temperatureRange }
										: {}),
								};
								teammateSpecs.set(spec.agentId, spec);
								teamPersistence.markTeammatesDirty();
							}
							if (
								event.type === "teammate_shutdown" &&
								!isRuntimeLifecycleShutdownReason(event.reason)
							) {
								teammateSpecs.delete(event.agentId);
								teamPersistence.markTeammatesDirty();
							}
							if (event.type === "team_cleaned") {
								teammateSpecs.clear();
								teamPersistence.markTeammatesDirty();
							}
							// Telemetry is dropped; durable changes are batched.
							teamPersistence.onEvent(event);
						}
					},
				});
				if (restoredTeamState) {
					teamRuntime.hydrateState(restoredTeamState);
					restoredStateHydratedIntoRuntime = true;
				}
				registryEntry.runtime = teamRuntime;
			}

			if (!teamToolsRegistered) {
				if (!teamRuntime) {
					return undefined;
				}
				teamToolsRegistered = true;

				const teamBootstrap = bootstrapAgentTeams({
					runtime: teamRuntime,
					leadAgentId: config.sessionId || "lead",
					restoredFromPersistence: Boolean(restoredTeamState),
					restoredTeammates: restoredTeammateSpecs,
					includeLeadSpawnTool: true,
					includeLeadManagementTools: true,
					onLeadToolsUnlocked: (teamTools) => {
						pendingLeadTeamTools = teamTools;
						leadAgentInstance?.addTools(teamTools);
					},
					createBaseTools: normalized.enableTools
						? (agentId) =>
								createBuiltinToolsList(
									config.cwd,
									config.providerId,
									normalized.mode,
									config.modelId,
									config.toolRoutingRules,
									effectiveToolPolicies,
									undefined,
									toolExecutors,
									telemetry ?? config.telemetry,
									config.qaCredentials,
									input.runCommandExecutionController,
									input.readReceipts,
									fileReadMaxChars,
									// Its own workspace for its lifetime: opened here, when it
									// is spawned, and handed back and released by the team
									// runtime (`teammateWorkspaces` below).
									{
										workspace: input
											.delegatedSandboxes?.()
											.openSync(teammateSandboxKey(agentId)),
									},
									documentReaderExecutorOptions(config),
								)
						: undefined,
					teammateConfigProvider: delegatedAgentConfigProvider,
				});

				if (restoredStateHydratedIntoRuntime) {
					teamRuntime.recoverActiveRuns("runtime_recovered");
				}

				if (teamBootstrap.restoredFromPersistence) {
					onTeamRestored?.();
				}
				tools.push(...teamBootstrap.tools);
			}

			return teamRuntime;
		};

		// `spawn_agent` goes the same way as the team tools and for the same
		// reason. The configured agents above do not: one of those exists
		// because someone wrote a file naming it, with its own model and often
		// its own provider, and a deliberate hand-off is worth serialising. This
		// is the open-ended one the model reaches for on its own.
		if (
			normalized.enableSpawnAgent &&
			createSpawnTool &&
			delegationCanRunInParallel({
				maxConcurrentAgents: config.maxConcurrentAgents,
				nodes: resolveSessionAgentNodes(config),
			})
		) {
			// Swarms are offered when anything the agents can run on has them:
			// the lead's own connection, the Agents tab's, or any agent node --
			// each asked for by its profile's switch AND confirmed by its engine
			// (`pools_enabled` from its own `/props`; a server booted without
			// `--polykv-max-pools` is the default and would fail on the first
			// pool call). A node without them still takes swarm workers, as a
			// fixed-capacity resource; the spawn queue paces the uncapped ones
			// by admission. The switch is read before the probe, so a session
			// that never asked for a swarm spends no round trip on it.
			//
			// Off by default -- one swarm spends several agents' worth of tokens
			// on a single turn, which is a decision worth making once rather than
			// discovering in a bill.
			const swarmCandidates = [
				config.providerConfig,
				config.delegatedAgentConnection?.providerConfig,
				...resolveSessionAgentNodes(config).map(
					(node) => node.connection.providerConfig,
				),
			].filter(
				(candidate): candidate is NonNullable<typeof candidate> =>
					(candidate as { polykv?: { swarm?: boolean } } | undefined)?.polykv
						?.swarm === true,
			);
			let swarmTool: AgentTool | undefined;
			if (createSwarmTool && swarmCandidates.length > 0) {
				const confirmed = await Promise.all(
					swarmCandidates.map((candidate) =>
						polykvPoolsConfirmed(candidate as never).catch(() => false),
					),
				);
				if (confirmed.some(Boolean)) {
					swarmTool = createSwarmTool();
				}
			}
			// The swarm is a mode of `spawn_agent` (`merge`), not a tool of its
			// own: asked for a swarm, the model reaches for `spawn_agent` first
			// either way, and one tool is one schema less in every request.
			const configuredByName = new Map(
				configuredAgentTools.map(
					(tool) => [configuredAgentKey(tool.name), tool] as const,
				),
			);
			// What a swarm needs of a configured agent: not its tool, which runs
			// it on its own, but its role and tool list, for a worker on the
			// swarm's shared snapshot.
			const configuredConfigsByName = new Map(
				configuredAgents.configs.map(
					(agent) => [configuredAgentKey(agent.name), agent] as const,
				),
			);
			const spawnTool = createSpawnTool({
				...(swarmTool ? { swarm: swarmTool } : {}),
				// Its description names the team tools only when they are offered.
				...(normalized.enableAgentTeams ? { teammates: true } : {}),
				...(configuredByName.size > 0
					? {
							configuredAgents: () => configuredByName,
							configuredAgentConfigs: () => configuredConfigsByName,
						}
					: {}),
			});
			tools.push({
				...spawnTool,
				execute: async (spawnInput, context) => {
					ensureTeamRuntime();
					return spawnTool.execute(spawnInput, context);
				},
			});
			// Where the full reports behind the agents' summaries are read.
			tools.push(createReadAgentReportTool());
		}

		if (normalized.enableAgentTeams) {
			ensureTeamRuntime();
			// A long async answer comes back as its opening and a full report
			// (team_await_runs), read here -- with spawn_agent off too.
			if (!tools.some((tool) => tool.name === READ_AGENT_REPORT_TOOL_NAME)) {
				tools.push(createReadAgentReportTool());
			}
		}

		// What the agents are doing, and why: offered wherever the lead can
		// delegate at all -- spawn_agent, a configured agent, or a team. The
		// controls act on rounds and on a teammate's running task; a team
		// alone opens no rounds, so it gets only the ones that reach a task.
		const opensRounds =
			configuredAgentTools.length > 0 ||
			tools.some((tool) => tool.name === "spawn_agent");
		if (config.sessionId && opensRounds) {
			tools.push(...createLeadAgentTools({ sessionId: config.sessionId }));
		} else if (config.sessionId && normalized.enableAgentTeams) {
			tools.push(
				...createLeadAgentTools({ sessionId: config.sessionId }).filter(
					(tool) => TEAMMATE_CONTROL_TOOL_NAMES.has(tool.name),
				),
			);
		}
		if (config.sessionId && (normalized.enableAgentTeams || opensRounds)) {
			tools.push(
				createAgentsStatusTool({
					sessionId: config.sessionId,
					configProvider: () =>
						this.teamRuntimeEntries.get(registryKey)
							?.delegatedAgentConfigProvider ?? delegatedAgentConfigProvider,
					teammates: () => {
						const state = this.teamRuntimeEntries
							.get(registryKey)
							?.runtime?.exportState();
						return state
							? { members: state.members, runs: state.runs }
							: undefined;
					},
				}),
			);
		}

		const finalTools = filterAvailableTools(tools, effectiveToolPolicies);
		const requiresCompletionTool = finalTools.some(
			(tool) =>
				tool.name === "submit_and_exit" &&
				tool.lifecycle?.completesRun === true,
		);
		const teamCompletionGuard = normalized.enableAgentTeams
			? (): string | undefined => {
					const rt = this.teamRuntimeEntries.get(registryKey)?.runtime;
					if (!rt) return undefined;
					const tasks = rt.listTasks();
					const hasInProgress = tasks.some(
						(t) => t.status === "in_progress" || t.status === "pending",
					);
					const runs = rt.listRuns({});
					const hasActiveRuns = runs.some(
						(r) => r.status === "running" || r.status === "queued",
					);
					if (hasInProgress || hasActiveRuns) {
						const pending = tasks
							.filter(
								(t) => t.status === "in_progress" || t.status === "pending",
							)
							.map((t) => `${t.id} (${t.status}): ${t.title}`)
							.join(", ");
						const activeRunSummary = runs
							.filter((r) => r.status === "running" || r.status === "queued")
							.map((r) => `${r.id} (${r.status})`)
							.join(", ");
						const parts = [];
						if (pending) parts.push(`Unfinished tasks: ${pending}`);
						if (activeRunSummary)
							parts.push(`Active runs: ${activeRunSummary}`);
						return `[SYSTEM] You still have team obligations. ${parts.join(". ")}. Use team_run_task to delegate work, or team_task with action=complete to mark tasks done, or team_await_runs to wait for active runs. Do NOT stop until all tasks are completed.`;
					}
					return undefined;
				}
			: undefined;
		// A background round is the lead's to collect before it finishes
		// (lead-agent-control spec, A). Team obligations speak first.
		const roundsGuard =
			config.sessionId && opensRounds
				? roundsCompletionGuard(config.sessionId)
				: undefined;
		const completionGuard =
			teamCompletionGuard && roundsGuard
				? () => teamCompletionGuard() ?? roundsGuard()
				: (teamCompletionGuard ?? roundsGuard);
		// `maxNoToolCallNudges` is always set here: the SDK leaves it off so the
		// bare runtime keeps its "a turn with no tool calls ends the run"
		// contract, but a coding agent is the case the nudge exists for. A model
		// that announces edits and stops leaves the task undone and the user
		// restarting the same cycle by hand.
		// `strongNudges` is forwarded only when it is explicitly off. Passing
		// `true` would be the same behaviour, but leaving the key absent keeps
		// the default path identical to what shipped before the setting
		// existed rather than merely equivalent to it.
		// Process-wide on purpose: the agents this session starts build their
		// own runtimes, and the switch has to hold for them too.
		setToolIntentGuardEnabled(config.toolIntentGuard !== false);
		const completionPolicy = {
			...(requiresCompletionTool ? { requireCompletionTool: true } : {}),
			...(completionGuard ? { completionGuard } : {}),
			maxNoToolCallNudges: DEFAULT_MAX_NO_TOOL_CALL_NUDGES,
			...(config.strongNudges === false ? { strongNudges: false } : {}),
		};

		const unavailableToolReasons = describeWithheldDelegationTools({
			offered: finalTools.map((tool) => tool.name),
			subagentsEnabled: normalized.enableSpawnAgent,
			serialised: delegationSerialised,
			multipleNodes: (config.agentNodes?.length ?? 0) > 1,
		});

		return {
			tools: finalTools,
			modelTools,
			...(Object.keys(unavailableToolReasons).length > 0
				? { unavailableToolReasons }
				: {}),
			// Carried out so a host can delegate to one by name. The tools above
			// are what the model sees; this is what the user wrote.
			configuredAgents: configuredAgents.configs,
			...(buildConfiguredAgentTools
				? {
						readConfiguredAgents: () =>
							loadConfiguredAgentConfigs({ workspaceRoot: workspaceConfigRoot })
								.configs,
						buildConfiguredAgentTools,
					}
				: {}),
			logger: logger ?? config.logger,
			telemetry: telemetry ?? config.telemetry,
			teamRuntime,
			teamRestoredFromPersistence: Boolean(restoredTeamState),
			delegatedAgentConfigProvider:
				this.teamRuntimeEntries.get(registryKey)
					?.delegatedAgentConfigProvider ?? delegatedAgentConfigProvider,
			extensions: runtimeExtensions,
			completionPolicy,
			registerLeadAgent: (agent) => {
				leadAgentInstance = agent;
				if (pendingLeadTeamTools.length > 0) {
					agent.addTools(
						filterDisabledTools(pendingLeadTeamTools, [
							...globallyDisabledToolNames,
						]),
					);
				}
			},
			shutdown: async (reason: string) => {
				shutdownTeamRuntime(teamRuntime, reason);
				// Final synchronous write so nothing batched is lost on exit.
				teamPersistence?.dispose();
				// After the team runtime stops, so the events its shutdown
				// persists are written first.
				teamStore?.close();
				this.teamRuntimeEntries.delete(registryKey);
				await mcpShutdown?.();
				for (const service of ownedUserInstructionServices) {
					service.stop();
				}
			},
		};
	}
}
