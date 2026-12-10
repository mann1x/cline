/**
 * Per-session `SessionRuntime` orchestrator.
 *
 * Owns all cross-turn state for one logical agent session:
 *
 *   - `ConversationStore`      — message transcript + session-started gate
 *   - `MistakeTracker`         — per-session consecutive-mistake counter
 *   - `LoopDetectionTracker`   — per-session repeated-tool-call detector
 *   - `MessageBuilder`         — provider-message assembly cache
 *   - `AgentRuntimeHooks`      — runtime-native hooks from config/extensions
 *   - `RuntimeEventAdapter`    — per-run stateful `AgentRuntimeEvent`
 *                                → legacy `AgentEvent` translator
 *   - listener registry        — host subscribers see legacy `AgentEvent`s
 *   - pending tool set, abort  — per-run lifecycle housekeeping
 *
 * A fresh `AgentRuntime` is instantiated per run via
 * `createAgentRuntime(createAgentRuntimeConfig({...}))`. All
 * session-level state outlives any one `AgentRuntime`, making
 * OAuth-retry and run replay feasible.
 */

import { randomUUID } from "node:crypto";
import type { AgentRuntime } from "@cline/agents";
import { createAgentRuntime } from "@cline/agents";
import {
	type AgentConfig,
	type AgentEvent,
	type AgentExtension,
	type AgentExtensionRegistry,
	type AgentExtensionRule,
	type AgentFinishReason,
	type AgentMessage,
	type AgentResult,
	type AgentRunResult,
	type AgentRuntimeEvent,
	type AgentRuntimeHooks,
	type AgentRuntimePrepareTurnContext,
	type AgentTool,
	type BasicLogger,
	type ContributionRegistry,
	createContributionRegistry,
	hasPromptEnvironment,
	type ITelemetryService,
	isLikelyAuthError,
	type LegacyAgentUsage,
	type LoopDetectionConfig,
	type Message,
	type MessageWithMetadata,
	type ModelInfo,
	markPromptEnvironment,
	mergeModelOptions,
	modelSupportsToolCalling,
	type ToolCallRecord,
	usesImageGenerationOperation,
} from "@cline/shared";
import {
	DUPLICATED_RANGE_ERROR_PREFIX,
	NO_CHANGE_ERROR_PREFIX,
} from "../../extensions/tools/executors/editor";
import { filterDisabledTools } from "../../services/global-settings";
import {
	createAgentModelFromConfig,
	resolveKnownModelsFromConfig,
} from "../../services/llms/handler-factory";
import {
	captureAuthRunRetry,
	captureMistakeLimitReached,
	captureSessionErrorRecorded,
} from "../../services/telemetry/core-events";
import { toPersistedToolResultContent } from "../../session/persisted-tool-result-content";
import {
	DEFAULT_MAX_TOOL_RESULT_CHARS,
	getMessageBuilderOptionsFromEnv,
	MessageBuilder,
} from "../../session/services/message-builder";
import {
	prepareToolResultPreview,
	prepareToolResultRecovery,
	ToolResultCache,
} from "../../session/services/tool-result-cache";
import { ConversationStore } from "../../session/stores/conversation-store";
import {
	agentMessagesToMessages,
	agentMessagesToMessagesWithMetadata,
	messagesToAgentMessages,
} from "../config/agent-message-codec";
import { createAgentRuntimeConfig } from "../config/agent-runtime-config-builder";
import {
	type ConnectionUpdate,
	normalizeConnectionUpdate,
} from "../config/connection-update";
import {
	describeRepeatedCall,
	LoopDetectionTracker,
	loopResultSignature,
	toolCallSignature,
} from "../safety/loop-detection";
import { MistakeTracker } from "../safety/mistake-tracker";
import { RuntimeEventAdapter } from "./runtime-event-adapter";

export const SESSION_RUN_IN_PROGRESS_ERROR_CODE = "session_run_in_progress";

/**
 * A session was asked to shut down while one of its runs was still in flight and
 * no abort had been requested.
 *
 * Carries a code so callers can recognise it structurally after it crosses the
 * hub's JSON boundary, where an `Error` arrives as a bare message. Connectors use
 * it to tell "this thread's session is unusable" apart from a genuine run failure,
 * and to recover by starting a fresh session instead of wedging the thread.
 */
export class SessionRunInProgressError extends Error {
	readonly code = SESSION_RUN_IN_PROGRESS_ERROR_CODE;

	constructor(readonly agentId?: string) {
		super(
			`SessionRuntime.shutdown called while a run is in progress${
				agentId ? ` (agentId=${agentId})` : ""
			}`,
		);
		this.name = "SessionRunInProgressError";
	}
}

function formatToolResultError(output: unknown): string {
	if (typeof output === "string") {
		return output;
	}
	if (output instanceof Error) {
		return output.message;
	}
	try {
		return JSON.stringify(output);
	} catch {
		return String(output);
	}
}

/**
 * The envelope entries in a tool result, whatever wrapper it arrived in.
 *
 * The three predicates below all read `{query, result, success, error?}`, and
 * all three used to require it to arrive as an object. Not every tool sends it
 * that way: `editor` returns the envelope already serialised, so its results
 * reach here as a JSON *string* and every predicate fell through the
 * `typeof entry === "object"` test to its safe answer -- "not a failure, not a
 * no-op, no regression". The safe answer is `productive`, which clears the
 * loop tally.
 *
 * Measured live: the identical `editor` call, one signature, six times against
 * six `No change: lines 89-97 already reads exactly this way` refusals, with a
 * re-read of the file between each. Every one was recorded as a productive
 * call, so the counter never reached one, and neither the warning nor the stop
 * could fire.
 *
 * Parsing is best-effort and failure is silent: a string that is not the
 * envelope is left exactly as it was, so an unrecognised shape still reads as
 * productive rather than ending a task that was working.
 */
function toResultEntries(output: unknown): unknown[] {
	const raw = Array.isArray(output) ? output : [output];
	return raw.map((entry) => {
		if (typeof entry !== "string") {
			return entry;
		}
		try {
			const parsed = JSON.parse(entry);
			return parsed != null && typeof parsed === "object" ? parsed : entry;
		} catch {
			return entry;
		}
	});
}

/**
 * Whether every operation in a tool result reported failure.
 *
 * Tools answer with the `{query, result, success, error?}` envelope — one
 * object, or one per request when the call was batched. A partial failure is
 * still progress, so only a result whose every entry failed counts as having
 * got nowhere.
 *
 * Anything that is not that envelope is read as productive. An unrecognised
 * shape must never be taken for failure: this feeds a loop stop, and the cost
 * of guessing wrong is ending a task that was working.
 */
function allOperationsFailed(output: unknown): boolean {
	const entries = toResultEntries(output);
	if (entries.length === 0) {
		return false;
	}
	for (const entry of entries) {
		if (entry == null || typeof entry !== "object") {
			return false;
		}
		if (!("success" in entry)) {
			return false;
		}
		if ((entry as { success?: unknown }).success !== false) {
			return false;
		}
	}
	return true;
}

/**
 * Whether a tool result reports that it made things worse.
 *
 * Failure is not the only way a call gets nowhere. An edit can land, report
 * `success: true`, and leave the file with diagnostics it did not have before —
 * which the host marks on the result as `regressed`. Measured on a live
 * session: eight consecutive `editor` calls, every one successful, the file's
 * diagnostics 2 → 20, and the class under repair written into the file three
 * times over. Read as eight productive calls, the barren-repeat counter was
 * reset on each and the loop stop could never fire.
 *
 * Same conservative reading as `allOperationsFailed`: only an explicit `true`
 * counts, so an unrecognised shape can never end a task that was working.
 *
 * Exported for tests: it is the whole of the new loop signal, and driving a
 * full runtime to assert one boolean would test the harness instead.
 */
export function introducedRegression(output: unknown): boolean {
	const entries = toResultEntries(output);
	return entries.some(
		(entry) =>
			entry != null &&
			typeof entry === "object" &&
			(entry as { regressed?: unknown }).regressed === true,
	);
}

/**
 * Whether a tool result says the call asked for nothing.
 *
 * This is a different animal from ordinary failure. An edit can fail for a
 * reason that will not hold next time — a range that had moved, a read that had
 * gone stale — and retrying it is reasonable. A "No change" refusal is the
 * tool reporting that it compared the payload against the file and they were
 * already identical, so an identical retry is answerable in advance.
 *
 * Measured: the same `editor` call, lines 94-96 and the same 1,336 characters,
 * sent seven times against six of these refusals, with the whole file re-read
 * between four of them. Twenty-four minutes, no edit, and the run ended on the
 * loop stop regardless.
 *
 * Matches on the marker the message is built from rather than a copied string,
 * and only where the envelope reports failure — a file whose contents happen to
 * mention "No change" cannot trip it.
 *
 * Exported for tests, like `introducedRegression`: it is one boolean, and
 * driving a full runtime to assert it would test the harness instead.
 */
export function declaredNoOp(output: unknown): boolean {
	const entries = toResultEntries(output);
	return entries.some((entry) => {
		if (entry == null || typeof entry !== "object") {
			return false;
		}
		const record = entry as { success?: unknown; error?: unknown };
		if (record.success !== false || typeof record.error !== "string") {
			return false;
		}
		// Two markers, one class: a refusal the tool reached by comparing what
		// was sent against what the file holds. Neither can come out differently
		// for identical arguments, which is what puts them on the short ladder
		// rather than the ordinary one. The duplicating refusal was missing from
		// here, and that omission is the whole of why it took seven attempts to
		// stop: measured live, one 4,991-character replacement at line 84, sent
		// seven times, refused identically every time.
		return (
			record.error.includes(NO_CHANGE_ERROR_PREFIX) ||
			record.error.includes(DUPLICATED_RANGE_ERROR_PREFIX)
		);
	});
}

/**
 * Put the loop guard's warning where the model cannot miss it.
 *
 * Onto the failure text itself when there is one, because that is the sentence
 * the model is reading to decide what to do next, and a countdown filed beside
 * it in a field of its own is a footnote. The `No change` marker other
 * predicates match on is at the front of that string and stays there.
 */
function attachLoopWarning(output: unknown, warning: string): unknown {
	if (typeof output === "string") {
		return `${output}\n\n${warning}`;
	}
	if (Array.isArray(output)) {
		return [...output, { type: "text", text: warning }];
	}
	if (output != null && typeof output === "object") {
		const record = output as Record<string, unknown>;
		if (typeof record.error === "string" && record.error) {
			return { ...record, error: `${record.error}\n\n${warning}` };
		}
		return { ...record, loop_guard: warning };
	}
	return warning;
}

async function resolveRuleContent(
	rule: AgentExtensionRule,
): Promise<string | undefined> {
	const content =
		typeof rule.content === "function" ? await rule.content() : rule.content;
	const trimmed = content.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

function mergeSystemPromptRules(
	systemPrompt: string,
	rules: ReadonlyArray<string>,
): string {
	const base = systemPrompt.trim();
	const joined = rules
		.map((rule) => rule.trim())
		.filter(Boolean)
		.join("\n\n");
	// A prompt carrying its per-session values as spans gets the registered
	// rules the same way: they are the workspace's, and in place they would end
	// the prefix every session on the engine shares.
	const additional = hasPromptEnvironment(base)
		? markPromptEnvironment("Workspace rules", joined)
		: joined;
	if (base && additional) {
		return `${base}\n\n${additional}`;
	}
	return base || additional;
}

function isToolEnabledByPolicies(
	toolName: string,
	toolPolicies: AgentConfig["toolPolicies"],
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
	toolPolicies: AgentConfig["toolPolicies"],
): AgentTool[] {
	return tools.filter((tool) =>
		isToolEnabledByPolicies(tool.name, toolPolicies),
	);
}

function filterAvailableExtensionTools(
	tools: AgentTool[],
	toolPolicies: AgentConfig["toolPolicies"],
): AgentTool[] {
	return filterDisabledTools(filterToolsByPolicies(tools, toolPolicies));
}

function mergeRuntimeHooks(
	layers: Array<Partial<AgentRuntimeHooks> | undefined>,
): Partial<AgentRuntimeHooks> {
	const hooks = layers.filter(
		(layer): layer is Partial<AgentRuntimeHooks> => layer !== undefined,
	);
	if (hooks.length === 0) {
		return {};
	}

	return {
		beforeRun: async (ctx) => {
			let aggregate:
				| Awaited<ReturnType<NonNullable<AgentRuntimeHooks["beforeRun"]>>>
				| undefined;
			for (const hook of hooks) {
				const result = await hook.beforeRun?.(ctx);
				if (!result) continue;
				if (result.stop) return result;
				const appendContext = [aggregate?.appendContext, result.appendContext]
					.filter((value): value is string => Boolean(value?.trim()))
					.join("\n\n");
				aggregate = {
					...aggregate,
					...result,
					appendContext: appendContext || undefined,
				};
			}
			return aggregate;
		},
		afterRun: async (ctx) => {
			for (const hook of hooks) {
				await hook.afterRun?.(ctx);
			}
		},
		beforeModel: async (ctx) => {
			let request = ctx.request;
			let aggregate:
				| Awaited<ReturnType<NonNullable<AgentRuntimeHooks["beforeModel"]>>>
				| undefined;
			for (const hook of hooks) {
				const result = await hook.beforeModel?.({ ...ctx, request });
				if (!result) continue;
				if (result.stop) return result;
				aggregate = {
					...aggregate,
					...result,
					options: mergeModelOptions(aggregate?.options, result.options),
				};
				request = {
					...request,
					...(result.messages ? { messages: result.messages } : {}),
					...(result.tools ? { tools: result.tools } : {}),
					...(result.options
						? { options: mergeModelOptions(request.options, result.options) }
						: {}),
				};
			}
			return aggregate;
		},
		afterModel: async (ctx) => {
			for (const hook of hooks) {
				const result = await hook.afterModel?.(ctx);
				if (result?.stop) return result;
			}
			return undefined;
		},
		beforeTool: async (ctx) => {
			let input = ctx.input;
			let aggregate:
				| Awaited<ReturnType<NonNullable<AgentRuntimeHooks["beforeTool"]>>>
				| undefined;
			for (const hook of hooks) {
				const result = await hook.beforeTool?.({ ...ctx, input });
				if (!result) continue;
				if (result.stop || result.skip) return result;
				aggregate = { ...aggregate, ...result };
				if (Object.hasOwn(result, "input")) {
					input = result.input;
				}
			}
			return aggregate;
		},
		afterTool: async (ctx) => {
			let result = ctx.result;
			let aggregate:
				| Awaited<ReturnType<NonNullable<AgentRuntimeHooks["afterTool"]>>>
				| undefined;
			for (const hook of hooks) {
				const next = await hook.afterTool?.({ ...ctx, result });
				if (!next) continue;
				if (next.stop) return next;
				// Joined, as beforeRun does: a later layer returning
				// `appendContext: undefined` (mergeAgentHooks always sets the
				// key) must not erase an earlier layer's context.
				const appendContext = [aggregate?.appendContext, next.appendContext]
					.filter((value): value is string => Boolean(value?.trim()))
					.join("\n\n");
				aggregate = {
					...aggregate,
					...next,
					appendContext: appendContext || undefined,
				};
				if (next.result) {
					result = next.result;
				}
			}
			return aggregate;
		},
		onEvent: async (event) => {
			for (const hook of hooks) {
				await hook.onEvent?.(event);
			}
		},
	};
}

/**
 * Hard loop verdicts a session is allowed before the run is stopped. Two: one
 * warning the model can act on, and then the stop. One is not a warning at all
 * — it is the stop — and three spends another full strike countdown on a model
 * that has already ignored one.
 */
const LOOP_HARD_ESCALATION_LIMIT = 2;

/**
 * Appended to the first hard verdict. Deliberately unlike the soft warnings it
 * follows: those count strikes down, and a model that has ignored the countdown
 * needs to be told what to do differently, not counted at again.
 */
const LOOP_FINAL_WARNING =
	"This is the last attempt that will be allowed with these arguments — the run stops if the same call comes back. Do not send it again. Change what the call does: a different range, different text, or a different tool. If it is not clear what still needs changing, re-read the file and compare it against what you set out to fix.";

/** The first sentence of a loop verdict, for a one-line notice. */
function firstSentence(text: string): string {
	const flat = text.replace(/\s+/g, " ").trim();
	const end = flat.search(/[.!?](\s|$)/);
	return end >= 0 ? flat.slice(0, end + 1) : flat;
}

/**
 * Appended to the verdict that stops the run, so the abort names the loop.
 *
 * This is the only place the stop is worded. The tracker's `message` is the
 * diagnosis and nothing else, because the *first* hard verdict is a last
 * warning that lets the call run -- a diagnosis carrying "the run is being
 * stopped here" was attached to that warning too, and said so while the run
 * carried on for another twenty-two messages. Measured on pandorum session
 * 1789276298025_l5yr9: the stop text arrived at strike 4 and the run ended at
 * strike 5.
 */
const LOOP_STOP_NOTICE =
	"The last warning was already given and the same call came back, so the run is being stopped to avoid a loop. Retry to run it again as it stands, or send a message saying what to do differently.";

// =============================================================================
// Public types
// =============================================================================

/**
 * Listener invoked for every legacy `AgentEvent` produced by the
 * session runtime. Use `subscribeEvents(listener)` — it returns an
 * `unsubscribe` function.
 */
export type SessionEventListener = (event: AgentEvent) => void;

/** Subset of host-side deps needed by the session orchestrator. */
export interface SessionRuntimeOrchestratorDeps {
	readonly logger?: BasicLogger;
	readonly telemetry?: ITelemetryService;
	/**
	 * Test hook: override the `AgentRuntime` factory. Production
	 * callers leave this undefined and get the real `createAgentRuntime`.
	 */
	readonly createAgentRuntimeImpl?: (
		config: Parameters<typeof createAgentRuntime>[0],
	) => AgentRuntime;
}

/** Connection overrides applied via `updateConnection`. */
export type ConnectionOverrides = ConnectionUpdate;

// =============================================================================
// SessionRuntime orchestrator
// =============================================================================

/**
 * Per-session orchestrator. Construct once per agent session; call
 * `run` / `continue` repeatedly. The class matches the subset of
 * runtime-facing session surface.
 */
export class SessionRuntime {
	private config: AgentConfig;
	private readonly agentId: string;
	private readonly parentAgentId?: string;
	private readonly logger?: BasicLogger;
	// §3.4.4 telemetry parity. Currently consumed by the MistakeTracker's
	// `onLimitTelemetry` hook (task.mistake_limit_reached); most other
	// runtime telemetry is emitted host-side from the agent event stream
	// (services/agent-events.ts).
	readonly telemetry?: ITelemetryService;
	private readonly conversation: ConversationStore;
	private readonly toolResultCache: ToolResultCache;
	private cacheableToolNames = new Set<string>();
	private readonly maxCachedResultChars: number;
	private pendingTerminalError:
		| Extract<AgentEvent, { type: "error" }>
		| undefined;
	private readonly mistakeTracker: MistakeTracker;
	private readonly loopTracker: LoopDetectionTracker;
	/** Loop-guard warnings awaiting the tool result they belong to. */
	/**
	 * Loop warnings waiting for their call's result, each with the notice that
	 * says it was given. The notice goes out only when the warning is attached:
	 * it used to go out when the verdict was formed, so a repeat that then
	 * succeeded -- which gets no warning -- still showed "warning it to change
	 * approach" in the panel. Measured on pandorum (2026-11-14, kf07w): a full
	 * read straight after a `restore_file`, which asks for exactly that read,
	 * was shown as warned, and no request on the wire carried a word of it.
	 */
	private readonly pendingLoopWarnings = new Map<
		string,
		{
			message: string;
			notice: {
				phase: "soft" | "hard";
				text: string;
				iteration: number;
				toolName: string;
				extra?: Record<string, unknown>;
			};
			/**
			 * A hard verdict's mistake, recorded only if the call then fails. A
			 * repeat that works is what the guard was after, so it is neither a
			 * mistake nor a reason to stop (user ruling, 2026-11-14): it was
			 * recorded when the verdict was formed, before the call had run, and
			 * a run could be stopped for a call that succeeded after a "last
			 * warning" the model never saw.
			 */
			mistake?: Parameters<SessionRuntime["enqueueMistakeRecord"]>[0];
			/**
			 * A no-progress cycle on a write: the answer that keeps coming back,
			 * and what is said and recorded when a successful call gives it
			 * again. That success is the carousel, so the verdict holds for it.
			 */
			landed?: {
				answer: string;
				message: string;
				text: string;
				details: string;
			};
		}
	>();
	/**
	 * Each call's answer as the tool gave it, taken in `afterTool` before a
	 * warning is attached. `tool-finished` carries the result after that hook,
	 * so a warning shown on one landing made the next identical answer look
	 * different and broke the cycle it was warning about.
	 */
	private readonly loopAnswers = new Map<string, string>();
	/**
	 * Hard loop verdicts seen in this session, counted across tool names rather
	 * than per call signature. A run that works its way out of one loop and into
	 * another has not recovered, and the second one gets no second warning.
	 */
	private loopHardEscalations = 0;
	/**
	 * The calls already inspected in the current assistant message, by
	 * signature, and the ids of the identical siblings that were not.
	 *
	 * An identical call in the same message is not a repeat: no answer came
	 * back between them, so there is nothing the model failed to learn from.
	 * Counted as consecutive attempts, a fan-out of fifteen identical agents
	 * -- what the user asked for on pandorum 2026-09-23 (6djrz) -- tripped the
	 * last warning at the fifth and stopped the run at the sixth, failing all
	 * 75 calls of the message. The batch counts once; the next message's
	 * repeat is still a repeat.
	 */
	private loopBatchIteration: number | undefined;
	private readonly loopBatchKeys = new Set<string>();
	private readonly loopBatchSiblings = new Set<string>();
	/**
	 * True when `execution.loopDetection === false` at construction
	 * time. Loop inspection is skipped entirely — the tracker still
	 * exists for API compatibility but is never fed.
	 */
	private readonly loopDetectionDisabled: boolean;
	// Host-owned provider request preparation. This runs immediately
	// before the model call so every loop iteration sees extension
	// message builders and API-safe normalization.
	readonly messageBuilder: MessageBuilder;
	/**
	 * Contribution registry that hosts extension-provided tools,
	 * commands, message builders, and providers. Lazily initialized
	 * on first run (parity with legacy `Agent.ensureExtensionsInitialized`
	 * at `packages/agents/src/agent.ts:1122-1147`).
	 */
	private readonly contributionRegistry: ContributionRegistry<
		AgentExtension,
		AgentTool,
		Message[]
	>;
	private extensionsInitialized = false;
	private readonly listeners = new Set<SessionEventListener>();
	private readonly createAgentRuntimeImpl: (
		config: Parameters<typeof createAgentRuntime>[0],
	) => AgentRuntime;

	/** Stable run id for the active run. */
	private activeRunId: string | null = null;
	/** True while a run is in flight. `canStartRun()` is the negation. */
	private running = false;
	/** True once `abort()` has been requested for the active run. */
	private abortRequested = false;
	/** Last abort reason requested for the active run. */
	private abortReason: string | undefined;
	/** Set by {@link requestCompaction}, taken by the next prepared turn. */
	private compactionRequested = false;
	/** Reference to the current run's `AgentRuntime` so `abort` can forward. */
	private activeRuntime: AgentRuntime | null = null;
	/** Promise returned from the current run so shutdown can await its drain. */
	private activeRunPromise: Promise<AgentResult> | null = null;
	/** Per-run `Agent → AgentEvent` adapter; `reset()` each run. */
	private readonly eventAdapter = new RuntimeEventAdapter();
	/** Session-shutdown gate — rejects late runs. */
	private shutdownCalled = false;
	/** Running tally of tool-call records for `AgentResult.toolCalls`. */
	private currentRunToolCalls: ToolCallRecord[] = [];
	/** Aggregated usage across the current run. */
	private currentRunUsage: LegacyAgentUsage = {
		inputTokens: 0,
		outputTokens: 0,
	};
	/** Tool-start timestamps for `ToolCallRecord.durationMs`. */
	private toolStartedAt = new Map<string, Date>();
	/** Tool-call input snapshot for `ToolCallRecord.input`. */
	private toolInputs = new Map<string, unknown>();
	/**
	 * Per-turn tool outcome counters used by the MistakeTracker wiring.
	 * Reset on every `turn-started` event; consumed on `turn-finished`
	 * to feed `mistakeTracker.record` when every tool call erred and no
	 * successful call landed. Matches legacy `agent.ts` tool-failure
	 * mistake-feed path (§3.4.6 + pre-Step-9 oracle lines 972-997).
	 */
	private currentTurnSuccessfulTools = 0;
	private currentTurnFailedTools = 0;
	private currentTurnFailureDetails: string[] = [];
	/**
	 * Serial queue for `MistakeTracker.record(...)` + loop-detection
	 * side-effects fired from the sync `handleRuntimeEvent` stream. The
	 * tracker's `record()` is async but the runtime event stream is
	 * synchronous, so we chain tracker work onto a promise and await it
	 * in `executeRun` before returning the `AgentResult`.
	 */
	private activeTrackerWork: Promise<void> = Promise.resolve();
	/** True when tracker logic has issued an abort for the active run. */
	/**
	 * Set once a model has refused an image. Session-scoped: capabilities do not
	 * change mid-run, and re-attaching after a refusal only repeats it.
	 */
	private imageInputRefused = false;
	private trackerAbortInFlight = false;
	private readonly handleExternalAbort = (): void => {
		this.abort(this.config.abortSignal?.reason);
	};

	constructor(config: AgentConfig, deps: SessionRuntimeOrchestratorDeps = {}) {
		this.config = config;
		this.agentId = `agent_${randomUUID()}`;
		this.parentAgentId = config.parentAgentId;
		this.logger = deps.logger ?? config.logger;
		this.telemetry = deps.telemetry ?? config.telemetry;
		this.createAgentRuntimeImpl =
			deps.createAgentRuntimeImpl ?? createAgentRuntime;

		this.conversation = new ConversationStore(config.initialMessages);
		this.toolResultCache = new ToolResultCache(
			config.sessionId ?? this.agentId,
		);
		const messageBuilderOptions = getMessageBuilderOptionsFromEnv();
		// A host-configured cap wins over the environment: the env vars are the
		// rollback lever, the setting is a choice someone actually made.
		this.maxCachedResultChars =
			config.maxToolResultChars ??
			messageBuilderOptions.maxToolResultChars ??
			DEFAULT_MAX_TOOL_RESULT_CHARS;
		// The context window scales the stale-read rewrite threshold. Without it
		// the builder falls back to a fixed 64KB, which on a measured 110k-token
		// session left 13,801 bytes of correctly-detected superseded reads
		// unreclaimed on every build.
		const contextWindowTokens = tryGetModelInfo(config)?.contextWindow;
		this.messageBuilder = new MessageBuilder({
			...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
			...messageBuilderOptions,
			...(config.maxToolResultChars !== undefined
				? { maxToolResultChars: config.maxToolResultChars }
				: {}),
			// Never rewritten: the model keeps state keyed on the history.
			...(config.staleReadRewrites === false
				? { minOutdatedRewriteBytes: Number.POSITIVE_INFINITY }
				: {}),
			...(config.toolResultFormat
				? { toolResultFormat: config.toolResultFormat }
				: {}),
			getToolResultRecovery: (result) =>
				this.cacheableToolNames.has(result.name ?? "")
					? { uri: this.toolResultCache.uriFor(result.tool_use_id) }
					: undefined,
		});
		this.contributionRegistry = createContributionRegistry<
			AgentExtension,
			AgentTool,
			Message[]
		>({
			extensions: config.extensions ? [...config.extensions] : [],
			setupContext: {
				session: config.extensionContext?.session,
				client: config.extensionContext?.client,
				user: config.extensionContext?.user,
				workspaceInfo: config.extensionContext?.workspace,
				automation: config.extensionContext?.automation,
				logger: config.extensionContext?.logger ?? this.logger,
				telemetry: config.extensionContext?.telemetry ?? this.telemetry,
			},
		});
		// Resolve + validate eagerly so `getExtensionRegistry()` is
		// callable before the first run (legacy parity with
		// `Agent` constructor at packages/agents/src/agent.ts:158-159).
		// `setup()` is deferred to `ensureExtensionsInitialized` on
		// the first run so async extension setup can't block the
		// constructor.
		this.contributionRegistry.resolve();
		this.contributionRegistry.validate();

		const maxMistakes = config.execution?.maxConsecutiveMistakes ?? 6;
		this.mistakeTracker = new MistakeTracker({
			maxConsecutiveMistakes: maxMistakes,
			onLimitReached: config.onConsecutiveMistakeLimitReached,
			onLimitTelemetry: (context) => {
				// Read connection fields from `this.config` at fire time so a
				// mid-session `updateConnection` is reflected in the event.
				captureMistakeLimitReached(this.telemetry, {
					ulid: this.config.sessionId ?? this.conversation.getConversationId(),
					model: this.config.modelId,
					provider: this.config.providerId,
					reason: context.reason,
					consecutiveMistakes: context.consecutiveMistakes,
					maxConsecutiveMistakes: context.maxConsecutiveMistakes,
					agentId: this.agentId,
					conversationId: this.conversation.getConversationId(),
					parentAgentId: this.parentAgentId,
					isSubagent: Boolean(this.parentAgentId),
				});
			},
			emit: (event) => this.emitLegacyEvent(event),
			log: (level, message, metadata) =>
				leveledLog(this.logger, level, message, metadata),
			agentId: this.agentId,
			getConversationId: () => this.conversation.getConversationId(),
			getActiveRunId: () => this.activeRunId ?? "",
			appendRecoveryNotice: (message, _reason) => {
				this.conversation.appendMessage({
					role: "user",
					content: [{ type: "text", text: message }],
				});
			},
		});
		const loopDetectionInput = config.execution?.loopDetection;
		this.loopDetectionDisabled = loopDetectionInput === false;
		const loopConfig: Partial<LoopDetectionConfig> | undefined =
			loopDetectionInput === false || loopDetectionInput === undefined
				? undefined
				: loopDetectionInput;
		const workspace = config.extensionContext?.workspace;
		this.loopTracker = new LoopDetectionTracker(loopConfig, {
			root: workspace?.cwd ?? workspace?.rootPath,
		});
	}

	// -------------------------------------------------------------------
	// Accessors & state mutators
	// -------------------------------------------------------------------

	getAgentId(): string {
		return this.agentId;
	}

	getConversationId(): string {
		return this.conversation.getConversationId();
	}

	getMessages(): MessageWithMetadata[] {
		return this.conversation.getMessages();
	}

	/** True when no run is currently active and the session is not shut down. */
	canStartRun(): boolean {
		return !this.running && !this.activeRunPromise && !this.shutdownCalled;
	}

	/**
	 * Snapshot of the contribution registry (tools, commands, and other
	 * extension contributions).
	 *
	 * Before the first run, the registry is in the `validate` phase:
	 * extensions are validated but their `setup()` callbacks have not
	 * run yet, so the snapshot only reflects eagerly-declared
	 * contributions. After the first `run()`/`continue()`, the
	 * registry is initialized (§`ensureExtensionsInitialized`), and
	 * the snapshot reflects everything extensions registered via
	 * `api.registerTool` / `registerCommand` / `registerMessageBuilder`
	 * / `registerProvider` / `registerAutomationEventType`.
	 */
	getExtensionRegistry(): AgentExtensionRegistry<AgentTool, Message[]> {
		return this.contributionRegistry.getRegistrySnapshot();
	}

	/** Append additional tools to every subsequent turn's runtime config. */
	addTools(tools: AgentTool[]): void {
		if (tools.length === 0) {
			return;
		}
		const existing = new Set(this.config.tools.map((tool) => tool.name));
		const merged = [...this.config.tools];
		for (const tool of tools) {
			if (!existing.has(tool.name)) {
				merged.push(tool);
				existing.add(tool.name);
			}
		}
		this.config = { ...this.config, tools: merged };
	}

	/** Mutate provider / reasoning fields for subsequent runs. */
	updateConnection(overrides: ConnectionOverrides): void {
		const updates = normalizeConnectionUpdate(overrides);
		const next: AgentConfig = { ...this.config };
		if (updates.providerId !== undefined) next.providerId = updates.providerId;
		if (updates.modelId !== undefined) next.modelId = updates.modelId;
		if (updates.apiKey !== undefined) next.apiKey = updates.apiKey;
		if (updates.baseUrl !== undefined) next.baseUrl = updates.baseUrl;
		if (updates.headers !== undefined) next.headers = updates.headers;
		if (updates.providerConfig !== undefined)
			next.providerConfig = updates.providerConfig;
		if (Object.hasOwn(updates, "reasoningEffort")) {
			next.reasoningEffort = updates.reasoningEffort ?? undefined;
		}
		if (Object.hasOwn(updates, "thinkingBudgetTokens")) {
			next.thinkingBudgetTokens = updates.thinkingBudgetTokens ?? undefined;
		}
		if (Object.hasOwn(updates, "thinking")) {
			next.thinking = updates.thinking ?? undefined;
			if (updates.thinking === false || updates.thinking === null) {
				next.reasoningEffort = undefined;
				next.thinkingBudgetTokens = undefined;
			}
		}
		this.config = next;
	}

	/**
	 * The turn cap for the next run or continuation. `undefined` is no cap.
	 *
	 * A delegated agent stopped at its cap is continued, not restarted: the
	 * lead raises the cap and the same conversation goes on from its last turn.
	 * Each run counts its turns from zero, so this is the allowance for that
	 * one continuation.
	 */
	setMaxIterations(maxIterations: number | undefined): void {
		this.config = { ...this.config, maxIterations };
	}

	getMaxIterations(): number | undefined {
		return this.config.maxIterations;
	}

	/**
	 * Compact before the next model request, as a manual compaction. For the
	 * lead's `compact_agents`: frees the agent's KV cells without stopping it.
	 * Takes effect at the agent's next turn; a run that has ended does it on
	 * its next continuation.
	 */
	requestCompaction(): void {
		this.compactionRequested = true;
	}

	/** Whether a compaction was asked for and not yet begun, for status. */
	hasCompactionRequest(): boolean {
		return this.compactionRequested;
	}

	private takeCompactionRequest(): boolean {
		const requested = this.compactionRequested;
		this.compactionRequested = false;
		return requested;
	}

	clearHistory(): void {
		this.conversation.clearHistory();
		this.resetConversationBoundaryTrackers();
	}

	restore(messages: readonly MessageWithMetadata[]): void {
		this.conversation.restore(messages);
		this.resetConversationBoundaryTrackers();
	}

	private resetConversationBoundaryTrackers(): void {
		this.toolResultCache.clear();
		this.messageBuilder.resetConversationState();
		this.mistakeTracker.reset();
		this.loopTracker.reset();
	}

	// -------------------------------------------------------------------
	// Event subscription (legacy shape)
	// -------------------------------------------------------------------

	/**
	 * Subscribe to **legacy** `AgentEvent`s. The session runtime
	 * translates the new `AgentRuntimeEvent` stream via
	 * `RuntimeEventAdapter` before fanout, so consumers see the
	 * pre-swap shape.
	 */
	subscribeEvents(listener: SessionEventListener): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	// -------------------------------------------------------------------
	// Abort / shutdown
	// -------------------------------------------------------------------

	notifyPendingUserMessage(): void {
		this.activeRuntime?.notifyPendingUserMessage();
	}

	abort(reason?: unknown): void {
		const message =
			typeof reason === "string"
				? reason
				: reason instanceof Error
					? reason.message
					: reason === undefined
						? undefined
						: String(reason);
		this.abortRequested = true;
		this.abortReason = message;
		if (this.activeRunPromise) {
			/**
			 * Why this exists in hub mode:
			 *
			 * The TUI and the runtime are not always in the same process. In hub
			 * mode, the visible TUI talks to a shared daemon over websocket. When the
			 * user sends a prompt, the TUI sends a "start this run" command to the
			 * daemon. The daemon starts the AgentRuntime and stores the promise for
			 * that run as `activeRunPromise`.
			 *
			 * If the user presses Escape, the TUI sends a separate "cancel the
			 * current run" command to the daemon. Cancelling a run means aborting the
			 * AgentRuntime. That is supposed to interrupt the provider stream or any
			 * other in-flight async work, and the normal way that interruption shows
			 * up in JavaScript is a rejected promise. That rejection is not a bug by
			 * itself. It is the expected result of the user saying "stop this
			 * request."
			 *
			 * The important detail is that the rejection is already handled by the
			 * code path that started the run. The original "start this run" command
			 * is still awaiting `sessionHost.send(...)`, and that await is what
			 * should eventually turn the run result or run error into a reply/event
			 * for the client.
			 *
			 * The problem we hit was a timing gap inside the daemon process. The
			 * separate cancel command can call `activeRuntime.abort(message)` while
			 * the original start command is still waiting elsewhere. The abort can
			 * make `activeRunPromise` reject immediately. If the runtime reports that
			 * rejection before the original start command observes it, Node/Bun can
			 * briefly classify it as an `unhandledRejection`.
			 *
			 * In the hub daemon, `unhandledRejection` is fatal. That is normally the
			 * right policy because real unhandled errors should not be ignored. But
			 * for this cancellation path it meant Escape could kill the daemon even
			 * though the run error was expected and the original start command was
			 * still responsible for handling it. After the daemon died, the next
			 * prompt looked like it started loading, then silently stalled because
			 * the TUI was talking to a dead runtime process.
			 *
			 * This `.catch()` is not the real application-level error handling. It is
			 * only a local safety observer attached before we trigger the abort, so
			 * the daemon does not mistake an expected cancellation rejection for a
			 * process crash. We do not replace `activeRunPromise`, await this catch,
			 * or convert the rejection into success. The original start command, and
			 * any other caller awaiting `run()` / `continue()`, still receives the
			 * same result or error it would have received without this observer.
			 */
			void this.activeRunPromise.catch(() => {});
		}
		this.activeRuntime?.abort(message);
	}

	/** Shut the session down after any active run drains. */
	async shutdown(_reason?: string, _timeoutMs?: number): Promise<void> {
		if (this.running) {
			if (!this.abortRequested || !this.activeRunPromise) {
				throw new SessionRunInProgressError(this.agentId);
			}
			await this.activeRunPromise;
		}
		if (this.shutdownCalled) {
			return;
		}
		this.shutdownCalled = true;
		this.toolResultCache.clear();
	}

	// -------------------------------------------------------------------
	// Run / continue
	// -------------------------------------------------------------------

	run(
		userMessage: string,
		userImages?: string[],
		userFiles?: string[],
	): Promise<AgentResult> {
		const rejection = this.getRunAdmissionError();
		if (rejection) return Promise.reject(rejection);
		this.conversation.resetForRun();
		this.resetConversationBoundaryTrackers();
		return this.executeRun({
			userMessage,
			userImages,
			userFiles,
			isContinue: false,
		});
	}

	/**
	 * Start a run whose conversation opens with `head`, then the task.
	 *
	 * The head is user turns that precede the task verbatim -- a sub-agent's
	 * shared knowledge and role. Seeded as their own turns rather than folded
	 * into the task, because on a KV pool each is a layer several agents share,
	 * and it only shares if it is its own turn, byte for byte.
	 */
	runWithHead(
		head: readonly string[],
		userMessage: string,
	): Promise<AgentResult> {
		this.conversation.resetForRun();
		this.resetConversationBoundaryTrackers();
		this.conversation.appendMessages(
			head.map((text) => ({
				role: "user" as const,
				content: [{ type: "text" as const, text }],
			})),
		);
		return this.executeRun({ userMessage, isContinue: false });
	}

	continue(
		userMessage?: string,
		userImages?: string[],
		userFiles?: string[],
	): Promise<AgentResult> {
		const rejection = this.getRunAdmissionError();
		if (rejection) return Promise.reject(rejection);
		return this.executeRun({
			userMessage,
			userImages,
			userFiles,
			isContinue: true,
		});
	}

	// -------------------------------------------------------------------
	// Private implementation
	// -------------------------------------------------------------------

	private async composeSystemPrompt(
		availableToolNames: ReadonlySet<string>,
	): Promise<string> {
		const rules: string[] = [];
		for (const rule of this.contributionRegistry.getRegisteredRules()) {
			if (
				rule.whenToolAvailable &&
				!availableToolNames.has(rule.whenToolAvailable)
			) {
				continue;
			}
			const content = await resolveRuleContent(rule);
			if (content) {
				rules.push(content);
			}
		}
		return mergeSystemPromptRules(this.config.systemPrompt, rules);
	}

	private getRunAdmissionError(): Error | undefined {
		if (this.shutdownCalled)
			return new Error(
				`SessionRuntime.run called after shutdown (agentId=${this.agentId})`,
			);
		if (this.running || this.activeRunPromise)
			return new Error(
				`SessionRuntime state is "running"; call canStartRun() first (agentId=${this.agentId})`,
			);
		return undefined;
	}

	private executeRun(input: {
		userMessage?: string;
		userImages?: string[];
		userFiles?: string[];
		isContinue: boolean;
	}): Promise<AgentResult> {
		let activePromise!: Promise<AgentResult>;
		activePromise = this.executeRunWithAuthRetry(input)
			.then(
				(result) => {
					if (result.finishReason === "error") {
						this.recordTerminalError(result.text, "result");
						return { ...result, messages: this.conversation.getMessages() };
					}
					this.pendingTerminalError = undefined;
					return result;
				},
				(error: unknown) => {
					this.recordTerminalError(
						error instanceof Error ? error.message : String(error),
						"thrown",
					);
					throw error;
				},
			)
			.finally(() => {
				if (this.activeRunPromise === activePromise) {
					this.activeRunPromise = null;
				}
			});
		this.activeRunPromise = activePromise;
		return activePromise;
	}

	private recordTerminalError(
		message: string,
		source: "result" | "thrown",
	): void {
		this.conversation.appendMessage({
			id: `error_${crypto.randomUUID()}`,
			role: "assistant",
			content: [{ type: "text", text: message }],
			ts: Date.now(),
			metadata: { displayOnly: true, displayRole: "error" },
			modelInfo: { id: this.config.modelId, provider: this.config.providerId },
		});
		const event = this.pendingTerminalError;
		this.pendingTerminalError = undefined;
		this.emitLegacyEvent(
			event?.error.message === message
				? event
				: {
						type: "error",
						error: new Error(message),
						recoverable: false,
						iteration: 0,
					},
		);
		// Count terminal visible failures without collecting provider error text,
		// prompts, credentials, or transcript content.
		try {
			captureSessionErrorRecorded(this.telemetry, {
				sessionId: this.config.sessionId,
				provider: this.config.providerId,
				model: this.config.modelId,
				source,
			});
		} catch {
			// Telemetry must not prevent the transcript from being returned/saved.
		}
	}

	/**
	 * Retry a run once when it failed with an auth-like error and the host
	 * refreshed credentials via `config.onAuthError`. The failed attempt's
	 * trail is already persisted to the conversation store, so the retry
	 * continues from where the stream died instead of replaying the run.
	 */
	private async executeRunWithAuthRetry(input: {
		userMessage?: string;
		userImages?: string[];
		userFiles?: string[];
		isContinue: boolean;
	}): Promise<AgentResult> {
		const result = await this.executeRunInternal(input);
		if (
			result.finishReason !== "error" ||
			!this.config.onAuthError ||
			!isLikelyAuthError(result.text)
		) {
			return result;
		}
		const refreshed = await this.config.onAuthError().catch(() => false);
		if (!refreshed) {
			return result;
		}
		const retryResult = await this.executeRunInternal({ isContinue: true });
		captureAuthRunRetry(this.telemetry, this.config.providerId, {
			recovered: retryResult.finishReason !== "error",
		});
		return retryResult;
	}

	private async executeRunInternal(input: {
		userMessage?: string;
		userImages?: string[];
		userFiles?: string[];
		isContinue: boolean;
	}): Promise<AgentResult> {
		if (this.shutdownCalled) {
			throw new Error(
				`SessionRuntime.run called after shutdown (agentId=${this.agentId})`,
			);
		}
		if (this.running) {
			throw new Error(
				`SessionRuntime state is "running"; call canStartRun() first (agentId=${this.agentId})`,
			);
		}
		this.running = true;
		this.abortRequested = false;
		this.abortReason = undefined;
		this.activeRunId = `run_${Date.now()}_${Math.random()
			.toString(36)
			.slice(2, 8)}`;
		// Lazily initialize contribution-registry extensions on the
		// first run, before runtime construction.
		await this.ensureExtensionsInitialized();
		this.eventAdapter.reset();
		this.currentRunToolCalls = [];
		this.currentRunUsage = { inputTokens: 0, outputTokens: 0 };
		this.toolStartedAt.clear();
		this.toolInputs.clear();
		this.loopAnswers.clear();
		this.currentTurnSuccessfulTools = 0;
		this.currentTurnFailedTools = 0;
		this.currentTurnFailureDetails = [];
		this.activeTrackerWork = Promise.resolve();
		this.trackerAbortInFlight = false;

		const startedAt = new Date();
		const effectiveUserMessage = input.userMessage;

		// Append the user turn (if any) to the conversation store. This
		// must happen BEFORE we snapshot `initialMessages` below so the
		// runtime sees the user message as part of its seed — we then
		// pass an empty input to `runtime.run()` so the runtime does not
		// append the message a second time (AgentRuntime.execute treats
		// a falsy input as "no additional messages", per
		// packages/agents/src/agent-runtime.ts normalizeInput path).
		if (effectiveUserMessage !== undefined) {
			const content = await buildUserTurnContent(
				effectiveUserMessage,
				input.userImages,
				input.userFiles,
				this.config.userFileContentLoader,
			);
			this.conversation.appendMessage({
				id: crypto.randomUUID(),
				role: "user",
				content,
			});
		}

		// Build the AgentRuntime for this turn.
		const agentModel = createAgentModelFromConfig(
			this.config,
			this.logger,
			this.telemetry,
			// This is the conversation, so this is the request whose token count
			// and output cap the compaction pass is entitled to read back.
			{ conversation: true },
		);
		// Merge extension-contributed tools with the config-declared
		// tools for this turn. Extensions register tools via
		// `api.registerTool` during `setup()` — parity with legacy
		// `Agent.ensureExtensionsInitialized` at pre-Step-9 `agent.ts:1140-1146`
		// which merged `this.contributionRegistry.getRegisteredTools()`
		// into `this.config.tools`. Dedupe by name so a config tool
		// wins over a same-named extension tool (legacy behaviour:
		// `validateTools` rejects duplicates; here we prefer the
		// explicitly-declared config tool).
		const extensionToolsByName = new Map<string, AgentTool>();
		for (const tool of this.contributionRegistry.getRegisteredTools()) {
			extensionToolsByName.set(tool.name, tool);
		}
		const extensionTools = filterAvailableExtensionTools(
			[...extensionToolsByName.values()],
			this.config.toolPolicies,
		);
		const mergedToolsByName = new Map<string, AgentTool>();
		for (const tool of extensionTools) {
			mergedToolsByName.set(tool.name, tool);
		}
		for (const tool of this.config.tools) {
			mergedToolsByName.set(tool.name, tool);
		}
		const conversationId = this.conversation.getConversationId();
		const modelInfo = tryGetModelInfo(this.config);
		const dedicatedImageGeneration = usesImageGenerationOperation(
			modelInfo ?? {},
		);
		const toolCallingDisabled =
			dedicatedImageGeneration || !modelSupportsToolCalling(modelInfo ?? {});
		const availableTools = filterAvailableExtensionTools(
			Array.from(mergedToolsByName.values()),
			this.config.toolPolicies,
		);
		const tools = toolCallingDisabled ? [] : availableTools;
		const systemPrompt = await this.composeSystemPrompt(
			new Set(tools.map((tool) => tool.name)),
		);
		// Seed initialMessages with the full prior transcript (including
		// the user message we just appended) so multi-turn history is
		// preserved across runs. Fixes P1 #1: prior turns were silently
		// lost because `createAgentRuntimeConfig` received no seed and
		// `replaceMessages(runResult.messages)` downstream overwrote the
		// conversation with just the current-turn trail.
		const initialMessages = messagesToAgentMessages(
			this.conversation.getMessages(),
		);
		this.cacheableToolNames = new Set(
			tools
				.filter((tool) => tool.resultPolicy === "cache-oversized")
				.map((tool) => tool.name.toLowerCase()),
		);
		const runtimeConfig = createAgentRuntimeConfig({
			agentConfig: {
				...this.config,
				onImageInputUnsupported: () => {
					this.imageInputRefused = true;
				},
				// The same answer the tools guard on, so a description that could
				// not be produced is judged against what this model can actually
				// do rather than against a second opinion.
				modelSupportsImages:
					!this.imageInputRefused &&
					// An empty list is a model that declared nothing, not one that
					// declared it cannot take images -- `[].includes` would read the
					// first as the second and refuse every screenshot.
					(modelInfo?.capabilities?.length
						? modelInfo.capabilities.includes("images")
						: true),
			},
			sessionId: this.config.sessionId,
			agentId: this.agentId,
			conversationId,
			parentAgentId: this.parentAgentId,
			model: agentModel,
			logger: this.logger,
			telemetry: this.telemetry,
			tools,
			toolContextMetadata: {
				// Optimistic when a model declares no capabilities, which is every
				// model outside the shipped catalog — including the local ones this
				// fork runs, where screenshots do work. A model that refuses an
				// image says so, and `onImageInputUnsupported` flips this for the
				// rest of the session, so the wrong guess costs one turn instead of
				// one per tool call.
				modelSupportsImages:
					!this.imageInputRefused &&
					// An empty list is a model that declared nothing, not one that
					// declared it cannot take images -- `[].includes` would read the
					// first as the second and refuse every screenshot.
					(modelInfo?.capabilities?.length
						? modelInfo.capabilities.includes("images")
						: true),
				...this.config.toolContextMetadata,
				toolResultCache: this.toolResultCache,
			},
			hooks: this.createRuntimeHooks(),
			prepareTurn: this.createRuntimePrepareTurn(modelInfo, tools),
			initialMessages,
			completionPolicy: toolCallingDisabled ? null : undefined,
			systemPrompt,
		});
		const runtime = this.createAgentRuntimeImpl(runtimeConfig);
		this.activeRuntime = runtime;

		// Subscribe to runtime events; fan out legacy events to listeners
		// and keep private book-keeping for tool-call records / usage.
		const unsubscribe = runtime.subscribe((event: AgentRuntimeEvent) => {
			// AgentRuntime does not accept abort() until run-started. Retain an abort
			// requested during finite startup and forward it at that existing lifecycle
			// boundary instead of adding a second initialization-cancellation path.
			if (event.type === "run-started" && this.abortRequested) {
				runtime.abort(this.abortReason);
			}
			this.handleRuntimeEvent(event);
		});
		if (this.config.abortSignal) {
			if (this.config.abortSignal.aborted) {
				this.handleExternalAbort();
			} else {
				this.config.abortSignal.addEventListener(
					"abort",
					this.handleExternalAbort,
					{ once: true },
				);
			}
		}

		let runResult: AgentRunResult | undefined;
		let thrownError: Error | undefined;
		try {
			// Pass empty input so AgentRuntime does not duplicate the
			// user message we already seeded via `initialMessages`. The
			// runtime's `normalizeInput` treats `""`/`undefined` as
			// "no extra messages".
			if (input.isContinue) {
				runResult = await runtime.continue(undefined);
			} else {
				runResult = await runtime.run("");
			}
		} catch (error) {
			thrownError = error instanceof Error ? error : new Error(String(error));
		} finally {
			unsubscribe();
			// A tool can outlive the run that called it: a round spawned in the
			// background keeps reporting through its call's `emitUpdate`, which
			// emits on this runtime. With nothing subscribed, its agents' rows
			// froze the moment the lead's turn ended or was cancelled -- agents
			// stopped from the panel after that ended and still read as running
			// or queued (pandorum, 2026-10-03). Only tool updates are followed:
			// everything else from an ended run is a straggler.
			runtime.subscribe((event: AgentRuntimeEvent) => {
				if (event.type !== "tool-updated") {
					return;
				}
				for (const legacy of this.eventAdapter.translate(event)) {
					this.emitLegacyEvent(legacy);
				}
			});
			this.config.abortSignal?.removeEventListener(
				"abort",
				this.handleExternalAbort,
			);
			// Drain any in-flight tracker work (mistake/loop side-effects
			// queued from handleRuntimeEvent) before we clear state so a
			// late abort can still reach the runtime if needed.
			try {
				await this.activeTrackerWork;
			} catch (error) {
				this.logger?.error?.(
					"SessionRuntime tracker work failed during drain",
					{ agentId: this.agentId, error },
				);
			}
			this.activeRuntime = null;
			this.running = false;
			this.abortRequested = false;
			this.abortReason = undefined;
		}

		// Persist the runtime's message trail back into the conversation
		// store so later turns see assistant output. The runtime state
		// was seeded with the full transcript, so `runResult.messages`
		// IS the complete new transcript (seed + newly-produced turn).
		if (runResult && runResult.messages.length > 0) {
			const replacement = agentMessagesToMessagesWithMetadata(
				runResult.messages,
			);
			this.conversation.replaceMessages(replacement);
		}

		const endedAt = new Date();
		try {
			return this.buildLegacyResult({
				runResult,
				thrownError,
				startedAt,
				endedAt,
			});
		} finally {
			this.activeRunId = null;
		}
	}

	/**
	 * Initialize the contribution registry once per session. Runs
	 * extension `setup()` callbacks so they can `registerTool`,
	 * `registerCommand`, `registerMessageBuilder`, and
	 * `registerProvider`. Matches legacy `Agent.ensureExtensionsInitialized`
	 * at pre-Step-9 `agent.ts:1122-1147`:
	 *
	 *   - on `hookErrorMode === "throw"`, setup failures propagate;
	 *   - otherwise setup failures emit a recoverable `error` event
	 *     via the legacy event channel and leave the registry
	 *     partially initialized.
	 *
	 * Idempotent: subsequent calls are no-ops once the registry has
	 * been activated.
	 */
	private async ensureExtensionsInitialized(): Promise<void> {
		if (this.extensionsInitialized) {
			return;
		}
		try {
			await this.contributionRegistry.initialize({
				tolerateSetupErrors: this.config.hookErrorMode !== "throw",
			});
		} catch (error) {
			if (this.config.hookErrorMode === "throw") {
				throw error;
			}
			this.emitLegacyEvent({
				type: "error",
				error: error instanceof Error ? error : new Error(String(error)),
				recoverable: true,
				iteration: 0,
			});
		}
		this.extensionsInitialized = true;
	}

	private createRuntimeHooks(): Partial<AgentRuntimeHooks> {
		const hooks = mergeRuntimeHooks([
			this.config.hooks,
			...this.contributionRegistry
				.getValidatedExtensions()
				.map((extension) => extension.hooks),
		]);
		return {
			...hooks,
			afterTool: async (ctx) => {
				const after = await hooks.afterTool?.(ctx);
				const result = after?.result ?? ctx.result;
				if (ctx.tool.resultPolicy === "cache-oversized") {
					const { text: previewText } = prepareToolResultPreview(
						toPersistedToolResultContent(result.output),
					);
					if (
						typeof previewText === "string" &&
						previewText.length > this.maxCachedResultChars
					) {
						const { text } = prepareToolResultRecovery(result.output);
						if (typeof text === "string")
							this.toolResultCache.store(ctx.toolCall.toolCallId, text);
					}
				}
				const answer = loopResultSignature(result.output);
				this.loopAnswers.set(ctx.toolCall.toolCallId, answer);
				const pending = this.pendingLoopWarnings.get(ctx.toolCall.toolCallId);
				if (pending === undefined) {
					return after;
				}
				this.pendingLoopWarnings.delete(ctx.toolCall.toolCallId);
				// Only onto a failure. The verdict is formed before the call runs,
				// and a repeat that finally works is the outcome the guard wants —
				// telling it how many strikes are left would be counting down a
				// success.
				const failed =
					result.isError === true ||
					allOperationsFailed(result.output) ||
					introducedRegression(result.output) ||
					declaredNoOp(result.output);
				// A success that gives the cycle's answer once more is the
				// carousel itself, not a recovery.
				const landed =
					!failed && pending.landed?.answer === answer
						? pending.landed
						: undefined;
				if (!failed && !landed) {
					if (pending.notice.phase === "hard") {
						// The verdict did not stand: the call it was about worked.
						this.loopHardEscalations = Math.max(
							0,
							this.loopHardEscalations - 1,
						);
					}
					return after;
				}
				const warning = landed ? landed.message : pending.message;
				if (pending.mistake) {
					this.enqueueMistakeRecord(
						landed
							? { ...pending.mistake, details: landed.details }
							: pending.mistake,
					);
				}
				this.emitLoopNotice(
					pending.notice.phase,
					landed ? landed.text : pending.notice.text,
					pending.notice.iteration,
					pending.notice.toolName,
					pending.notice.extra,
				);
				return {
					...after,
					result: {
						...result,
						output: attachLoopWarning(result.output, warning),
					},
				};
			},
			beforeModel: async (ctx) => {
				const control = await hooks.beforeModel?.(ctx);
				if (control?.stop) {
					return control;
				}
				const messages = control?.messages ?? ctx.request.messages;
				const preparedMessages =
					await this.prepareMessagesForModelRequest(messages);
				return {
					...control,
					messages: preparedMessages,
				};
			},
		};
	}

	private createRuntimePrepareTurn(
		modelInfo: ModelInfo | undefined,
		tools: AgentTool[],
	):
		| ((context: AgentRuntimePrepareTurnContext) => Promise<
				| {
						messages?: readonly AgentMessage[];
						systemPrompt?: string;
				  }
				| undefined
		  >)
		| undefined {
		const prepareTurn = this.config.prepareTurn;
		if (!prepareTurn) {
			return undefined;
		}

		return async (context) => {
			const messages = agentMessagesToMessagesWithMetadata(context.messages);
			const apiMessages = await this.prepareProviderMessagesForApi(messages);
			const result = await prepareTurn({
				agentId: context.agentId,
				conversationId:
					context.conversationId ?? this.conversation.getConversationId(),
				parentAgentId: context.parentAgentId ?? null,
				iteration: context.iteration,
				messages,
				apiMessages,
				abortSignal: context.signal ?? new AbortController().signal,
				systemPrompt: context.systemPrompt ?? "",
				tools,
				model: {
					id: this.config.modelId,
					provider: this.config.providerId,
					info: modelInfo,
				},
				overflowRecovery: context.overflowRecovery,
				...(this.takeCompactionRequest() ? { compactionRequested: true } : {}),
				previousRequestInputTokens: context.previousRequestInputTokens,
				emitStatusNotice: context.emitStatusNotice,
				reportUsage: context.reportUsage,
			});
			if (!result) {
				return undefined;
			}
			return {
				...(result.messages
					? { messages: messagesToAgentMessages(result.messages) }
					: {}),
				...(result.systemPrompt !== undefined
					? { systemPrompt: result.systemPrompt }
					: {}),
			};
		};
	}

	private async prepareMessagesForModelRequest(
		messages: readonly AgentMessage[],
	): Promise<AgentMessage[]> {
		const providerMessages = await this.prepareProviderMessagesForApi(
			agentMessagesToMessages(messages),
		);
		return messagesToAgentMessages(providerMessages);
	}

	private async prepareProviderMessagesForApi(
		messages: MessageWithMetadata[],
	): Promise<MessageWithMetadata[]> {
		let providerMessages = messages;
		const messageBuilders =
			this.contributionRegistry.getRegistrySnapshot().messageBuilder;
		for (const builder of messageBuilders) {
			providerMessages = await builder.build(providerMessages);
		}
		return this.messageBuilder.buildForApi(providerMessages);
	}

	private handleRuntimeEvent(event: AgentRuntimeEvent): void {
		// Track tool-call records before translation so the timing data
		// is available to observers via `AgentResult.toolCalls`.
		switch (event.type) {
			case "message-added":
			case "assistant-message": {
				this.syncConversationFromRuntimeMessage(event.snapshot.messages, [
					event.message,
				]);
				break;
			}
			case "turn-started": {
				this.toolResultCache.advanceIteration();
				// Reset per-turn tool-outcome counters used by the
				// MistakeTracker wiring. Parity with pre-Step-9
				// agent.ts which accumulates per-iteration success/fail
				// counts and feeds them into recordMistake at the
				// turn boundary.
				this.currentTurnSuccessfulTools = 0;
				this.currentTurnFailedTools = 0;
				this.currentTurnFailureDetails = [];
				break;
			}
			case "tool-started": {
				this.toolStartedAt.set(event.toolCall.toolCallId, new Date());
				this.toolInputs.set(event.toolCall.toolCallId, event.toolCall.input);
				if (event.toolCall.execution) {
					break;
				}
				// Loop-detection inspection: identical consecutive
				// tool-call signatures trip the tracker. On "soft"
				// verdict we append a recovery notice; on "hard"
				// verdict we feed the mistake tracker with
				// forceAtLimit:true and abort. Parity with pre-Step-9
				// agent.ts L917-954.
				this.inspectLoopForToolCall(
					event.toolCall.toolName,
					event.toolCall.input,
					event.iteration,
					event.toolCall.toolCallId,
				);
				break;
			}
			case "tool-finished": {
				const startedAt = this.toolStartedAt.get(event.toolCall.toolCallId);
				const endedAt = new Date();
				const input = this.toolInputs.get(event.toolCall.toolCallId);
				this.toolStartedAt.delete(event.toolCall.toolCallId);
				this.toolInputs.delete(event.toolCall.toolCallId);
				const resultPart = event.message.content.find(
					(part) => part.type === "tool-result",
				);
				const isError =
					resultPart?.type === "tool-result" && resultPart.isError === true;
				// Tell the loop tracker whether this call got anywhere. A tool
				// that returns the `{query, result, success}` envelope reports
				// its own failure there rather than by throwing, so a thrown
				// error is not the whole story: an edit that changed nothing
				// comes back as a normal return with `success: false`, and an
				// edit that broke the file comes back successful but marked
				// `regressed`.
				const finishedOutput =
					resultPart?.type === "tool-result" ? resultPart.output : undefined;
				// A sibling of an identical call in the same message was never
				// inspected, and its outcome is the first one's, not a second.
				const loopSibling = this.loopBatchSiblings.delete(
					event.toolCall.toolCallId,
				);
				if (!loopSibling)
					this.noteLoopOutcome(
						!isError &&
							!allOperationsFailed(finishedOutput) &&
							!introducedRegression(finishedOutput),
						declaredNoOp(finishedOutput),
						// The answer itself, so the tracker can see a call that keeps
						// being answered the same way. The consecutive counter is
						// defeated by any call in between, and in the session this was
						// built from there always was one.
						//
						// Not the raw signature: `editor` and `restore_file` end their
						// answer with the revision the file is now at, which goes up on
						// every write, so two otherwise identical answers never matched.
						this.loopAnswers.get(event.toolCall.toolCallId) ??
							loopResultSignature(finishedOutput),
					);
				this.loopAnswers.delete(event.toolCall.toolCallId);
				const errorText = isError
					? formatToolResultError(finishedOutput)
					: undefined;
				const record: ToolCallRecord = {
					id: event.toolCall.toolCallId,
					name: event.toolCall.toolName,
					execution: event.toolCall.execution,
					input,
					output:
						resultPart?.type === "tool-result" ? resultPart.output : undefined,
					error: errorText,
					durationMs:
						startedAt === undefined
							? 0
							: endedAt.getTime() - startedAt.getTime(),
					startedAt: startedAt ?? endedAt,
					endedAt,
				};
				this.currentRunToolCalls.push(record);
				if (event.toolCall.execution) {
					break;
				}
				// Per-turn success/failure bookkeeping for MistakeTracker.
				if (isError) {
					this.currentTurnFailedTools += 1;
					if (errorText) {
						this.currentTurnFailureDetails.push(
							`[${event.toolCall.toolName}] ${errorText}`,
						);
					}
				} else {
					this.currentTurnSuccessfulTools += 1;
				}
				break;
			}
			case "turn-finished": {
				// End-of-turn mistake evaluation: legacy parity (pre-Step-9
				// agent.ts L972-997). When some tool calls failed and the
				// turn had no successful tool calls, record a mistake;
				// reset on productive turns.
				const failed = this.currentTurnFailedTools;
				const succeeded = this.currentTurnSuccessfulTools;
				if (failed > 0 && succeeded === 0) {
					const details = this.currentTurnFailureDetails.join("; ");
					this.enqueueMistakeRecord({
						iteration: event.iteration,
						reason: "tool_execution_failed",
						details: `${failed} tool call(s) failed${
							details ? `: ${details}` : ""
						}`,
					});
				} else if (succeeded > 0) {
					// Productive turn — reset the tracker so transient
					// failures don't accumulate across unrelated turns.
					//
					// Through the same queue the records go through. Resetting
					// synchronously raced them: a record already queued applied
					// after the reset had run and restored the count, so a run
					// that alternated failures with successful edits still
					// stopped on "6 errors in a row" having never had six.
					this.enqueueMistakeReset();
				}
				break;
			}
			case "usage-updated": {
				this.currentRunUsage = {
					inputTokens: event.usage.inputTokens,
					outputTokens: event.usage.outputTokens,
					cacheReadTokens:
						event.usage.cacheReadTokens > 0
							? event.usage.cacheReadTokens
							: undefined,
					cacheWriteTokens:
						event.usage.cacheWriteTokens > 0
							? event.usage.cacheWriteTokens
							: undefined,
					totalCost: event.usage.totalCost,
				};
				break;
			}
			default:
				break;
		}
		for (const legacy of this.eventAdapter.translate(event)) {
			if (legacy.type === "error" && !legacy.recoverable) {
				// Auth retry is an internal attempt, not a terminal public failure.
				this.pendingTerminalError = legacy;
				continue;
			}
			this.emitLegacyEvent(legacy);
		}
	}

	private syncConversationFromRuntimeMessage(
		snapshotMessages: readonly AgentMessage[],
		fallbackMessages: readonly AgentMessage[],
	): void {
		if (snapshotMessages.length > 0) {
			this.conversation.replaceMessages(
				agentMessagesToMessagesWithMetadata(snapshotMessages),
			);
			return;
		}
		if (fallbackMessages.length === 0) return;
		const existingIds = new Set(
			this.conversation
				.getMessages()
				.map((message) => message.id)
				.filter((id): id is string => typeof id === "string"),
		);
		const newMessages = agentMessagesToMessagesWithMetadata(
			fallbackMessages,
		).filter((message) => !message.id || !existingIds.has(message.id));
		if (newMessages.length === 0) return;
		this.conversation.replaceMessages([
			...this.conversation.getMessages(),
			...newMessages,
		]);
	}

	private emitLegacyEvent(input: AgentEvent): void {
		// Every event this session sends names it -- the translated runtime
		// events and the ones made here (mistake notices, loop and stop notices)
		// alike. A sub-agent's "1 tool call(s) failed: [editor]" went out
		// without a parent and rendered in the lead's chat (pandorum,
		// 2026-09-26); the adapter's stamp only covered the translated half.
		const event = this.stampIdentity(input);
		for (const listener of this.listeners) {
			try {
				listener(event);
			} catch (error) {
				this.logger?.error?.("SessionRuntime event listener threw", {
					agentId: this.agentId,
					error,
				});
			}
		}
	}

	private stampIdentity(event: AgentEvent): AgentEvent {
		const record = event as unknown as Record<string, unknown>;
		const stamp: Record<string, unknown> = {};
		if (record.agentId === undefined && this.agentId) {
			stamp.agentId = this.agentId;
		}
		if (record.parentAgentId === undefined && this.parentAgentId) {
			stamp.parentAgentId = this.parentAgentId;
		}
		return Object.keys(stamp).length > 0
			? ({ ...event, ...stamp } as AgentEvent)
			: event;
	}

	/**
	 * Feed the `LoopDetectionTracker` with a tool-call and react to
	 * the returned verdict. Parity with pre-Step-9 agent.ts L917-954:
	 *
	 *   - `"soft"`  → append a recovery notice telling the model to
	 *                 change approach;
	 *   - `"hard"`  → feed `MistakeTracker.record` with
	 *                 `forceAtLimit:true`. When the tracker returns
	 *                 `action: "stop"`, append the stop notice and
	 *                 abort the active runtime.
	 */
	/**
	 * Report a finished tool call's outcome to the loop tracker, so a repeat
	 * that keeps failing can be told apart from one that keeps working.
	 */
	private noteLoopOutcome(
		productive: boolean,
		futile = false,
		resultSignature?: string,
	): void {
		if (this.loopDetectionDisabled) {
			return;
		}
		this.loopTracker.noteOutcome(productive, futile, resultSignature);
	}

	private inspectLoopForToolCall(
		toolName: string,
		input: unknown,
		iteration: number,
		toolCallId: string,
	): void {
		if (this.trackerAbortInFlight || this.loopDetectionDisabled) {
			return;
		}
		if (iteration !== this.loopBatchIteration) {
			this.loopBatchIteration = iteration;
			this.loopBatchKeys.clear();
		}
		const batchKey = `${toolName}:${toolCallSignature(input)}`;
		if (this.loopBatchKeys.has(batchKey)) {
			this.loopBatchSiblings.add(toolCallId);
			return;
		}
		this.loopBatchKeys.add(batchKey);
		const verdict = this.loopTracker.inspect({ name: toolName, input });
		if (verdict.kind === "ok") {
			return;
		}
		if (verdict.kind === "soft") {
			if (verdict.message) {
				// Held for `afterTool` rather than appended to the conversation
				// store. The store is snapshotted into `initialMessages` when the
				// run starts and overwritten from `runResult.messages` when it
				// ends, so a message appended to it mid-run reaches nothing:
				// verified on a live session where the guard counted six refusals
				// and not one of the twenty-six requests on the wire contained a
				// word of the warning. A tool result is the one channel that is
				// certain to be read.
				this.pendingLoopWarnings.set(toolCallId, {
					message: verdict.message,
					notice: {
						phase: "soft",
						text: `The model repeated a call to \`${toolName}\` — warning it to change approach.`,
						iteration,
						toolName,
					},
					...(verdict.landed
						? {
								landed: {
									answer: verdict.landed.answer,
									message: verdict.landed.message,
									text: `The model applied the same \`${toolName}\` call to the same text again — warning it that the file is going in circles.`,
									details: verdict.landed.message,
								},
							}
						: {}),
				});
			}
			return;
		}
		// Hard escalation. The first one is a last warning, not a stop.
		//
		// A hard verdict says the model has ignored the soft warnings, which is
		// worth acting on but is not the same thing as a run that cannot go
		// anywhere: measured on a 34-iteration run that had made nine edits and
		// six checks in twenty-four minutes and was ended by a single repeated
		// `editor` call, at one recorded mistake out of a limit of six. What that
		// run never got was an instruction that differed from the ones it had
		// already ignored — every soft warning counted strikes down, and then the
		// run ended without the model being told the countdown had run out.
		//
		// So the first hard verdict changes what the model is told, rather than
		// only how the run ends: the diagnosis plus an explicit last warning,
		// delivered through the tool result, and the call still runs. It costs one
		// consecutive mistake like any other, so it also counts toward the limit.
		// The next hard verdict stops the run, and says the loop is why.
		const diagnosis =
			verdict.message ?? `Detected repeated tool calls to \`${toolName}\`.`;
		const landedNote = (message: string, text: string) =>
			verdict.landed
				? {
						landed: {
							answer: verdict.landed.answer,
							message,
							text,
							details: verdict.landed.message,
						},
					}
				: {};
		this.loopHardEscalations += 1;
		const escalation = {
			escalation: this.loopHardEscalations,
			escalationLimit: LOOP_HARD_ESCALATION_LIMIT,
		};
		if (this.loopHardEscalations < LOOP_HARD_ESCALATION_LIMIT) {
			this.pendingLoopWarnings.set(toolCallId, {
				message: `${diagnosis}\n\n${LOOP_FINAL_WARNING}`,
				notice: {
					phase: "hard",
					text: `The model kept repeating a call to \`${toolName}\` after the warnings — last warning before the run is stopped.`,
					iteration,
					toolName,
					extra: escalation,
				},
				mistake: {
					iteration,
					reason: "tool_execution_failed",
					details: diagnosis,
				},
				...landedNote(
					`${verdict.landed?.message}\n\n${LOOP_FINAL_WARNING}`,
					`The model kept applying the same \`${toolName}\` call to the same text after the warnings — last warning before the run is stopped.`,
				),
			});
			return;
		}
		// The stop waits for the call's result as well: one that works is
		// not stopped for.
		this.pendingLoopWarnings.set(toolCallId, {
			message: `${diagnosis} ${LOOP_STOP_NOTICE}`,
			notice: {
				phase: "hard",
				text: `The model sent the call to \`${toolName}\` again after the last warning.`,
				iteration,
				toolName,
				extra: escalation,
			},
			mistake: {
				iteration,
				reason: "tool_execution_failed",
				forceAtLimit: true,
				details: `${diagnosis} ${LOOP_STOP_NOTICE}`,
				// The abort reason is what a lead reads about a delegated agent the
				// guard stopped, and until now it named no call at all.
				abortDetail: `it kept sending ${describeRepeatedCall(toolName, input)}. ${firstSentence(diagnosis)}`,
				// The host may still answer the limit with "continue"; the stop is
				// announced only once the tracker has actually decided on it.
				onStop: () =>
					this.emitLoopNotice(
						"stopped",
						`Stopped the run: the model kept repeating a call to \`${toolName}\`.`,
						iteration,
						toolName,
						escalation,
					),
			},
			...landedNote(
				`${verdict.landed?.message} ${LOOP_STOP_NOTICE}`,
				`The model applied the same \`${toolName}\` call to the same text again after the last warning.`,
			),
		});
	}

	/**
	 * One status notice per loop-detection action, beside the text the model
	 * is given. The warning itself rides on the tool result and the stop on
	 * the mistake tracker, neither of which says on the event stream that the
	 * loop guard was the cause, so a run record could not tell a loop from any
	 * other run that ended at its mistake limit.
	 */
	private emitLoopNotice(
		phase: "soft" | "hard" | "stopped",
		message: string,
		iteration: number,
		toolName: string,
		extra?: Record<string, unknown>,
	): void {
		this.emitLegacyEvent({
			type: "notice",
			noticeType: "status",
			displayRole: "status",
			message,
			metadata: {
				kind: "loop_detection",
				reason: "loop_detection",
				phase,
				iteration,
				toolName,
				...(extra ?? {}),
			},
		});
	}

	/**
	 * Enqueue a mistake-record onto the serial tracker work chain. The
	 * runtime event stream is synchronous but `MistakeTracker.record`
	 * is async — chaining onto a shared promise preserves ordering
	 * (legacy parity) and lets `executeRun` await draining before
	 * returning the `AgentResult`.
	 *
	 * When the tracker returns `action: "stop"`, append the stop notice
	 * to the conversation and abort the active runtime so the run ends
	 * with `finishReason: "aborted"`.
	 */
	/** Clear the tracker in order with any records already queued. */
	private enqueueMistakeReset(): void {
		if (this.trackerAbortInFlight) {
			return;
		}
		this.activeTrackerWork = this.activeTrackerWork.then(() => {
			if (this.trackerAbortInFlight) {
				return;
			}
			this.mistakeTracker.reset();
		});
	}

	private enqueueMistakeRecord(input: {
		iteration: number;
		reason: "api_error" | "invalid_tool_call" | "tool_execution_failed";
		details?: string;
		forceAtLimit?: boolean;
		/** Appended to the abort reason when this record stops the run. */
		abortDetail?: string;
		/** Called when this record is the one that stops the run. */
		onStop?: () => void;
	}): void {
		if (this.trackerAbortInFlight) {
			return;
		}
		this.activeTrackerWork = this.activeTrackerWork.then(async () => {
			if (this.trackerAbortInFlight) {
				return;
			}
			const { abortDetail, onStop, ...record } = input;
			const outcome = await this.mistakeTracker.record(record);
			if (outcome.action === "stop") {
				this.trackerAbortInFlight = true;
				onStop?.();
				this.conversation.appendMessage({
					role: "user",
					content: [{ type: "text", text: outcome.message }],
				});
				const reason = outcome.reason ?? outcome.message;
				this.activeRuntime?.abort(
					abortDetail ? `${reason}: ${abortDetail}` : reason,
				);
			}
		});
	}

	private buildLegacyResult(input: {
		runResult: AgentRunResult | undefined;
		thrownError: Error | undefined;
		startedAt: Date;
		endedAt: Date;
	}): AgentResult {
		const { runResult, thrownError, startedAt, endedAt } = input;
		const durationMs = endedAt.getTime() - startedAt.getTime();
		const finishReason: AgentFinishReason = thrownError
			? "error"
			: deriveFinishReason(runResult);
		// A run stopped at its cap did work, and its last words are that work;
		// the cap itself is in `finishReason`. Any other failure has no answer,
		// and its text is what went wrong.
		const text =
			(runResult?.status === "failed" && runResult.limit === "max_iterations"
				? runResult.outputText || runResult.error?.message
				: undefined) ||
			(runResult?.status === "failed" ? runResult.error?.message : undefined) ||
			runResult?.outputText ||
			"";
		const usage: LegacyAgentUsage = runResult
			? {
					inputTokens: runResult.usage.inputTokens,
					outputTokens: runResult.usage.outputTokens,
					cacheReadTokens:
						runResult.usage.cacheReadTokens > 0
							? runResult.usage.cacheReadTokens
							: undefined,
					cacheWriteTokens:
						runResult.usage.cacheWriteTokens > 0
							? runResult.usage.cacheWriteTokens
							: undefined,
					totalCost: runResult.usage.totalCost,
				}
			: this.currentRunUsage;
		const messages = this.conversation.getMessages();
		const modelInfo = tryGetModelInfo(this.config);
		if (thrownError) {
			throw thrownError;
		}
		return {
			text,
			usage,
			messages,
			toolCalls: this.currentRunToolCalls,
			iterations: runResult?.iterations ?? 0,
			finishReason,
			// Carried across so a host has something better than a guess. The stop
			// reason is set by whatever asked for the abort — the mistake tracker
			// passes `outcome.reason` into `abort()` — and it stopped here.
			...(runResult?.abortReason ? { abortReason: runResult.abortReason } : {}),
			model: {
				id: this.config.modelId,
				provider: this.config.providerId,
				info: modelInfo,
			},
			startedAt,
			endedAt,
			durationMs,
		};
	}
}

// =============================================================================
// Module-level helpers
// =============================================================================

function leveledLog(
	logger: BasicLogger | undefined,
	level: "debug" | "info" | "warn" | "error",
	message: string,
	metadata?: Record<string, unknown>,
): void {
	if (!logger) {
		return;
	}
	if (level === "debug") {
		logger.debug(message, metadata);
		return;
	}
	if (level === "error" && logger.error) {
		logger.error(message, metadata);
		return;
	}
	const severity: "info" | "warn" | "error" =
		level === "warn" ? "warn" : level === "error" ? "error" : "info";
	logger.log(message, { ...metadata, severity });
}

function deriveFinishReason(
	runResult: AgentRunResult | undefined,
): AgentFinishReason {
	if (!runResult) {
		return "error";
	}
	switch (runResult.status) {
		case "completed":
			return "completed";
		case "aborted":
			return "aborted";
		case "failed":
			// Out of turns is not broken: the transcript is whole and can be
			// continued with a higher cap, so it is reported as the limit it is.
			return runResult.limit === "max_iterations" ? "max_iterations" : "error";
	}
}

async function buildUserTurnContent(
	userMessage: string,
	userImages: string[] | undefined,
	userFiles: string[] | undefined,
	loader: AgentConfig["userFileContentLoader"],
): Promise<Message["content"]> {
	// Import lazily to avoid a circular-import hazard via runtime barrels.
	const { buildInitialUserContent } = await import("./user-input-builder");
	return buildInitialUserContent(userMessage, userImages, userFiles, loader);
}

function tryGetModelInfo(config: AgentConfig): ModelInfo | undefined {
	return resolveKnownModelsFromConfig(config)?.[config.modelId];
}
