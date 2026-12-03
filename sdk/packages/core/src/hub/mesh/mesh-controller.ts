/**
 * Other hubs, as the hub runs them: the listener started from the settings
 * (off unless turned on), the pairing code on show, and the peer operations
 * the Hub card calls through `mesh.*` commands.
 */

import type { IncomingMessage } from "node:http";
import { hostname } from "node:os";
import type { Duplex } from "node:stream";
import {
	DEFAULT_HUB_MESH_PORT,
	deleteConnectorSecret,
	type HubMeshSettings,
	readHubMesh,
	resolveHubMeshDir,
	writeHubMesh,
} from "@cline/shared/storage";
import {
	type HubIdentity,
	loadOrCreateHubIdentity,
	localHubNames,
	readHubIdentity,
} from "./identity";
import {
	exchangeRoster,
	freshPeerCertificate,
	MeshRemovedError,
	pairWithHub,
	pinnedTls,
} from "./mesh-client";
import { type MeshServer, startMeshServer } from "./mesh-server";
import {
	activeHubPeers,
	createPairCode,
	formatPairCode,
	type HubPeer,
	type PairCode,
	readHubPeers,
	upsertHubPeer,
	writeHubPeers,
} from "./pairing";
import {
	mergeRoster,
	meshAuthorization,
	type RosterMember,
	selfRosterMember,
	toRosterMember,
} from "./roster";

/** How often members swap rosters, and how soon after a change. */
const GOSSIP_EVERY_MS = 60_000;
const GOSSIP_SOON_MS = 1_500;

/** The vault channel of the tokens this hub presents to its peers. */
export const MESH_VAULT_CHANNEL = "hub-mesh";

export interface HubMeshStatus {
	enabled: boolean;
	listening: boolean;
	port: number;
	name: string;
	/** This hub's certificate fingerprint. */
	id: string;
	/** Why the listener is not up, when it should be. */
	problem?: string;
	/** The code on show, formatted, and until when. */
	pairCode?: { code: string; expiresAt: number };
	peers: Array<{
		id: string;
		name: string;
		address?: string;
		port?: number;
		/** It can reach us (it paired with us). */
		inbound: boolean;
		/** We have an address for it. */
		outbound: boolean;
		/** The last roster swap with it went through. */
		reachable?: boolean;
		lastSeenAt?: number;
		addedAt: string;
	}>;
}

export interface HubMeshOptions {
	pathname: string;
	accept: (
		request: IncomingMessage,
		socket: Duplex,
		head: Buffer,
		peer: HubPeer,
	) => void;
	log?: (message: string, details?: Record<string, unknown>) => void;
	/** For tests. */
	dir?: string;
	settings?: () => HubMeshSettings;
}

export class HubMesh {
	private server?: MeshServer;
	private code?: PairCode;
	private problem?: string;
	private identityValue?: HubIdentity;
	private readonly dir: string;
	private gossiping = false;
	private gossipTimer?: ReturnType<typeof setTimeout>;
	private gossipInterval?: ReturnType<typeof setInterval>;
	private readonly unreachable = new Set<string>();
	/** Who said this hub was removed from the mesh, until it pairs again. */
	private removedBy?: string;

	constructor(private readonly options: HubMeshOptions) {
		this.dir = options.dir ?? resolveHubMeshDir();
	}

	private settings(): HubMeshSettings {
		return this.options.settings?.() ?? readHubMesh(hostname());
	}

	private identity(): HubIdentity {
		this.identityValue ??= loadOrCreateHubIdentity(this.dir);
		return this.identityValue;
	}

	/** Starts or stops the listener to match the settings. */
	async apply(): Promise<void> {
		const settings = this.settings();
		if (
			this.server &&
			(!settings.enabled || this.server.port !== settings.port)
		) {
			await this.server.close();
			this.server = undefined;
			if (this.gossipInterval) clearInterval(this.gossipInterval);
			this.gossipInterval = undefined;
		}
		this.problem = undefined;
		if (!settings.enabled || this.server) return;
		try {
			this.server = await startMeshServer({
				identity: this.identity(),
				dir: this.dir,
				name: settings.name,
				port: settings.port,
				pathname: this.options.pathname,
				pairCode: () => this.code,
				onPaired: () => {
					this.code = undefined;
					this.gossipSoon();
				},
				roster: () => this.roster(),
				exchange: (members, from, remoteAddress) =>
					this.exchange(members, from, remoteAddress),
				accept: this.options.accept,
				...(this.options.log ? { log: this.options.log } : {}),
			});
			this.options.log?.("mesh.listening", { port: this.server.port });
			this.gossipInterval = setInterval(() => {
				void this.gossip();
			}, GOSSIP_EVERY_MS);
			this.gossipInterval.unref?.();
			this.gossipSoon();
		} catch (error) {
			this.problem = `Could not listen on port ${settings.port}: ${error instanceof Error ? error.message : String(error)}`;
			this.options.log?.("mesh.listen_failed", {
				port: settings.port,
				error: this.problem,
			});
		}
	}

	status(): HubMeshStatus {
		const settings = this.settings();
		const code =
			this.code && this.code.expiresAt > Date.now() && this.code.triesLeft > 0
				? this.code
				: undefined;
		return {
			enabled: settings.enabled,
			listening: this.server !== undefined,
			port: this.server?.port ?? settings.port,
			name: settings.name,
			id: this.identity().fingerprint,
			...(this.problem
				? { problem: this.problem }
				: this.removedBy
					? {
							problem: `This hub was removed from the mesh (${this.removedBy} refuses it). Pair again with a member to rejoin.`,
						}
					: {}),
			...(code
				? {
						pairCode: {
							code: formatPairCode(code.code),
							expiresAt: code.expiresAt,
						},
					}
				: {}),
			peers: activeHubPeers(readHubPeers(this.dir)).map((peer) => {
				const address = peer.address ?? peer.addresses?.[0];
				return {
					id: peer.id,
					name: peer.name,
					...(address ? { address } : {}),
					...(peer.port ? { port: peer.port } : {}),
					// Members reach each other both ways, by signature.
					inbound: true,
					outbound: address !== undefined,
					reachable: !this.unreachable.has(peer.id),
					...(peer.lastSeenAt ? { lastSeenAt: peer.lastSeenAt } : {}),
					addedAt: peer.addedAt,
				};
			}),
		};
	}

	async set(change: Partial<HubMeshSettings>): Promise<HubMeshStatus> {
		writeHubMesh(change, hostname());
		await this.apply();
		return this.status();
	}

	/** A new code to show; the old one is gone. */
	pairCode(): HubMeshStatus {
		if (!this.server)
			throw new Error(
				'Turn on "Let other hubs connect" first: the code is checked by the listener.',
			);
		this.code = createPairCode();
		return this.status();
	}

	/** This hub's roster record: name, LAN addresses, port, versioned. */
	private self(): RosterMember {
		const settings = this.settings();
		return selfRosterMember(
			this.dir,
			this.identity(),
			settings.name,
			localHubNames().ips.filter((ip) => ip !== "127.0.0.1"),
			this.server?.port ?? settings.port,
		);
	}

	/** The roster handed out: this hub first, then every member and tombstone. */
	roster(): RosterMember[] {
		return [
			this.self(),
			...readHubPeers(this.dir).flatMap((p) => toRosterMember(p) ?? []),
		];
	}

	/** Merges members in; a change travels on to the others soon. */
	private merge(incoming: unknown[]): void {
		const { members, changed } = mergeRoster(
			readHubPeers(this.dir),
			incoming,
			this.identity().fingerprint,
		);
		if (!changed) return;
		writeHubPeers(this.dir, members);
		this.options.log?.("mesh.roster.merged", {
			members: activeHubPeers(members).length,
		});
		this.gossipSoon();
	}

	private exchange(
		incoming: unknown[],
		from: HubPeer,
		remoteAddress: string | undefined,
	): RosterMember[] {
		if (remoteAddress && !from.address) {
			// Reached back where it came from, until it says otherwise.
			upsertHubPeer(this.dir, { ...from, address: remoteAddress });
		}
		this.merge(incoming);
		return this.roster();
	}

	/** Swaps rosters with every member it can reach. */
	async gossip(): Promise<void> {
		if (this.gossiping) return;
		this.gossiping = true;
		try {
			const identity = this.identity();
			for (const member of activeHubPeers(readHubPeers(this.dir))) {
				try {
					const result = await exchangeRoster(member, identity, this.roster());
					const kept = readHubPeers(this.dir).find((p) => p.id === member.id);
					if (kept) {
						upsertHubPeer(this.dir, {
							...kept,
							address: result.address,
							certPem: result.certPem,
							lastSeenAt: Date.now(),
						});
					}
					this.merge(result.members);
					if (this.unreachable.delete(member.id)) {
						this.options.log?.("mesh.member.reached", { member: member.name });
					}
				} catch (error) {
					if (error instanceof MeshRemovedError) {
						if (!this.removedBy) {
							this.removedBy = error.by;
							this.options.log?.("mesh.removed", { by: error.by });
						}
						return;
					}
					if (!this.unreachable.has(member.id)) {
						this.unreachable.add(member.id);
						this.options.log?.("mesh.member.unreachable", {
							member: member.name,
							error: error instanceof Error ? error.message : String(error),
						});
					}
				}
			}
		} finally {
			this.gossiping = false;
		}
	}

	private gossipSoon(): void {
		if (!this.server || this.gossipTimer) return;
		this.gossipTimer = setTimeout(() => {
			this.gossipTimer = undefined;
			void this.gossip();
		}, GOSSIP_SOON_MS);
		this.gossipTimer.unref?.();
	}

	/** Pairs with the hub at `host:port` using the code it shows: joins its mesh. */
	async pair(input: {
		host: string;
		port?: number;
		code: string;
	}): Promise<HubMeshStatus> {
		const paired = await pairWithHub({
			host: input.host.trim(),
			port: input.port ?? 38117,
			code: input.code,
			identity: this.identity(),
			name: this.settings().name,
			self: this.self(),
		});
		// Pairing again with the hub at that address replaces what was kept
		// for it (it may have a new key since).
		const port = paired.peer.port ?? DEFAULT_HUB_MESH_PORT;
		for (const stale of activeHubPeers(readHubPeers(this.dir))) {
			if (
				stale.id !== paired.peer.id &&
				stale.address === paired.peer.address &&
				(stale.port ?? DEFAULT_HUB_MESH_PORT) === port
			) {
				this.remove(stale.id);
			}
		}
		const kept = readHubPeers(this.dir).find((p) => p.id === paired.peer.id);
		upsertHubPeer(this.dir, {
			...paired.peer,
			removed: undefined,
			updatedAt: Math.max(kept?.updatedAt ?? 0, 0) || undefined,
		});
		this.removedBy = undefined;
		// Every member it knows, itself first: now known here too.
		this.merge(paired.members);
		this.options.log?.("mesh.paired", {
			peer: paired.peer.name,
			id: paired.peer.id.slice(0, 16),
			members: activeHubPeers(readHubPeers(this.dir)).length,
		});
		this.gossipSoon();
		return this.status();
	}

	/** Removes a member from the mesh: a tombstone, which travels to the others. */
	remove(id: string): HubMeshStatus {
		const kept = readHubPeers(this.dir).find((p) => p.id === id);
		if (kept) {
			upsertHubPeer(this.dir, {
				...kept,
				removed: true,
				updatedAt: Math.max(Date.now(), (kept.updatedAt ?? 0) + 1),
			});
		}
		deleteConnectorSecret(MESH_VAULT_CHANNEL, `peer:${id}`);
		this.gossipSoon();
		return this.status();
	}

	/** A member this hub can reach. */
	reachable(id: string): HubPeer | undefined {
		const peer = activeHubPeers(readHubPeers(this.dir)).find(
			(p) => p.id === id,
		);
		return peer && (peer.address || peer.addresses?.length) ? peer : undefined;
	}

	async close(): Promise<void> {
		if (this.gossipTimer) clearTimeout(this.gossipTimer);
		this.gossipTimer = undefined;
		if (this.gossipInterval) clearInterval(this.gossipInterval);
		this.gossipInterval = undefined;
		await this.server?.close();
		this.server = undefined;
	}
}

/** A member this hub can reach, read from the files (for processes beside the hub: the connectors). */
export interface ReachablePeer {
	id: string;
	name: string;
	/** `wss://address:port/hub`: where it last answered, else its first address. */
	url: string;
	/** A fresh signed `Authorization` for each connection. */
	headers: () => Record<string, string>;
	tls: { ca: string; servername: string };
	/** Its OS, when it publishes one (`process.platform`). */
	platform?: string;
}

/**
 * Re-pins a member whose certificate no longer names the address it is
 * dialled at (it moved and reissued, same key). Returns it as reachable now,
 * or undefined when it presents another key or cannot be read.
 */
export async function refreshReachablePeer(
	id: string,
	dir = resolveHubMeshDir(),
): Promise<ReachablePeer | undefined> {
	const peer = activeHubPeers(readHubPeers(dir)).find((p) => p.id === id);
	const address = peer?.address ?? peer?.addresses?.[0];
	if (!peer || !address) return undefined;
	const cert = await freshPeerCertificate(
		peer.certPem,
		peer.id,
		address,
		peer.port ?? DEFAULT_HUB_MESH_PORT,
	).catch(() => undefined);
	if (!cert) return undefined;
	if (cert !== peer.certPem) upsertHubPeer(dir, { ...peer, certPem: cert });
	return listReachablePeers(dir).find((p) => p.id === id);
}

export function listReachablePeers(dir = resolveHubMeshDir()): ReachablePeer[] {
	const identity = readHubIdentity(dir);
	if (!identity) return [];
	return activeHubPeers(readHubPeers(dir)).flatMap((peer) => {
		const address = peer.address ?? peer.addresses?.[0];
		if (!address) return [];
		const host = address.includes(":") ? `[${address}]` : address;
		return [
			{
				id: peer.id,
				name: peer.name,
				url: `wss://${host}:${peer.port ?? 38117}/hub`,
				headers: () => ({
					Authorization: meshAuthorization(identity, peer.id),
				}),
				tls: pinnedTls(peer.certPem),
				...(peer.platform ? { platform: peer.platform } : {}),
			},
		];
	});
}
