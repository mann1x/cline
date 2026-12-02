/**
 * Conversations open in VS Code windows, as a chat reaches them through the
 * session bridge (`@cline/shared` session-bridge.ts). Each window lists its
 * conversation in its hub client record and serves `session.host` for it: a
 * message goes to that window, which runs it as if typed in its chat.
 *
 * The window is looked up on every use, by the conversation's id: a window
 * that reloads rejoins the hub under a new client id.
 */

import {
	type HubClientRecord,
	readHostedSessions,
	SESSION_HOST_CAPABILITY,
	SESSION_HOST_CLIENT_TYPE,
} from "@cline/shared";
import type { ListedSession } from "./session-directory";

/** What this module needs of the hub client. */
export interface WindowSessionClient {
	listClients(): Promise<HubClientRecord[]>;
	requestCapability(input: {
		sessionId: string;
		capabilityName: string;
		targetClientId: string;
		payload?: Record<string, unknown>;
		timeoutMs?: number | null;
	}): Promise<Record<string, unknown>>;
}

/** The window as the listing names it: its app and folder ("VSCodium · repo"). */
function windowLabel(client: HubClientRecord): string {
	return client.displayName?.trim() || "VS Code";
}

/** The VS Code windows with Cerebriline that can take a conversation, by label. */
export async function listWindows(
	client: WindowSessionClient,
): Promise<Array<{ clientId: string; label: string }>> {
	let clients: HubClientRecord[];
	try {
		clients = await client.listClients();
	} catch {
		return [];
	}
	const seen = new Set<string>();
	return clients
		.filter(
			(entry) =>
				entry.clientType === SESSION_HOST_CLIENT_TYPE &&
				entry.capabilities?.some(
					(capability) => capability.name === SESSION_HOST_CAPABILITY,
				) !== false,
		)
		.map((entry) => ({ clientId: entry.clientId, label: windowLabel(entry) }))
		.filter((entry) => {
			// Two windows on one folder in one app share a label: the first is used.
			if (seen.has(entry.label)) return false;
			seen.add(entry.label);
			return true;
		});
}

/** The conversations open in VS Code windows, as `/sessions` lists them. */
export async function listWindowSessions(
	client: WindowSessionClient,
): Promise<ListedSession[]> {
	let clients: HubClientRecord[];
	try {
		clients = await client.listClients();
	} catch {
		return [];
	}
	const rows = clients
		.filter((entry) => entry.clientType === SESSION_HOST_CLIENT_TYPE)
		.flatMap((entry) =>
			readHostedSessions(
				entry.metadata as Record<string, unknown> | undefined,
			).map(
				(hosted): ListedSession => ({
					sessionId: hosted.sessionId,
					status: hosted.status,
					metadata: hosted.title ? { title: hosted.title } : {},
					...(hosted.workspaceRoot
						? { workspaceRoot: hosted.workspaceRoot }
						: {}),
					...(hosted.updatedAt ? { updatedAt: hosted.updatedAt } : {}),
					host: windowLabel(entry),
					hostClientId: entry.clientId,
				}),
			),
		);
	// Windows of one app share their history: a conversation is listed once,
	// by the window that has it open if one does.
	const byId = new Map<string, ListedSession>();
	for (const row of rows) {
		const seen = byId.get(row.sessionId);
		if (!seen || (seen.status === "closed" && row.status !== "closed")) {
			byId.set(row.sessionId, row);
		}
	}
	return [...byId.values()];
}

/** The hub's conversations and the windows', without duplicates. */
export function mergeListedSessions(
	hub: readonly ListedSession[],
	windows: readonly ListedSession[],
): ListedSession[] {
	const hosted = new Set(windows.map((row) => row.sessionId));
	return [...windows, ...hub.filter((row) => !hosted.has(row.sessionId))];
}

/** The client id of the window hosting a conversation, if one does. */
export async function findWindowHost(
	client: WindowSessionClient,
	sessionId: string,
): Promise<string | undefined> {
	const rows = await listWindowSessions(client);
	return rows.find(
		(row) => row.sessionId === sessionId && row.status !== "closed",
	)?.hostClientId;
}

/** A window whose history has the conversation, not open now. */
export async function findClosedWindowHost(
	client: WindowSessionClient,
	sessionId: string,
): Promise<{ hostClientId: string; label: string } | undefined> {
	const row = (await listWindowSessions(client)).find(
		(entry) => entry.sessionId === sessionId && entry.status === "closed",
	);
	return row?.hostClientId
		? { hostClientId: row.hostClientId, label: row.host ?? "VS Code" }
		: undefined;
}

/** Shows a closed conversation in the window again; resolves once it is open. */
export async function openInWindow(
	client: WindowSessionClient,
	input: { sessionId: string; hostClientId: string },
): Promise<void> {
	await client.requestCapability({
		sessionId: input.sessionId,
		capabilityName: SESSION_HOST_CAPABILITY,
		targetClientId: input.hostClientId,
		payload: { action: "open" },
		timeoutMs: 90_000,
	});
}

/**
 * The window hosting a conversation, reopening it from a window's history
 * when no window has it open. Throws with the window's reason when it
 * cannot (a task runs there).
 */
export async function ensureWindowHost(
	client: WindowSessionClient,
	sessionId: string,
): Promise<{ hostClientId: string; reopened?: string } | undefined> {
	const open = await findWindowHost(client, sessionId);
	if (open) return { hostClientId: open };
	const closed = await findClosedWindowHost(client, sessionId);
	if (!closed) return undefined;
	await openInWindow(client, { sessionId, hostClientId: closed.hostClientId });
	return { hostClientId: closed.hostClientId, reopened: closed.label };
}

/**
 * A chat message for a window's conversation. Resolves when the turn it
 * starts ends, with its text; or at once with `queued` when a turn was
 * already running there (the window queues it, as its chat would).
 */
export async function sendToWindow(
	client: WindowSessionClient,
	input: {
		sessionId: string;
		hostClientId: string;
		prompt: string;
		requesterClientId: string;
		/** Pictures as data URLs and files as paths, sent with the message. */
		images?: string[];
		files?: string[];
	},
): Promise<{
	result?: { text?: string; finishReason?: string; iterations?: number };
	queued?: boolean;
}> {
	const reply = await client.requestCapability({
		sessionId: input.sessionId,
		capabilityName: SESSION_HOST_CAPABILITY,
		targetClientId: input.hostClientId,
		payload: {
			action: "send",
			prompt: input.prompt,
			requesterClientId: input.requesterClientId,
			...(input.images?.length ? { images: input.images } : {}),
			...(input.files?.length ? { files: input.files } : {}),
		},
		timeoutMs: null,
	});
	const result = reply.result;
	return {
		...(result && typeof result === "object" && !Array.isArray(result)
			? { result: result as { text?: string } }
			: {}),
		...(reply.queued === true ? { queued: true } : {}),
	};
}

/**
 * Begins a turn in a window and resolves once it has begun (`queued` when a
 * turn already ran there): `fresh` begins a new conversation, and `sessionId`
 * is then only the request's label.
 */
export async function startInWindow(
	client: WindowSessionClient,
	input: {
		sessionId: string;
		hostClientId: string;
		prompt: string;
		requesterClientId: string;
		fresh?: boolean;
		images?: string[];
		files?: string[];
	},
): Promise<{ sessionId?: string; turnId?: string; queued?: boolean }> {
	const reply = await client.requestCapability({
		sessionId: input.sessionId,
		capabilityName: SESSION_HOST_CAPABILITY,
		targetClientId: input.hostClientId,
		payload: {
			action: "start",
			prompt: input.prompt,
			requesterClientId: input.requesterClientId,
			...(input.fresh ? { fresh: true } : {}),
			...(input.images?.length ? { images: input.images } : {}),
			...(input.files?.length ? { files: input.files } : {}),
		},
		timeoutMs: 120_000,
	});
	return {
		...(typeof reply.sessionId === "string"
			? { sessionId: reply.sessionId }
			: {}),
		...(typeof reply.turnId === "string" ? { turnId: reply.turnId } : {}),
		...(reply.queued === true ? { queued: true } : {}),
	};
}

/** Follows a started turn from its start; resolves at its end, as `sendToWindow`. */
export async function attachWindowTurn(
	client: WindowSessionClient,
	input: { sessionId: string; hostClientId: string; turnId: string },
): Promise<{
	result?: { text?: string; finishReason?: string; iterations?: number };
}> {
	const reply = await client.requestCapability({
		sessionId: input.sessionId,
		capabilityName: SESSION_HOST_CAPABILITY,
		targetClientId: input.hostClientId,
		payload: { action: "attach", turnId: input.turnId },
		timeoutMs: null,
	});
	const result = reply.result;
	return result && typeof result === "object" && !Array.isArray(result)
		? { result: result as { text?: string } }
		: {};
}

/**
 * Waits for a turn begun at the desk in the window hosting a conversation.
 * Resolves `started` (with the turn's id and prompt), `closed` (the window
 * moved to another conversation) or `replaced` (another chat follows it now).
 */
export async function watchWindow(
	client: WindowSessionClient,
	input: { sessionId: string; hostClientId: string; requesterClientId: string },
): Promise<{
	started?: boolean;
	/** The turn was already running when the chat bound: followed from now on. */
	joined?: boolean;
	turnId?: string;
	prompt?: string;
	closed?: boolean;
	replaced?: boolean;
}> {
	const reply = await client.requestCapability({
		sessionId: input.sessionId,
		capabilityName: SESSION_HOST_CAPABILITY,
		targetClientId: input.hostClientId,
		payload: { action: "watch", requesterClientId: input.requesterClientId },
		timeoutMs: null,
	});
	return {
		...(reply.started === true ? { started: true } : {}),
		...(reply.joined === true ? { joined: true } : {}),
		...(typeof reply.turnId === "string" ? { turnId: reply.turnId } : {}),
		...(typeof reply.prompt === "string" ? { prompt: reply.prompt } : {}),
		...(reply.closed === true ? { closed: true } : {}),
		...(reply.replaced === true ? { replaced: true } : {}),
	};
}

/** What a chat following a window is told when the window moved on. */
export const WINDOW_MOVED_TEXT =
	"The VS Code window switched to another conversation, so this chat no longer follows it. /sessions lists the open ones.";

/** The window's Cancel, for `/abort`. */
export async function abortWindowTurn(
	client: WindowSessionClient,
	input: { sessionId: string; hostClientId: string },
): Promise<void> {
	await client.requestCapability({
		sessionId: input.sessionId,
		capabilityName: SESSION_HOST_CAPABILITY,
		targetClientId: input.hostClientId,
		payload: { action: "abort" },
		timeoutMs: 30_000,
	});
}

/** What a chat bound to a closed window's conversation is told. */
export const WINDOW_CLOSED_TEXT =
	"That conversation is not open in a VS Code window, and no open window has it in its recent history. Open it from the history in VS Code, then send again; /sessions lists what can be reached, /new starts one here.";
