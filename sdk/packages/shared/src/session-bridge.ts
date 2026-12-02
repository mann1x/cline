/**
 * The session bridge: conversations open in a VS Code window, reachable from
 * the hub's connectors (messaging gateway plan, phase 2).
 *
 * A window registers with the hub as a client of type
 * `SESSION_HOST_CLIENT_TYPE`, lists the conversations it hosts in its client
 * metadata (`HOSTED_SESSIONS_METADATA_KEY`), and serves the
 * `SESSION_HOST_CAPABILITY` capability for them. A connector sends a message
 * to one as a capability request addressed to that window; the window runs
 * it through the panel's own code path and reports the turn as progress of
 * the request, in the hub's own event names, so a connector reads a
 * window-hosted turn exactly as it reads one the hub runs. Approvals and
 * questions go through the hub's ordinary `approval.request` and
 * `ask_question` paths.
 */

import type { AgentEvent } from "./agents/types";

export const SESSION_HOST_CAPABILITY = "session.host";
export const SESSION_HOST_CLIENT_TYPE = "cerebriline-vscode";
export const HOSTED_SESSIONS_METADATA_KEY = "hostedSessions";

/** A conversation a window hosts, as its client metadata lists it. */
export interface HostedSession {
	sessionId: string;
	title?: string;
	workspaceRoot?: string;
	/**
	 * `running` while a turn runs, `waiting` on an approval or a question;
	 * `closed`: a recent conversation of the window, not open now (`open`
	 * shows it there again).
	 */
	status: "running" | "waiting" | "idle" | "closed";
	updatedAt?: number;
	mode?: string;
}

/** What a connector asks of the window hosting a conversation. */
export type SessionHostRequest =
	| {
			action: "send";
			prompt: string;
			/** The connector client that sent it: its chat answers the questions. */
			requesterClientId?: string;
			/** Pictures (data URLs) and files (paths) sent with it from the chat. */
			images?: string[];
			files?: string[];
	  }
	/**
	 * Like `send`, but the reply comes once the turn has begun: `{ sessionId,
	 * turnId }`. `fresh` begins a new conversation in the window.
	 */
	| {
			action: "start";
			prompt: string;
			fresh?: boolean;
			requesterClientId?: string;
			images?: string[];
			files?: string[];
	  }
	/** Reports a started turn from its start; the reply is its end. */
	| { action: "attach"; turnId: string }
	/** Shows a recent (closed) conversation in the window's panel again. */
	| { action: "open" }
	/**
	 * Waits for a turn begun in the window itself; the reply is `{ started,
	 * sessionId, turnId, prompt }`, `{ closed }` when the window moved to
	 * another conversation, or `{ replaced }` when another watcher took over.
	 */
	| { action: "watch"; requesterClientId?: string }
	| { action: "abort" };

/** The window's answer to a `send`. */
export interface SessionHostSendResult {
	/** Set when the turn ran to its end; absent when the message was queued. */
	result?: { text: string; finishReason?: string; iterations?: number };
	queued?: boolean;
}

/**
 * The hub events a host may publish on its own conversation, as progress of
 * a `session.host` request. Only these: a host cannot announce a run's end or
 * anything the hub itself owns.
 */
export const SESSION_HOST_PROGRESS_EVENTS: ReadonlySet<string> = new Set([
	"iteration.started",
	"assistant.delta",
	"reasoning.delta",
	"tool.started",
	"tool.finished",
	"assistant.media",
]);

/** One progress message: a hub event name and its payload. */
export interface SessionHostProgress {
	event: string;
	payload: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** The conversations a client's metadata lists; malformed entries dropped. */
export function readHostedSessions(
	metadata: Record<string, unknown> | undefined,
): HostedSession[] {
	const listed = metadata?.[HOSTED_SESSIONS_METADATA_KEY];
	if (!Array.isArray(listed)) {
		return [];
	}
	return listed.flatMap((entry): HostedSession[] => {
		if (!isRecord(entry) || typeof entry.sessionId !== "string") {
			return [];
		}
		const sessionId = entry.sessionId.trim();
		if (!sessionId) {
			return [];
		}
		const status =
			entry.status === "running" ||
			entry.status === "waiting" ||
			entry.status === "closed"
				? entry.status
				: "idle";
		return [
			{
				sessionId,
				status,
				...(typeof entry.title === "string" ? { title: entry.title } : {}),
				...(typeof entry.workspaceRoot === "string"
					? { workspaceRoot: entry.workspaceRoot }
					: {}),
				...(typeof entry.updatedAt === "number"
					? { updatedAt: entry.updatedAt }
					: {}),
				...(typeof entry.mode === "string" ? { mode: entry.mode } : {}),
			},
		];
	});
}

/**
 * The progress messages for one agent event of the lead agent, in the names
 * and shapes the hub's session event projector publishes for a turn it runs.
 * A teammate's or a subagent's events stay in the window: a chat follows the
 * lead.
 */
export function sessionHostProgressFor(
	event: AgentEvent,
	teamRole?: "lead" | "teammate",
): SessionHostProgress[] {
	if (teamRole === "teammate" || event.parentAgentId) {
		return [];
	}
	switch (event.type) {
		case "iteration_start":
			return [
				{ event: "iteration.started", payload: { iteration: event.iteration } },
			];
		case "content_start":
			if (
				event.contentType === "text" &&
				typeof event.text === "string" &&
				event.text.length > 0
			) {
				return [{ event: "assistant.delta", payload: { text: event.text } }];
			}
			if (
				event.contentType === "reasoning" &&
				typeof event.reasoning === "string" &&
				event.reasoning.length > 0
			) {
				return [
					{
						event: "reasoning.delta",
						payload: {
							text: event.reasoning,
							redacted: event.redacted === true,
						},
					},
				];
			}
			if (event.contentType === "tool") {
				return [
					{
						event: "tool.started",
						payload: {
							toolCallId: event.toolCallId,
							toolName: event.toolName,
							input: event.input,
						},
					},
				];
			}
			return [];
		case "content_end":
			if (event.contentType === "tool") {
				return [
					{
						event: "tool.finished",
						payload: {
							toolCallId: event.toolCallId,
							toolName: event.toolName,
							...(event.error ? { error: event.error } : {}),
						},
					},
				];
			}
			if (event.contentType === "media" && event.media) {
				return [{ event: "assistant.media", payload: { media: event.media } }];
			}
			return [];
		default:
			return [];
	}
}
