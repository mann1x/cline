import type * as LlmsProviders from "@cline/llms";
import type { AgentFinishReason } from "@cline/shared";
import type { RevisionLog } from "../runtime/atomic/file-revisions";
import type { AtomicProtocolSession } from "../runtime/atomic/session-protocol";
import type { EscalationSession } from "../runtime/escalation/escalation-session";
import type { SessionAccumulatedUsage } from "../runtime/host/runtime-host";
import type { BuiltRuntime } from "../runtime/orchestration/session-runtime";
import type { SessionRuntime } from "../runtime/orchestration/session-runtime-orchestrator";
import type { SessionCompactionState } from "../session/models/session-compaction";
import type { SessionRow } from "../session/models/session-row";
import type { RootSessionArtifacts } from "../session/services/session-service";
import type { SessionSource, SessionStatus } from "./common";
import type { CoreAgentMode, CoreSessionConfig } from "./config";

export type ActiveSession = {
	sessionId: string;
	config: CoreSessionConfig;
	sessionMetadata?: Record<string, unknown>;
	artifacts?: RootSessionArtifacts;
	source: SessionSource;
	startedAt: string;
	updatedAt: string;
	status: SessionStatus;
	endedAt?: string | null;
	exitCode?: number | null;
	pendingPrompt?: string;
	runtime: BuiltRuntime;
	/**
	 * The session's own file-revision log, exposed so a delegated agent's changes
	 * can be handed back into it as new revisions (`#N`) the lead can inspect and
	 * adopt. The same log the change protocol and compaction share; held here
	 * because the hand-back happens from the spawn tool's lifecycle callback,
	 * which reaches the session only through `getSession`.
	 */
	revisionLog?: RevisionLog;
	agent: SessionRuntime;
	started: boolean;
	aborting: boolean;
	interactive: boolean;
	persistedMessages?: LlmsProviders.MessageWithMetadata[];
	compactionState?: SessionCompactionState;
	compactionStateWriteQueue?: Promise<void>;
	activeTeamRunIds: Set<string>;
	pendingTeamRunUpdates: TeamRunUpdate[];
	teamRunWaiters: Array<() => void>;
	pendingPrompts: PendingPrompt[];
	/**
	 * The change protocol this session is running under, when it is armed.
	 *
	 * Held on the session because the rules go out with the user's own message:
	 * the turn that delivers them is prepared long after the session was built.
	 */
	atomicProtocol?: AtomicProtocolSession;
	/**
	 * The escalation path, when an expert is configured.
	 *
	 * Held here for the same reason the protocol is: it outlives the turn that
	 * built it. A held expert conversation has to be released when the task
	 * ends, whatever the hold setting says, or a local server keeps a slot
	 * booked for a session nothing can reach.
	 */
	escalation?: EscalationSession;
	/**
	 * Whether the protocol engaged, waiting for a turn to be said on.
	 *
	 * Not said when it is decided, which is inside `startSession`. A host that
	 * routes events to the session it currently has open has no such session at
	 * that moment: the VS Code extension compares the event's id against its
	 * active session, finds none, and drops it as stale one line before it
	 * would have become a chat row. Measured that way on first live use — the
	 * protocol was running, the rules were in the prompt, and the chat said
	 * nothing at all. So the message waits for the first turn, where every
	 * other event of the session is delivered, and goes out once.
	 */
	pendingAtomicStatus?: { armed: boolean; message: string };
	drainingPendingPrompts: boolean;
	pluginSandboxShutdown?: () => Promise<void>;
	/** Hand back and dispose every delegated agent's workspace still open. */
	delegatedSandboxesShutdown?: () => Promise<void>;
	turnUsageBaseline?: SessionAccumulatedUsage;
	turnAggregateUsageBaseline?: SessionAccumulatedUsage;
	turnPrimaryUsage?: SessionAccumulatedUsage;
	turnUsageByAgent?: Map<string, SessionAccumulatedUsage>;
	lastInteractiveTurnFinishReason?: AgentFinishReason;
	/**
	 * Set to `true` once the assistant successfully invoked the canonical
	 * completion tool (`submit_and_exit`) for this session. Used to:
	 *
	 * 1. Emit `task.completed` exactly once at the moment the assistant
	 *    declares completion (parity with original Cline's
	 *    `attempt_completion`).
	 * 2. Suppress the fallback `task.completed` emission from
	 *    `emitTaskCompletedOnTeardown(...)` so the same logical completion
	 *    is not reported twice.
	 *
	 * Non-interactive sessions that finish without ever calling the
	 * completion tool still receive a `task.completed` from the teardown
	 * fallback.
	 */
	submitAndExitObserved: boolean;
	/**
	 * Set to `true` the moment `task.completed` is emitted for this session,
	 * whether by the `submit_and_exit` observer or by the teardown fallback
	 * (`emitTaskCompletedOnTeardown`). Enforces the invariant of exactly one
	 * `task.completed` per session regardless of which teardown path runs.
	 */
	taskCompletedEmitted: boolean;
};

export type PendingPrompt = {
	id: string;
	prompt: string;
	mode?: CoreAgentMode;
	delivery: "queue" | "steer";
	userImages?: string[];
	userFiles?: string[];
};

export type TeamRunUpdate = {
	runId: string;
	agentId: string;
	taskId?: string;
	status: "completed" | "failed" | "cancelled" | "interrupted";
	error?: string;
	iterations?: number;
};

export type StoredMessageWithMetadata = LlmsProviders.MessageWithMetadata;

export type PreparedTurnInput = {
	prompt: string;
	userImages?: string[];
	userFiles?: string[];
	/** What Memory recalled for this message, to tell the user once the session is on record. */
	recallSummary?: string;
	/** What the Library passed on with this message, told the same way. */
	librarySummary?: string;
};

// ── Persistence interfaces ────────────────────────────────────────────

export interface PersistedSessionUpdateInput {
	sessionId: string;
	expectedStatusLock?: number;
	status?: SessionStatus;
	/**
	 * The process that owns the session from now on.
	 *
	 * Set when a session becomes live again in a process other than the one that
	 * created it (a resumed task after the host restarted). The stale-session
	 * reconciler decides a session is dead by testing this pid, so a row that
	 * keeps a dead pid is declared failed on every scan no matter how alive it
	 * is.
	 */
	pid?: number;
	endedAt?: string | null;
	exitCode?: number | null;
	prompt?: string | null;
	metadata?: Record<string, unknown> | null;
	title?: string | null;
	parentSessionId?: string | null;
	parentAgentId?: string | null;
	agentId?: string | null;
	conversationId?: string | null;
	setRunning?: boolean;
}

export interface SessionPersistenceAdapter {
	ensureSessionsDir(): string;
	upsertSession(row: SessionRow): Promise<void>;
	getSession(sessionId: string): Promise<SessionRow | undefined>;
	listSessions(options: {
		limit: number;
		parentSessionId?: string;
		status?: string;
		/** Only root sessions: excludes subagent and team-task child rows. */
		rootOnly?: boolean;
	}): Promise<SessionRow[]>;
	updateSession(
		input: PersistedSessionUpdateInput,
	): Promise<{ updated: boolean; statusLock: number }>;
	deleteSession(sessionId: string, cascade: boolean): Promise<boolean>;
	enqueueSpawnRequest(input: {
		rootSessionId: string;
		parentAgentId: string;
		task?: string;
		systemPrompt?: string;
	}): Promise<void>;
	claimSpawnRequest(
		rootSessionId: string,
		parentAgentId: string,
	): Promise<string | undefined>;
}

export interface SessionMessagesArtifactUploader {
	uploadMessagesFile(input: {
		sessionId: string;
		path: string;
		contents: string;
		row?: SessionRow;
	}): Promise<void>;
}
