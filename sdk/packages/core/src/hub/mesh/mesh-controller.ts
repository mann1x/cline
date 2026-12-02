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
	readConnectorSecret,
	readHubMesh,
	resolveHubMeshDir,
	writeConnectorSecret,
	writeHubMesh,
} from "@cline/shared/storage";
import { type HubIdentity, loadOrCreateHubIdentity } from "./identity";
import { freshPeerCertificate, pairWithHub, pinnedTls } from "./mesh-client";
import { type MeshServer, startMeshServer } from "./mesh-server";
import {
	createPairCode,
	formatPairCode,
	type HubPeer,
	type PairCode,
	readHubPeers,
	removeHubPeer,
	upsertHubPeer,
} from "./pairing";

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
		/** We can reach it (we paired with it and hold its token). */
		outbound: boolean;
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
				},
				accept: this.options.accept,
				...(this.options.log ? { log: this.options.log } : {}),
			});
			this.options.log?.("mesh.listening", { port: this.server.port });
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
			...(this.problem ? { problem: this.problem } : {}),
			...(code
				? {
						pairCode: {
							code: formatPairCode(code.code),
							expiresAt: code.expiresAt,
						},
					}
				: {}),
			peers: readHubPeers(this.dir).map((peer) => ({
				id: peer.id,
				name: peer.name,
				...(peer.address ? { address: peer.address } : {}),
				...(peer.port ? { port: peer.port } : {}),
				inbound: peer.tokenHash !== undefined,
				outbound:
					readConnectorSecret(MESH_VAULT_CHANNEL, `peer:${peer.id}`) !==
					undefined,
				addedAt: peer.addedAt,
			})),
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

	/** Pairs with the hub at `host:port` using the code it shows. */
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
		});
		// Pairing again with the hub at that address replaces what was kept
		// for it (it may have a new key since).
		const port = paired.peer.port ?? DEFAULT_HUB_MESH_PORT;
		for (const stale of readHubPeers(this.dir)) {
			if (
				stale.id !== paired.peer.id &&
				stale.address === paired.peer.address &&
				(stale.port ?? DEFAULT_HUB_MESH_PORT) === port
			) {
				this.remove(stale.id);
			}
		}
		writeConnectorSecret(
			MESH_VAULT_CHANNEL,
			`peer:${paired.peer.id}`,
			paired.token,
		);
		upsertHubPeer(this.dir, paired.peer);
		this.options.log?.("mesh.paired", {
			peer: paired.peer.name,
			id: paired.peer.id.slice(0, 16),
		});
		return this.status();
	}

	/** Forgets a peer both ways: its token no longer lets it in, ours is dropped. */
	remove(id: string): HubMeshStatus {
		removeHubPeer(this.dir, id);
		deleteConnectorSecret(MESH_VAULT_CHANNEL, `peer:${id}`);
		return this.status();
	}

	/** A peer this hub can reach, with the token to present. */
	reachable(id: string): { peer: HubPeer; token: string } | undefined {
		const peer = readHubPeers(this.dir).find((p) => p.id === id);
		const token = readConnectorSecret(MESH_VAULT_CHANNEL, `peer:${id}`);
		return peer?.address && token ? { peer, token } : undefined;
	}

	async close(): Promise<void> {
		await this.server?.close();
		this.server = undefined;
	}
}

/** A peer this hub can reach, read from the files (for processes beside the hub: the connectors). */
export interface ReachablePeer {
	id: string;
	name: string;
	/** `wss://address:port/hub`. */
	url: string;
	token: string;
	tls: { ca: string; servername: string };
}

/**
 * Re-pins a peer whose certificate no longer names the address it is dialled
 * at (it moved and reissued, same key). Returns the peer as reachable now,
 * or undefined when it presents another key or cannot be read.
 */
export async function refreshReachablePeer(
	id: string,
	dir = resolveHubMeshDir(),
): Promise<ReachablePeer | undefined> {
	const peer = readHubPeers(dir).find((p) => p.id === id);
	if (!peer?.address) return undefined;
	const cert = await freshPeerCertificate(
		peer.certPem,
		peer.id,
		peer.address,
		peer.port ?? DEFAULT_HUB_MESH_PORT,
	).catch(() => undefined);
	if (!cert) return undefined;
	if (cert !== peer.certPem) upsertHubPeer(dir, { ...peer, certPem: cert });
	return listReachablePeers(dir).find((p) => p.id === id);
}

export function listReachablePeers(dir = resolveHubMeshDir()): ReachablePeer[] {
	return readHubPeers(dir).flatMap((peer) => {
		const token = readConnectorSecret(MESH_VAULT_CHANNEL, `peer:${peer.id}`);
		if (!peer.address || !token) return [];
		const host = peer.address.includes(":")
			? `[${peer.address}]`
			: peer.address;
		return [
			{
				id: peer.id,
				name: peer.name,
				url: `wss://${host}:${peer.port ?? 38117}/hub`,
				token,
				tls: pinnedTls(peer.certPem),
			},
		];
	});
}
