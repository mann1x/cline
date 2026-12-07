import { existsSync, readdirSync } from "node:fs";
import { readFile as readFileFromDisk } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type * as LlmsProviders from "@cline/llms";
import { onXollamaSideCall, releasePolykvSwarmsOf } from "@cline/llms";
import {
	type AgentConfig,
	type AgentEvent,
	type AgentResult,
	type AgentTool,
	applyPromptTemplateToTools,
	type BasicLogger,
	type ConsecutiveMistakeLimitContext,
	captureSdkError,
	createSessionId,
	type ITelemetryService,
	isLikelyAuthError,
	type LoopCutRecord,
	normalizeUserInput,
	type ReasoningLoopLimitContext,
} from "@cline/shared";
import { setHomeDirIfUnset } from "@cline/shared/storage";
import {
	attachTaskBoard,
	createPipelineTool,
	PIPELINE_TOOL_NAME,
	type PipelineRun,
	type PipelineRunEnded,
	PipelineSession,
	type TaskGraphSnapshot,
	taskTemplateDirs,
	withPipelineRules,
	withTaskGraphCapture,
} from "@cline/taskboard";
import { isOAuthProvider } from "../../auth/provider-auth-registry";
import {
	createCappedThinkingNoteWriter,
	createCappedThinkingPrepareTurn,
} from "../../extensions/context/capped-thinking";
import {
	createCompactionStateAwarePrepareTurn,
	createContextCompactionPrepareTurn,
	createImportedHistoryCompactionPrepareTurn,
} from "../../extensions/context/compaction";
import type { CompactionRevisions } from "../../extensions/context/compaction-revisions";
import { releasePolykvSession } from "../../extensions/context/polykv-session";
import { buildToolLedger } from "../../extensions/context/tool-ledger";
import { withToolSurfaceRecording } from "../../extensions/context/tool-surface";
import type { ToolExecutors } from "../../extensions/tools";
import {
	DefaultToolNames,
	RunCommandExecutionController,
} from "../../extensions/tools";
import {
	CHECK_FILE_TOOL_NAME,
	createCheckFileTool,
} from "../../extensions/tools/check-file";
import { joinCheckerToShell } from "../../extensions/tools/check-on-failure";
import {
	createEditVerificationCompletionGuard,
	EditVerificationTracker,
	withEditVerificationCapture,
} from "../../extensions/tools/edit-verification";
import { cleanupStaleDetachedCommandLogs } from "../../extensions/tools/executors/bash";
import {
	createListFilesTool,
	createLocalWorkspaceLister,
	LIST_FILES_TOOL_NAME,
} from "../../extensions/tools/list-files";
import {
	createRunningCommandsGuard,
	runningCommandsOf,
} from "../../extensions/tools/running-commands";
import {
	buildTaskProgressState,
	findLatestTaskProgress,
	TASK_PROGRESS_PARAM,
} from "../../extensions/tools/task-progress";
import type { TeamEvent } from "../../extensions/tools/team";
import { clearAgentReports } from "../../extensions/tools/team/agent-reports";
import {
	releaseRounds,
	renderRoundNotice,
	roundsFor,
	type SettledRound,
} from "../../extensions/tools/team/agent-rounds";
import type { DelegatedSandboxProvider } from "../../extensions/tools/team/agent-sandbox-executors";
import {
	agentEndpointKey,
	delegationCanRunInParallel,
} from "../../extensions/tools/team/agent-slot-gate";
import {
	type LeadNudgeOptions,
	onLeadNudge,
} from "../../extensions/tools/team/agent-trouble";
import {
	type BackgroundDelegationRegistry,
	type BackgroundDelegationView,
	createBackgroundDelegationRegistry,
	startBackgroundDelegation,
} from "../../extensions/tools/team/background-delegations";
import type { ConfiguredAgentConfig } from "../../extensions/tools/team/configured-agent-config";
import { buildConfiguredAgentToolName } from "../../extensions/tools/team/configured-agent-tool";
import {
	type ConfiguredAgentDelegationResult,
	type ConfiguredAgentSummary,
	delegateToConfiguredAgent,
	listConfiguredAgentSummaries,
	renderDelegationForTranscript,
} from "../../extensions/tools/team/delegate-to-agent";
import {
	createDelegatedAgent,
	createDelegatedAgentConfigProvider,
	type DelegatedAgentConnectionConfig,
} from "../../extensions/tools/team/delegated-agent";
import {
	createDelegatedSandboxes,
	type DelegatedSandboxes,
} from "../../extensions/tools/team/delegated-sandboxes";
import { LEAD_CONTROL_TOOL_NAMES } from "../../extensions/tools/team/lead-agent-tools";
import { subagentCancellation } from "../../extensions/tools/team/subagent-cancellation";
import {
	historyUsedTeammates,
	TEAMMATES_OFF_RESTORE_NOTE,
} from "../../extensions/tools/team/teammates-off";
import { createTurnFaultRecovery } from "../../extensions/tools/team/turn-fault-recovery";
import type { HookEventPayload } from "../../hooks";
import { buildTelemetryAgentIdentity } from "../../services/agent-events";
import { resolveWorkspacePath } from "../../services/config";
import { prepareLocalRuntimeBootstrap } from "../../services/local-runtime-bootstrap";
import {
	LIBRARY_LOOKUP_TOOLS,
	libraryPassageIds,
	lookupQuery,
} from "../../services/retrieval/library-recall";
import { recalledMemoryIds } from "../../services/retrieval/memory-recall";
import { nowIso } from "../../services/session-artifacts";
import {
	toSessionRecord,
	withLatestAssistantTurnMetadata,
} from "../../services/session-data";
import { readImportedFromMetadata } from "../../services/session-import/service";
import {
	emitMentionTelemetry,
	emitSessionCreationTelemetry,
} from "../../services/session-telemetry";
import { ProviderSettingsManager } from "../../services/storage/provider-settings-manager";
import {
	captureAgentCreated,
	captureAgentTeamCreated,
	captureConversationTurnEvent,
	captureModeSwitch,
	captureTaskCompleted,
} from "../../services/telemetry/core-events";
import { resolveCoreDistinctId } from "../../services/telemetry/distinct-id";
import {
	accumulateUsageTotals,
	createInitialAccumulatedUsage,
	summarizeUsageFromMessages,
	sumUsageTotals,
} from "../../services/usage";
import { enrichPromptWithMentions } from "../../services/workspace";
import { resolveStartSessionWorkspace } from "../../services/workspace/chat-workspace";
import {
	type GitWorkspaceState,
	hasCurrentSessionGitMetadata,
	readGitWorkspaceState,
	withSessionGitMetadata,
} from "../../services/workspace/workspace-manifest";
import {
	readSessionHistoryOriginMetadata,
	withSessionHistoryOriginMetadata,
} from "../../session/history-origin";
import {
	projectSessionCompactionState,
	type SessionCompactionState,
} from "../../session/models/session-compaction";
import {
	type SessionManifest,
	SessionManifestSchema,
} from "../../session/models/session-manifest";
import type { SessionRow } from "../../session/models/session-row";
import type { RootSessionArtifacts } from "../../session/services/session-service";
import { createCoreSessionSnapshot } from "../../session/session-snapshot";
import { SessionVersioningService } from "../../session/session-versioning-service";
import {
	buildTeamRunContinuationPrompt,
	formatModePrompt,
	hasPendingTeamRunWork,
	notifyTeamRunWaiters,
	shouldAutoContinueTeamRuns,
	waitForTeamRunUpdates,
} from "../../session/team";
import {
	pinToolResultFormat,
	TOOL_RESULT_FORMAT_METADATA_KEY,
} from "../../session/tool-result-format-pin";
import {
	isNonTerminalSessionStatus,
	SessionSource,
	type SessionStatus,
	withoutSessionTerminalMarkers,
} from "../../types/common";
import type { CoreSessionConfig } from "../../types/config";
import type { CoreSessionEvent } from "../../types/events";
import type { ActiveSession, PreparedTurnInput } from "../../types/session";
import type { SessionRecord } from "../../types/sessions";
import { ESCALATION_REVISION_WORDING } from "../atomic/base-revision-reads";
import { withRevisionCapture } from "../atomic/revision-capture";
import {
	createAtomicProtocolSession,
	DEFAULT_MAX_CHANGES,
	DEFAULT_MAX_TRANSACTIONS,
} from "../atomic/session-protocol";
import { createSessionRevisions } from "../atomic/session-revisions";
import type { RuntimeCapabilities } from "../capabilities";
import { normalizeRuntimeCapabilities } from "../capabilities";
import { normalizeConnectionUpdate } from "../config/connection-update";
import {
	buildEscalationAssessment,
	type EscalationAssessmentInput,
} from "../escalation/assessment";
import { createEscalationSession } from "../escalation/escalation-session";
import { createExpertGuards } from "../escalation/expert-guards";
import { createExpertMailbox } from "../escalation/expert-mailbox";
import { createExpertNotes, withExpertNotes } from "../escalation/expert-notes";
import { buildExpertPrompt } from "../escalation/expert-prompt";
import { createExpertRevisions } from "../escalation/expert-revisions";
import { withExpertTranscript } from "../escalation/expert-transcript";
import { createForcedEscalation } from "../escalation/forced-escalation";
import { createStandDown, withStandDown } from "../escalation/stand-down";
import {
	createPendingSuggestion,
	describeEscalationNudge,
	describeEscalationOffer,
	withStruggleSuggestion,
} from "../escalation/struggle-offer";
import {
	DefaultRuntimeBuilder,
	resolveSessionAgentNodes,
} from "../orchestration/runtime-builder";
import {
	OAuthReauthRequiredError,
	type RuntimeOAuthResolution,
	RuntimeOAuthTokenManager,
} from "../orchestration/runtime-oauth-token-manager";
import type { RuntimeBuilder } from "../orchestration/session-runtime";
import { SessionRuntime } from "../orchestration/session-runtime-orchestrator";
import { WRITE_CLASS_TOOL_NAMES } from "../safety/loop-detection";
import {
	createStruggleFeed,
	StruggleDetector,
} from "../safety/struggle-detector";
import { resolveSandboxBinaries } from "../sandbox/sandbox-binaries";
import { PendingPromptsController } from "../turn-queue/pending-prompt-service";
import { manifestToSessionRecord } from "./history";
import { AgentEventBridge } from "./local/agent-event-bridge";
import {
	type SessionBackend,
	toActiveSessionRecord,
} from "./local/session-record";
import {
	invokeBackend,
	invokeBackendOptional,
	invokeBackendOptionalValue,
} from "./local/session-service-invoker";
import {
	createSessionSpawnTool,
	createSessionSubAgentLifecycleCallbacks,
	createSessionSwarmTool,
	type SpawnToolDeps,
	type SubAgentStartTracker,
} from "./local/spawn-tool";
import { loadUserFileContent } from "./local/user-files";
import { appendLoopCut, delegatedLoopCutFile } from "./loop-cut-log";
import type {
	ListSessionsOptions,
	PendingPromptsServiceApi,
	ResolvedStartSessionInput,
	RestoreSessionInput,
	RestoreSessionResult,
	RuntimeHost,
	RuntimeHostSubscribeOptions,
	SendSessionInput,
	SessionAccumulatedUsage,
	SessionConnectionUpdate,
	SessionUsageSummary,
	StartSessionInput,
	StartSessionResult,
} from "./runtime-host";
import { SessionNotFoundError } from "./runtime-host";
import {
	cloneAccumulatedUsage,
	RuntimeHostEventBus,
	readPersistedMessagesFile,
	replaySubagentHookEvent,
	resolveMessagesPath,
} from "./runtime-host-support";
import {
	describeSideTurnForLead,
	runSteerSideTurn,
	SIDE_TURN_LEAD_TOOL_NAMES,
	STEER_SIDE_TURN_MAX_ITERATIONS,
} from "./steer-side-turn";

/**
 * The name a provider's `tools.disabled` uses for the whole task graph
 * (`task_plan`, `task_update`, `task_view`): one switch in the Tools section,
 * since a board with one of its three tools missing is no board.
 */
export const TASK_GRAPH_TOOL_SWITCH = "task_graph";

const MAX_SCAN_LIMIT = 5000;

// Detached-log retention timers are process-local and intentionally unref'd.
// Recover once for every process that owns a LocalRuntimeHost so embedders get
// the same restart cleanup guarantee as the Hub daemon. A failed scan is
// cleared so a later host construction can retry it.
let detachedCommandLogRecovery: Promise<void> | undefined;

function recoverDetachedCommandLogsOnce(
	logger?: BasicLogger,
	telemetry?: ITelemetryService,
): void {
	if (detachedCommandLogRecovery) return;
	detachedCommandLogRecovery = cleanupStaleDetachedCommandLogs()
		.then(() => undefined)
		.catch((error) => {
			detachedCommandLogRecovery = undefined;
			logger?.error?.("Detached command log recovery failed", { error });
			captureSdkError(telemetry, {
				component: "core",
				operation: "command.detached_log_recovery",
				error,
				severity: "warn",
				handled: true,
			});
		});
}

function asFiniteUsageNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value)
		? value
		: undefined;
}

function parseAccumulatedUsage(
	value: unknown,
): SessionAccumulatedUsage | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return undefined;
	}
	const record = value as Record<string, unknown>;
	const inputTokens = asFiniteUsageNumber(record.inputTokens);
	const outputTokens = asFiniteUsageNumber(record.outputTokens);
	const cacheReadTokens = asFiniteUsageNumber(record.cacheReadTokens);
	const cacheWriteTokens = asFiniteUsageNumber(record.cacheWriteTokens);
	const totalCost = asFiniteUsageNumber(record.totalCost);
	if (
		inputTokens === undefined ||
		outputTokens === undefined ||
		cacheReadTokens === undefined ||
		cacheWriteTokens === undefined ||
		totalCost === undefined
	) {
		return undefined;
	}
	return {
		inputTokens,
		outputTokens,
		cacheReadTokens,
		cacheWriteTokens,
		totalCost,
	};
}

function maxAccumulatedUsage(
	left: SessionAccumulatedUsage,
	right: SessionAccumulatedUsage,
): SessionAccumulatedUsage {
	return {
		inputTokens: Math.max(left.inputTokens, right.inputTokens),
		outputTokens: Math.max(left.outputTokens, right.outputTokens),
		cacheReadTokens: Math.max(left.cacheReadTokens, right.cacheReadTokens),
		cacheWriteTokens: Math.max(left.cacheWriteTokens, right.cacheWriteTokens),
		totalCost: Math.max(left.totalCost, right.totalCost),
	};
}

/**
 * Files a single escalation's assessment will read for complexity.
 *
 * Ten, not the three this started at. Three was chosen against the cost of
 * parsing, which is the wrong thing to be careful about here: the grammars
 * load once per language per process, the parse is milliseconds, and a model
 * that names eight files it has been working in was describing the shape of
 * its problem. Truncating that to the first three threw the description away.
 */
const COMPLEXITY_FILE_LIMIT = 10;

/**
 * How long an escalation waits for an outside scorer's reading. Jev answers in
 * ~100-300 ms; a scorer still silent after this is down, and the assessment
 * goes without its lines.
 */
const ESCALATION_APPRAISAL_TIMEOUT_MS = 8_000;

/** A promise's value, or `undefined` if it rejects or outlasts `ms`. */
async function withinDeadline<T>(
	promise: Promise<T>,
	ms: number,
): Promise<T | undefined> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise.catch(() => undefined),
			new Promise<undefined>((resolve) => {
				timer = setTimeout(() => resolve(undefined), ms);
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/**
 * What the complexity walker makes of the files the model named.
 *
 * Whole files rather than the function under change: `escalate` names paths,
 * not lines, and inventing a line to narrow to would be the measurement
 * pretending to a precision it was not given. Every failure is silence --
 * unreadable, unparseable, or a language nothing ships a grammar for -- and
 * silence means "not measured", never "simple".
 */
async function describeFilesInPlay(
	files: readonly string[] | undefined,
	workspaceRoot: string | undefined,
): Promise<{ lines: string[]; high: boolean; broken: boolean }> {
	if (!files?.length) {
		return { lines: [], high: false, broken: false };
	}
	const { readFile } = await import("node:fs/promises");
	const { scoreComplexity, describeComplexity, isHighComplexity, fileParses } =
		await import("../../extensions/complexity/walker");
	const lines: string[] = [];
	let high = false;
	let broken = false;
	for (const file of files.slice(0, COMPLEXITY_FILE_LIMIT)) {
		const absolute =
			isAbsolute(file) || !workspaceRoot ? file : join(workspaceRoot, file);
		try {
			const source = await readFile(absolute, "utf8");
			const score = await scoreComplexity(absolute, source);
			if (score) {
				lines.push(describeComplexity(score, file));
				// The scores themselves stay here rather than travelling with
				// the wording: `high` is the only decision anything downstream
				// makes from the number, and handing the raw score onward is
				// how it would end up being read as a verdict.
				high = high || isHighComplexity(score);
				continue;
			}
			// No score has two causes and they mean opposite things: nothing to
			// measure with, or a file so broken the grammar gave up on it. The
			// second is worth saying out loud -- a model whose edits are being
			// refused while the file no longer parses is being told the one
			// thing it cannot see from the refusals.
			if ((await fileParses(absolute, source)) === false) {
				broken = true;
				lines.push(
					`${file} no longer parses — the grammar cannot read it end to end, so whatever is wrong with it is structural rather than in one expression.`,
				);
			}
		} catch {
			// Not a fact about the code.
		}
	}
	return { lines, high, broken };
}

/**
 * Which round of compaction a saved state carries, or 0 for none.
 *
 * Needed because `saveState` fires on every turn once a compaction exists --
 * the pipeline re-projects the stored state each turn and persists the result
 * -- so the write itself says nothing about whether anything was compacted.
 * The summary message carries a generation, and that is what moves only when a
 * new round actually happened.
 */
function latestCompactionGeneration(state: SessionCompactionState): number {
	let highest = 0;
	for (const message of state.messages) {
		const metadata = (message as { metadata?: Record<string, unknown> })
			.metadata;
		if (metadata?.kind !== "compaction_summary") {
			continue;
		}
		const generation = metadata.generation;
		highest = Math.max(
			highest,
			typeof generation === "number" && Number.isFinite(generation)
				? generation
				: 1,
		);
	}
	return highest;
}

function isIncomingCompactionStateStale(
	incoming: SessionCompactionState,
	current: SessionCompactionState | undefined,
): boolean {
	if (!current) {
		return false;
	}
	if (incoming.source_message_count !== current.source_message_count) {
		return incoming.source_message_count < current.source_message_count;
	}
	return Date.parse(incoming.updated_at) < Date.parse(current.updated_at);
}

export interface LocalRuntimeHostOptions {
	distinctId?: string;
	sessionService: SessionBackend;
	runtimeBuilder?: RuntimeBuilder;
	createAgent?: (config: AgentConfig) => SessionRuntime;
	capabilities?: RuntimeCapabilities;
	toolPolicies?: AgentConfig["toolPolicies"];
	providerSettingsManager?: ProviderSettingsManager;
	oauthTokenManager?: RuntimeOAuthTokenManager;
	telemetry?: ITelemetryService;
	logger?: BasicLogger;
	/**
	 * Default custom `fetch` implementation threaded into every
	 * `ProviderConfig.fetch` built during local session bootstrap. Used by
	 * the AI gateway providers when issuing HTTP requests.
	 */
	fetch?: typeof fetch;
}

/** Tools that run a delegated agent, whose changes come back as revisions. */
const DELEGATING_TOOL =
	/^(?:spawn_agent|spawn_swarm|team_run_task|subagent_[\w-]+)$/;

export class LocalRuntimeHost implements RuntimeHost {
	/**
	 * Sessions whose change protocol is to stand down at the next safe point.
	 *
	 * A request, not the act. The act is in `consumePendingUserMessage`, which
	 * is the only place in the loop where putting files back cannot race a tool
	 * call that is still open.
	 */
	private readonly pendingAtomicDisengage = new Set<string>();

	public readonly runtimeAddress = undefined;
	public readonly pendingPrompts: PendingPromptsServiceApi;
	private readonly sessionService: SessionBackend;
	private readonly runtimeBuilder: RuntimeBuilder;
	private readonly createAgentInstance: (config: AgentConfig) => SessionRuntime;
	private readonly toolExecutors?: Partial<ToolExecutors>;
	private readonly defaultCapabilities?: RuntimeCapabilities;
	private readonly defaultToolPolicies?: AgentConfig["toolPolicies"];
	private readonly providerSettingsManager: ProviderSettingsManager;
	private readonly oauthTokenManager: RuntimeOAuthTokenManager;
	private readonly defaultTelemetry?: ITelemetryService;
	private readonly distinctId: string;
	private readonly defaultLogger?: BasicLogger;
	private readonly defaultFetch?: typeof fetch;
	private readonly events = new RuntimeHostEventBus();
	private readonly sessions = new Map<string, ActiveSession>();
	// Serializes manifest read-modify-writes per session; see mutateSessionManifest.
	private readonly manifestMutationQueues = new Map<string, Promise<void>>();
	private readonly usageBySession = new Map<string, SessionAccumulatedUsage>();
	/** Per session: the listener for its background requests' waits. */
	private readonly sideCallUnsubscribes = new Map<string, () => void>();
	private readonly aggregateUsageBySession = new Map<
		string,
		SessionAccumulatedUsage
	>();
	private readonly subAgentStarts: SubAgentStartTracker = new Map();
	private readonly pendingPromptsController: PendingPromptsController;
	/**
	 * One registry per session, because a background run belongs to the
	 * conversation it was started from and its report has nowhere else to go.
	 */
	private readonly backgroundDelegations = new Map<
		string,
		BackgroundDelegationRegistry
	>();
	/**
	 * The lead's agent config, kept for the side turn that answers a steer
	 * while the lead waits on its agents (`steer-side-turn.ts`), and the
	 * chain that runs those turns one at a time per session.
	 */
	private readonly sideTurnConfigs = new Map<string, AgentConfig>();
	private readonly sideTurns = new Map<string, Promise<void>>();
	private readonly leadNudgeUnsubscribes = new Map<string, () => void>();
	/** Each session's subscription to its settled rounds (spec A). */
	private readonly roundUnsubscribes = new Map<string, () => void>();
	private readonly eventBridge: AgentEventBridge;
	private readonly sessionVersioning = new SessionVersioningService();
	private readonly runCommandExecutionController =
		new RunCommandExecutionController();

	constructor(options: LocalRuntimeHostOptions) {
		const homeDir = homedir();
		if (homeDir) setHomeDirIfUnset(homeDir);
		const distinctId = resolveCoreDistinctId(options.distinctId);
		this.distinctId = distinctId;
		this.sessionService = options.sessionService;
		this.runtimeBuilder = options.runtimeBuilder ?? new DefaultRuntimeBuilder();
		this.createAgentInstance =
			options.createAgent ?? ((config) => new SessionRuntime(config));
		this.defaultCapabilities = normalizeRuntimeCapabilities(
			options.capabilities,
		);
		this.toolExecutors = this.defaultCapabilities?.toolExecutors;
		this.defaultToolPolicies = options.toolPolicies;
		this.providerSettingsManager =
			options.providerSettingsManager ?? new ProviderSettingsManager();
		this.oauthTokenManager =
			options.oauthTokenManager ??
			new RuntimeOAuthTokenManager({
				providerSettingsManager: this.providerSettingsManager,
				telemetry: options.telemetry,
			});
		this.defaultTelemetry = options.telemetry;
		this.defaultLogger = options.logger;
		// A caller-owned telemetry service may already be identified to an
		// authenticated account (the long-lived Hub daemon is one example).
		// Only replace that identity when the caller explicitly supplied the
		// runtime distinct id. ClineCore always does so through host.ts.
		if (options.distinctId !== undefined) {
			this.defaultTelemetry?.setDistinctId(distinctId);
		}
		this.defaultFetch = options.fetch;
		recoverDetachedCommandLogsOnce(this.defaultLogger, this.defaultTelemetry);

		this.pendingPromptsController = new PendingPromptsController({
			getSession: (sid) => this.sessions.get(sid),
			emit: (event) => this.emit(event),
			send: (input) => this.runTurn(input),
		});
		this.pendingPrompts = {
			steerFirst: async (input) =>
				this.pendingPromptsController.steerFirst(input.sessionId),
			list: async (input) =>
				this.pendingPromptsController.list(input.sessionId),
			update: async (input) => this.pendingPromptsController.update(input),
			delete: async (input) => this.pendingPromptsController.delete(input),
		};
		this.eventBridge = new AgentEventBridge({
			getSession: (sid) => this.sessions.get(sid),
			usageBySession: this.usageBySession,
			aggregateUsageBySession: this.aggregateUsageBySession,
			emit: (event) => this.emit(event),
			persistMessages: (sid, messages, systemPrompt) => {
				// Fire-and-forget: an unobserved rejection here would surface as
				// an unhandledRejection, which is fatal in the hub daemon.
				void this.invoke<void>(
					"persistSessionMessages",
					sid,
					messages,
					systemPrompt,
				).catch((error) => {
					const session = this.sessions.get(sid);
					const logger = session?.config.logger ?? this.defaultLogger;
					logger?.error?.(
						"Failed to persist session messages from agent event",
						{
							sessionId: sid,
							error,
						},
					);
					captureSdkError(session?.config.telemetry ?? this.defaultTelemetry, {
						component: "core",
						operation: "session.persist_messages_on_agent_event",
						error,
						severity: "warn",
						handled: true,
						context: {
							sessionId: sid,
							providerId: session?.config.providerId,
							modelId: session?.config.modelId,
						},
					});
				});
			},
			enqueuePendingPrompt: (sid, entry) =>
				this.pendingPromptsController.enqueue(sid, entry),
			invokeBackendOptional: (method, ...args) =>
				this.invokeOptional(method, ...args),
		});
	}

	private async applyInitialOAuthCredentials(
		input: ResolvedStartSessionInput,
	): Promise<ResolvedStartSessionInput> {
		if (input.config.apiKey?.trim()) {
			return input;
		}

		const resolved = await this.oauthTokenManager.resolveProviderApiKey({
			providerId: input.config.providerId,
		});
		if (!resolved?.apiKey) {
			return input;
		}

		return {
			...input,
			config: {
				...input.config,
				apiKey: resolved.apiKey,
			},
		};
	}

	// ── Public API ──────────────────────────────────────────────────────

	async startSession(input: StartSessionInput): Promise<StartSessionResult> {
		const requestedSessionId = input.config.sessionId?.trim() ?? "";
		const sessionId = requestedSessionId || createSessionId();
		const isReadOnlyResumeStart =
			requestedSessionId.length > 0 &&
			(input.initialMessages?.length ?? 0) > 0 &&
			!input.prompt?.trim();
		const hasRequestedWorkspace = Boolean(
			input.config.cwd?.trim() || input.config.workspaceRoot?.trim(),
		);
		const existingResumeManifest =
			isReadOnlyResumeStart && !hasRequestedWorkspace
				? await this.invokeOptionalValue<SessionManifest>(
						"readSessionManifest",
						sessionId,
					)
				: undefined;
		const config = existingResumeManifest
			? {
					...input.config,
					cwd: existingResumeManifest.cwd,
					workspaceRoot: existingResumeManifest.workspace_root,
				}
			: await resolveStartSessionWorkspace(input.config);
		return await this.startResolvedSession(
			{ ...input, config },
			sessionId,
			requestedSessionId.length > 0,
			existingResumeManifest,
		);
	}

	private async startResolvedSession(
		input: ResolvedStartSessionInput,
		sessionId: string,
		wasSessionIdRequested: boolean,
		existingResumeManifest?: SessionManifest,
	): Promise<StartSessionResult> {
		const source = input.source ?? SessionSource.CLI;
		const startedAt = nowIso();
		const startInput: ResolvedStartSessionInput =
			await this.applyInitialOAuthCredentials(input);
		const initialMessages = startInput.initialMessages ?? [];
		// A session that used teammates, reopened with Teammates off: nothing of
		// the team is restored, which is right, and this says so once.
		if (
			startInput.config.enableAgentTeams === false &&
			historyUsedTeammates(initialMessages)
		) {
			(
				(startInput.localRuntime as Partial<CoreSessionConfig> | undefined)
					?.logger ?? this.defaultLogger
			)?.log(TEAMMATES_OFF_RESTORE_NOTE, { sessionId });
		}
		const initialUsage =
			initialMessages.length > 0
				? summarizeUsageFromMessages(initialMessages)
				: createInitialAccumulatedUsage();

		const sessionsDir =
			((await this.invokeOptionalValue("ensureSessionsDir")) as
				| string
				| undefined) ?? "";
		if (!sessionsDir) {
			throw new Error(
				"session service method not available: ensureSessionsDir",
			);
		}

		const sessionDir = join(sessionsDir, sessionId);
		const messagesPath = join(sessionDir, `${sessionId}.messages.json`);
		const manifestPath = join(sessionDir, `${sessionId}.json`);
		// The lead's rounds live beside its transcript, so a round survives the
		// lead's compaction and a reload: `retry_failed` still has every
		// agent's original task. A resumed session gets its rounds back.
		roundsFor(sessionId).attachStore(
			join(sessionDir, `${sessionId}.rounds.json`),
		);
		const workspacePath = resolveWorkspacePath(input.config);

		// An interactive session started without a prompt has no turn in
		// flight (turns arrive through separate send calls), so it must not
		// report "running" — a created-but-never-prompted session otherwise
		// stayed "running" forever, wedging clients that gate workspace
		// operations (e.g. checkpoint restore) on active turns. One-shot
		// starts still run their prompt inside start() and begin "running".
		const startsWithoutTurn =
			input.interactive === true && !startInput.prompt?.trim();
		let manifest = SessionManifestSchema.parse({
			version: 1,
			session_id: sessionId,
			source,
			pid: process.pid,
			started_at: startedAt,
			status: startsWithoutTurn ? "idle" : "running",
			interactive: input.interactive === true,
			provider: startInput.config.providerId,
			model: startInput.config.modelId,
			cwd: startInput.config.cwd,
			workspace_root: workspacePath,
			team_name: startInput.config.teamName,
			enable_tools: startInput.config.enableTools,
			enable_spawn: startInput.config.enableSpawnAgent,
			enable_teams: startInput.config.enableAgentTeams,
			prompt: startInput.prompt?.trim() || undefined,
			messages_path: messagesPath,
		});
		let resumedArtifacts: RootSessionArtifacts | undefined;
		let resumedCompactionState: SessionCompactionState | undefined;
		const isReadOnlyResumeStart =
			wasSessionIdRequested &&
			initialMessages.length > 0 &&
			!startInput.prompt?.trim();
		if (isReadOnlyResumeStart) {
			const existingManifest =
				existingResumeManifest ??
				(await this.invokeOptionalValue<SessionManifest>(
					"readSessionManifest",
					sessionId,
				));
			if (existingManifest) {
				manifest = existingManifest;
				resumedArtifacts = {
					manifestPath,
					messagesPath: existingManifest.messages_path || messagesPath,
					compactionPath: existingManifest.compaction_path,
					manifest: existingManifest,
				};
				resumedCompactionState =
					await this.invokeOptionalValue<SessionCompactionState>(
						"readSessionCompactionState",
						sessionId,
					);
			}
		}
		const initialAggregateUsage = await this.seedAggregateUsageFromArtifacts({
			initialUsage,
			sessionDir,
			rootMessagesPath: resumedArtifacts?.messagesPath ?? messagesPath,
			manifest,
		});
		this.usageBySession.set(sessionId, initialUsage);
		this.aggregateUsageBySession.set(sessionId, initialAggregateUsage);

		const capabilities = normalizeRuntimeCapabilities(
			this.defaultCapabilities,
			input.capabilities,
		);
		const sessionToolExecutors =
			capabilities?.toolExecutors ?? this.toolExecutors;
		const inputLocalConfig = input.localRuntime as
			| Partial<CoreSessionConfig>
			| undefined;
		const pluginEventFallbackLogger =
			inputLocalConfig?.extensionContext?.logger ?? inputLocalConfig?.logger;
		const pluginEventFallbackAutomation =
			inputLocalConfig?.extensionContext?.automation;
		const pluginEventFallbackTelemetry =
			inputLocalConfig?.extensionContext?.telemetry ??
			inputLocalConfig?.telemetry ??
			this.defaultTelemetry;
		let bootstrap!: Awaited<ReturnType<typeof prepareLocalRuntimeBootstrap>>;
		const subAgentDeps = {
			getSession: (sid: string) => this.sessions.get(sid),
			subAgentStarts: this.subAgentStarts,
			onAgentEvent: (
				rootSessionId: string,
				config: CoreSessionConfig,
				event: AgentEvent,
			) => this.eventBridge.dispatchAgentEvent(rootSessionId, config, event),
			invokeBackendOptional: (method: string, ...args: unknown[]) =>
				this.invokeOptional(method, ...args),
		};
		// Delegated-agent workspaces for this session -- one per spawned agent,
		// swarm worker, configured-agent call and teammate. Shared between the
		// tools that open them and the callbacks that hand their changes back
		// and dispose them.
		let resolvedSandboxes: DelegatedSandboxes | undefined;
		// Read from `startInput.config`, not `bootstrap.config`: the lifecycle
		// callback that spreads this in is invoked *inside*
		// prepareLocalRuntimeBootstrap (before `bootstrap` is assigned), so
		// touching `bootstrap` here throws "reading 'config'" on every task start.
		// These fields are set by the host and pass through the provider merge
		// unchanged, so the resolved value is identical.
		const sessionSandboxes = (): DelegatedSandboxes => {
			if (resolvedSandboxes) {
				return resolvedSandboxes;
			}
			// Overlay file-isolation is the core feature and is decoupled from
			// commands: it is always on for a delegated agent, so its writes land in
			// a private copy and hand back as revisions rather than touching the
			// lead's tree. The overlay is pure path-rewriting and needs no binary,
			// so it works on every platform. The "Agents can run commands" toggle
			// gates only the shell, and the shell additionally needs the native
			// launcher (`setUpDelegatedSandbox`'s `commandsEnabled`). With commands
			// off, an agent still gets its overlay -- just no `run_commands`.
			const commandsEnabled =
				startInput.config.subagentCommandsEnabled === true;
			const workspaceRoot =
				startInput.config.workspaceRoot ??
				startInput.config.cwd ??
				process.cwd();
			// Overlays live under the persistent session directory, never tmpfs: a
			// copy-up can be large, and a lost overlay loses the agent's work.
			const overlaysBase = join(sessionDir, "agent-overlays");
			const binaries = resolveSandboxBinaries(
				startInput.config.sandboxBinariesDir,
			);
			const sandboxProvider: DelegatedSandboxProvider = {
				workspaceRoot,
				...(binaries ? { binaries } : {}),
				...(startInput.config.subagentSandboxConfine === false
					? { confine: false }
					: {}),
				overlayRootFor: (toolCallId) =>
					join(overlaysBase, toolCallId.replace(/[^A-Za-z0-9_.-]/g, "_")),
			};
			resolvedSandboxes = createDelegatedSandboxes({
				provider: sandboxProvider,
				commandsEnabled,
				revisionLog: () => this.sessions.get(sessionId)?.revisionLog,
			});
			return resolvedSandboxes;
		};
		const sandboxSpawnDeps = (): Pick<SpawnToolDeps, "sandboxes"> => ({
			sandboxes: sessionSandboxes(),
		});
		// A resumed session keeps the provenance it was initiated with
		// (automation trigger, import source): the start input's metadata
		// always carries a default "user" origin, which would otherwise
		// overwrite the stored one on the next metadata write. An explicit
		// mode on the start input replaces the stored origin entirely.
		const resumedOrigin = readSessionHistoryOriginMetadata(
			resumedArtifacts?.manifest.metadata,
		);
		const sessionOrigin = readSessionHistoryOriginMetadata(
			withSessionHistoryOriginMetadata(startInput.sessionMetadata, {
				mode: startInput.mode ?? resumedOrigin?.mode,
				trigger: startInput.mode ? undefined : resumedOrigin?.trigger,
			}),
		);
		// Fixed for the life of the conversation; see `pinToolResultFormat`. A
		// resume that brings a new prompt never reads the manifest above, so it
		// is read here, before this start writes one of its own.
		const storedManifest =
			wasSessionIdRequested && initialMessages.length > 0
				? (resumedArtifacts?.manifest ??
					existingResumeManifest ??
					(await this.invokeOptionalValue<SessionManifest>(
						"readSessionManifest",
						sessionId,
					)))
				: undefined;
		const toolResultFormat = pinToolResultFormat({
			stored: storedManifest?.metadata,
			hasHistory: initialMessages.length > 0,
			configured: startInput.config.toolResultFormat,
		});
		bootstrap = await prepareLocalRuntimeBootstrap({
			input: {
				...startInput,
				config: { ...startInput.config, toolResultFormat },
			},
			localRuntime: input.localRuntime,
			sessionId,
			sessionOrigin,
			providerSettingsManager: this.providerSettingsManager,
			defaultTelemetry: this.defaultTelemetry,
			defaultLogger: this.defaultLogger,
			defaultCapabilities: capabilities,
			defaultToolPolicies: this.defaultToolPolicies,
			defaultFetch: this.defaultFetch,
			onPluginEvent: (event) => {
				if (event.name === "plugin_log") {
					this.eventBridge.handlePluginLog(
						sessionId,
						event.payload,
						pluginEventFallbackLogger,
					);
					return;
				}
				void this.eventBridge.handlePluginEvent(
					sessionId,
					event,
					pluginEventFallbackAutomation,
					pluginEventFallbackTelemetry,
				);
			},
			onTeamEvent: (event: TeamEvent) => {
				void this.eventBridge.handleTeamEvent(sessionId, event);
				bootstrap.config.onTeamEvent?.(event);
			},
			createSpawnTool: (options) =>
				createSessionSpawnTool(
					{ ...subAgentDeps, ...sandboxSpawnDeps() },
					bootstrap.config,
					sessionId,
					sessionToolExecutors,
					options,
				),
			createSwarmTool: () =>
				createSessionSwarmTool(
					{ ...subAgentDeps, ...sandboxSpawnDeps() },
					bootstrap.config,
					sessionId,
					sessionToolExecutors,
				),
			// Configured agents and teammates, which the runtime builder runs
			// itself, open theirs from the same set.
			delegatedSandboxes: sessionSandboxes,
			createSubAgentLifecycleCallbacks: (config) =>
				createSessionSubAgentLifecycleCallbacks(
					{ ...subAgentDeps, ...sandboxSpawnDeps() },
					config,
					sessionId,
				),
			readSessionMetadata: async () =>
				(await this.getSession(sessionId))?.metadata as
					| Record<string, unknown>
					| undefined,
			writeSessionMetadata: async (metadata) => {
				await this.persistSessionMetadata(sessionId, () => metadata);
			},
		});
		const initialSessionMetadata = withSessionHistoryOriginMetadata(
			withSessionGitMetadata(
				{
					...(resumedArtifacts?.manifest.metadata ?? {}),
					...(startInput.sessionMetadata ?? {}),
					[TOOL_RESULT_FORMAT_METADATA_KEY]: toolResultFormat,
				},
				bootstrap.gitState,
			),
			{
				mode: sessionOrigin?.mode,
				trigger: sessionOrigin?.trigger,
				version: bootstrap.config.extensionContext?.client?.version,
			},
		);
		if (!resumedArtifacts) manifest.metadata = initialSessionMetadata;
		// The file-history log is the session's, not the change protocol's. It
		// used to be a field on `TransactionController`, so `--atomic off`
		// recorded nothing and this port answered "nothing tracked" for every
		// session that ran without the protocol -- which was every session in
		// the arm that compacts most: 36 compactions in the 12-run A/B, each
		// shipping a ledger whose closing section was empty.
		//
		// Built here, before the protocol, and handed to it below so both share
		// one history. That also keeps the numbering continuous, which matters
		// because the numbers are addresses the model has already been given.
		//
		// `spanFor` answers per file, not per call, which is the only question
		// the log can answer truthfully: it records revisions in order without
		// recording which call made which, and the correspondence breaks where
		// it matters -- identical calls collapse into one ledger entry, a
		// refused call makes no revision, and `run_commands` can make several.
		// The span is true however the calls line up.
		const sessionRevisions = createSessionRevisions({
			// The workspace before the working directory, for the same reason the
			// protocol takes the wider of the two: history that covers less than
			// the model can reach is history with holes in it.
			root:
				bootstrap.config.workspaceRoot ?? bootstrap.config.cwd ?? process.cwd(),
			// This history's `restore_file` rewrites the file as the protocol's
			// does, and was the one built without telling the receipts: the next
			// read reported the model's own restore as "something outside this
			// session wrote to it" (pandorum, 2026-10-18, e97h3, twice).
			...(bootstrap.config.atomicProtocol?.forgetReads
				? { forgetReads: bootstrap.config.atomicProtocol.forgetReads }
				: {}),
		});
		// What the Checkpoints switch turns off, which until now was nothing
		// this session could see. The switch reads as "save progress at key
		// points for easy rollback", and the file history *is* the rollback --
		// so a user who turns it off and still finds `restore_file` on the model
		// and revision numbers in the compaction ledger has been told one thing
		// and shown another. Reported that way: "I was expecting the machinery
		// to be completely disabled."
		//
		// `=== false` rather than `!== true`, deliberately. The extension always
		// sends an explicit boolean, so the switch is honoured exactly; an SDK
		// or CLI caller that never mentions checkpoints has not turned anything
		// off, and stripping the history from every headless run would be a
		// larger change than the one asked for -- the harness arms run with the
		// protocol off, and the history is the only record they keep.
		//
		// The change protocol is the one exception, and it is handled where the
		// tools are assembled: it brings its own `restore_file` and its own
		// transaction to put back, which is the protocol working rather than
		// this machinery leaking past its switch.
		const revisionsEnabled = bootstrap.config.checkpoint?.enabled !== false;
		const compactionRevisions: CompactionRevisions = sessionRevisions.port;
		const configWithProvider: typeof bootstrap.config = bootstrap.config
			.compaction
			? {
					...bootstrap.config,
					compaction: {
						...bootstrap.config.compaction,
						// Absent when the switch is off, which takes the ledger's
						// file addresses out of the summary: a ledger naming
						// revisions no tool can reach is worse than none, because
						// the model reads it as an offer.
						...(revisionsEnabled ? { revisions: compactionRevisions } : {}),
						// The addresses are what the switch governs, not the
						// ledger. Core says so where it builds one -- "the ledger
						// is still worth its space without [a revision lookup] --
						// it is the only place a *refused* call survives
						// compaction" -- and then this line inferred it anyway.
						// A tester with the change protocol off had therefore
						// never seen a ledger: pandorum session
						// 1789852877349_7bbnd carried a retrospective and a
						// summary at generation 4 and nothing else, and the model
						// went on not knowing it had a checker to run.
						toolLedgerEnabled: true,
					},
				}
			: bootstrap.config;
		const providerConfig = bootstrap.providerConfig;
		// Compaction is assembled before the runtime is built, not after,
		// because building the runtime is what creates this session's delegated
		// agents -- and they need a pipeline of their own to hand over here.
		const compact = createContextCompactionPrepareTurn(configWithProvider, {
			// The lead's summaries are written for this conversation.
			sideCallOf: sessionId,
		});
		// A background request of this conversation that waits for room on the
		// server waits inside the provider's fetch: without a row here the
		// chat shows nothing for as long as it lasts (run peh2v, four silent
		// pauses of five minutes).
		this.sideCallUnsubscribes.get(sessionId)?.();
		this.sideCallUnsubscribes.set(
			sessionId,
			onXollamaSideCall(sessionId, (event) => {
				this.eventBridge.dispatchAgentEvent(sessionId, configWithProvider, {
					type: "notice",
					noticeType: "status",
					displayRole: "status",
					message: event.message,
					metadata: { kind: "side_call_room", state: event.kind },
				});
			}),
		);
		const cappedThinkingConfig = {
			// Ahead of compaction: a condensed turn is a smaller turn, so
			// whatever compaction then decides, it decides about a
			// transcript that is not carrying an abandoned think.
			enabled: configWithProvider.compaction?.cappedThinkingEnabled,
			// Falling back to the resolved provider config for the same reason
			// the line below does: only the VS Code factory sets this on the
			// session, so on every other host the detector had no allowance and
			// stood down -- the same silent stand-down the note below records,
			// reached by the other missing field. `toProviderConfig` resolves a
			// configured level against this session's output cap, so the number
			// the turn is held to is the number the server was given.
			budgetTokens:
				configWithProvider.compaction?.thinkingBudgetTokens ??
				(configWithProvider.providerConfig ?? providerConfig)
					?.thinkingBudgetTokens,
			budgetMessage: configWithProvider.compaction?.cappedThinkingBudgetMessage,
			promptTemplate: configWithProvider.compaction?.cappedThinkingPrompt,
			// The resolved one, not the one on the config: nothing sets
			// `config.providerConfig` on this path — compaction quietly
			// substitutes `{ providerId, modelId }` for it inside
			// `createContextCompactionPrepareTurn` just above, and the agent
			// config further down uses the bootstrap's. Reading the
			// unset field meant the condenser stood down on every session,
			// which is exactly as visible as it sounds: no note, no failure,
			// no log, through a run where the cap fired on 288 requests.
			providerConfig: {
				...(configWithProvider.providerConfig ?? providerConfig),
				// The outcomes it quotes read as the model read them.
				...(configWithProvider.toolResultFormat
					? { toolResultFormat: configWithProvider.toolResultFormat }
					: {}),
			},
			summarizer: configWithProvider.compaction?.summarizer,
			logger: configWithProvider.logger,
		};
		// The transcript is one of the two places a capped think turns up, and
		// the rarer one. The other is the agent loop's discard path, which is
		// where the turns that actually end at the budget message go.
		const condenseDiscardedReasoning =
			createCappedThinkingNoteWriter(cappedThinkingConfig);
		// The lead's own: its notes say which conversation they are written
		// for, so a note refused for room that conversation holds idle is not
		// waited out for the engine's idle TTL. A delegated agent's are not
		// marked -- its note must never close the lead's session.
		const leadCappedThinkingConfig = {
			...cappedThinkingConfig,
			sideCallOf: sessionId,
		};
		const condenseLeadDiscardedReasoning = createCappedThinkingNoteWriter(
			leadCappedThinkingConfig,
		);
		const runtime = await this.runtimeBuilder.build({
			...bootstrap.runtimeBuilderInput,
			distinctId: this.distinctId,
			runCommandExecutionController: this.runCommandExecutionController,
			createDelegatedPrepareTurn: (agent) => {
				// This agent's compaction state, held for as long as it runs and
				// no longer. A sub-agent's transcript is never resumed, so there
				// is nothing to persist; writing it to the session's sidecar
				// would replace the lead's state with one computed from another
				// agent's messages, which is worse than not compacting at all.
				let delegatedCompactionState: SessionCompactionState | undefined;
				// Its own compaction, not the lead's: summarised by its own model,
				// triggered by its own request counts, and -- on opencoti -- run
				// inside its own engine session instead of an anonymous one.
				const agentCompact = agent
					? createContextCompactionPrepareTurn({
							...configWithProvider,
							providerId: agent.providerId,
							modelId: agent.modelId,
							providerConfig: agent.providerConfig as never,
							sessionId: agent.engineSessionId ?? configWithProvider.sessionId,
						})
					: compact;
				return createCappedThinkingPrepareTurn(
					createCompactionStateAwarePrepareTurn({
						compact: agentCompact,
						getState: () => delegatedCompactionState,
						logger: configWithProvider.logger,
						saveState: (state) => {
							delegatedCompactionState = state;
						},
					}),
					cappedThinkingConfig,
				);
			},
			condenseDiscardedReasoning,
			// A delegated agent's cuts go beside its own transcript, which is
			// `<agentId>.messages.json` in this same folder.
			onDelegatedLoopCut: (cut: LoopCutRecord) =>
				appendLoopCut(join(sessionDir, delegatedLoopCutFile(cut.agentId)), cut),
		});
		if (runtime.teamRuntime && !configWithProvider.teamName?.trim()) {
			// Onto both: the runtime builder holds `bootstrap.config`, and the two
			// are one object only while no compaction block was set -- which the
			// session defaults now always set.
			const teamName = runtime.teamRuntime.getTeamName();
			configWithProvider.teamName = teamName;
			bootstrap.config.teamName = teamName;
		}

		// Auth-retry hook for every agent in the session (lead, teammates,
		// subagents): refresh OAuth credentials and propagate the new key to
		// all connections, then let the runtime retry the failed run. Without
		// this, a token that expires while the lead is blocked (e.g. in
		// team_await_runs) kills teammate runs with a raw provider 401.
		const onAuthError = async (): Promise<boolean> => {
			const liveSession = this.sessions.get(sessionId);
			if (!liveSession || !isOAuthProvider(liveSession.config.providerId)) {
				return false;
			}
			try {
				await this.syncOAuthCredentials(liveSession, { forceRefresh: true });
				return true;
			} catch {
				return false;
			}
		};
		runtime.delegatedAgentConfigProvider?.updateConnectionDefaults({
			onAuthError,
		});

		// Builtins and host tools are merged before the checklist is applied, so
		// a host that replaces a builtin with its own (VS Code swaps
		// `run_commands` for a terminal-aware version) does not end up with the
		// most-used tool in a coding run as the only one carrying no checklist.
		// The wrapper is idempotent, so a toolset already wrapped by the builtin
		// factory passes through untouched rather than counting calls twice.
		const mergedTools = [
			...runtime.tools,
			...(configWithProvider.extraTools ?? []),
		];
		// The task graph replaces the checklist when it is on: no parameter on
		// any tool, no `task_progress` tool, and its own guards. Its log sits
		// beside the transcript and is brought in line with the history this
		// session starts from -- a resume keeps it, a cut-back history drops
		// what was made after the cut, a fork replays the copied calls, and a
		// conversation from before the graph imports its last checklist.
		const taskGraphConfig = configWithProvider.taskGraph;
		// Pipelines: off unless Features turns them on, and then off again for
		// a provider whose tool selection drops `pipeline` (a small model).
		// Not in plan mode: a pipeline writes files and runs commands.
		const pipelinesOn =
			configWithProvider.pipelines?.enabled === true &&
			configWithProvider.mode !== "plan" &&
			!(configWithProvider.providerConfig?.tools?.disabled ?? []).includes(
				PIPELINE_TOOL_NAME,
			);
		// The pipeline tool: its runs call this session's own tools (the final,
		// wrapped list, read when a node runs) under this session's policies.
		const pipelineWorkspace =
			configWithProvider.workspaceRoot ?? configWithProvider.cwd;
		const pipelineOptions = pipelinesOn
			? {
					tools: (): readonly AgentTool[] => tools as readonly AgentTool[],
					...(bootstrap.toolPolicies
						? { toolPolicies: bootstrap.toolPolicies }
						: {}),
					...(bootstrap.requestToolApproval
						? { requestApproval: bootstrap.requestToolApproval }
						: {}),
					agentToolName: buildConfiguredAgentToolName,
					...(configWithProvider.pipelines?.approveHow
						? { approveHow: configWithProvider.pipelines.approveHow }
						: {}),
					onRunChange: (run: PipelineRun) =>
						configWithProvider.pipelines?.onRunChange?.({
							id: run.id,
							view: () => run.view(),
						}),
					onRunEnded: (run: PipelineRun, ended: PipelineRunEnded) =>
						configWithProvider.pipelines?.onRunEnded?.({
							sessionId,
							run: run.id,
							pipeline: run.definition.name,
							status: ended.status,
							line: ended.line,
							wake: ended.wake,
						}),
				}
			: undefined;
		// On unless the host turns it off: the graph replaced the checklist
		// (4.100.292), and an SDK session runs what the plugin runs. Built by
		// @cline/taskboard's attachTaskBoard, as any application embedding the
		// board builds it: the tracker brought in line with this history, the
		// team's tasks on the board, the pipeline runs, the panel's handles.
		// And off for a provider whose Tools section switches it off
		// (`tools.disabled` names `task_graph`): its three tools are added
		// here, after the provider's selection has filtered the rest.
		const taskGraphOn =
			taskGraphConfig?.enabled !== false &&
			!(configWithProvider.providerConfig?.tools?.disabled ?? []).includes(
				TASK_GRAPH_TOOL_SWITCH,
			);
		const legacy = taskGraphOn
			? findLatestTaskProgress(
					initialMessages as readonly { content?: unknown }[] | undefined,
				)
			: undefined;
		const taskBoard = taskGraphOn
			? attachTaskBoard({
					sessionId,
					logPath: join(sessionDir, `${sessionId}.tasks.jsonl`),
					planMode: configWithProvider.mode === "plan",
					...(configWithProvider.cwd ? { cwd: configWithProvider.cwd } : {}),
					...(pipelineWorkspace ? { workspaceRoot: pipelineWorkspace } : {}),
					templateDirs: taskTemplateDirs(
						configWithProvider.workspaceRoot ?? configWithProvider.cwd,
					),
					// The loop detector's list: the board counts the same writes.
					writeToolNames: WRITE_CLASS_TOOL_NAMES,
					...(taskGraphConfig?.writeInterval !== undefined
						? { writeInterval: taskGraphConfig.writeInterval }
						: {}),
					...(taskGraphConfig?.onUpdate
						? {
								onChange: (snapshot: TaskGraphSnapshot) =>
									taskGraphConfig.onUpdate?.(snapshot),
							}
						: {}),
					log: (line) => configWithProvider.logger?.log?.(line, { sessionId }),
					history: initialMessages,
					...(legacy
						? { legacyChecklist: buildTaskProgressState(legacy).items }
						: {}),
					...(taskGraphConfig?.seed ? { seed: taskGraphConfig.seed } : {}),
					// Phase 4: the team's tasks are the board's, when the team
					// runtime can take a board (a host may bring its own).
					...(runtime.teamRuntime ? { team: runtime.teamRuntime } : {}),
					...(pipelineOptions ? { pipelines: pipelineOptions } : {}),
				})
			: undefined;
		const taskGraphTracker = taskBoard?.tracker;
		// The board's rules go in the system prompt, the one channel every
		// model reads as instructions, whatever template built the rest; the
		// pipelines' with them when there are pipelines.
		if (taskBoard) {
			configWithProvider.systemPrompt =
				taskBoard.systemPrompt(configWithProvider.systemPrompt) ??
				configWithProvider.systemPrompt;
			configWithProvider.logger?.log?.(
				`[task-graph] ${taskBoard.started}: ${taskBoard.store.getState().order.length} tasks`,
				{ sessionId },
			);
			taskGraphConfig?.onAttach?.(taskBoard.control);
		} else if (pipelinesOn) {
			configWithProvider.systemPrompt =
				withPipelineRules(configWithProvider.systemPrompt) ??
				configWithProvider.systemPrompt;
		}
		// The checklist is gone (4.100.292); a host's toolset that still names a
		// `task_progress` tool has it taken out, since the graph is the plan.
		const mergedToolsWithChecklist = taskGraphTracker
			? [
					...mergedTools.filter((tool) => tool.name !== TASK_PROGRESS_PARAM),
					...taskGraphTracker
						.tools()
						.filter(
							(tool) =>
								!mergedTools.some((existing) => existing.name === tool.name),
						),
				]
			: mergedTools.filter((tool) => tool.name !== TASK_PROGRESS_PARAM);
		// The other half of "did this run leave the file in a state anyone looked
		// at". The checklist says what the model meant to do; this says whether
		// what it did was checked. Both watch the same merged list, so a host
		// tool -- VS Code's own terminal-aware `run_commands`, its `check_file`
		// -- is covered exactly like a builtin.
		// A host with no checker gets no guard, and this host had no checker: the
		// editor's language servers are VS Code's, and nothing replaced them
		// here. So one is supplied. It answers a narrower question than the
		// editor does -- syntax and brackets, not types -- but it is the
		// difference between a model that can confirm its own edit and one that
		// cannot, and on the CLI the measured result of the latter was ten edits,
		// no checks, and "the implementation is complete" on a file that does not
		// parse.
		// The board's pipeline runs; without a board (the host turned it off),
		// the same runs with nowhere to put their tasks.
		const pipelineSession: PipelineSession | undefined = taskBoard
			? taskBoard.pipelines
			: pipelineOptions && pipelineWorkspace
				? new PipelineSession({
						workspaceRoot: pipelineWorkspace,
						sessionId,
						...pipelineOptions,
						onRunEnded: (run, _lines, ended) =>
							pipelineOptions.onRunEnded(run, ended),
						log: (line) =>
							configWithProvider.logger?.log?.(line, { sessionId }),
					})
				: undefined;
		if (pipelineSession) {
			configWithProvider.pipelines?.onAttach?.(
				taskBoard?.pipelineControl ?? {
					sessionId,
					act: (action) => {
						const outcome = pipelineSession.act(action);
						return {
							ok: outcome.ok,
							lines: outcome.lines,
							...(outcome.run ? { run: outcome.run } : {}),
						};
					},
					start: (request) => {
						const outcome = pipelineSession.startByPerson(
							request.pipeline,
							request.inputs,
						);
						return {
							ok: outcome.ok,
							lines: outcome.lines,
							...(outcome.run ? { run: outcome.run } : {}),
						};
					},
				},
			);
		}
		const checklessTools = pipelineSession
			? [
					...mergedToolsWithChecklist,
					createPipelineTool(pipelineSession, pipelineWorkspace as string),
				]
			: mergedToolsWithChecklist;
		const mergedToolsWithChecker = checklessTools.some(
			(tool) => tool.name === CHECK_FILE_TOOL_NAME,
		)
			? checklessTools
			: [
					...checklessTools,
					createCheckFileTool({
						cwd: configWithProvider.cwd,
						...(configWithProvider.checkFile?.lintCommand
							? { lintCommand: configWithProvider.checkFile.lintCommand }
							: {}),
					}),
				];
		// And the other thing this host had no answer for: what is here. A model
		// with no way to look around does not go without -- it runs `ls`, or
		// `dir /s` from wherever the shell started, which is unbounded, unscoped
		// and formatted differently on every platform. Added by name-check like
		// the checker above, so a host that installs its own -- VS Code asks the
		// editor, which honours the user's own excludes -- keeps it.
		const mergedToolsWithLister = mergedToolsWithChecker.some(
			(tool) => tool.name === LIST_FILES_TOOL_NAME,
		)
			? mergedToolsWithChecker
			: [
					...mergedToolsWithChecker,
					createListFilesTool({
						cwd: configWithProvider.cwd,
						createLister: () =>
							createLocalWorkspaceLister(
								configWithProvider.workspaceRoot ?? configWithProvider.cwd,
							),
					}),
				];
		const editVerificationConfig = configWithProvider.editVerification;
		// Nudge rather than off, now that this host always has a checker to
		// name. Off was the honest default while it had none — a guard that can
		// never be satisfied is worse than no guard — and that is no longer the
		// situation. Nudging costs a run two turns; not nudging cost one the
		// whole task.
		const editVerificationMode = editVerificationConfig?.mode ?? "nudge";
		const editVerificationSettings = {
			editTools: editVerificationConfig?.editTools ?? [
				DefaultToolNames.EDITOR,
				DefaultToolNames.APPLY_PATCH,
			],
			checkTools: editVerificationConfig?.checkTools ?? [CHECK_FILE_TOOL_NAME],
			// "require" is the same guard given more room to insist.
			attempts: editVerificationMode === "require" ? 4 : 2,
			cwd: configWithProvider.cwd ?? process.cwd(),
			fileExists: existsSync,
		};
		const editVerificationTracker =
			editVerificationMode === "off" ||
			editVerificationSettings.checkTools.length === 0
				? undefined
				: new EditVerificationTracker(editVerificationSettings);
		// Having both tools is not the same as using both. A model that runs the
		// build and is told the file is broken has, measured, gone off and
		// written its own analyser rather than asking the checker sitting next
		// to it — three scratch scripts in one transaction, twenty-two edits,
		// none of them to the broken file. So a failing command now returns the
		// checker's answer about the file it named, in the same result. Wired
		// over the merged list, after both halves are in it, so a host's own
		// terminal-aware shell and its own language-server checker are joined
		// exactly like the builtins.
		const mergedToolsWithFailureChecks = joinCheckerToShell(
			mergedToolsWithLister,
			{
				cwd: configWithProvider.cwd ?? process.cwd(),
				shellName: DefaultToolNames.RUN_COMMANDS,
				checkerName: CHECK_FILE_TOOL_NAME,
				// The checker this runs is the bare one, outside the tracker's
				// wrapping, so the files it reported on are passed on here.
				onChecked: (paths) => editVerificationTracker?.recordChecked(paths),
			},
		);
		const toolsToWrap = mergedToolsWithFailureChecks;
		const withChecklist = taskGraphTracker
			? toolsToWrap.map((tool) => withTaskGraphCapture(tool, taskGraphTracker))
			: // `toolsToWrap`, not `mergedTools`: falling back to the pre-checklist
				// list drops every tool added since, which is how the checker would
				// have gone missing on exactly the runs that have no board.
				toolsToWrap;
		const tools = editVerificationTracker
			? withChecklist.map((tool) =>
					withEditVerificationCapture(tool, editVerificationTracker),
				)
			: withChecklist;
		// Pipelines phase 2: this conversation's runs the host was running when
		// it stopped (a reload) are picked up, now that the tools they call
		// exist. Later, not now: a run starts its nodes as it is picked up.
		if (pipelineSession) {
			setTimeout(() => {
				if (taskBoard) taskBoard.recoverInterruptedRuns();
				else pipelineSession.recoverInterrupted();
			}, 0);
		}
		// Don't let the run end quietly on a checklist with open boxes. Composed
		// rather than assigned: the runtime may already carry a guard (team
		// obligations), and that one speaks to work the model cannot simply tick
		// off, so it goes first and the checklist only gets a say once it passes.
		const checklistCloseOutGuard = taskGraphTracker?.completionGuard();
		// Same composition, one more link: an unchecked edit is a fact about the
		// work rather than a box the model can tick, so it speaks before the
		// checklist and after anything the runtime already carries.
		const uncheckedEditsGuard = editVerificationTracker
			? createEditVerificationCompletionGuard(
					editVerificationTracker,
					editVerificationSettings,
				)
			: undefined;
		const existingCompletionGuard = runtime.completionPolicy?.completionGuard;
		// Named, so the guard that held the run back can say so on the event
		// stream. The runtime only receives the text, which it hands to the
		// model; until these notices, a run that was asked to check its edits
		// or tick its checklist left no record that it had been.
		const composedGuards: Array<{
			kind: string;
			guard: () => string | undefined;
			notice: string;
		}> = [];
		if (existingCompletionGuard) {
			composedGuards.push({
				kind: "team_obligation",
				guard: existingCompletionGuard,
				notice:
					"Delegated work for this run is still open — asking the model to collect it before it finishes.",
			});
		}
		if (uncheckedEditsGuard) {
			composedGuards.push({
				kind: "edit_verification",
				guard: uncheckedEditsGuard,
				notice:
					"Edited files have not been checked since the last edit — asking the model to check them before it finishes.",
			});
		}
		if (checklistCloseOutGuard) {
			composedGuards.push({
				kind: "checklist_close_out",
				guard: checklistCloseOutGuard,
				notice:
					"The checklist still has open items — asking the model to close them before it finishes.",
			});
		}
		// Commands the model started and left running: asked about once each,
		// last, since a server left on purpose is the model's call to make.
		const runningCommands = runningCommandsOf(
			tools.find((tool) => tool.name === "run_commands"),
		);
		if (runningCommands) {
			composedGuards.push({
				kind: "running_commands",
				guard: createRunningCommandsGuard(runningCommands),
				notice:
					"Commands the model started are still running — asking it to stop the ones it no longer needs before it finishes.",
			});
		}
		const guardAttempts = new Map<string, number>();
		const completionPolicyWithGuards =
			composedGuards.length > 0
				? {
						...runtime.completionPolicy,
						completionGuard: () => {
							for (const { kind, guard, notice } of composedGuards) {
								const message = guard();
								if (message !== undefined) {
									const attempt = (guardAttempts.get(kind) ?? 0) + 1;
									guardAttempts.set(kind, attempt);
									this.eventBridge.dispatchAgentEvent(
										sessionId,
										configWithProvider,
										{
											type: "notice",
											noticeType: "status",
											displayRole: "status",
											message: notice,
											metadata: {
												kind,
												reason: kind,
												phase: "nudge",
												attempt,
											},
										},
									);
									return message;
								}
							}
							return undefined;
						},
					}
				: runtime.completionPolicy;
		// The checklist's mid-run reminders, delivered after a turn's tools.
		const existingAfterToolsReminder =
			runtime.completionPolicy?.afterToolsReminder;
		const checklistReminder = taskGraphTracker;
		const completionPolicyWithChecklistCloseOut = checklistReminder
			? {
					...completionPolicyWithGuards,
					afterToolsReminder: () =>
						existingAfterToolsReminder?.() ??
						checklistReminder.takePendingReminder(),
				}
			: completionPolicyWithGuards;
		// The change protocol, where the user has asked for it. It settles at the
		// boundary rather than through a guard because it decides by running a
		// command, and because a transaction has to be judged on the deliberate
		// way a run ends as well as the silent one.
		let pendingAtomicStatus: { armed: boolean; message: string } | undefined;
		// Declared here and built below, once the escalation session has said
		// whether there is an expert to offer. The protocol's own events reach it
		// through this binding, and a transaction boundary can be emitted while
		// the protocol is still being constructed.
		let struggleDetector: StruggleDetector | undefined;
		// Same late binding, for the same reason: the offer is only known once
		// the escalation session has resolved whether there is an expert.
		let offerExpertOnLastTransaction: (() => string | undefined) | undefined;
		/** Where the run is, for an assessment asked for mid-turn. */
		let struggleIteration = 0;
		// The escalation's own state, built before the change protocol because
		// the protocol has to be told about it. `read_files` can only be widened
		// once, and during a hand-over there are two file histories in play --
		// the base model's transaction and the expert's writes -- so one
		// decoration has to answer for both. Only the host knows both exist.
		const expertRevisions = createExpertRevisions();
		// The base model keeps its turn while the expert works, alternating with
		// it. Off is the hand-over this feature started as: the base blocked
		// inside `escalate` until the delivery, which costs no model swaps on a
		// machine that holds one at a time.
		const standDown =
			configWithProvider.escalation?.alternateWithBase === true
				? createStandDown()
				: undefined;
		// Relayed while the work happens, unless the user asked for silence. A
		// base that is told nothing still stands down, still reads, still runs
		// the check -- it simply waits for the delivery rather than following.
		const expertNotes =
			standDown && configWithProvider.escalation?.relayNothing !== true
				? createExpertNotes()
				: undefined;
		// The escalation guards, run on the expert instead of on the base. They
		// only ever produce a note: the base model is the one that decides
		// whether the expert is going in circles, because it is the one that
		// can read what the expert actually changed.
		// Messages from the base model to a still-working expert. Gated on the
		// notes for the same reason the guards are: "relay nothing" turns off
		// the supervision, and a channel nobody is watching over is not one.
		const expertMailbox = expertNotes ? createExpertMailbox() : undefined;
		const expertGuards = expertNotes
			? createExpertGuards({
					onVerdict: (verdict) => expertNotes.noteGuard(verdict.text),
				})
			: undefined;
		const atomicProtocol = await createAtomicProtocolSession({
			...(standDown
				? {
						revisionOverlay: {
							source: {
								get pending() {
									return expertRevisions.source.pending;
								},
								get transaction() {
									return expertRevisions.source.transaction;
								},
								get revisions() {
									return expertRevisions.source.log;
								},
							},
							wording: ESCALATION_REVISION_WORDING,
							live: () => standDown.engaged,
						},
					}
				: {}),
			// The workspace before the working directory, unlike the shell: a
			// rollback that covers less than the model can reach is not a rollback,
			// and the workspace is the wider of the two wherever they differ.
			workspaceRoot:
				configWithProvider.workspaceRoot ??
				configWithProvider.cwd ??
				process.cwd(),
			config: configWithProvider.atomicProtocol,
			// Shared, not made: the transaction becomes one consumer of the
			// session's history rather than the thing it is defined against.
			revisions: sessionRevisions.log,
			logger: {
				log: (message) => configWithProvider.logger?.log?.(message),
			},
			describeLastTransaction: () => offerExpertOnLastTransaction?.(),
			// Whether it engaged, in the same place the verdicts go. A protocol
			// that stood down because nothing in the workspace can judge a
			// change is doing what it was asked to; from the chat it is
			// indistinguishable from one that is broken.
			//
			// Held, not dispatched: this runs inside `startSession`, and a host
			// that routes events to its current session has none yet. Sent on
			// the first turn instead.
			onStatus: (status) => {
				pendingAtomicStatus = status;
			},
			// The verdict goes to the user, not only to the log. A transaction
			// that was discarded put every file back, and a run where that
			// happened three times and finished looks — in the transcript alone —
			// exactly like one that got it right first time.
			onEvent: (event) => {
				// One suggestion per transaction: a second inside the same one
				// repeats a diagnosis the model has not yet had the chance to act
				// on, and the protocol's own boundary is the only honest place to
				// decide that a new attempt has started.
				if (event.type === "opened") {
					struggleDetector?.noteTransaction(event.transaction);
				}
				// The attempt is gone and the work with it. `carried` is
				// excluded because the work stayed on disk, so nothing was
				// thrown away -- a judgement rather than a measurement: it does
				// not occur once in the 282 settlements of the corpus.
				if (event.type === "settled" && !event.kept && !event.carried) {
					struggleDetector?.noteTransactionOutcome("discarded");
				}
				// An empty submission is not a verdict and is not presented as one:
				// nothing ran and nothing was put back. It still goes to the user,
				// because a transaction that absorbed one and a transaction that
				// never happened are otherwise indistinguishable in the transcript.
				if (event.type === "empty") {
					struggleDetector?.noteTransactionOutcome("empty");
					configWithProvider.logger?.debug?.(event.message);
					this.eventBridge.dispatchAgentEvent(sessionId, configWithProvider, {
						type: "notice",
						noticeType: "status",
						displayRole: "status",
						message: event.message,
						metadata: {
							kind: "atomic_empty_attempt",
							transaction: event.transaction,
							continued: event.continued,
						},
					});
					return;
				}
				// A plan the model stated in its reply is already on screen. One it
				// stated only in its reasoning is not, and asking a small model
				// again does not move it: measured on session
				// 1789032320523_q29ta, four plans, four times in reasoning, four
				// replies of zero characters. So it is shown here instead.
				if (event.type === "plan") {
					if (event.from !== "reasoning") {
						return;
					}
					this.eventBridge.dispatchAgentEvent(sessionId, configWithProvider, {
						type: "notice",
						noticeType: "status",
						displayRole: "status",
						message: `Plan for transaction ${event.transaction}:\n\n${event.plan}`,
						metadata: {
							kind: "atomic_plan",
							transaction: event.transaction,
							from: event.from,
						},
					});
					return;
				}
				if (event.type !== "settled") {
					return;
				}
				configWithProvider.logger?.debug?.(event.message);
				const restore = event.restore;
				this.eventBridge.dispatchAgentEvent(sessionId, configWithProvider, {
					type: "notice",
					noticeType: "status",
					displayRole: "status",
					message: event.message,
					metadata: {
						kind: "atomic_transaction",
						transaction: event.transaction,
						kept: event.kept,
						...(event.carried ? { carried: true } : {}),
						source: event.source,
						...(event.elapsedMs !== undefined
							? { elapsedMs: event.elapsedMs }
							: {}),
						...(event.verdict?.output ? { output: event.verdict.output } : {}),
						...(restore
							? {
									filesPutBack:
										restore.restored.length +
										restore.recreated.length +
										restore.removed.length,
								}
							: {}),
					},
				});
			},
		});
		// The escalation path: a second, costlier model that this session's own
		// can hand a stuck task to. Built unconditionally and asked to decide for
		// itself -- with no expert configured it offers no tool, which is every
		// previous build exactly.
		//
		// The expert runs on this session's toolset, after the protocol has
		// decorated it and without `escalate` itself. Two consequences, both
		// wanted: its edits land inside the open transaction and count against
		// the same change budget, and its tool calls face the same approval the
		// session's own model does. An expert editing under weaker approval than
		// the model that called it would be a hole.
		let expertTools: AgentTool[] = [];
		const escalationConnection = configWithProvider.escalation?.connection;
		// Where the expert's writes are recorded while an escalation runs.
		//
		// Built here because the tools are decorated here, and handed to the
		// escalation session because only it knows when an escalation opens and
		// when it ends. It is separate from the change protocol's log on
		// purpose: those revisions belong to the base model's transaction, and
		// the expert is not in that arrangement.
		const escalation = createEscalationSession({
			revisions: expertRevisions,
			...(standDown ? { standDown } : {}),
			...(expertNotes ? { notes: expertNotes } : {}),
			...(expertGuards ? { guards: expertGuards } : {}),
			...(expertMailbox ? { mailbox: expertMailbox } : {}),
			workspaceRoot:
				configWithProvider.workspaceRoot ??
				configWithProvider.cwd ??
				process.cwd(),
			config: configWithProvider.escalation,
			logger: {
				log: (message) => configWithProvider.logger?.log?.(message),
			},
			openExpert: async ({ onEvent }) => {
				const base = runtime.delegatedAgentConfigProvider?.getRuntimeConfig();
				if (!base || !escalationConnection) {
					throw new Error(
						"No expert is configured for this session, so there is nothing to escalate to.",
					);
				}
				// Only the fields the escalation scope actually names are taken,
				// and those are then pinned: the same rule the agents scope runs
				// under, and for the same reason -- a connection update the host
				// pushes for the session's model must not move the expert onto it.
				const overrides: Partial<DelegatedAgentConnectionConfig> = {
					providerId: escalationConnection.providerId,
					modelId: escalationConnection.modelId,
					...(escalationConnection.apiKey !== undefined
						? { apiKey: escalationConnection.apiKey }
						: {}),
					...(escalationConnection.baseUrl !== undefined
						? { baseUrl: escalationConnection.baseUrl }
						: {}),
					...(escalationConnection.headers !== undefined
						? { headers: escalationConnection.headers }
						: {}),
					...(escalationConnection.knownModels !== undefined
						? { knownModels: escalationConnection.knownModels }
						: {}),
					...(escalationConnection.providerConfig !== undefined
						? { providerConfig: escalationConnection.providerConfig }
						: {}),
					...(escalationConnection.maxToolResultChars !== undefined
						? { maxToolResultChars: escalationConnection.maxToolResultChars }
						: {}),
				};
				const configProvider = createDelegatedAgentConfigProvider(
					{ ...base, ...overrides },
					Object.keys(overrides) as (keyof DelegatedAgentConnectionConfig)[],
				);
				// The expert's own family template, where the host resolved one.
				//
				// Composed, not substituted, and the order is load-bearing. The
				// role preamble goes first: it says the caller is a model rather
				// than a user, and that what is wanted is the edit rather than a
				// suggested patch in a code block. A model handed a
				// general-purpose coding prompt first answers as if to a user,
				// which is the failure `buildExpertPrompt` exists to prevent.
				// The family text follows, and says how this family works best.
				const expertTemplate = configWithProvider.escalation?.promptTemplate;
				const expertPrompt = [
					buildExpertPrompt({
						workspaceRoot:
							configWithProvider.workspaceRoot ?? configWithProvider.cwd,
					}),
					expertTemplate?.system?.trim(),
				]
					.filter((part): part is string => Boolean(part))
					.join("\n\n");
				// And its tool descriptions. The expert holds the built-ins, and
				// a family template's `# tool:` sections are as much a part of
				// what it was written for as its system section is -- the
				// measured failures they address (shelling out to edit, a text
				// search for a symbol) are the expert's to make too.
				const expertToolsForRun = expertTemplate
					? applyPromptTemplateToTools(expertTools, expertTemplate, {}).map(
							(tool: AgentTool) => ({
								...tool,
								description: tool.description ?? "",
							}),
						)
					: expertTools;
				// Every file the expert writes, captured as it writes it. The
				// base model is told what happened in batches that describe a
				// moment already gone, so each note carries the revision its
				// file can be read at -- which is the only way a claim about a
				// file the expert has since edited twice more stays checkable.
				const expertToolsWithRevisions = withRevisionCapture(
					expertToolsForRun as AgentTool[],
					{
						source: expertRevisions.source,
						readFile: async (absolutePath: string) => {
							try {
								return await readFileFromDisk(absolutePath);
							} catch {
								// Gone, unreadable, or never there: all three are
								// "no content at this revision", which is an answer.
								return undefined;
							}
						},
					},
				);
				// Every call the expert makes becomes a note for the base
				// model. Outside the revision capture, so the revision numbers
				// it quotes are the ones the call has just written -- a note
				// that named a revision that did not exist yet would be worse
				// than no note at all.
				const expertToolsWatched = expertNotes
					? withExpertNotes(expertToolsWithRevisions as AgentTool[], {
							notes: expertNotes,
							heads: () => expertRevisions.heads(),
							relative: (absolutePath: string) => {
								const root =
									configWithProvider.workspaceRoot ??
									configWithProvider.cwd ??
									process.cwd();
								const prefix = root.endsWith("/") ? root : `${root}/`;
								return absolutePath.startsWith(prefix)
									? absolutePath.slice(prefix.length)
									: absolutePath;
							},
						})
					: expertToolsWithRevisions;
				const expert = createDelegatedAgent({
					kind: "subagent",
					prompt: expertPrompt,
					configProvider,
					tools: expertToolsWatched as AgentTool[],
					// Everything the guards read is already on this wire: the
					// reasoning they count distress and hedging over, and the
					// tool calls they count repetition over.
					onEvent: expertGuards
						? (event) => {
								expertGuards.observe(event);
								onEvent(event);
							}
						: onEvent,
					toolPolicies: bootstrap.toolPolicies,
					requestToolApproval: bootstrap.requestToolApproval,
					hookErrorMode: configWithProvider.hookErrorMode,
					// Read at the expert's own turn boundary, which is the one
					// point in its loop with no tool call open.
					...(expertMailbox
						? { consumePendingUserMessage: () => expertMailbox.take() }
						: {}),
				});
				// Saved like any delegated agent's, after every ask and on the
				// failure path. The expert used to leave no transcript at all:
				// Chris's .213 escalation thought for 70 minutes (one block was
				// 237,700 characters), died on a usage limit, and the report
				// held nothing of it to say whether it had been looping.
				return withExpertTranscript(expert, {
					start: (context) =>
						subAgentDeps.invokeBackendOptional(
							"handleSubAgentStart",
							sessionId,
							context,
						),
					end: (context) =>
						subAgentDeps.invokeBackendOptional(
							"handleSubAgentEnd",
							sessionId,
							context,
						),
				});
			},
			// Held to what the expert's endpoint will serve, which is not
			// necessarily the session's: a local server queues the request that
			// finds no free slot rather than refusing it, and says nothing while
			// it does.
			...(() => {
				const gate = escalationConnection
					? runtime.delegatedAgentConfigProvider
							?.getRuntimeConfig()
							.slotGates?.for(
								agentEndpointKey({
									providerId: escalationConnection.providerId,
									baseUrl: escalationConnection.baseUrl,
								}),
							)
					: undefined;
				return gate ? { gate } : {};
			})(),
			// The open transaction, read at hand-over rather than captured: the
			// expert is called turns after this session was built, and which
			// transaction is open by then is the whole point of telling it.
			readTransaction: () => {
				const controller = atomicProtocol?.controller;
				if (!controller || controller.transaction === 0) {
					return undefined;
				}
				return {
					transaction: controller.transaction,
					maxChanges:
						configWithProvider.atomicProtocol?.maxChanges ??
						DEFAULT_MAX_CHANGES,
					maxTransactions:
						configWithProvider.atomicProtocol?.maxTransactions ??
						DEFAULT_MAX_TRANSACTIONS,
					...(controller.oracle ? { oracle: controller.oracle } : {}),
					history: controller.outcomes,
				};
			},
			// The harness's own reading, computed beside the model's account of
			// itself rather than instead of it. The model's account is the one
			// piece of evidence it has an interest in, and a disagreement between
			// the two is worth reading on its own.
			assess: async (context) => {
				const controller = atomicProtocol?.controller;
				const outcomes = controller?.outcomes ?? [];
				// Complexity is a tiebreaker, so it is asked for last and never
				// waited on for long: a grammar that will not load, a file that
				// will not parse and a language nothing ships a grammar for all
				// answer the same way, which is silence.
				const complexity = (
					await describeFilesInPlay(
						context.files,
						configWithProvider.workspaceRoot ?? configWithProvider.cwd,
					)
				).lines;
				const measured: EscalationAssessmentInput = {
					...(complexity.length > 0 ? { complexity } : {}),
					...(struggleIteration > 0 ? { iteration: struggleIteration } : {}),
					...(struggleDetector
						? { signals: struggleDetector.signalsAt(struggleIteration) }
						: {}),
					...(controller && controller.transaction > 0
						? {
								transactions: {
									opened: controller.transaction,
									discarded: outcomes.filter(
										(outcome) => !outcome.kept && !outcome.carried,
									).length,
									carried: outcomes.filter((outcome) => outcome.carried).length,
								},
							}
						: {}),
					...(forcedEscalation?.spent ? { guardStoodDown: true } : {}),
				};
				// An outside scorer's reading, where the host has one. Asked
				// after the counts so it can read them, and bounded: the user is
				// waiting on this escalation, and a scorer that is down or slow
				// must cost the assessment its lines, never the hand-over.
				const appraise = configWithProvider.escalation?.appraise;
				if (!appraise) {
					return buildEscalationAssessment(measured);
				}
				const appraisal = await withinDeadline(
					appraise({
						task:
							this.sessions.get(sessionId)?.pendingPrompt ?? manifest.prompt,
						...(context.goal ? { goal: context.goal } : {}),
						...(context.reason ? { reason: context.reason } : {}),
						measured: buildEscalationAssessment(measured) ?? "",
					}),
					ESCALATION_APPRAISAL_TIMEOUT_MS,
				);
				return buildEscalationAssessment({
					...measured,
					...(appraisal?.length ? { appraisal } : {}),
				});
			},
			// Putting it to the user, where the host set `requireApproval` and
			// gave this session somewhere to ask.
			...(configWithProvider.escalation?.approve
				? { approve: configWithProvider.escalation.approve }
				: {}),
			// The task as the user stated it. The session's own record of it,
			// not the manifest's: an interactive session is created before the
			// user has said anything, and its prompt arrives on the first turn.
			readTask: () =>
				this.sessions.get(sessionId)?.pendingPrompt ?? manifest.prompt,
			// The user's own words, taken from the same queue the turn boundary
			// drains. Drained here because that boundary will not come round
			// while the expert is working: the base model is blocked inside the
			// tool call, so a steering message written about the escalation
			// would otherwise be delivered after it had finished.
			takeSteering: () =>
				this.pendingPromptsController.consumeSteer(sessionId)?.prompt,
			// The same registry `restore_file` retires reads through. The expert
			// moves lines the base model has read, and this host owns the
			// receipts that the read-before-edit guard is built on.
			...(configWithProvider.atomicProtocol?.forgetReads
				? { forgetReads: configWithProvider.atomicProtocol.forgetReads }
				: {}),
			// The exchange goes in the chat, not only in the log. The user is
			// paying for this model and is entitled to read what it was asked and
			// what it answered, beside the work it produced.
			onEvent: (event) => {
				if (event.type === "escalation_started") {
					this.eventBridge.dispatchAgentEvent(sessionId, configWithProvider, {
						type: "notice",
						noticeType: "status",
						displayRole: "status",
						message: `Escalation ${event.index} of ${event.of}: the task has been handed to the expert.\n\n${event.brief}`,
						metadata: {
							kind: "escalation_started",
							index: event.index,
							of: event.of,
							brief: event.brief,
						},
					});
					return;
				}
				if (event.type === "expert_said") {
					this.eventBridge.dispatchAgentEvent(sessionId, configWithProvider, {
						type: "notice",
						noticeType: "status",
						displayRole: "status",
						message: event.text,
						metadata: {
							kind:
								event.kind === "thinking"
									? "expert_thinking"
									: "expert_message",
							index: event.index,
							of: event.of,
							// No usage here, deliberately. The turn's spend is
							// reported once on the progress row and again on the
							// delivery that replaces it; a third copy riding on
							// the transcript would be added to both.
						},
					});
					return;
				}
				if (event.type === "expert_progress") {
					this.eventBridge.dispatchAgentEvent(sessionId, configWithProvider, {
						type: "notice",
						noticeType: "status",
						displayRole: "status",
						message: `The expert is working: ${event.toolCalls} tool call${
							event.toolCalls === 1 ? "" : "s"
						} so far.`,
						metadata: {
							kind: "expert_progress",
							index: event.index,
							of: event.of,
							toolCalls: event.toolCalls,
							...(event.lastTool ? { lastTool: event.lastTool } : {}),
							// Carried the same way the delivery carries its own, so
							// the task header's expert line ticks while the expert
							// is working rather than jumping at the end. The row is
							// replaced by the delivery, so nothing is counted twice.
							usage: {
								inputTokens: event.usage.inputTokens,
								outputTokens: event.usage.outputTokens,
								generateTokens: event.usage.generateTokens,
								generateMs: event.usage.generateMs,
								wallMs: event.usage.wallMs,
								requests: event.usage.requests,
							},
						},
					});
					return;
				}
				if (event.type === "expert_asked") {
					this.eventBridge.dispatchAgentEvent(sessionId, configWithProvider, {
						type: "notice",
						noticeType: "status",
						displayRole: "status",
						message: event.message,
						metadata: { kind: "escalation_message" },
					});
					return;
				}
				if (event.type === "escalation_failed") {
					this.eventBridge.dispatchAgentEvent(sessionId, configWithProvider, {
						type: "notice",
						noticeType: "status",
						displayRole: "status",
						message: event.limitReached
							? `The expert stopped: its account reached its usage limit. ${event.reason}`
							: `The expert's run failed: ${event.reason}`,
						metadata: {
							kind: "escalation_failed",
							index: event.index,
							of: event.of,
							reason: event.reason,
							changed: event.changed,
							limitReached: event.limitReached,
							// Takes the progress row over, like a delivery: the
							// turn's spend is counted once, from here.
							...(event.usage
								? {
										usage: {
											inputTokens: event.usage.inputTokens,
											outputTokens: event.usage.outputTokens,
											generateTokens: event.usage.generateTokens,
											generateMs: event.usage.generateMs,
											wallMs: event.usage.wallMs,
											requests: event.usage.requests,
										},
									}
								: {}),
						},
					});
					return;
				}
				if (event.type === "expert_replied") {
					this.eventBridge.dispatchAgentEvent(sessionId, configWithProvider, {
						type: "notice",
						noticeType: "status",
						displayRole: "status",
						message: event.reply,
						metadata: {
							kind: "expert_reply",
							changed: event.changed,
							// What the expert cost, carried on the message rather
							// than summed by the host: the task header's expert row
							// is built from these, and a second model's spend that
							// is folded into the session's answers no question
							// anybody has about a metered account.
							usage: {
								inputTokens: event.usage.inputTokens,
								outputTokens: event.usage.outputTokens,
								generateTokens: event.usage.generateTokens,
								generateMs: event.usage.generateMs,
								wallMs: event.usage.wallMs,
								requests: event.usage.requests,
							},
						},
					});
					return;
				}
				this.eventBridge.dispatchAgentEvent(sessionId, configWithProvider, {
					type: "notice",
					noticeType: "status",
					displayRole: "status",
					message: event.held
						? "The expert conversation is on hold. It keeps its context, so a second escalation costs a message rather than the whole exchange again."
						: "The expert conversation is closed and its slot released.",
					metadata: {
						kind: "escalation_ended",
						held: event.held,
						usage: {
							inputTokens: event.usage.inputTokens,
							outputTokens: event.usage.outputTokens,
							generateTokens: event.usage.generateTokens,
							generateMs: event.usage.generateMs,
							wallMs: event.usage.wallMs,
							requests: event.usage.requests,
						},
					},
				});
			},
		});
		// The protocol's own tools, added after it is built because whether
		// there are any depends on what the workspace turned out to hold. They
		// go on last deliberately: `propose_check` carries no checklist and is
		// not wrapped, because it is a question to the user rather than a step
		// in the work, and `restore_file` undoes work rather than doing any.
		// `decorateTools` then goes over the whole list, because the one thing
		// the protocol adds to an existing tool -- reading a file as the open
		// transaction found it -- has to reach the built-ins as well as these.
		const toolsWithProtocol = atomicProtocol
			? atomicProtocol.decorateTools([...tools, ...atomicProtocol.tools])
			: // No protocol, so nothing else is going to record what the writing
				// tools do, and nothing else is going to offer a way back. This
				// is the case the decoupling exists for: the history, the
				// ledger's file addresses, the retention rule and `restore_file`
				// all work with the protocol off. Only one of the two branches
				// ever runs -- the protocol's own decoration wraps the same list
				// against the same log and adds its own `restore_file`, and doing
				// both would record every write twice and offer the tool twice.
				revisionsEnabled
				? sessionRevisions.decorate([
						...tools,
						// The history is kept either way; a provider whose Tools
						// section switches `restore_file` off is not offered it.
						...sessionRevisions.tools.filter(
							(tool) =>
								!(
									bootstrap.config.providerConfig?.tools?.disabled ?? []
								).includes(tool.name),
						),
					])
				: // Checkpoints off and no protocol: nothing records the
					// writing tools, and a session that cannot delegate is
					// offered no way back, which is what the switch says it
					// does. One that can delegate still receives its agents'
					// work in the log -- their changes arrive only as revisions
					// -- so reading and adopting a revision stay offered there;
					// without them that work was unreachable. Its own writes
					// are still not recorded, so a revision it can reach is
					// always an agent's.
					tools.some((tool) => DELEGATING_TOOL.test(tool.name))
					? sessionRevisions.decorateReads([
							...tools,
							...sessionRevisions.tools,
						])
					: tools;
		// The expert gets the session's tools WITHOUT the change protocol, and
		// less the tool that reached it. Set before the session's own list is
		// extended: an expert that could escalate would escalate to itself.
		//
		// Why the protocol is withheld, which is a correction rather than a
		// design. It used to get `toolsWithProtocol` -- the whole decorated list
		// -- and that handed it `submit_transaction`, described two hundred
		// lines above as the only tool here that commits. The transaction is the
		// BASE model's: its budget, its plan rows, its record of what has been
		// tried, and its rollback. An expert holding those can close a
		// transaction the base has not finished, put back work the base meant to
		// keep, or write plan items into somebody else's plan. None of that is
		// the expert refusing to follow a rule; it is the expert being given
		// controls that were never about it.
		//
		// It is not a loss of capability either. The protocol's own framing --
		// "as this transaction opened", a budget of declared changes, a record
		// to submit -- describes an arrangement the expert is not in. What the
		// expert needs to check its work is `check_file` and `run_commands`, and
		// both are built-ins that stay.
		//
		// Cast because the session's list is a union of tools with their own
		// input types and the delegated-agent builder takes the erased one; the
		// runtime reads them through the same `execute` either way.
		// Of the lead's agent tools the expert keeps `agents_status` only
		// (lead-agent-control spec): it may look at the lead's agents, and
		// acting on them stays the lead's.
		expertTools = (tools as AgentTool[]).filter(
			(tool) => !LEAD_CONTROL_TOOL_NAMES.has(tool.name),
		);
		// The struggle detector and the offer it earns.
		//
		// Built only where an expert is configured: the diagnosis is worth
		// nothing on its own, and a session with nowhere to escalate to would
		// pay to compute an offer it could not make. Where there is no expert
		// this is every previous build, tool for tool.
		// The terminal guards, given somewhere to go. 40 of the 88 failures in
		// the study behind this were ended by the repeated-call loop guard, which
		// ended 3 of 243 successes: a run that reaches one of these is over, so
		// spending it on the expert costs nothing that was not already lost.
		const forcedEscalation =
			escalation.tools.length > 0
				? createForcedEscalation({
						remaining: () => escalation.remaining,
						stop: (message) => {
							configWithProvider.logger?.log?.(`[Escalation] ${message}`);
							this.sessions.get(sessionId)?.agent.abort(new Error(message));
						},
						logger: {
							log: (message) => configWithProvider.logger?.log?.(message),
						},
					})
				: undefined;
		// The last transaction, where the offer is worth most: there is still an
		// attempt open to hold whatever the expert does, which is exactly what
		// the run has just proved it needs.
		offerExpertOnLastTransaction = () => {
			const remaining = escalation.remaining;
			return remaining > 0
				? describeEscalationOffer({
						diagnosis:
							"This is the last transaction this task gets. Whatever it ends as is what the run ends as.",
						remaining,
					})
				: undefined;
		};
		const struggleSuggestion = createPendingSuggestion();
		// Whether there is a cheap remedy to name. `spawn_agent` off, or an
		// endpoint that serves one request at a time, and there is not.
		const canDelegate =
			configWithProvider.enableSpawnAgent !== false &&
			delegationCanRunInParallel({
				maxConcurrentAgents: configWithProvider.maxConcurrentAgents,
				nodes: resolveSessionAgentNodes(configWithProvider),
			});
		// An expert is no longer the only thing worth supervising a run for.
		// The detector used to be gated on one existing, which meant a session
		// with no expert got no struggle supervision of any kind -- including
		// the nudge, which never needed the escalation budget. It now runs
		// wherever it has something to suggest, and the offer keeps its own
		// `remaining <= 0` guard below.
		const struggleSupervised = escalation.tools.length > 0 || canDelegate;
		struggleDetector = struggleSupervised
			? new StruggleDetector(configWithProvider.escalation?.struggleThresholds)
			: undefined;
		const struggleFeed = struggleDetector
			? createStruggleFeed(struggleDetector, (verdict) => {
					const remaining = escalation.remaining;
					if (!verdict.message) {
						return;
					}
					if (verdict.kind === "nudge") {
						// Held asynchronously: reading the files is the only part
						// of this that touches a disk, and a nudge is not worth
						// making the turn boundary wait. If it lands after the
						// next tool result has already gone out it rides on the
						// one after that, which is a turn late and still in time.
						void describeFilesInPlay(
							verdict.files,
							configWithProvider.workspaceRoot ?? configWithProvider.cwd,
						).then(({ lines, high, broken }) => {
							// S6: the task it is stuck on, joined to the same message.
							const onTheBoard = taskGraphTracker?.noteStruggle();
							const nudge = describeEscalationNudge({
								diagnosis: verdict.message as string,
								complexity: lines,
								high,
								broken,
								...(verdict.reason ? { reason: verdict.reason } : {}),
								canDelegate,
								remaining,
							});
							struggleSuggestion.hold(
								onTheBoard ? `${nudge}\n\n${onTheBoard}` : nudge,
							);
							// On the event stream as well as in the model's next
							// tool result. The suggestion is what the model reads;
							// this is what anyone tuning the thresholds reads, and
							// without it a finished run says nothing about whether
							// the detector fired -- which is why its numbers were
							// the only ones in the system with no corpus behind
							// them.
							this.eventBridge.dispatchAgentEvent(
								sessionId,
								configWithProvider,
								{
									type: "notice",
									noticeType: "status",
									displayRole: "status",
									message: "the run has the shape of a stuck one",
									metadata: {
										kind: "struggle",
										phase: "nudge",
										...(verdict.reason ? { reason: verdict.reason } : {}),
										remaining,
										high,
										broken,
									},
								},
							);
						});
						return;
					}
					// Never an offer the budget would refuse: a model that takes
					// the advice and is turned down is worse off than one that
					// was never given it.
					if (remaining <= 0) {
						return;
					}
					const offer = describeEscalationOffer({
						diagnosis: verdict.message,
						remaining,
					});
					configWithProvider.logger?.debug?.(`[Escalation] ${verdict.message}`);
					this.eventBridge.dispatchAgentEvent(sessionId, configWithProvider, {
						type: "notice",
						noticeType: "status",
						displayRole: "status",
						message:
							"the run has the shape of a stuck one — the expert was offered",
						metadata: {
							kind: "struggle",
							phase: "offer",
							...(verdict.reason ? { reason: verdict.reason } : {}),
							remaining,
						},
					});
					struggleSuggestion.hold(offer);
				})
			: undefined;
		const toolsWithEscalation = struggleSupervised
			? withStruggleSuggestion(
					escalation.tools.length > 0
						? [...toolsWithProtocol, ...escalation.tools]
						: toolsWithProtocol,
					struggleSuggestion,
				)
			: toolsWithProtocol;
		// The stand-down goes on last, so it refuses before any other
		// decoration runs. A write that reaches the check-first gate or the
		// revision capture has already been allowed, and the whole point is
		// that while the expert has the pen nothing of the base model's
		// reaches disk.
		const toolsWithStandDown = standDown
			? withStandDown(toolsWithEscalation, standDown)
			: toolsWithEscalation;
		const completionPolicyWithProtocol = atomicProtocol
			? {
					...completionPolicyWithChecklistCloseOut,
					onCompletionAttempt: (context: { text?: string; forced?: boolean }) =>
						atomicProtocol.onCompletionAttempt(context),
					describeUnstartedWork: () => atomicProtocol.describeUnstartedWork(),
				}
			: completionPolicyWithChecklistCloseOut;
		const extensions = runtime.extensions ?? bootstrap.extensions;
		const explicitInitialCompactionState = startInput.initialCompactionState;
		let activeSessionRef: ActiveSession | undefined;
		const rawInitialCompactionState =
			explicitInitialCompactionState ?? resumedCompactionState;
		// Resuming an imported session summarizes the foreign transcript before
		// the model sees it. The summary persists to the compaction sidecar and
		// the policy stands down once that sidecar projects, so it applies once
		// per session and again only if the sidecar has gone stale.
		const importedFrom = isReadOnlyResumeStart
			? readImportedFromMetadata(manifest.metadata)
			: undefined;
		const compactForTurn = importedFrom
			? createImportedHistoryCompactionPrepareTurn({
					config: configWithProvider,
					importedFrom: importedFrom.tool,
					next: compact,
				})
			: compact;
		// A compaction sidecar must keep projecting into the working context even
		// when auto-compaction is disabled (`compact` undefined): manual /compact
		// persists a sidecar and promises the next turn will use it. The
		// state-aware prepareTurn handles `compact: undefined` by projecting the
		// existing state without re-compacting, and no-ops when no state exists.
		const initialCompactionState = rawInitialCompactionState
			? {
					...rawInitialCompactionState,
					conversation_id:
						rawInitialCompactionState.conversation_id?.trim() || sessionId,
				}
			: undefined;
		// Never diagnose across a compaction. It is normal for a long task --
		// 545 occurrences in the corpus this was built from -- and the reasoning
		// the detector's window was counting is no longer in the conversation,
		// so the model would be reading a diagnosis of something it can no
		// longer see.
		let seenCompactionGeneration = 0;
		const prepareTurn = createCappedThinkingPrepareTurn(
			createCompactionStateAwarePrepareTurn({
				compact: compactForTurn,
				getState: () => activeSessionRef?.compactionState,
				logger: configWithProvider.logger,
				saveState: async (state, sourceMessages) => {
					const activeSession = activeSessionRef;
					if (!activeSession) return;
					const stateForSession = {
						...state,
						conversation_id: activeSession.sessionId,
					};
					const generation = latestCompactionGeneration(stateForSession);
					if (generation > seenCompactionGeneration) {
						seenCompactionGeneration = generation;
						struggleDetector?.noteCompaction();
						taskGraphTracker?.noteCompaction();
					}
					try {
						// Validate against the exact messages the state's hash was
						// computed from. Mid-turn, `agent.getMessages()` (the
						// conversation store) can legally differ from the runtime's
						// working transcript, so validating against the store would
						// spuriously reject the write.
						const result = await this.persistActiveSessionCompactionState(
							activeSession,
							stateForSession,
							sourceMessages,
						);
						if (!result.updated) {
							configWithProvider.logger?.debug?.(
								"Skipped stale session compaction state",
								{
									sessionId: activeSession.sessionId,
									sourceMessageCount: stateForSession.source_message_count,
								},
							);
						}
					} catch (error) {
						configWithProvider.logger?.error?.(
							"Failed to persist session compaction state",
							{ sessionId: activeSession.sessionId, error },
						);
						captureSdkError(configWithProvider.telemetry, {
							component: "core",
							operation: "session.persist_compaction_state",
							severity: "warn",
							handled: true,
							error,
							context: {
								sessionId: activeSession.sessionId,
								providerId: configWithProvider.providerId,
								modelId: configWithProvider.modelId,
							},
						});
					}
				},
			}),
			leadCappedThinkingConfig,
		);

		const agentConfig = {
			distinctId: this.distinctId,
			sessionId,
			providerId: providerConfig.providerId,
			modelId: providerConfig.modelId,
			apiKey: providerConfig.apiKey,
			baseUrl: providerConfig.baseUrl,
			headers: providerConfig.headers,
			onAuthError,
			knownModels: providerConfig.knownModels,
			providerConfig,
			thinking: configWithProvider.thinking,
			reasoningEffort:
				configWithProvider.reasoningEffort ?? providerConfig.reasoningEffort,
			thinkingBudgetTokens: configWithProvider.thinkingBudgetTokens,
			maxTokensPerTurn: configWithProvider.maxTokensPerTurn,
			maxToolResultChars: configWithProvider.maxToolResultChars,
			// The pinned one. Left off this list, the lead's model and message
			// builder never saw it: a `text` session was recorded as `text` and
			// sent JSON.
			toolResultFormat: configWithProvider.toolResultFormat,
			// Off this list too, so a council session's "never rewrite a read"
			// held for its agents and not for the lead, whose history is the
			// one the council reviews.
			staleReadRewrites: configWithProvider.staleReadRewrites,
			temperature: configWithProvider.temperature,
			systemPrompt: configWithProvider.systemPrompt,
			maxIterations: configWithProvider.maxIterations,
			execution: configWithProvider.execution,
			// Records the tools of each lead turn for the API tab's Tools
			// section, whether or not compaction runs.
			prepareTurn: withToolSurfaceRecording(prepareTurn, {
				providerId: providerConfig.providerId,
				modelId: providerConfig.modelId,
				sessionId,
			}),
			condenseDiscardedReasoning: condenseLeadDiscardedReasoning,
			// The lead waits out a refusal as its agents do. It had no way to:
			// woken beside an agent that held the server's only window, its
			// turn was refused once and the run ended on "admission rejected"
			// with the agent's work unread (pandorum, 2026-10-12, twice in one
			// run). Refusals only -- see `recoverTurnFaultKinds`.
			recoverTurnFault: createTurnFaultRecovery({
				label: "lead",
				baseUrl: () => providerConfig.baseUrl,
				headers: () => providerConfig.headers,
				...(configWithProvider.logger
					? { logger: configWithProvider.logger }
					: {}),
			}),
			recoverTurnFaultKinds: ["refusal"],
			tools: toolsWithStandDown,
			modelTools: runtime.modelTools,
			hooks: bootstrap.hooks,
			extensions,
			hookErrorMode: configWithProvider.hookErrorMode,
			initialMessages: bootstrap.effectiveInput.initialMessages,
			userFileContentLoader: loadUserFileContent,
			toolPolicies: bootstrap.toolPolicies,
			...(runtime.unavailableToolReasons
				? { unavailableToolReasons: runtime.unavailableToolReasons }
				: {}),
			requestToolApproval: bootstrap.requestToolApproval
				? async (request) => {
						const requestToolApproval = bootstrap.requestToolApproval;
						const liveSession = this.sessions.get(sessionId);
						if (liveSession) {
							await this.markTurnPending(liveSession);
						}
						try {
							if (!requestToolApproval) {
								return {
									approved: false,
									reason: "Tool approval callback is not configured.",
								};
							}
							return await requestToolApproval(request);
						} finally {
							const currentSession = this.sessions.get(sessionId);
							if (currentSession?.status === "pending") {
								await this.markTurnRunning(currentSession);
							}
						}
					}
				: undefined,
			telemetry: configWithProvider.telemetry,
			// Both terminal guards arrive here: the consecutive-mistake limit at
			// 6/6, and the repeated-call loop guard's second hard verdict, which
			// reaches the tracker with `forced` set. The offer is made once and
			// the host's own decision is asked for every time after it.
			onConsecutiveMistakeLimitReached: forcedEscalation
				? async (context: ConsecutiveMistakeLimitContext) => {
						const offer = forcedEscalation.decide({
							guard: context.forced
								? "The repeated-call loop guard"
								: "The consecutive-mistake limit",
							...(context.details ? { diagnosis: context.details } : {}),
						});
						return (
							offer ??
							(await configWithProvider.onConsecutiveMistakeLimitReached?.(
								context,
							)) ?? { action: "stop" as const }
						);
					}
				: configWithProvider.onConsecutiveMistakeLimitReached,
			// Every text a guard removes, kept beside the transcript it was taken
			// out of: one JSON line per cut, so a cut can be read back and checked.
			onLoopCut: (cut: LoopCutRecord) =>
				appendLoopCut(join(sessionDir, `${sessionId}.cuts.jsonl`), cut),
			// The other terminal guard, on the same terms: the escalation offer
			// first, then the host's own decision. Until 4.100.266 the host's hook
			// was never forwarded, so a runner answering `continue` was not asked.
			onReasoningLoopLimitReached: forcedEscalation
				? async (context: ReasoningLoopLimitContext) =>
						forcedEscalation.decide({
							guard: "The reasoning-loop guard",
							diagnosis: context.diagnosis,
						}) ??
						(await configWithProvider.onReasoningLoopLimitReached?.(
							context,
						)) ?? {
							action: "stop" as const,
						}
				: configWithProvider.onReasoningLoopLimitReached,
			completionPolicy: completionPolicyWithProtocol,
			consumePendingUserMessage: async () => {
				// Standing down happens here and nowhere else. This runs after
				// the previous turn's tool results and before the next model
				// request, which is the only point in the loop where no tool call
				// is open -- and a discarded transaction puts files back, which
				// would otherwise land underneath a call that is writing one.
				//
				// Ahead of the steer queue rather than behind it: the notice says
				// what the files on disk now are, and a message read before it
				// would be read against a workspace that no longer exists.
				if (this.pendingAtomicDisengage.delete(sessionId)) {
					const notice = await this.sessions
						.get(sessionId)
						?.atomicProtocol?.disengage();
					if (notice) {
						return formatModePrompt(notice, configWithProvider.mode);
					}
				}
				const entry = this.pendingPromptsController.consumeSteer(sessionId);
				return entry
					? formatModePrompt(
							entry.prompt,
							entry.mode ?? configWithProvider.mode,
						)
					: undefined;
			},
			// The describer and the rule that it runs on every turn, which is the
			// whole of the vision-model feature from this layer's point of view.
			//
			// This object is an explicit list with no spread, so a field a host
			// sets on the session config and nobody copies here is dropped in
			// silence — the same way `condenseDiscardedReasoning` was, one layer
			// further in. Both of these were dropped, so the describer was built,
			// logged as installed, and then never called: the image went to the
			// session's model, which is exactly what configuring a vision model is
			// supposed to prevent. Measured through the CLI with a real image and a
			// real vision model — `[Vision] Describer installed`, no describe call,
			// and the image still in the transcript at request time.
			describeImages: configWithProvider.describeImages,
			alwaysDescribeImages: configWithProvider.alwaysDescribeImages,
			logger: runtime.logger ?? configWithProvider.logger,
			extensionContext: configWithProvider.extensionContext,
			onEvent: (event: AgentEvent) => {
				// Before the dispatch, so a listener that throws cannot cost the
				// detector the turn it was counting.
				if (event.type === "iteration_start") {
					struggleIteration = event.iteration;
				}
				struggleFeed?.observe(event);
				forcedEscalation?.observe(event);
				this.eventBridge.dispatchAgentEvent(
					sessionId,
					configWithProvider,
					event,
				);
			},
		} as AgentConfig;
		// What the person changed on the task board while no run was under way
		// reaches the model with the next run's first request (mid-run changes
		// ride the after-tools reminder instead).
		// Captured now: the hooks object is replaced below, and a lookup at run
		// time would find this wrapper and call itself.
		const baseBeforeRun = agentConfig.hooks?.beforeRun;
		const beforeRunWithBoardEdits = taskGraphTracker
			? async (
					context: Parameters<
						NonNullable<NonNullable<AgentConfig["hooks"]>["beforeRun"]>
					>[0],
				) => {
					const base = await baseBeforeRun?.(context);
					const note = taskGraphTracker.takeRunStartNote();
					if (!note) return base;
					return {
						...base,
						appendContext: [base?.appendContext, note]
							.filter(Boolean)
							.join("\n\n"),
					};
				}
			: baseBeforeRun;
		// The Library, asked again when the model looks something up on the
		// web: its own question is the clearest statement of what it needs, and
		// it comes mid-task, where no message from the user does (pandorum,
		// 2026-12-01: 7 fetches for Godot answers the user's Godot shelf held).
		// The passages follow that round's tool results.
		const baseAfterTool = agentConfig.hooks?.afterTool;
		const afterToolWithLibrary = configWithProvider.recallLibrary
			? async (ctx: Parameters<NonNullable<typeof baseAfterTool>>[0]) => {
					const base = await baseAfterTool?.(ctx);
					if (base?.stop || !LIBRARY_LOOKUP_TOOLS.has(ctx.toolCall.toolName)) {
						return base;
					}
					const liveSession = this.sessions.get(sessionId);
					const recallLibrary = liveSession?.config.recallLibrary;
					const query = lookupQuery(ctx.input);
					if (!liveSession || !recallLibrary || !query) return base;
					const recalled = await recallLibrary({
						query,
						trigger: "lookup",
						cwd: liveSession.config.cwd,
						sessionId,
						inConversation: libraryPassageIds(
							messageTexts(liveSession.agent.getMessages()),
						),
						contextWindow:
							liveSession.config.contextWindow ??
							liveSession.config.knownModels?.[liveSession.config.modelId]
								?.contextWindow,
					}).catch(() => undefined);
					if (recalled?.summary) {
						this.eventBridge.dispatchAgentEvent(sessionId, liveSession.config, {
							type: "notice",
							noticeType: "status",
							displayRole: "status",
							message: recalled.summary,
							metadata: { kind: "library_recall" },
						});
					}
					if (!recalled?.context) return base;
					return {
						...base,
						appendContext: [base?.appendContext, recalled.context]
							.filter(Boolean)
							.join("\n\n"),
					};
				}
			: baseAfterTool;
		agentConfig.hooks = {
			...agentConfig.hooks,
			...(beforeRunWithBoardEdits
				? { beforeRun: beforeRunWithBoardEdits }
				: {}),
			...(afterToolWithLibrary ? { afterTool: afterToolWithLibrary } : {}),
			onEvent: async (event) => {
				await bootstrap.hooks?.onEvent?.(event);
				if (event.type !== "assistant-message") return;
				const liveSession = this.sessions.get(sessionId);
				if (!liveSession) return;
				const messages = liveSession.agent.getMessages();
				try {
					await this.invoke<void>(
						"persistSessionMessages",
						sessionId,
						messages,
						configWithProvider.systemPrompt,
					);
				} catch (error) {
					configWithProvider.logger?.error?.(
						"Failed to persist session messages after assistant response",
						{ sessionId, error },
					);
					captureSdkError(configWithProvider.telemetry, {
						component: "core",
						operation: "session.persist_messages_after_assistant_response",
						error,
						severity: "warn",
						handled: true,
						context: {
							sessionId,
							providerId: configWithProvider.providerId,
							modelId: configWithProvider.modelId,
						},
					});
				}
			},
		};
		const agent = this.createAgentInstance(agentConfig);
		if (agentConfig.onEvent) {
			agent.subscribeEvents(agentConfig.onEvent);
		}
		this.sideTurnConfigs.set(sessionId, agentConfig as AgentConfig);
		// A wait on the agents that begins with a steer already queued ends at
		// once: the steer is read at the boundary right after.
		roundsFor(sessionId).messageWaiting = () =>
			this.sessions
				.get(sessionId)
				?.pendingPrompts.some(
					(entry) =>
						entry.delivery === "steer" &&
						(entry as { noteKind?: string }).noteKind !== "queued",
				) === true;
		// Agents stuck for a long time are reported to the lead (see
		// `agent-trouble.ts`): in a side turn while its round runs, where it
		// may stop them and take their tasks back; queued otherwise.
		this.leadNudgeUnsubscribes.get(sessionId)?.();
		this.leadNudgeUnsubscribes.set(
			sessionId,
			onLeadNudge(sessionId, (text, options) =>
				this.nudgeLead(sessionId, text, options),
			),
		);
		// A round the lead did not wait for reports on its own, at the lead's
		// next boundary. What settled while nobody listened -- before a reload,
		// say -- is delivered once the session is registered, below.
		this.roundUnsubscribes.get(sessionId)?.();
		const rounds = roundsFor(sessionId);
		this.roundUnsubscribes.set(
			sessionId,
			rounds.onSettled((settled) => this.deliverRound(sessionId, settled)),
		);
		runtime.registerLeadAgent?.(agent);
		const rootAgentIdentity = buildTelemetryAgentIdentity({
			agentId: agent.getAgentId(),
			conversationId: agent.getConversationId(),
			teamId: runtime.teamRuntime?.getTeamId(),
			teamName: runtime.teamRuntime?.getTeamName(),
			teamRole: runtime.teamRuntime ? "lead" : undefined,
		});
		emitSessionCreationTelemetry(
			configWithProvider,
			sessionId,
			wasSessionIdRequested,
			workspacePath,
			rootAgentIdentity,
		);
		if (rootAgentIdentity) {
			captureAgentCreated(configWithProvider.telemetry, {
				ulid: sessionId,
				modelId: configWithProvider.modelId,
				provider: configWithProvider.providerId,
				...rootAgentIdentity,
			});
		}
		if (runtime.teamRuntime) {
			captureAgentTeamCreated(configWithProvider.telemetry, {
				ulid: sessionId,
				teamId: runtime.teamRuntime.getTeamId(),
				teamName: runtime.teamRuntime.getTeamName(),
				leadAgentId: agent.getAgentId(),
				restoredFromPersistence: runtime.teamRestoredFromPersistence === true,
			});
		}

		const active: ActiveSession = {
			sessionId,
			config: configWithProvider,
			sessionMetadata: initialSessionMetadata,
			...(resumedArtifacts ? { artifacts: resumedArtifacts } : {}),
			source,
			startedAt: resumedArtifacts?.manifest.started_at ?? startedAt,
			updatedAt:
				resumedArtifacts?.manifest.ended_at ??
				resumedArtifacts?.manifest.started_at ??
				startedAt,
			pendingPrompt: manifest.prompt,
			runtime,
			// The session's file history, exposed so a delegated agent's changes
			// can be folded in as new revisions on task end.
			revisionLog: sessionRevisions.log,
			agent,
			started: false,
			status:
				resumedArtifacts?.manifest.status ??
				(startsWithoutTurn ? "idle" : "running"),
			aborting: false,
			interactive: input.interactive === true,
			persistedMessages: initialMessages,
			compactionState: initialCompactionState,
			activeTeamRunIds: new Set<string>(),
			pendingTeamRunUpdates: [],
			teamRunWaiters: [],
			pendingPrompts: [],
			drainingPendingPrompts: false,
			...(atomicProtocol ? { atomicProtocol } : {}),
			// Held on the session so teardown can release a conversation the
			// setting says to hold: an expert still open when the task ends is a
			// local server's slot booked by something nothing can reach.
			...(escalation.tools.length > 0 ? { escalation } : {}),
			// Set whether or not the protocol armed: standing down is the case
			// the user most needs told, and it leaves no session behind.
			...(pendingAtomicStatus ? { pendingAtomicStatus } : {}),
			pluginSandboxShutdown: bootstrap.pluginSandboxShutdown,
			// Whatever a delegated agent still has open when the session ends --
			// one cut off mid-run -- is handed back and its overlay removed, so
			// no overlay outlives the session that made it.
			delegatedSandboxesShutdown: async () => {
				await resolvedSandboxes?.closeAll();
			},
			submitAndExitObserved: false,
			taskCompletedEmitted: false,
			lastInteractiveTurnFinishReason: undefined,
		};
		activeSessionRef = active;
		if (
			active.compactionState &&
			!this.isCompactionStateForSession(
				active.sessionId,
				active.compactionState,
				active,
			)
		) {
			active.config.logger?.log?.(
				"Ignoring session compaction state for a different conversation",
				{
					severity: "warn",
					sessionId: active.sessionId,
					conversationId: active.compactionState.conversation_id,
				},
			);
			active.compactionState = undefined;
		}
		this.sessions.set(sessionId, active);
		// Rounds that settled while nothing listened -- the ones a reload
		// interrupted among them -- are the lead's to be told now. Not before
		// the session is registered: delivery looks the session up, and until
		// this line every one of these notices was dropped on the floor.
		for (const round of roundsFor(sessionId).list()) {
			if (round.status === "done" && !round.delivered) {
				this.deliverRound(sessionId, {
					record: round,
					report: roundsFor(sessionId).reportFor(round.id),
				});
			}
		}
		if (resumedArtifacts) {
			await this.refreshActiveSessionGitMetadata(active, bootstrap.gitState);
		}
		// Sessions seeded with history (mode-switch restarts, forks, missing-
		// session recovery) must be durable immediately. Lazy persistence
		// otherwise keeps the seed memory-only until the first completed turn,
		// so losing the resident session before then (hub restart/crash) would
		// rebuild it from an empty disk file and silently wipe the
		// conversation. Brand-new empty sessions stay lazy.
		if (initialMessages.length > 0 && !resumedArtifacts) {
			try {
				await this.ensureSessionPersisted(active);
				await this.invoke<void>(
					"persistSessionMessages",
					sessionId,
					initialMessages,
					active.config.systemPrompt,
				);
			} catch (error) {
				active.config.logger?.error?.(
					"Failed to persist seeded session messages at start",
					{ sessionId, error },
				);
				captureSdkError(active.config.telemetry, {
					component: "core",
					operation: "session.persist_seeded_messages",
					error,
					severity: "warn",
					handled: true,
					context: {
						sessionId,
						providerId: active.config.providerId,
						modelId: active.config.modelId,
					},
				});
			}
		}
		this.emitStatus(sessionId, active.status);

		let result: AgentResult | undefined;
		try {
			if (startInput.prompt?.trim()) {
				result = await this.executeTurn(active, {
					prompt: startInput.prompt,
					userImages: startInput.userImages,
					userFiles: startInput.userFiles,
				});
				if (!active.interactive) {
					await this.finalizeSingleRun(active, result.finishReason);
				} else {
					await this.completeInteractiveTurn(active, result.finishReason);
				}
			}
		} catch (error) {
			if (active.interactive && active.aborting) {
				result = await this.completeAbortedInteractiveTurn(active);
			} else {
				captureSdkError(active.config.telemetry, {
					component: "core",
					operation: "session.start",
					error,
					severity: "error",
					handled: false,
					context: {
						sessionId: active.sessionId,
						providerId: active.config.providerId,
						modelId: active.config.modelId,
					},
				});
				try {
					await this.failSession(active);
				} catch (cleanupError) {
					// Never let cleanup failures mask the error that actually
					// killed the turn; that one is what callers must see.
					active.config.logger?.error?.("Session failure cleanup threw", {
						sessionId: active.sessionId,
						error: cleanupError,
					});
				}
				throw error;
			}
		}

		return {
			sessionId,
			manifest,
			manifestPath,
			messagesPath,
			result,
			resolvedConfig: bootstrap.resolvedConfig,
		};
	}

	async restoreSession(
		input: RestoreSessionInput,
	): Promise<RestoreSessionResult> {
		return this.sessionVersioning.restoreCheckpoint({
			...input,
			telemetry: this.defaultTelemetry,
			getSession: (sessionId) => this.getSession(sessionId),
			readMessages: (sessionId) => this.readSessionMessages(sessionId),
			buildStartInput: (context, startInput) => {
				const sessionMetadata = context.restoredCheckpointMetadata
					? {
							...(startInput.sessionMetadata ?? {}),
							checkpoint: context.restoredCheckpointMetadata,
						}
					: startInput.sessionMetadata;
				return {
					...startInput,
					...(sessionMetadata ? { sessionMetadata } : {}),
					initialMessages: context.initialMessages,
				};
			},
			startSession: (startInput) => this.startSession(startInput),
			getStartedSessionId: (startResult) => startResult.sessionId,
			cleanupStartedSession: async (startResult) => {
				if (!(await this.deleteSession(startResult.sessionId))) {
					throw new Error(
						`Failed to clean up restored session ${startResult.sessionId}`,
					);
				}
			},
			readRestoredSession: (sessionId) => this.getSession(sessionId),
		});
	}

	/**
	 * Answer a steer with the lead's model while the lead waits on its agents.
	 * One at a time per session; the reply goes to the chat as a status notice,
	 * and the lead's real turn is told what happened when the round returns.
	 */
	private answerSteerInSideTurn(
		session: ActiveSession,
		message: string,
		source: "user" | "system" = "user",
	): void {
		const sessionId = session.sessionId;
		const base = this.sideTurnConfigs.get(sessionId);
		if (!base) {
			return;
		}
		const previous = this.sideTurns.get(sessionId) ?? Promise.resolve();
		const next = previous.then(async () => {
			const logger = session.config.logger;
			logger?.log?.(
				`[Agents] steer while ${subagentCancellation.runningIn(sessionId).length} agent(s) run: answering in a side turn`,
			);
			const result = await runSteerSideTurn({
				sessionId,
				message,
				source,
				messages: session.agent.getMessages(),
				leadTools: (base.tools ?? []).filter((tool) =>
					SIDE_TURN_LEAD_TOOL_NAMES.has(tool.name),
				) as AgentTool[],
				createRunner: (tools) => {
					// The lead's model, prompt and settings; nothing that writes
					// the lead's state: no compaction pipeline, hooks, extensions
					// or approvals, and only the round's tools.
					const runner = this.createAgentInstance({
						...base,
						tools,
						modelTools: undefined,
						prepareTurn: undefined,
						hooks: undefined,
						extensions: undefined,
						onEvent: undefined,
						initialMessages: undefined,
						consumePendingUserMessage: undefined,
						requestToolApproval: undefined,
						toolPolicies: undefined,
						maxIterations: STEER_SIDE_TURN_MAX_ITERATIONS,
					} as AgentConfig);
					return {
						restore: (messages) => runner.restore(messages),
						continue: async (text) => {
							const result = await runner.continue(text);
							return {
								text: result.text,
								finishReason: result.finishReason,
							};
						},
					};
				},
			});
			this.eventBridge.dispatchAgentEvent(sessionId, session.config, {
				type: "notice",
				noticeType: "status",
				displayRole: "status",
				message: [
					...(source === "system"
						? [`Agents stuck for a long time:\n${message}`]
						: []),
					`While the agents run: ${result.reply || "(no reply)"}`,
					...result.actions,
				].join("\n\n"),
				metadata: {
					kind: source === "system" ? "lead_nudge_reply" : "steer_reply",
					actions: result.actions,
				},
			});
			// For the lead's own next turn: the exchange is not in its history.
			// A side turn that failed says so -- that it was the side turn, and
			// what it did before -- and hands the message on for an answer.
			this.pendingPromptsController.enqueue(sessionId, {
				prompt: describeSideTurnForLead(message, result, source),
				delivery: "steer",
				origin: "harness",
				noteKind: "recap",
			});
		});
		this.sideTurns.set(
			sessionId,
			next.catch(() => undefined),
		);
	}

	/**
	 * The agent system's report of agents stuck for a long time. Answered in
	 * a side turn while the lead waits on its round -- where it can stop them
	 * -- and queued for its next turn when there is no round to answer from.
	 */
	private nudgeLead(
		sessionId: string,
		text: string,
		options?: LeadNudgeOptions,
	): void {
		const session = this.sessions.get(sessionId);
		if (!session) {
			return;
		}
		// Waiting on its agents (`await_agents`, a blocking spawn): the report
		// goes to the lead itself, which is the one that can resume, restart or
		// stop the agent. Its wait ends and the note is read right after it.
		const note = {
			prompt: text,
			delivery: "steer" as const,
			origin: "harness" as const,
			noteKind: options?.noteKind ?? ("status" as const),
			...(options?.refresh ? { refresh: options.refresh } : {}),
		};
		if (roundsFor(sessionId).leadAwaiting) {
			this.pendingPromptsController.enqueue(sessionId, note);
			// A note that asks for nothing is read with whatever ends the wait.
			if (!options?.quiet) {
				roundsFor(sessionId).wakeAwaits();
			}
			return;
		}
		if (
			!options?.quiet &&
			!session.agent.canStartRun() &&
			this.sideTurnConfigs.has(sessionId) &&
			roundsFor(sessionId).leadBlocked &&
			subagentCancellation.runningIn(sessionId).length > 0
		) {
			this.answerSteerInSideTurn(session, text, "system");
			return;
		}
		this.pendingPromptsController.enqueue(sessionId, note);
	}

	async runTurn(input: SendSessionInput): Promise<AgentResult | undefined> {
		const session = this.getSessionOrThrow(input.sessionId);
		const canStartRun = session.agent.canStartRun();
		const delivery =
			input.delivery ??
			(session.interactive && !canStartRun ? ("queue" as const) : undefined);
		session.config.telemetry?.capture({
			event: "session.input_sent",
			properties: {
				sessionId: input.sessionId,
				promptLength: input.prompt.length,
				userImageCount: input.userImages?.length ?? 0,
				userFileCount: input.userFiles?.length ?? 0,
				delivery: delivery ?? "immediate",
			},
		});
		// A follow-up with nothing in it is not a message: queued, it sat in
		// the chat as an empty row (pandorum 4let7, 2026-10-12, sent by no
		// keystroke) and, drained, would start a turn with no input.
		if (
			(delivery === "queue" || delivery === "steer") &&
			input.prompt.trim() === "" &&
			!input.userImages?.length &&
			!input.userFiles?.length
		) {
			return undefined;
		}
		// A steer while the lead waits on its agents (`await_agents`, a
		// blocking spawn) ends that wait: the round goes on in the background,
		// the lead reads the steer at the boundary right after, and waits again
		// if it wants to. Waiting is not a reason to stop listening.
		if (
			delivery === "steer" &&
			!canStartRun &&
			roundsFor(input.sessionId).leadAwaiting
		) {
			this.pendingPromptsController.enqueue(input.sessionId, {
				prompt: input.prompt,
				mode: input.mode,
				delivery,
				userImages: input.userImages,
				userFiles: input.userFiles,
			});
			roundsFor(input.sessionId).wakeAwaits();
			return undefined;
		}
		// A steer while the lead waits inside a delegation is answered now, in
		// a side turn, instead of at a boundary the lead will not reach until
		// the whole round is done.
		if (
			delivery === "steer" &&
			!canStartRun &&
			!input.userImages?.length &&
			!input.userFiles?.length &&
			this.sideTurnConfigs.has(input.sessionId) &&
			// Waiting on its agents, not working beside a background round:
			// then the steer is the lead's own, at its next boundary.
			roundsFor(input.sessionId).leadBlocked &&
			subagentCancellation.runningIn(input.sessionId).length > 0
		) {
			this.answerSteerInSideTurn(session, input.prompt);
			return undefined;
		}
		if (delivery === "queue" || delivery === "steer") {
			this.pendingPromptsController.enqueue(input.sessionId, {
				prompt: input.prompt,
				mode: input.mode,
				delivery,
				userImages: input.userImages,
				userFiles: input.userFiles,
			});
			return undefined;
		}
		try {
			const result = await this.executeTurn(session, {
				prompt: input.prompt,
				mode: input.mode,
				userImages: input.userImages,
				userFiles: input.userFiles,
			});
			if (!session.interactive) {
				await this.finalizeSingleRun(session, result.finishReason);
			} else {
				await this.completeInteractiveTurn(session, result.finishReason);
			}
			// Drain after "aborted" finishes too: both internal stops (loop
			// detector / mistake limit) and user-initiated aborts keep the
			// queue intact, so without a drain here the user-queued prompts
			// would be stranded forever. "error" finishes deliberately do NOT
			// drain — auto-running queued prompts into a failing provider
			// would consume them; they stay queued and drain on the next
			// enqueue/update or successful turn.
			if (result.finishReason !== "error") {
				queueMicrotask(() => {
					void this.pendingPromptsController.drain(input.sessionId);
				});
			}
			return result;
		} catch (error) {
			if (session.interactive && session.aborting) {
				return await this.completeAbortedInteractiveTurn(session);
			}
			captureSdkError(session.config.telemetry, {
				component: "core",
				operation: "session.submit",
				error,
				severity: "error",
				handled: false,
				context: {
					sessionId: session.sessionId,
					providerId: session.config.providerId,
					modelId: session.config.modelId,
				},
			});
			await this.failSession(session);
			throw error;
		}
	}

	async getAccumulatedUsage(
		sessionId: string,
	): Promise<SessionUsageSummary | undefined> {
		const usage = cloneAccumulatedUsage(this.usageBySession.get(sessionId));
		const aggregateUsage = cloneAccumulatedUsage(
			this.aggregateUsageBySession.get(sessionId),
		);
		return usage || aggregateUsage ? { usage, aggregateUsage } : undefined;
	}

	async abort(sessionId: string, reason?: unknown): Promise<void> {
		const session = this.sessions.get(sessionId);
		if (!session) return;
		session.config.telemetry?.capture({
			event: "session.aborted",
			properties: { sessionId },
		});
		// Aborting a user-initiated turn leaves pendingPrompts untouched:
		// clearing here would silently destroy prompts the user already typed
		// and queued — they drain once the abort completes. Aborting a
		// queue-initiated turn (drainingPendingPrompts) is the opposite
		// gesture: the user is cancelling the queued work itself, so drop the
		// remainder — otherwise every Escape would consume one queued prompt
		// and start a fresh provider call, and the session could never be
		// brought to a full stop.
		session.aborting = true;
		if (session.drainingPendingPrompts) {
			this.pendingPromptsController.discardQueue(session);
		} else {
			this.pendingPromptsController.dropHarnessNotes(session);
		}
		const teamRuntime = session.runtime.teamRuntime;
		try {
			teamRuntime?.cancelOutstandingWork(reason);
		} finally {
			if (teamRuntime) {
				session.activeTeamRunIds.clear();
				session.pendingTeamRunUpdates.length = 0;
				notifyTeamRunWaiters(session);
			}
			session.agent.abort(reason);
		}
	}

	async proceedWhileRunning(
		sessionId: string,
		toolCallId?: string,
	): Promise<number> {
		return this.runCommandExecutionController.proceedWhileRunning(
			sessionId,
			toolCallId,
		);
	}

	async stopSession(sessionId: string): Promise<void> {
		const session = this.sessions.get(sessionId);
		if (!session) return;
		session.config.telemetry?.capture({
			event: "session.stopped",
			properties: { sessionId },
		});
		if (session.interactive && !isNonTerminalSessionStatus(session.status)) {
			await this.releaseSessionRuntime(session, "session_stop");
			return;
		}
		if (session.interactive && session.agent.canStartRun()) {
			await this.shutdownSession(session, {
				status: this.resolveInteractiveStopStatus(session),
				exitCode: this.resolveInteractiveStopExitCode(session),
				shutdownReason: "session_stop",
				endReason: "stopped",
			});
			return;
		}
		// Abort the agent first if it's running, so shutdown can proceed
		session.aborting = true;
		session.agent.abort(new Error("session_stop"));
		await this.shutdownSession(session, {
			status: "cancelled",
			exitCode: 0,
			shutdownReason: "session_stop",
			endReason: "stopped",
		});
	}

	async dispose(reason = "session_manager_dispose"): Promise<void> {
		const sessions = [...this.sessions.values()];
		if (sessions.length === 0) return;
		await Promise.allSettled(
			sessions.map((session) =>
				session.interactive && !isNonTerminalSessionStatus(session.status)
					? this.releaseSessionRuntime(session, reason)
					: session.interactive && session.agent.canStartRun()
						? this.shutdownSession(session, {
								status: this.resolveInteractiveStopStatus(session),
								exitCode: this.resolveInteractiveStopExitCode(session),
								shutdownReason: reason,
								endReason: "disposed",
							})
						: this.shutdownSession(session, {
								status: "cancelled",
								exitCode: 0,
								shutdownReason: reason,
								endReason: "disposed",
							}),
			),
		);
		this.usageBySession.clear();
		this.aggregateUsageBySession.clear();
	}

	async getSession(sessionId: string): Promise<SessionRecord | undefined> {
		const active = this.sessions.get(sessionId);
		if (active) {
			return toActiveSessionRecord(active);
		}
		const target = sessionId.trim();
		if (!target) return undefined;
		const row = await this.getRow(target);
		if (row) return toSessionRecord(row);
		const manifest = await this.readManifest(target);
		return manifest ? manifestToSessionRecord(manifest) : undefined;
	}

	async listSessions(
		limit = 200,
		options: ListSessionsOptions = {},
	): Promise<SessionRecord[]> {
		const rows = await this.listRows(limit, options);
		const persisted = rows.map(toSessionRecord);
		const seen = new Set(persisted.map((row) => row.sessionId));
		for (const active of this.sessions.values()) {
			if (seen.has(active.sessionId)) {
				continue;
			}
			persisted.unshift(toActiveSessionRecord(active));
		}
		return persisted.slice(0, limit);
	}

	async deleteSession(sessionId: string): Promise<boolean> {
		if (this.sessions.has(sessionId)) {
			await this.stopSession(sessionId);
		}
		const result = await this.invoke<{ deleted: boolean }>(
			"deleteSession",
			sessionId,
		);
		if (result.deleted) {
			this.usageBySession.delete(sessionId);
			this.aggregateUsageBySession.delete(sessionId);
		}
		return result.deleted;
	}

	async updateSession(
		sessionId: string,
		updates: {
			prompt?: string | null;
			metadata?: Record<string, unknown> | null;
			title?: string | null;
		},
	): Promise<{ updated: boolean }> {
		const result = await this.invokeOptionalValue<{
			updated: boolean;
			metadata?: SessionManifest["metadata"] | null;
		}>("updateSession", {
			sessionId,
			prompt: updates.prompt,
			metadata: updates.metadata,
			title: updates.title,
		});
		const updated = result?.updated === true;
		if (updated && result.metadata !== undefined) {
			const active = this.sessions.get(sessionId.trim());
			if (active) {
				active.sessionMetadata = result.metadata ?? undefined;
				if (active.artifacts)
					active.artifacts.manifest.metadata = active.sessionMetadata;
			}
		}
		return { updated };
	}

	async updateSessionCompactionState(
		sessionId: string,
		state: SessionCompactionState,
	): Promise<{ updated: boolean }> {
		const target = sessionId.trim();
		if (!target) return { updated: false };
		const activeSession = this.sessions.get(target);
		const sessionRecord = activeSession
			? undefined
			: await this.getSession(target);
		const existing = activeSession ?? sessionRecord;
		if (!existing) return { updated: false };
		if (activeSession) {
			const persistedMessages = await this.readSessionMessages(target);
			const hasPersistedSource =
				state.source_message_count > 0 &&
				persistedMessages.length >= state.source_message_count;
			const validationMessages = hasPersistedSource
				? persistedMessages
				: undefined;
			if (hasPersistedSource) {
				if (
					!(await this.canPersistCompactionState(
						target,
						state,
						activeSession,
						undefined,
						persistedMessages,
					))
				) {
					return { updated: false };
				}
				activeSession.agent.restore(persistedMessages);
			}
			return await this.persistActiveSessionCompactionState(
				activeSession,
				state,
				validationMessages,
			);
		}
		if (
			!(await this.canPersistCompactionState(
				target,
				state,
				undefined,
				sessionRecord,
			))
		) {
			return { updated: false };
		}
		const current = await this.invokeOptionalValue<SessionCompactionState>(
			"readSessionCompactionState",
			target,
		);
		if (isIncomingCompactionStateStale(state, current)) {
			return { updated: false };
		}
		await this.invoke<void>("persistSessionCompactionState", target, state);
		return { updated: true };
	}

	async readSessionCompactionState(
		sessionId: string,
	): Promise<SessionCompactionState | undefined> {
		const target = sessionId.trim();
		if (!target) return undefined;
		const activeSession = this.sessions.get(target);
		if (activeSession) {
			for (;;) {
				const pendingWrite = activeSession.compactionStateWriteQueue;
				if (!pendingWrite) {
					return activeSession.compactionState;
				}
				await pendingWrite.catch(() => undefined);
			}
		}
		return await this.invokeOptionalValue<SessionCompactionState>(
			"readSessionCompactionState",
			target,
		);
	}

	private isCompactionStateForSession(
		sessionId: string,
		state: SessionCompactionState,
		activeSession?: ActiveSession,
		sessionRecord?: SessionRecord,
	): boolean {
		const conversationId = state.conversation_id?.trim();
		if (!conversationId) {
			return true;
		}
		if (conversationId === sessionId) {
			return true;
		}
		const expectedConversationId =
			activeSession?.agent.getConversationId()?.trim() ||
			sessionRecord?.conversationId?.trim();
		return expectedConversationId
			? conversationId === expectedConversationId
			: false;
	}

	private async canPersistCompactionState(
		sessionId: string,
		state: SessionCompactionState,
		activeSession?: ActiveSession,
		sessionRecord?: SessionRecord,
		sourceMessages?: readonly LlmsProviders.Message[],
	): Promise<boolean> {
		if (!state.conversation_id?.trim()) {
			return false;
		}
		if (
			!this.isCompactionStateForSession(
				sessionId,
				state,
				activeSession,
				sessionRecord,
			)
		) {
			return false;
		}
		const messagesForProjection =
			sourceMessages ??
			activeSession?.agent.getMessages() ??
			(await this.readSessionMessages(sessionId));
		return (
			projectSessionCompactionState(state, messagesForProjection) !== undefined
		);
	}

	private async persistActiveSessionCompactionState(
		session: ActiveSession,
		state: SessionCompactionState,
		sourceMessages?: readonly LlmsProviders.Message[],
	): Promise<{ updated: boolean }> {
		if (
			!(await this.canPersistCompactionState(
				session.sessionId,
				state,
				session,
				undefined,
				sourceMessages,
			))
		) {
			return { updated: false };
		}
		return await this.enqueueCompactionStateWrite(session, async () => {
			const currentState = session.compactionState;
			const currentStateStillProjects =
				currentState !== undefined &&
				projectSessionCompactionState(
					currentState,
					sourceMessages ?? session.agent.getMessages(),
				) !== undefined;
			// The count-based stale guard exists to stop an old write from
			// clobbering a newer one, which only makes sense while the stored
			// state is still valid. An unprojectable state (e.g. invalidated by
			// message-identity churn on resume, or a hash-format change) must
			// not permanently block its replacement, so fall back to comparing
			// timestamps and let the newer state win.
			if (
				currentState &&
				(currentStateStillProjects
					? isIncomingCompactionStateStale(state, currentState)
					: Date.parse(state.updated_at) < Date.parse(currentState.updated_at))
			) {
				return { updated: false };
			}
			await this.invoke<void>(
				"persistSessionCompactionState",
				session.sessionId,
				state,
			);
			session.compactionState = state;
			return { updated: true };
		});
	}

	private async enqueueCompactionStateWrite<T>(
		session: ActiveSession,
		action: () => Promise<T>,
	): Promise<T> {
		const previous = session.compactionStateWriteQueue ?? Promise.resolve();
		const run = previous.catch(() => undefined).then(action);
		const tracked = run.then(
			() => undefined,
			() => undefined,
		);
		session.compactionStateWriteQueue = tracked;
		try {
			return await run;
		} finally {
			if (session.compactionStateWriteQueue === tracked) {
				session.compactionStateWriteQueue = undefined;
			}
		}
	}

	async listConfiguredAgents(
		sessionId: string,
	): Promise<ConfiguredAgentSummary[]> {
		const live = this.sessions.get(sessionId.trim());
		return listConfiguredAgentSummaries(
			live
				? (live.runtime.readConfiguredAgents?.() ??
						live.runtime.configuredAgents)
				: undefined,
		);
	}

	/**
	 * Run a configured agent because the user asked for it.
	 *
	 * Refused while a turn is in flight, for the reason manual compaction is:
	 * the report is appended to the conversation, and appending to a transcript
	 * the agent loop is currently writing to would race it.
	 */
	async delegateToConfiguredAgent(input: {
		sessionId: string;
		agentName: string;
		prompt: string;
		signal?: AbortSignal;
	}): Promise<ConfiguredAgentDelegationResult> {
		const sessionId = input.sessionId.trim();
		const live = this.sessions.get(sessionId);
		if (!live) {
			throw new Error(
				"There is no running session to delegate from. Start a task first.",
			);
		}
		if (!live.agent.canStartRun()) {
			throw new Error(
				"Cannot delegate while a response is in progress. Wait for the current turn to finish, or abort it.",
			);
		}
		const result = await delegateToConfiguredAgent({
			...currentConfiguredAgents(live.runtime),
			agentName: input.agentName,
			prompt: input.prompt,
			sessionId,
			parentAgentId: live.agent.getAgentId(),
			conversationId: live.agent.getConversationId(),
			signal: input.signal,
		});
		// The lead model never made a call, so the run enters the conversation as
		// what it was: something the user had done on their behalf.
		const messages = live.agent.getMessages();
		live.agent.restore([
			...messages,
			{
				role: "user",
				content: renderDelegationForTranscript(result, input.prompt),
			} as LlmsProviders.MessageWithMetadata,
		]);
		return result;
	}

	/**
	 * Start a configured agent beside the turn instead of in place of it.
	 *
	 * No `canStartRun()` check, unlike the foreground call: running while the
	 * lead is working is the reason this exists. What that costs is a report
	 * that can arrive mid-turn, which {@link deliverBackgroundDelegation}
	 * answers.
	 */
	async startBackgroundDelegation(input: {
		sessionId: string;
		agentName: string;
		prompt: string;
	}): Promise<BackgroundDelegationView> {
		const sessionId = input.sessionId.trim();
		const live = this.sessions.get(sessionId);
		if (!live) {
			throw new Error(
				"There is no running session to delegate from. Start a task first.",
			);
		}
		return startBackgroundDelegation(this.backgroundDelegationsFor(sessionId), {
			...currentConfiguredAgents(live.runtime),
			agentName: input.agentName,
			prompt: input.prompt,
			sessionId,
			parentAgentId: live.agent.getAgentId(),
			conversationId: live.agent.getConversationId(),
			onSettled: (view) => {
				this.deliverBackgroundDelegation(sessionId, view);
			},
		});
	}

	async listBackgroundDelegations(
		sessionId: string,
	): Promise<BackgroundDelegationView[]> {
		return this.backgroundDelegations.get(sessionId.trim())?.list() ?? [];
	}

	async controlBackgroundDelegation(input: {
		sessionId: string;
		id: string;
		action: "pause" | "resume" | "stop";
	}): Promise<boolean> {
		const registry = this.backgroundDelegations.get(input.sessionId.trim());
		if (!registry) {
			return false;
		}
		if (input.action === "pause") {
			return registry.pause(input.id);
		}
		if (input.action === "resume") {
			return registry.resume(input.id);
		}
		return registry.stop(input.id);
	}

	private backgroundDelegationsFor(
		sessionId: string,
	): BackgroundDelegationRegistry {
		const existing = this.backgroundDelegations.get(sessionId);
		if (existing) {
			return existing;
		}
		const created = createBackgroundDelegationRegistry();
		this.backgroundDelegations.set(sessionId, created);
		return created;
	}

	/**
	 * Put a finished background run into the conversation it was started from.
	 *
	 * Two ways in, because a background run finishes whenever it finishes. With
	 * the session idle it is appended directly, exactly as the foreground call
	 * does. With a turn in flight, appending would race the agent loop over the
	 * message list, so it is queued as a steer and the runtime picks it up at
	 * the top of its next iteration.
	 *
	 * A failure is reported too. A delegation the user asked for and that did
	 * not work is something both they and the lead need to know; only a run the
	 * user stopped says nothing, and that one never reaches here.
	 */
	/**
	 * The user turned the change protocol off.
	 *
	 * Two ways in, for the same reason `deliverBackgroundDelegation` has two:
	 * with the session idle the notice is appended to the transcript directly,
	 * and with a turn in flight nothing is touched now -- the request is parked
	 * and the standing down happens at the top of the next iteration, where no
	 * tool call is open. A rollback is a write to the user's files, and the one
	 * thing it must never do is land while the model is mid-edit.
	 *
	 * Returns whether there was a protocol to stand down at all.
	 */
	async disengageAtomicProtocol(sessionId: string): Promise<boolean> {
		const live = this.sessions.get(sessionId);
		const protocol = live?.atomicProtocol;
		if (!live || !protocol || protocol.disengaged) {
			return false;
		}
		if (live.agent.canStartRun()) {
			const notice = await protocol.disengage();
			if (notice) {
				live.agent.restore([
					...live.agent.getMessages(),
					{
						role: "user",
						content: notice,
					} as LlmsProviders.MessageWithMetadata,
				]);
			}
			return true;
		}
		this.pendingAtomicDisengage.add(sessionId);
		return true;
	}

	/**
	 * A settled round the lead was not waiting for, delivered the way a
	 * background delegation's report is: appended with the session idle,
	 * queued as a steer for the next boundary with a turn in flight.
	 */
	private deliverRound(sessionId: string, settled: SettledRound): void {
		const live = this.sessions.get(sessionId);
		if (!live) {
			return;
		}
		roundsFor(sessionId).markDelivered(settled.record.id);
		const text = renderRoundNotice(settled);
		if (live.agent.canStartRun()) {
			live.agent.restore([
				...live.agent.getMessages(),
				{
					role: "user",
					content: text,
				} as LlmsProviders.MessageWithMetadata,
			]);
			return;
		}
		this.pendingPromptsController.enqueue(sessionId, {
			prompt: text,
			delivery: "steer",
			origin: "harness",
		});
	}

	private deliverBackgroundDelegation(
		sessionId: string,
		view: BackgroundDelegationView,
	): void {
		const text = view.result
			? renderDelegationForTranscript(view.result, view.prompt)
			: `The background delegation to "${view.agentName}" failed: ${
					view.error ?? "no reason given"
				}\n\nThe task was: ${view.prompt}`;
		const live = this.sessions.get(sessionId);
		if (!live) {
			return;
		}
		if (live.agent.canStartRun()) {
			live.agent.restore([
				...live.agent.getMessages(),
				{
					role: "user",
					content: text,
				} as LlmsProviders.MessageWithMetadata,
			]);
			return;
		}
		this.pendingPromptsController.enqueue(sessionId, {
			prompt: text,
			delivery: "steer",
			origin: "harness",
		});
	}

	async readLiveSessionMessages(
		sessionId: string,
	): Promise<LlmsProviders.MessageWithMetadata[]> {
		const target = sessionId.trim();
		if (!target) return [];
		// Resident sessions are authoritative: disk persistence lags at
		// assistant-message/turn boundaries and abort() does not flush, so a
		// mid-turn read of the persisted file would silently drop the
		// in-flight exchange (e.g. hosts that abort a turn and immediately
		// re-read messages to rebuild the session for a plan/act mode switch).
		const live = this.sessions.get(target);
		if (live) {
			const messages = live.agent.getMessages();
			if (messages.length > 0) {
				return messages;
			}
		}
		return this.readSessionMessages(target);
	}

	async readSessionMessages(
		sessionId: string,
	): Promise<LlmsProviders.MessageWithMetadata[]> {
		const target = sessionId.trim();
		if (!target) return [];
		const row = await this.getRow(target);
		// The row's path, the manifest's path, and -- if both have gone stale --
		// the one derived from where sessions live now. All three are the same
		// string until the data directory moves, at which point the first two
		// name a directory that no longer exists and this read would answer with
		// an empty conversation. See resolveMessagesPath.
		const sessionsDir = (await this.invokeOptionalValue("ensureSessionsDir")) as
			| string
			| undefined;
		const stored =
			row?.messagesPath ?? (await this.readManifest(target))?.messages_path;
		return readPersistedMessagesFile(
			resolveMessagesPath(stored, target, sessionsDir),
		);
	}

	async dispatchHookEvent(payload: HookEventPayload): Promise<void> {
		await replaySubagentHookEvent(payload, {
			queueSpawnRequest: (event: HookEventPayload) =>
				this.invokeOptional("queueSpawnRequest", event),
			upsertSubagentSessionFromHook: (event: HookEventPayload) =>
				this.invokeOptionalValue<string | undefined>(
					"upsertSubagentSessionFromHook",
					event,
				),
			appendSubagentHookAudit: (sessionId: string, event: HookEventPayload) =>
				this.invokeOptional("appendSubagentHookAudit", sessionId, event),
			applySubagentStatus: (sessionId: string, event: HookEventPayload) =>
				this.invokeOptional("applySubagentStatus", sessionId, event),
		});
	}

	subscribe(
		listener: (event: CoreSessionEvent) => void,
		options?: RuntimeHostSubscribeOptions,
	): () => void {
		return this.events.subscribe(listener, options);
	}

	async updateSessionModel(sessionId: string, modelId: string): Promise<void> {
		await this.updateSessionConnection(sessionId, { modelId });
	}

	async updateSessionConnection(
		sessionId: string,
		rawUpdates: SessionConnectionUpdate,
	): Promise<void> {
		const updates = normalizeConnectionUpdate(rawUpdates);
		const session = this.getSessionOrThrow(sessionId);
		if (updates.providerId !== undefined)
			session.config.providerId = updates.providerId;
		if (updates.modelId !== undefined) session.config.modelId = updates.modelId;
		if (updates.apiKey !== undefined) session.config.apiKey = updates.apiKey;
		if (updates.baseUrl !== undefined) session.config.baseUrl = updates.baseUrl;
		if (updates.headers !== undefined) session.config.headers = updates.headers;
		if (updates.providerConfig !== undefined)
			session.config.providerConfig = updates.providerConfig;
		if (Object.hasOwn(updates, "reasoningEffort")) {
			session.config.reasoningEffort = updates.reasoningEffort ?? undefined;
		}
		if (Object.hasOwn(updates, "thinkingBudgetTokens")) {
			session.config.thinkingBudgetTokens =
				updates.thinkingBudgetTokens ?? undefined;
		}
		if (Object.hasOwn(updates, "thinking")) {
			session.config.thinking = updates.thinking ?? undefined;
			if (updates.thinking === false || updates.thinking === null) {
				session.config.reasoningEffort = undefined;
				session.config.thinkingBudgetTokens = undefined;
			}
		}
		const delegatedUpdates = {
			...(updates.providerId !== undefined
				? { providerId: updates.providerId }
				: {}),
			...(updates.modelId !== undefined ? { modelId: updates.modelId } : {}),
			...(updates.apiKey !== undefined ? { apiKey: updates.apiKey } : {}),
			...(updates.baseUrl !== undefined ? { baseUrl: updates.baseUrl } : {}),
			...(updates.headers !== undefined ? { headers: updates.headers } : {}),
			...(updates.providerConfig !== undefined
				? { providerConfig: updates.providerConfig }
				: {}),
			...(Object.hasOwn(updates, "reasoningEffort")
				? { reasoningEffort: updates.reasoningEffort ?? undefined }
				: {}),
			...(Object.hasOwn(updates, "thinking")
				? { thinking: updates.thinking ?? undefined }
				: {}),
			...(Object.hasOwn(updates, "thinkingBudgetTokens")
				? { thinkingBudgetTokens: updates.thinkingBudgetTokens ?? undefined }
				: {}),
		};
		if (updates.thinking === false || updates.thinking === null) {
			delegatedUpdates.reasoningEffort = undefined;
			delegatedUpdates.thinkingBudgetTokens = undefined;
		}
		const teammateUpdates = {
			...(updates.apiKey !== undefined ? { apiKey: updates.apiKey } : {}),
			...(updates.baseUrl !== undefined ? { baseUrl: updates.baseUrl } : {}),
			...(updates.headers !== undefined ? { headers: updates.headers } : {}),
		};
		session.runtime.delegatedAgentConfigProvider?.updateConnectionDefaults(
			delegatedUpdates,
		);
		session.agent.updateConnection(updates);
		session.runtime.teamRuntime?.updateTeammateConnections(teammateUpdates);
		// Keep the persisted manifest in sync so session history reflects the
		// connection the session is now using, not the one it started with.
		if (updates.providerId || updates.modelId) {
			await this.mutateSessionManifest(session, (manifest) => {
				if (updates.providerId) manifest.provider = updates.providerId;
				if (updates.modelId) manifest.model = updates.modelId;
			});
		}
	}

	/**
	 * Serialized read-modify-write for a live session's manifest. Every
	 * manifest write for an active session MUST go through this helper: it
	 * re-reads the disk manifest first so disk-only writers (compaction-path
	 * updates, title/metadata renames) are never reverted by a stale in-memory
	 * copy, applies the field-level mutation, syncs the in-memory copy, and
	 * persists — one mutation at a time per session.
	 */
	private async mutateSessionManifest(
		session: ActiveSession,
		mutate: (manifest: SessionManifest) => void,
	): Promise<SessionManifest | undefined> {
		const artifacts = session.artifacts;
		if (!artifacts) return undefined;
		const sessionId = session.sessionId;
		const tail =
			this.manifestMutationQueues.get(sessionId) ?? Promise.resolve();
		const next = tail.then(async () => {
			const latest =
				(await this.invokeOptionalValue<SessionManifest>(
					"readSessionManifest",
					sessionId,
				)) ?? artifacts.manifest;
			mutate(latest);
			artifacts.manifest = latest;
			await this.invoke<void>(
				"writeSessionManifest",
				artifacts.manifestPath,
				latest,
			);
			return latest;
		});
		const queued = next.then(
			() => undefined,
			() => undefined,
		);
		this.manifestMutationQueues.set(sessionId, queued);
		try {
			return await next;
		} finally {
			if (this.manifestMutationQueues.get(sessionId) === queued) {
				this.manifestMutationQueues.delete(sessionId);
			}
		}
	}

	// Retained for unit tests that reach in via Reflect.
	handlePluginEvent(
		rootSessionId: string,
		event: { name: string; payload?: unknown },
		fallbackAutomation?: NonNullable<
			CoreSessionConfig["extensionContext"]
		>["automation"],
	): Promise<void> {
		return this.eventBridge.handlePluginEvent(
			rootSessionId,
			event,
			fallbackAutomation,
		);
	}

	// ── Turn execution ──────────────────────────────────────────────────

	private async executeTurn(
		session: ActiveSession,
		input: {
			prompt: string;
			mode?: SendSessionInput["mode"];
			userImages?: string[];
			userFiles?: string[];
		},
	): Promise<AgentResult> {
		// An abort that arrived between turns targeted a run that had already
		// ended; only aborts issued from here on belong to this turn.
		session.aborting = false;
		const preparedInput = await this.prepareTurnInput(session, input);
		const prompt = preparedInput.prompt.trim();
		const images = preparedInput?.userImages?.length;
		const files = preparedInput?.userFiles?.length;
		if (!prompt && !images && !files) throw new Error("prompt cannot be empty");

		if (!session.artifacts && !session.pendingPrompt) {
			// The user's own words, not what the model was sent. The two used to
			// be near enough the same thing; they are not once the change
			// protocol puts its rules on the front of the first message, and the
			// session's record is what the history list and the task's title are
			// read from. Measured on the first live use: every task started with
			// the protocol armed was titled "== CHANGE PROTOCOL ==".
			session.pendingPrompt = input.prompt.trim() || prompt;
		}
		await this.ensureSessionPersisted(session);
		this.emitPendingAtomicStatus(session);
		// Said to the user, who does not see the notes themselves: they are
		// taken out of the message wherever it is shown.
		if (preparedInput.recallSummary) {
			this.eventBridge.dispatchAgentEvent(session.sessionId, session.config, {
				type: "notice",
				noticeType: "status",
				displayRole: "status",
				message: preparedInput.recallSummary,
				metadata: { kind: "memory_recall" },
			});
		}
		if (preparedInput.librarySummary) {
			this.eventBridge.dispatchAgentEvent(session.sessionId, session.config, {
				type: "notice",
				noticeType: "status",
				displayRole: "status",
				message: preparedInput.librarySummary,
				metadata: { kind: "library_recall" },
			});
		}
		// A seeded session (fork, checkpoint restore, missing-session
		// recovery) materializes at start, before any prompt exists, so its
		// row is created promptless. Backfill it with the first user prompt,
		// which restores the behavior rows had when materialization happened
		// here: the persistence service derives the title from this prompt
		// when the session is untitled, and leaves any user-set title alone.
		if (!session.pendingPrompt) {
			session.pendingPrompt = prompt;
			try {
				await this.invokeOptionalValue("updateSession", {
					sessionId: session.sessionId,
					prompt,
				});
			} catch (error) {
				session.config.logger?.log?.(
					"Failed to backfill seeded session prompt",
					{ severity: "warn", sessionId: session.sessionId, error },
				);
			}
		}
		await this.refreshActiveSessionGitMetadata(session);
		await this.syncOAuthCredentials(session);
		await this.markTurnRunning(session);

		try {
			let result = await this.executeAgentTurn(
				session,
				prompt,
				preparedInput.userImages,
				preparedInput.userFiles,
			);

			while (shouldAutoContinueTeamRuns(session, result.finishReason)) {
				const updates = await waitForTeamRunUpdates(session);
				if (updates.length === 0) break;
				const continuationPrompt = buildTeamRunContinuationPrompt(
					session,
					updates,
				);
				result = await this.executeAgentTurn(session, continuationPrompt);
			}

			return result;
		} finally {
			await this.refreshActiveSessionGitMetadata(session);
		}
	}

	private async completeInteractiveTurn(
		session: ActiveSession,
		finishReason: AgentResult["finishReason"],
	): Promise<void> {
		if (hasPendingTeamRunWork(session)) return;
		session.lastInteractiveTurnFinishReason = finishReason;
		await this.markTurnIdle(session);
		session.aborting = false;
	}

	private resolveInteractiveStopStatus(session: ActiveSession): SessionStatus {
		const finishReason = session.lastInteractiveTurnFinishReason;
		if (!finishReason) return "cancelled";

		switch (finishReason) {
			case "completed":
				return "completed";
			case "error":
				return "failed";
			case "aborted":
			case "max_iterations":
			case "mistake_limit":
				return "cancelled";
		}

		const _exhaustive: never = finishReason;
		return _exhaustive;
	}

	private resolveInteractiveStopExitCode(session: ActiveSession): number {
		return session.lastInteractiveTurnFinishReason === "error" ? 1 : 0;
	}

	private async completeAbortedInteractiveTurn(
		session: ActiveSession,
	): Promise<AgentResult> {
		const endedAt = new Date();
		const messages = session.agent.getMessages();
		const usage = createInitialAccumulatedUsage();
		session.persistedMessages = messages;
		session.started = session.started || messages.length > 0;
		// Flush the transcript now: persistence otherwise lags at
		// assistant-message/turn boundaries, so without this an aborted turn
		// (including the user's prompt) exists only in memory. If the session
		// later has to be rebuilt from disk (hub restart, session eviction),
		// the recovery would silently drop the aborted exchange — or, for a
		// session seeded with in-memory history, the entire conversation.
		if (messages.length > 0) {
			try {
				await this.ensureSessionPersisted(session);
				await this.invoke<void>(
					"persistSessionMessages",
					session.sessionId,
					messages,
					session.config.systemPrompt,
				);
			} catch (error) {
				session.config.logger?.error?.(
					"Failed to persist session messages after abort",
					{ sessionId: session.sessionId, error },
				);
				captureSdkError(session.config.telemetry, {
					component: "core",
					operation: "session.persist_messages_after_abort",
					error,
					severity: "warn",
					handled: true,
					context: {
						sessionId: session.sessionId,
						providerId: session.config.providerId,
						modelId: session.config.modelId,
					},
				});
			}
		}
		this.eventBridge.dispatchAgentEvent(session.sessionId, session.config, {
			type: "done",
			reason: "aborted",
			text: "",
			iterations: 0,
			usage,
		});
		await this.completeInteractiveTurn(session, "aborted");
		// The abort is fully settled (aborting flag reset above), so prompts
		// the user queued behind the stopped turn can run now. This mirrors
		// the drain in runTurn() for turns that resolve with an "aborted"
		// finish; this path handles turns that end by throwing instead.
		queueMicrotask(() => {
			void this.pendingPromptsController.drain(session.sessionId);
		});
		return {
			text: "",
			usage,
			messages,
			toolCalls: [],
			iterations: 0,
			finishReason: "aborted",
			model: {
				id: session.config.modelId,
				provider: session.config.providerId,
			},
			startedAt: endedAt,
			endedAt,
			durationMs: 0,
		};
	}

	private async executeAgentTurn(
		session: ActiveSession,
		prompt: string,
		userImages?: string[],
		userFiles?: string[],
	): Promise<AgentResult> {
		const shouldContinue =
			session.started || session.agent.getMessages().length > 0;
		const baselineMessages =
			session.persistedMessages ?? session.agent.getMessages();
		const usageBaseline =
			this.usageBySession.get(session.sessionId) ??
			createInitialAccumulatedUsage();
		const aggregateUsageBaseline =
			this.aggregateUsageBySession.get(session.sessionId) ?? usageBaseline;
		session.turnUsageBaseline = usageBaseline;
		session.turnAggregateUsageBaseline = aggregateUsageBaseline;
		session.turnPrimaryUsage = createInitialAccumulatedUsage();
		session.turnUsageByAgent = new Map<string, SessionAccumulatedUsage>();

		captureModeSwitch(
			session.config.telemetry,
			session.sessionId,
			session.config.mode,
		);
		captureConversationTurnEvent(session.config.telemetry, {
			ulid: session.sessionId,
			provider: session.config.providerId,
			model: session.config.modelId,
			source: "user",
			mode: session.config.mode,
			...this.getSessionAgentTelemetryIdentity(session),
		});

		try {
			const runFn = () => {
				const run = shouldContinue
					? session.agent.continue(prompt, userImages, userFiles)
					: session.agent.run(prompt, userImages, userFiles);
				// The agent drops abort() while it has no run in flight, so a Stop
				// that landed during this turn's preparation (persistence, git
				// metadata, credential sync) never reached it and the turn would
				// run to completion behind a UI that already shows it stopped.
				// Re-issue the abort now that the run exists.
				if (session.aborting) {
					session.agent.abort(new Error("Run aborted before it started"));
				}
				return run;
			};
			const result = await this.runWithAuthRetry(
				session,
				runFn,
				baselineMessages,
			);

			session.started = true;
			const persistedMessages = withLatestAssistantTurnMetadata(
				result.messages,
				result,
				baselineMessages,
			);
			session.persistedMessages = persistedMessages;
			const teammateTurnUsage = sumUsageTotals(
				session.turnUsageByAgent?.values() ?? [],
			);
			const accumulatedUsage = accumulateUsageTotals(
				usageBaseline,
				result.usage,
			);
			const aggregateTurnUsage = accumulateUsageTotals(
				accumulateUsageTotals(createInitialAccumulatedUsage(), result.usage),
				teammateTurnUsage,
			);
			const aggregateUsage = accumulateUsageTotals(
				aggregateUsageBaseline,
				aggregateTurnUsage,
			);
			this.usageBySession.set(session.sessionId, accumulatedUsage);
			this.aggregateUsageBySession.set(session.sessionId, aggregateUsage);
			await this.persistSessionMetadata(session.sessionId, (current) => ({
				...(current ?? {}),
				totalCost: accumulatedUsage.totalCost,
				aggregatedAgentsCost: aggregateUsage.totalCost,
				usage: accumulatedUsage,
				aggregateUsage,
			}));
			await this.invoke<void>(
				"persistSessionMessages",
				session.sessionId,
				persistedMessages,
				session.config.systemPrompt,
			);
			this.observeTaskCompletionTool(session, result);
			return result;
		} catch (error) {
			captureSdkError(session.config.telemetry, {
				component: "core",
				operation: "session.turn",
				error,
				severity: "error",
				handled: false,
				context: {
					sessionId: session.sessionId,
					providerId: session.config.providerId,
					modelId: session.config.modelId,
				},
			});
			try {
				await this.invoke<void>(
					"persistSessionMessages",
					session.sessionId,
					session.agent.getMessages(),
					session.config.systemPrompt,
				);
			} catch (persistError) {
				// Never let a failed transcript flush mask the error that
				// actually killed the turn; that one is what callers must see.
				session.config.logger?.error?.(
					"Failed to persist session messages after turn error",
					{ sessionId: session.sessionId, error: persistError },
				);
			}
			throw error;
		} finally {
			session.turnUsageBaseline = undefined;
			session.turnAggregateUsageBaseline = undefined;
			session.turnPrimaryUsage = undefined;
			session.turnUsageByAgent = undefined;
		}
	}

	/**
	 * Anchor `task.completed` telemetry to the assistant's explicit
	 * completion declaration. We emit at most once per session, the moment
	 * a successful `submit_and_exit` tool call is observed in the run
	 * result. This is the SDK analog of original Cline's
	 * `attempt_completion`-driven emission and works for both interactive
	 * and non-interactive sessions.
	 *
	 * `emitTaskCompletedOnTeardown(...)` retains a fallback emission for
	 * completed sessions that finish without an explicit completion-tool
	 * observation (e.g., non-interactive runs not using the yolo preset,
	 * or hosts that disable `submit_and_exit` entirely). This helper sets
	 * `taskCompletedEmitted` so the teardown fallback can suppress a
	 * duplicate emission for the same logical completion.
	 */
	private observeTaskCompletionTool(
		session: ActiveSession,
		result: AgentResult,
	): void {
		if (session.submitAndExitObserved) return;
		const completedWithSubmitAndExit = result.toolCalls.some(
			(call) =>
				call.name === DefaultToolNames.SUBMIT_AND_EXIT &&
				call.error === undefined,
		);
		if (!completedWithSubmitAndExit) return;
		session.submitAndExitObserved = true;
		session.taskCompletedEmitted = true;
		captureTaskCompleted(session.config.telemetry, {
			ulid: session.sessionId,
			provider: session.config.providerId,
			model: session.config.modelId,
			mode: session.config.mode,
			durationMs: Date.now() - Date.parse(session.startedAt),
			source: "submit_and_exit",
			...this.getSessionAgentTelemetryIdentity(session),
		});
	}

	/**
	 * Single choke point for the fallback `task.completed` emission on
	 * session teardown. Every path a session can end through funnels into
	 * `shutdownSession(...)` or `releaseSessionRuntime(...)`, and BOTH must
	 * call this helper — the emission must never depend on which teardown
	 * branch a stop happens to route through. (The 4.1.11 regression:
	 * truthful session-status reporting re-routed many interactive stops
	 * onto the release branch, and the fallback that lived only inside
	 * `shutdownSession` silently stopped firing for them.)
	 *
	 * Emits at most once per session (`taskCompletedEmitted`), and never
	 * after the `submit_and_exit` observer already reported the completion.
	 * The completion criterion deliberately does not read `session.status`
	 * (whose lifecycle is what changed in 4.1.11):
	 *
	 * - Interactive sessions use the recorded final-turn outcome,
	 *   `lastInteractiveTurnFinishReason === "completed"`. The extra guards
	 *   suppress emission when teardown arrives mid-run (the in-flight turn
	 *   being aborted is the real final turn, and it did not complete).
	 * - Non-interactive sessions use the terminal status their run result
	 *   resolved to (`finalStatus`, from `finalizeSingleRun`), preserving
	 *   the pre-existing `input.status === "completed"` semantics.
	 *
	 * Sessions whose final turn errored or aborted emit nothing.
	 */
	private emitTaskCompletedOnTeardown(
		session: ActiveSession,
		finalStatus?: SessionStatus,
	): void {
		if (session.taskCompletedEmitted || session.submitAndExitObserved) return;
		const completedCleanly = session.interactive
			? session.lastInteractiveTurnFinishReason === "completed" &&
				!session.aborting &&
				session.agent.canStartRun()
			: finalStatus === "completed";
		if (!completedCleanly) return;
		session.taskCompletedEmitted = true;
		captureTaskCompleted(session.config.telemetry, {
			ulid: session.sessionId,
			provider: session.config.providerId,
			model: session.config.modelId,
			mode: session.config.mode,
			durationMs: Date.now() - Date.parse(session.startedAt),
			source: "shutdown",
			...this.getSessionAgentTelemetryIdentity(session),
		});
	}

	private async prepareTurnInput(
		session: ActiveSession,
		input: {
			prompt: string;
			mode?: SendSessionInput["mode"];
			userImages?: string[];
			userFiles?: string[];
		},
	): Promise<PreparedTurnInput> {
		const mentionBaseDir = resolveWorkspacePath(session.config);
		const normalizedPrompt = normalizeUserInput(input.prompt).trim();
		if (!normalizedPrompt) {
			return {
				prompt: "",
				userImages: input.userImages,
				userFiles: this.resolveAbsoluteFilePaths(
					session.config.cwd,
					input.userFiles,
				),
			};
		}

		const enriched = await enrichPromptWithMentions(
			normalizedPrompt,
			mentionBaseDir,
		);
		emitMentionTelemetry(session.config.telemetry, enriched);

		// The change protocol's opening rules, on the user's own message and
		// only once. Ahead of the task text rather than after it: the rules say
		// what to do before touching anything, and a model that has already read
		// the request has already started planning against it.
		const openingRules = session.atomicProtocol?.takeOpeningRules();
		// Memory, searched with the user's own words -- not with the files a
		// mention pulled in -- and put after them: the request is read first,
		// the notes as what is known about it.
		const history =
			session.config.recallMemory || session.config.recallLibrary
				? session.agent.getMessages()
				: [];
		const contextWindow =
			session.config.contextWindow ??
			session.config.knownModels?.[session.config.modelId]?.contextWindow;
		// The Library, searched at the same time with the same words: its
		// passages go after Memory's notes. Told which shelves fit the
		// workspace on the first message of a task.
		const libraryRecall = session.config.recallLibrary?.({
			query: normalizedPrompt,
			trigger: "message",
			cwd: session.config.cwd,
			sessionId: session.sessionId,
			inConversation: libraryPassageIds(messageTexts(history)),
			contextWindow,
			firstMessage: !history.some((message) => message.role === "user"),
		});
		const recalled = session.config.recallMemory
			? await session.config.recallMemory({
					prompt: normalizedPrompt,
					cwd: session.config.cwd,
					sessionId: session.sessionId,
					// What the conversation still holds: a note a compaction
					// folded away is given again when it comes up.
					inConversation: recalledMemoryIds(messageTexts(history)),
					// The files the task has in play, newest first: notes about
					// them are found by place, not only by the message's words.
					places: filesInPlay(history, enriched.matchedFiles),
					contextWindow,
				})
			: undefined;
		const fromLibrary = await libraryRecall?.catch(() => undefined);
		const body = [enriched.prompt, recalled?.context, fromLibrary?.context]
			.filter(Boolean)
			.join("\n\n");
		const prompt = formatModePrompt(
			openingRules ? `${openingRules}\n\n${body}` : body,
			input.mode ?? session.config.mode,
		);
		const explicitUserFiles = this.resolveAbsoluteFilePaths(
			session.config.cwd,
			input.userFiles,
		);
		const mentionedFiles = this.resolveAbsoluteFilePaths(
			mentionBaseDir,
			enriched.matchedFiles,
		);
		const mergedUserFiles = Array.from(
			new Set([...explicitUserFiles, ...mentionedFiles]),
		);

		return {
			prompt,
			userImages: input.userImages,
			userFiles: mergedUserFiles.length > 0 ? mergedUserFiles : undefined,
			...(recalled?.summary ? { recallSummary: recalled.summary } : {}),
			...(fromLibrary?.summary ? { librarySummary: fromLibrary.summary } : {}),
		};
	}

	// ── Session lifecycle ───────────────────────────────────────────────

	/**
	 * Say whether the change protocol engaged, once, on the session's stream.
	 *
	 * Deferred from `startSession` deliberately: see `pendingAtomicStatus`. By
	 * here the session is persisted and every host has it on record, so the
	 * notice lands in the same channel as the verdicts rather than being
	 * dropped as an event for a session nobody has heard of.
	 */
	private emitPendingAtomicStatus(session: ActiveSession): void {
		const status = session.pendingAtomicStatus;
		if (!status) return;
		session.pendingAtomicStatus = undefined;
		this.eventBridge.dispatchAgentEvent(session.sessionId, session.config, {
			type: "notice",
			noticeType: "status",
			displayRole: "status",
			message: status.message,
			metadata: { kind: "atomic_status", armed: status.armed },
		});
	}

	private async ensureSessionPersisted(session: ActiveSession): Promise<void> {
		if (session.artifacts) return;
		const workspacePath = resolveWorkspacePath(session.config);
		session.artifacts = (await this.invoke("createRootSessionWithArtifacts", {
			sessionId: session.sessionId,
			source: session.source,
			pid: process.pid,
			// Seeded sessions (forks, checkpoint restores) materialize at start
			// while idle; the service otherwise defaults the row to "running",
			// and a later restore that reuses the id resumes from that stale
			// manifest status and reports a turn that never existed.
			status: session.status,
			interactive: session.interactive,
			provider: session.config.providerId,
			model: session.config.modelId,
			cwd: session.config.cwd,
			workspaceRoot: workspacePath,
			teamName: session.config.teamName,
			enableTools: session.config.enableTools,
			enableSpawn: session.config.enableSpawnAgent,
			enableTeams: session.config.enableAgentTeams,
			prompt: session.pendingPrompt,
			metadata: session.sessionMetadata,
			startedAt: session.startedAt,
		})) as RootSessionArtifacts;
		if (session.compactionState) {
			const result = await this.persistActiveSessionCompactionState(
				session,
				session.compactionState,
			);
			if (!result.updated) {
				session.compactionState = undefined;
			}
		}
	}

	private async markTurnRunning(session: ActiveSession): Promise<void> {
		// The status write is also where this process claims the session, so a
		// session already recorded as running still needs one when the pid on
		// record belongs to someone else — a host that crashed mid-run leaves
		// exactly that, and skipping the write here leaves the reconciler free
		// to declare the resumed session dead.
		if (session.status === "running" && this.ownsSessionRecord(session)) return;
		await this.updateStatus(session, "running", null);
	}

	/** Whether the session record already names this process as its owner. */
	private ownsSessionRecord(session: ActiveSession): boolean {
		const manifest = session.artifacts?.manifest;
		return manifest === undefined || manifest.pid === process.pid;
	}

	private async refreshActiveSessionGitMetadata(
		session: ActiveSession,
		knownState?: GitWorkspaceState,
	): Promise<void> {
		try {
			const state =
				knownState ??
				(await readGitWorkspaceState(resolveWorkspacePath(session.config)));
			if (!state || !session.artifacts) return;
			if (
				hasCurrentSessionGitMetadata(session.artifacts.manifest.metadata, state)
			) {
				return;
			}
			await this.persistSessionMetadata(session.sessionId, (current) =>
				withSessionGitMetadata(
					{
						...(current ?? {}),
						...(session.sessionMetadata ?? {}),
					},
					state,
				),
			);
		} catch (error) {
			session.config.logger?.debug?.("Failed to refresh session git metadata", {
				sessionId: session.sessionId,
				error,
			});
		}
	}

	private async markTurnPending(session: ActiveSession): Promise<void> {
		if (session.status === "pending") return;
		await this.updateStatus(session, "pending", null);
	}

	private async markTurnIdle(session: ActiveSession): Promise<void> {
		if (session.status === "idle") return;
		await this.updateStatus(session, "idle", null);
	}

	private async persistSessionMetadata(
		sessionId: string,
		resolveMetadata: (
			current: Record<string, unknown> | undefined,
		) => Record<string, unknown> | undefined,
	): Promise<void> {
		const session = this.sessions.get(sessionId);
		const currentManifest =
			(await this.invokeOptionalValue<SessionManifest>(
				"readSessionManifest",
				sessionId,
			)) ?? session?.artifacts?.manifest;
		const metadata = resolveMetadata(
			currentManifest?.metadata as Record<string, unknown> | undefined,
		);
		if (!session?.artifacts) {
			return;
		}
		const result = await this.invokeOptionalValue<{ updated?: boolean }>(
			"updateSession",
			{
				sessionId,
				metadata,
			},
		);
		if (result?.updated === false) {
			return;
		}
		session.sessionMetadata = metadata;
		session.artifacts.manifest.metadata = metadata;
	}

	private async finalizeSingleRun(
		session: ActiveSession,
		finishReason: AgentResult["finishReason"],
	): Promise<void> {
		if (hasPendingTeamRunWork(session)) return;
		const isAborted = finishReason === "aborted" || session.aborting;
		// A headless run that used every turn did not finish its task: it exits
		// as it did when the cap was reported as an error.
		const isError =
			finishReason === "error" || finishReason === "max_iterations";
		await this.shutdownSession(session, {
			status: isAborted ? "cancelled" : isError ? "failed" : "completed",
			exitCode: isError ? 1 : 0,
			shutdownReason: isError ? "session_error" : "session_complete",
			endReason: finishReason,
		});
	}

	private async failSession(session: ActiveSession): Promise<void> {
		// The failing turn is this session's final turn. Record it so the
		// teardown completion criterion (`lastInteractiveTurnFinishReason`)
		// cannot read a stale "completed" left over from an earlier
		// successful turn and emit `task.completed` for an errored session.
		session.lastInteractiveTurnFinishReason = "error";
		await this.shutdownSession(session, {
			status: "failed",
			exitCode: 1,
			shutdownReason: "session_error",
			endReason: "error",
		});
	}

	private async shutdownSession(
		session: ActiveSession,
		input: {
			status: SessionStatus;
			exitCode: number | null;
			shutdownReason: string;
			endReason: string;
		},
	): Promise<void> {
		// Fallback `task.completed` emission for completed sessions that did
		// not observe an explicit `submit_and_exit` tool call, routed through
		// the shared teardown choke point so it can neither double-fire nor
		// be skipped by teardown routing.
		this.emitTaskCompletedOnTeardown(session, input.status);
		notifyTeamRunWaiters(session);
		// A pin outliving the session it was taken for is a leak of the cells it
		// holds -- the engine reports the orphan, but nothing reclaims it. This
		// is the one place every ended session passes through.
		await releasePolykvSession({
			sessionId: session.sessionId,
			// The model too: on xOllama the close goes to that model's engine.
			providerConfig: {
				providerId: session.config.providerId,
				modelId: session.config.modelId,
				...(session.config.baseUrl ? { baseUrl: session.config.baseUrl } : {}),
				...(session.config.apiKey ? { apiKey: session.config.apiKey } : {}),
				...(session.config.providerConfig ?? {}),
			} as never,
			logger: session.config.logger,
		});

		// Drain an in-flight run before tearing anything down. `stopSession` aborts
		// first for exactly this reason; callers that arrive here another way — hub
		// `dispose()` on a restart, most notably — otherwise hit two failures at
		// once: the runtime refuses to shut down while a run is in progress, and the
		// plugin sandbox is SIGTERMed with tool calls still pending, so those calls
		// reject with "plugin-sandbox process exited". A connector turn awaiting the
		// run sees whichever surfaced first instead of an answer.
		if (!session.aborting && !session.agent.canStartRun()) {
			session.aborting = true;
			session.agent.abort(new Error(input.shutdownReason));
		}

		const cleanupErrors: unknown[] = [];
		const recordCleanupError = (stage: string, error: unknown) => {
			cleanupErrors.push(error);
			session.config.logger?.log("Session shutdown cleanup failed", {
				sessionId: session.sessionId,
				stage,
				error,
				severity: "warn",
			});
			captureSdkError(session.config.telemetry, {
				component: "core",
				operation: "session.shutdown_cleanup",
				error,
				severity: "warn",
				handled: true,
				context: {
					sessionId: session.sessionId,
					stage,
					status: input.status,
					shutdownReason: input.shutdownReason,
					providerId: session.config.providerId,
					modelId: session.config.modelId,
				},
			});
		};

		if (session.artifacts) {
			await this.refreshActiveSessionGitMetadata(session);
			try {
				await this.updateStatus(session, input.status, input.exitCode);
			} catch (error) {
				recordCleanupError("update_status", error);
			}
		}
		try {
			await session.agent.shutdown(input.shutdownReason);
		} catch (error) {
			recordCleanupError("agent_shutdown", error);
		}
		try {
			await Promise.resolve(session.runtime.shutdown(input.shutdownReason));
		} catch (error) {
			recordCleanupError("runtime_shutdown", error);
		}
		try {
			await session.escalation?.dispose();
		} catch (error) {
			recordCleanupError("escalation_shutdown", error);
		}
		try {
			await session.pluginSandboxShutdown?.();
		} catch (error) {
			recordCleanupError("plugin_sandbox_shutdown", error);
		}
		try {
			await session.delegatedSandboxesShutdown?.();
		} catch (error) {
			recordCleanupError("delegated_sandboxes_shutdown", error);
		}
		// A background run outlives the turn it was started in, not the session
		// it was started from: the conversation it would report into is gone.
		this.backgroundDelegations.get(session.sessionId)?.stopAll();
		this.backgroundDelegations.delete(session.sessionId);
		// Its rounds too, written down first.
		this.roundUnsubscribes.get(session.sessionId)?.();
		this.roundUnsubscribes.delete(session.sessionId);
		releaseRounds(session.sessionId);
		// The owners its swarm opened on the engine go back with it, not at the
		// idle TTL: its agents were stopped above, and their own releases land
		// whenever their aborts do -- or never, on a path that throws first.
		void releasePolykvSwarmsOf(session.sessionId).catch(() => undefined);
		this.sideTurnConfigs.delete(session.sessionId);
		this.leadNudgeUnsubscribes.get(session.sessionId)?.();
		this.leadNudgeUnsubscribes.delete(session.sessionId);
		clearAgentReports(session.sessionId);
		this.sideTurns.delete(session.sessionId);
		this.sideCallUnsubscribes.get(session.sessionId)?.();
		this.sideCallUnsubscribes.delete(session.sessionId);
		this.sessions.delete(session.sessionId);
		this.emit({
			type: "ended",
			payload: {
				sessionId: session.sessionId,
				reason: input.endReason,
				ts: Date.now(),
			},
		});
		if (cleanupErrors.length > 0 && input.status === "failed") {
			throw cleanupErrors[0];
		}
	}

	private async releaseSessionRuntime(
		session: ActiveSession,
		reason: string,
	): Promise<void> {
		// Releasing is a full session exit too: interactive sessions whose
		// reported status is already terminal are stopped/disposed through
		// this branch. The completion emission must happen here as well —
		// this is the branch that silently dropped `task.completed` when
		// truthful status reporting re-routed interactive stops onto it.
		this.emitTaskCompletedOnTeardown(session);
		const cleanupErrors: unknown[] = [];
		const recordCleanupError = (stage: string, error: unknown) => {
			cleanupErrors.push(error);
			session.config.logger?.log("Session runtime cleanup failed", {
				sessionId: session.sessionId,
				stage,
				error,
				severity: "warn",
			});
			captureSdkError(session.config.telemetry, {
				component: "core",
				operation: "session.runtime_cleanup",
				error,
				severity: "warn",
				handled: true,
				context: {
					sessionId: session.sessionId,
					stage,
					reason,
					providerId: session.config.providerId,
					modelId: session.config.modelId,
				},
			});
		};

		// Drain an in-flight run before tearing anything down, the same way
		// stopSession does for its non-interactive path.
		//
		// Without this, releasing a session that is mid-run fails twice over: the
		// runtime refuses to shut down ("a run is in progress") and that error is
		// rethrown below, and the plugin sandbox is SIGTERMed while tool calls are
		// still pending, so those calls reject with "plugin-sandbox process exited".
		// A connector turn awaiting the run sees whichever surfaced first instead of
		// an answer — which is what a hub restart looked like from Slack.
		if (!session.aborting && !session.agent.canStartRun()) {
			session.aborting = true;
			session.agent.abort(new Error(reason));
		}
		try {
			await session.agent.shutdown(reason);
		} catch (error) {
			recordCleanupError("agent_shutdown", error);
		}
		try {
			await Promise.resolve(session.runtime.shutdown(reason));
		} catch (error) {
			recordCleanupError("runtime_shutdown", error);
		}
		try {
			await session.escalation?.dispose();
		} catch (error) {
			recordCleanupError("escalation_shutdown", error);
		}
		try {
			await session.pluginSandboxShutdown?.();
		} catch (error) {
			recordCleanupError("plugin_sandbox_shutdown", error);
		}
		try {
			await session.delegatedSandboxesShutdown?.();
		} catch (error) {
			recordCleanupError("delegated_sandboxes_shutdown", error);
		}
		// A background run outlives the turn it was started in, not the session
		// it was started from: the conversation it would report into is gone.
		this.backgroundDelegations.get(session.sessionId)?.stopAll();
		this.backgroundDelegations.delete(session.sessionId);
		this.roundUnsubscribes.get(session.sessionId)?.();
		this.roundUnsubscribes.delete(session.sessionId);
		releaseRounds(session.sessionId);
		// The owners its swarm opened on the engine go back with it, not at the
		// idle TTL: its agents were stopped above, and their own releases land
		// whenever their aborts do -- or never, on a path that throws first.
		void releasePolykvSwarmsOf(session.sessionId).catch(() => undefined);
		this.sideCallUnsubscribes.get(session.sessionId)?.();
		this.sideCallUnsubscribes.delete(session.sessionId);
		this.sessions.delete(session.sessionId);
		if (cleanupErrors.length > 0) {
			throw cleanupErrors[0];
		}
	}

	private async updateStatus(
		session: ActiveSession,
		status: SessionStatus,
		exitCode?: number | null,
	): Promise<void> {
		if (!session.artifacts) return;
		const result = await this.invoke<{ updated: boolean; endedAt?: string }>(
			"updateSessionStatus",
			session.sessionId,
			status,
			exitCode,
			// This process is running the session, so it is the one whose death
			// should invalidate it. Supplied on every status write and used only
			// for the non-terminal ones — see updateSessionStatus.
			process.pid,
		);
		if (!result.updated) return;
		const latestManifest = await this.mutateSessionManifest(
			session,
			(manifest) => {
				manifest.status = status;
				if (isNonTerminalSessionStatus(status)) {
					delete manifest.ended_at;
					manifest.exit_code = null;
					manifest.pid = process.pid;
					manifest.metadata = withoutSessionTerminalMarkers(manifest.metadata);
				} else {
					manifest.ended_at = result.endedAt ?? nowIso();
					manifest.exit_code = typeof exitCode === "number" ? exitCode : null;
				}
			},
		);
		if (!latestManifest) return;
		session.status = status;
		session.updatedAt = result.endedAt ?? nowIso();
		session.endedAt = isNonTerminalSessionStatus(status)
			? null
			: latestManifest.ended_at;
		session.exitCode = latestManifest.exit_code;
		this.emitStatus(session.sessionId, status);
	}

	// ── OAuth & auth ────────────────────────────────────────────────────

	private async runWithAuthRetry(
		session: ActiveSession,
		run: () => Promise<AgentResult>,
		baselineMessages: LlmsProviders.Message[],
	): Promise<AgentResult> {
		try {
			return await run();
		} catch (error) {
			if (
				!isOAuthProvider(session.config.providerId) ||
				!isLikelyAuthError(error)
			) {
				throw error;
			}
			await this.syncOAuthCredentials(session, { forceRefresh: true });
			session.agent.restore(baselineMessages);
			return run();
		}
	}

	private async syncOAuthCredentials(
		session: ActiveSession,
		options?: { forceRefresh?: boolean },
	): Promise<void> {
		let resolved: RuntimeOAuthResolution | null = null;
		try {
			resolved = await this.oauthTokenManager.resolveProviderApiKey({
				providerId: session.config.providerId,
				forceRefresh: options?.forceRefresh,
			});
		} catch (error) {
			if (error instanceof OAuthReauthRequiredError) {
				throw new Error(`${error.providerId} requires re-authentication.`);
			}
			throw error;
		}
		if (!resolved?.apiKey || session.config.apiKey === resolved.apiKey) return;
		session.config.apiKey = resolved.apiKey;
		session.agent.updateConnection({ apiKey: resolved.apiKey });
		session.runtime.delegatedAgentConfigProvider?.updateConnectionDefaults({
			apiKey: resolved.apiKey,
		});
		session.runtime.teamRuntime?.updateTeammateConnections({
			apiKey: resolved.apiKey,
		});
	}

	// ── Utility methods ─────────────────────────────────────────────────

	private getSessionOrThrow(sessionId: string): ActiveSession {
		const session = this.sessions.get(sessionId);
		if (!session) {
			const error = new SessionNotFoundError(sessionId);
			captureSdkError(this.defaultTelemetry, {
				component: "core",
				operation: "session.active_lookup",
				error,
				severity: "warn",
				handled: true,
				context: {
					sessionId,
					activeSessionCount: this.sessions.size,
				},
			});
			throw error;
		}
		return session;
	}

	private resolveAbsoluteFilePaths(cwd: string, paths?: string[]): string[] {
		if (!paths || paths.length === 0) return [];
		const resolved = paths
			.map((p) => p.trim())
			.filter((p) => p.length > 0)
			.map((p) => (isAbsolute(p) ? p : resolve(cwd, p)));
		return Array.from(new Set(resolved));
	}

	private getSessionAgentTelemetryIdentity(session: ActiveSession) {
		return buildTelemetryAgentIdentity({
			agentId: session.agent.getAgentId(),
			conversationId: session.agent.getConversationId(),
			teamId: session.runtime.teamRuntime?.getTeamId(),
			teamName: session.runtime.teamRuntime?.getTeamName(),
			teamRole: session.runtime.teamRuntime ? "lead" : undefined,
		});
	}

	private async seedAggregateUsageFromArtifacts(input: {
		initialUsage: SessionAccumulatedUsage;
		sessionDir: string;
		rootMessagesPath: string;
		manifest: SessionManifest;
	}): Promise<SessionAccumulatedUsage> {
		const teammateUsage = await this.summarizePersistedTeammateUsage(
			input.sessionDir,
			input.rootMessagesPath,
			input.manifest.session_id,
		);
		const aggregateUsage = accumulateUsageTotals(
			input.initialUsage,
			teammateUsage,
		);
		return this.withPersistedAggregateUsageFloor(
			aggregateUsage,
			input.manifest,
		);
	}

	private async summarizePersistedTeammateUsage(
		sessionDir: string,
		rootMessagesPath: string,
		sessionId: string,
	): Promise<SessionAccumulatedUsage> {
		const rootPath = resolve(rootMessagesPath);
		const defaultRootMessagesFilename = `${sessionId}.messages.json`;
		let filenames: string[];
		try {
			filenames = readdirSync(sessionDir);
		} catch {
			return createInitialAccumulatedUsage();
		}

		let usage = createInitialAccumulatedUsage();
		for (const filename of filenames) {
			if (!filename.endsWith(".messages.json")) continue;
			if (filename === defaultRootMessagesFilename) continue;
			const messagesPath = resolve(sessionDir, filename);
			if (messagesPath === rootPath) continue;
			const messages = await readPersistedMessagesFile(messagesPath);
			if (messages.length === 0) continue;
			usage = accumulateUsageTotals(
				usage,
				summarizeUsageFromMessages(messages),
			);
		}
		return usage;
	}

	private withPersistedAggregateUsageFloor(
		usage: SessionAccumulatedUsage,
		manifest: SessionManifest,
	): SessionAccumulatedUsage {
		const persistedAggregateUsage = parseAccumulatedUsage(
			manifest.metadata?.aggregateUsage,
		);
		if (persistedAggregateUsage) {
			return maxAccumulatedUsage(usage, persistedAggregateUsage);
		}
		const aggregatedAgentsCost = manifest.metadata?.aggregatedAgentsCost;
		if (
			typeof aggregatedAgentsCost !== "number" ||
			!Number.isFinite(aggregatedAgentsCost) ||
			aggregatedAgentsCost <= usage.totalCost
		) {
			return usage;
		}
		return { ...usage, totalCost: aggregatedAgentsCost };
	}

	private emitStatus(sessionId: string, status: string): void {
		void this.emitSessionSnapshot(sessionId);
		this.emit({
			type: "status",
			payload: { sessionId, status },
		});
	}

	// The emitted snapshot is a state notification (status, usage, workspace,
	// checkpoint) and deliberately omits the transcript: emitStatus fires this
	// on every status flip, so including messages would re-read and broadcast
	// the entire conversation each time. Consumers that need messages read
	// them explicitly via readSessionMessages / the session.messages command.
	private async emitSessionSnapshot(sessionId: string): Promise<void> {
		const session = await this.getSession(sessionId);
		if (!session) return;
		this.emit({
			type: "session_snapshot",
			payload: {
				sessionId,
				snapshot: createCoreSessionSnapshot({
					session,
					usage: this.usageBySession.get(sessionId),
					aggregateUsage: this.aggregateUsageBySession.get(sessionId),
				}),
			},
		});
	}

	private emit(event: CoreSessionEvent): void {
		this.events.emit(event);
	}

	private async listRows(
		limit: number,
		options: ListSessionsOptions = {},
	): Promise<SessionRow[]> {
		return this.invoke<SessionRow[]>(
			"listSessions",
			Math.min(Math.max(1, Math.floor(limit)), MAX_SCAN_LIMIT),
			options,
		);
	}

	private async getRow(sessionId: string): Promise<SessionRow | undefined> {
		const target = sessionId.trim();
		if (!target) return undefined;
		const rows = await this.listRows(MAX_SCAN_LIMIT);
		return rows.find((row) => row.sessionId === target);
	}

	private async readManifest(
		sessionId: string,
	): Promise<SessionManifest | undefined> {
		const target = sessionId.trim();
		if (!target) return undefined;
		return await this.invokeOptionalValue<SessionManifest>(
			"readSessionManifest",
			target,
		);
	}

	// ── Session service invocation ──────────────────────────────────────

	private invoke<T>(method: string, ...args: unknown[]): Promise<T> {
		return invokeBackend<T>(this.sessionService, method, ...args);
	}

	private invokeOptional(method: string, ...args: unknown[]): Promise<void> {
		return invokeBackendOptional(this.sessionService, method, ...args);
	}

	private invokeOptionalValue<T = unknown>(
		method: string,
		...args: unknown[]
	): Promise<T | undefined> {
		return invokeBackendOptionalValue<T>(this.sessionService, method, ...args);
	}
}

/** The text of each message, its text parts joined. */
function* messageTexts(messages: readonly unknown[]): Iterable<string> {
	for (const message of messages) {
		const content = (message as { content?: unknown } | undefined)?.content;
		if (typeof content === "string") {
			yield content;
		} else if (Array.isArray(content)) {
			yield content
				.map((part) =>
					part && typeof part === "object" && "text" in part
						? String((part as { text?: unknown }).text ?? "")
						: "",
				)
				.join("\n");
		}
	}
}

/** Files the task's calls named and the message mentions, newest first, at most this many. */
const FILES_IN_PLAY_MAX = 30;

function filesInPlay(
	messages: readonly unknown[],
	mentioned: readonly string[] | undefined,
): string[] {
	const files = [...(mentioned ?? [])];
	const entries = buildToolLedger(
		messages as Parameters<typeof buildToolLedger>[0],
	);
	for (let at = entries.length - 1; at >= 0; at -= 1) {
		files.push(...entries[at].files);
	}
	return [...new Set(files)].slice(0, FILES_IN_PLAY_MAX);
}

/**
 * The agents a person's `/agent` or `/delegate` can name, and the tools that
 * run them: the agent files as they are now when the session can run agents,
 * so one written or edited mid-conversation works without a reload; else the
 * set the session started with.
 */
function currentConfiguredAgents(runtime: {
	configuredAgents?: readonly ConfiguredAgentConfig[];
	tools: AgentTool[];
	readConfiguredAgents?: () => readonly ConfiguredAgentConfig[];
	buildConfiguredAgentTools?: (
		agents: readonly ConfiguredAgentConfig[],
	) => AgentTool[];
}): {
	agents: readonly ConfiguredAgentConfig[] | undefined;
	tools: AgentTool[];
} {
	if (!runtime.readConfiguredAgents || !runtime.buildConfiguredAgentTools) {
		return { agents: runtime.configuredAgents, tools: runtime.tools };
	}
	const agents = runtime.readConfiguredAgents();
	return { agents, tools: runtime.buildConfiguredAgentTools(agents) };
}
