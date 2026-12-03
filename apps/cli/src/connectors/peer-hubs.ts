/**
 * Other hubs, as a chat reaches them (PLAN-messaging-gateway, "Other hubs"):
 * one client per mesh member this machine can reach, opened when first
 * needed, pinned to that hub's key and signing each connection as this hub. `/sessions` lists their conversations and windows beside this hub's,
 * each marked with its hub; a chat bound to one (`hubPeer`) has its turns,
 * approvals and questions go through that hub's client.
 */
import {
	HubSessionClient,
	listReachablePeers,
	type ReachablePeer,
	refreshReachablePeer,
} from "@cline/core";
import type { ChatStartSessionRequest } from "@cline/shared";
import type { PeerTarget } from "./new-card";
import type { ListedSession } from "./session-directory";
import { listWindowSessions } from "./window-sessions";

interface PooledPeer {
	peer: ReachablePeer;
	client: HubSessionClient;
}

const pool = new Map<string, PooledPeer>();

/** How long `/sessions` waits for a hub before listing without it. */
const PEER_LIST_TIMEOUT_MS = 5000;

export function reachablePeerHubs(): ReachablePeer[] {
	try {
		return listReachablePeers();
	} catch {
		return [];
	}
}

/** The client of a paired hub, opened on first use; undefined when it is not paired (any more). */
export function peerHubClient(
	id: string,
	clientId: string,
): { peer: ReachablePeer; client: HubSessionClient } | undefined {
	const peer = reachablePeerHubs().find((entry) => entry.id === id);
	if (!peer) {
		pool.get(id)?.client.close?.();
		pool.delete(id);
		return undefined;
	}
	const pooled = pool.get(id);
	if (
		pooled &&
		pooled.peer.url === peer.url &&
		pooled.peer.tls.ca === peer.tls.ca
	)
		return pooled;
	pooled?.client.close?.();
	const client = new HubSessionClient({
		address: peer.url,
		clientId: `${clientId}-peer-${id.slice(0, 8)}`,
		clientType: "hub-peer-connector",
		displayName: `Messaging, from another hub`,
		peer: { headers: peer.headers, tls: peer.tls },
	});
	const next = { peer, client };
	pool.set(id, next);
	return next;
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
	return Promise.race([
		work,
		new Promise<undefined>((resolve) =>
			setTimeout(() => resolve(undefined), ms),
		),
	]);
}

export interface PeerListing {
	rows: ListedSession[];
	/** Hubs that did not answer, with why. */
	unreachable: string[];
}

/** The conversations and windows of every reachable paired hub, marked with it. */
export async function listPeerSessions(clientId: string): Promise<PeerListing> {
	const peers = reachablePeerHubs();
	const unreachable: string[] = [];
	const lists = await Promise.all(
		peers.map(async (peer) => {
			const pooled = peerHubClient(peer.id, clientId);
			if (!pooled) return [];
			let failure: string | undefined;
			const listOnce = async (client: HubSessionClient) => {
				const [hub, windows] = await Promise.all([
					client.listSessions({ limit: 100 }),
					listWindowSessions(client),
				]);
				const hosted = new Set(windows.map((row) => row.sessionId));
				const rows: ListedSession[] = [
					...windows,
					...hub.filter((row) => !hosted.has(row.sessionId)),
				];
				return rows;
			};
			const listed = await withTimeout(
				(async () => {
					try {
						return await listOnce(pooled.client);
					} catch (error) {
						// It may have moved and reissued its certificate (same key):
						// re-pin once and try again.
						if (!/TLS|certificate|handshake/i.test(String(error))) throw error;
						if (!(await refreshReachablePeer(peer.id))) {
							throw new Error(
								"it presents a different certificate key than when paired: pair again",
							);
						}
						const again = peerHubClient(peer.id, clientId);
						if (!again) throw error;
						return await listOnce(again.client);
					}
				})().catch((error: unknown) => {
					failure = error instanceof Error ? error.message : String(error);
					return undefined;
				}),
				PEER_LIST_TIMEOUT_MS,
			);
			if (!listed) {
				unreachable.push(
					`${peer.name} (${failure ?? `no answer in ${PEER_LIST_TIMEOUT_MS / 1000} s`})`,
				);
				return [];
			}
			return listed.map(
				(row): ListedSession => ({
					...row,
					hubPeer: {
						id: peer.id,
						name: peer.name,
						...(peer.platform ? { platform: peer.platform } : {}),
					},
					host: row.host ? `${peer.name} · ${row.host}` : `on ${peer.name}`,
				}),
			);
		}),
	);
	return { rows: lists.flat(), unreachable };
}

/**
 * How a conversation on another hub runs: with its own provider, model,
 * folder, mode and prompt, as recorded there; nothing of this machine's
 * (no key, base URL, sandbox paths, plugins or rules) goes to the other hub.
 * Only the chat's tool policy (the connector's own setting) is kept.
 */
export async function peerStartRequest(
	client: HubSessionClient,
	sessionId: string,
	chat: ChatStartSessionRequest,
): Promise<ChatStartSessionRequest | undefined> {
	const row = await client.getSession(sessionId).catch(() => undefined);
	if (!row) return undefined;
	const meta = (row.metadata ?? {}) as Record<string, unknown>;
	const text = (key: string) =>
		typeof meta[key] === "string" ? (meta[key] as string) : undefined;
	const provider = text("provider");
	const model = text("model");
	const workspaceRoot = row.workspaceRoot?.trim() || row.cwd?.trim();
	if (!provider || !model || !workspaceRoot) return undefined;
	return {
		provider,
		model,
		workspaceRoot,
		cwd: row.cwd?.trim() || workspaceRoot,
		mode: text("mode") === "plan" ? "plan" : "act",
		systemPrompt: text("systemPrompt") ?? "",
		enableTools: meta.enableTools !== false,
		enableSpawn: meta.enableSpawn !== false,
		enableTeams: meta.enableTeams === true,
		autoApproveTools: meta.autoApproveTools === true,
		...(chat.toolPolicies ? { toolPolicies: chat.toolPolicies } : {}),
		source: chat.source,
		interactive: true,
	};
}

/**
 * The hubs `/new` offers: each reachable one with a conversation to copy the
 * setup from (provider, model and a folder recorded there), newest first.
 * The hub the chat is on copies its current conversation instead.
 */
export async function newCardPeers(
	clientId: string,
	current: {
		hubPeer?: string;
		sessionId?: string;
		peerTemplate?: string;
		peerCwd?: string;
	},
): Promise<PeerTarget[]> {
	if (reachablePeerHubs().length === 0) return [];
	const { rows } = await listPeerSessions(clientId);
	return peerTargets(rows, current);
}

/** One target per hub from its listed conversations (see newCardPeers). */
export function peerTargets(
	rows: readonly ListedSession[],
	current: {
		hubPeer?: string;
		sessionId?: string;
		peerTemplate?: string;
		peerCwd?: string;
	},
): PeerTarget[] {
	const text = (value: unknown) =>
		typeof value === "string" && value.trim() ? value.trim() : undefined;
	const byHub = new Map<string, PeerTarget>();
	const newest = [...rows].sort(
		(a, b) =>
			(b.updatedAt ?? b.createdAt ?? 0) - (a.updatedAt ?? a.createdAt ?? 0),
	);
	const boundRef = current.sessionId?.trim() || current.peerTemplate;
	for (const row of newest) {
		const hub = row.hubPeer;
		if (!hub) continue;
		const model = text(row.metadata?.model);
		const cwd = text(row.cwd) ?? text(row.workspaceRoot);
		if (
			!text(row.metadata?.provider) ||
			!model ||
			!cwd ||
			isMixedPath(cwd) ||
			!fitsPlatform(cwd, hub.platform)
		)
			continue;
		const bound = hub.id === current.hubPeer && row.sessionId === boundRef;
		if (byHub.has(hub.id) && !bound) continue;
		byHub.set(hub.id, {
			id: hub.id,
			name: hub.name,
			template: row.sessionId,
			cwd: bound && current.peerCwd ? current.peerCwd : cwd,
			model,
		});
	}
	return [...byHub.values()];
}

/** A POSIX path with a Windows drive inside it (`/srv/…/c:\\Users\\…`): a folder from another OS, never usable. */
export function isMixedPath(path: string): boolean {
	return /^\//.test(path) && /[A-Za-z]:\\/.test(path);
}

/**
 * Whether a folder can be one of that hub's: a drive or UNC path on Windows,
 * a `/` path elsewhere. Conversations made before the folder fix kept this
 * machine's `c:\\Users\\…` on a Linux hub, and copying one as the setup
 * of a new conversation passed the folder on again. Unknown platform: allowed.
 */
export function fitsPlatform(
	path: string,
	platform: string | undefined,
): boolean {
	if (!platform) return true;
	const windows = /^(?:[A-Za-z]:[\\/]|\\\\)/.test(path);
	return platform === "win32" ? windows : path.startsWith("/") && !windows;
}
