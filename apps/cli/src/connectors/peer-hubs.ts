/**
 * Other hubs, as a chat reaches them (PLAN-messaging-gateway, "Other hubs"):
 * one client per paired hub this machine can reach, opened when first
 * needed, pinned to that hub's certificate and presenting the token kept for
 * it. `/sessions` lists their conversations and windows beside this hub's,
 * each marked with its hub; a chat bound to one (`hubPeer`) has its turns,
 * approvals and questions go through that hub's client.
 */
import {
	HubSessionClient,
	listReachablePeers,
	type ReachablePeer,
} from "@cline/core";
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
		pooled.peer.token === peer.token
	)
		return pooled;
	pooled?.client.close?.();
	const client = new HubSessionClient({
		address: peer.url,
		clientId: `${clientId}-peer-${id.slice(0, 8)}`,
		clientType: "hub-peer-connector",
		displayName: `Messaging, from another hub`,
		peer: { token: peer.token, tls: peer.tls },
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
			const listed = await withTimeout(
				(async () => {
					const [hub, windows] = await Promise.all([
						pooled.client.listSessions({ limit: 100 }),
						listWindowSessions(pooled.client),
					]);
					const hosted = new Set(windows.map((row) => row.sessionId));
					const rows: ListedSession[] = [
						...windows,
						...hub.filter((row) => !hosted.has(row.sessionId)),
					];
					return rows;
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
					hubPeer: { id: peer.id, name: peer.name },
					host: row.host ? `${peer.name} · ${row.host}` : `on ${peer.name}`,
				}),
			);
		}),
	);
	return { rows: lists.flat(), unreachable };
}
