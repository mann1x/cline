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

function windowLabel(client: HubClientRecord): string {
	const name = client.displayName?.trim();
	return name?.startsWith("VS Code") ? name : "VS Code";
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
	return clients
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
	return rows.find((row) => row.sessionId === sessionId)?.hostClientId;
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
	"That conversation was open in a VS Code window that has closed or reloaded. Reopen it there, then send again; /sessions lists the open ones, /new starts one here.";
