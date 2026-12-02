/**
 * The listener other hubs reach (PLAN-messaging-gateway, "Other hubs"): HTTPS
 * with the hub's own certificate, on all interfaces, off unless the owner
 * turns it on. Two things are served:
 *
 * - `POST /mesh/pair`: pairing with the code on show (see pairing.ts); the
 *   answer carries the roster, so the newcomer knows every member.
 * - `POST /mesh/roster`: a member's roster in, ours back (roster.ts).
 * - WebSocket upgrades on the hub's path, for members only: a signature
 *   (`Authorization: CerebrilineHub …`), or a first-version pair token
 *   (`Bearer`). An accepted socket is handed to the hub like a
 *   token-authorized local one.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import https from "node:https";
import type { Duplex } from "node:stream";
import { certificateFingerprint, type HubIdentity } from "./identity";
import {
	checkPairProof,
	createPeerToken,
	type HubPeer,
	hashPeerToken,
	type PairCode,
	pairProofB,
	peerForToken,
	readHubPeers,
	upsertHubPeer,
} from "./pairing";
import {
	memberForAuthorization,
	NonceCache,
	type RosterMember,
} from "./roster";

export const DEFAULT_MESH_PORT = 38117;

export interface MeshServerOptions {
	identity: HubIdentity;
	/** Where peers.json lives. */
	dir: string;
	/** This hub's name, shown to the other side. */
	name: string;
	host?: string;
	port?: number;
	/** The hub's WebSocket path. */
	pathname: string;
	/** The code on show, if any; changed in place by a wrong try. */
	pairCode: () => PairCode | undefined;
	/** A pairing used the code: it is gone. */
	onPaired: (peer: HubPeer) => void;
	/** The roster to hand out: this hub and its members. */
	roster?: () => RosterMember[];
	/** A member's roster came in: merge it, answer with ours. */
	exchange?: (
		members: unknown[],
		from: HubPeer,
		remoteAddress: string | undefined,
	) => RosterMember[];
	/** Hands a paired hub's upgrade to the hub. */
	accept: (
		request: IncomingMessage,
		socket: Duplex,
		head: Buffer,
		peer: HubPeer,
	) => void;
	log?: (message: string, details?: Record<string, unknown>) => void;
}

export interface MeshServer {
	port: number;
	close(): Promise<void>;
}

export interface PairRequest {
	name: string;
	certPem: string;
	proof: string;
	/** The joining hub's own roster record (addresses, port, version). */
	self?: RosterMember;
}

export interface PairResponse {
	name: string;
	token: string;
	proof: string;
	/** Every member, this hub first. */
	members?: RosterMember[];
}

/** A socket's peer address without the IPv4-mapped prefix. */
export function remoteAddressOf(
	address: string | undefined,
): string | undefined {
	return address?.replace(/^::ffff:/, "") || undefined;
}

const MAX_BODY = 64 * 1024;

function readBody(req: IncomingMessage): Promise<string> {
	return new Promise((resolve, reject) => {
		let size = 0;
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => {
			size += chunk.length;
			if (size > MAX_BODY) {
				reject(new Error("too large"));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		req.on("error", reject);
	});
}

function send(res: ServerResponse, status: number, body: unknown): void {
	const text = JSON.stringify(body);
	res.writeHead(status, {
		"Content-Type": "application/json",
		"Content-Length": Buffer.byteLength(text),
	});
	res.end(text);
}

function bearer(header: string | undefined): string | undefined {
	const match = /^Bearer\s+(\S+)$/i.exec(header ?? "");
	return match?.[1];
}

export async function startMeshServer(
	options: MeshServerOptions,
): Promise<MeshServer> {
	const log = options.log ?? (() => undefined);
	const nonces = new NonceCache();
	const authorized = (header: string | undefined): HubPeer | undefined => {
		const members = readHubPeers(options.dir);
		const signed = memberForAuthorization(
			header,
			options.identity.fingerprint,
			members,
			nonces,
		);
		if (signed) return signed;
		const token = bearer(header);
		const legacy = token ? peerForToken(members, token) : undefined;
		return legacy && !legacy.removed ? legacy : undefined;
	};
	const server = https.createServer(
		{ key: options.identity.keyPem, cert: options.identity.certPem },
		(req, res) => {
			void (async () => {
				const path = new URL(req.url ?? "/", "https://hub").pathname;
				if (req.method === "GET" && path === "/mesh/hello") {
					send(res, 200, {
						name: options.name,
						id: options.identity.fingerprint,
					});
					return;
				}
				if (req.method === "POST" && path === "/mesh/roster") {
					const from = authorized(req.headers.authorization);
					if (!from || !options.exchange) {
						// A removed member, proven by its signature, is told so.
						const removed = memberForAuthorization(
							req.headers.authorization,
							options.identity.fingerprint,
							readHubPeers(options.dir),
							nonces,
							Date.now(),
							true,
						);
						send(res, removed?.removed ? 403 : 401, {
							error: removed?.removed ? "removed" : "not a member",
						});
						return;
					}
					let body: { members?: unknown[] };
					try {
						body = JSON.parse(await readBody(req)) as { members?: unknown[] };
					} catch {
						send(res, 400, { error: "bad request" });
						return;
					}
					send(res, 200, {
						members: options.exchange(
							Array.isArray(body?.members) ? body.members : [],
							from,
							remoteAddressOf(req.socket.remoteAddress),
						),
					});
					return;
				}
				if (req.method !== "POST" || path !== "/mesh/pair") {
					send(res, 404, { error: "not found" });
					return;
				}
				let request: PairRequest;
				try {
					request = JSON.parse(await readBody(req)) as PairRequest;
				} catch {
					send(res, 400, { error: "bad request" });
					return;
				}
				if (
					typeof request?.certPem !== "string" ||
					typeof request.proof !== "string"
				) {
					send(res, 400, { error: "bad request" });
					return;
				}
				let fpJoining: string;
				try {
					fpJoining = certificateFingerprint(request.certPem);
				} catch {
					send(res, 400, { error: "bad certificate" });
					return;
				}
				const code = options.pairCode();
				const check = checkPairProof(
					code,
					request.proof,
					options.identity.fingerprint,
					fpJoining,
				);
				if (!check.ok || !code) {
					log("mesh.pair.refused", {
						reason: check.ok ? "no-code" : check.reason,
						from: req.socket.remoteAddress,
					});
					send(res, 403, { error: check.ok ? "no-code" : check.reason });
					return;
				}
				const token = createPeerToken();
				const name =
					(typeof request.name === "string" &&
						request.name.trim().slice(0, 64)) ||
					"hub";
				const seen = remoteAddressOf(req.socket.remoteAddress);
				const published = Array.isArray(request.self?.addresses)
					? request.self.addresses.filter(
							(a): a is string => typeof a === "string" && a.length <= 64,
						)
					: [];
				const peer: HubPeer = {
					id: fpJoining,
					name,
					certPem: request.certPem,
					tokenHash: hashPeerToken(token),
					addedAt: new Date().toISOString(),
					// Reached back at the address it came from first.
					...(seen ? { address: seen } : {}),
					addresses: [
						...new Set([...(seen ? [seen] : []), ...published]),
					].slice(0, 16),
					port:
						typeof request.self?.port === "number" ? request.self.port : 38117,
					updatedAt:
						typeof request.self?.updatedAt === "number"
							? request.self.updatedAt
							: Date.now(),
					removed: undefined,
				};
				// The same hub pairing again (with the code shown here): replace the
				// inbound-only record kept under its name.
				for (const stale of readHubPeers(options.dir)) {
					if (
						stale.id !== peer.id &&
						!stale.removed &&
						stale.name === name &&
						(!stale.address || stale.address === seen)
					) {
						// A tombstone, so the removal reaches the other members.
						upsertHubPeer(options.dir, {
							...stale,
							removed: true,
							updatedAt: Date.now(),
						});
					}
				}
				upsertHubPeer(options.dir, peer);
				options.onPaired(peer);
				log("mesh.pair.accepted", { peer: name, id: fpJoining.slice(0, 16) });
				const response: PairResponse = {
					name: options.name,
					token,
					proof: pairProofB(code.code, fpJoining, options.identity.fingerprint),
					...(options.roster ? { members: options.roster() } : {}),
				};
				send(res, 200, response);
			})().catch(() => {
				if (!res.headersSent) send(res, 500, { error: "failed" });
			});
		},
	);
	server.on("upgrade", (request, socket, head) => {
		const path = new URL(request.url ?? "/", "https://hub").pathname;
		const peer =
			path === options.pathname
				? authorized(request.headers.authorization)
				: undefined;
		if (!peer) {
			socket.write(
				"HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
			);
			socket.destroy();
			return;
		}
		options.accept(request, socket, head, peer);
	});
	const port = await new Promise<number>((resolve, reject) => {
		server.once("error", reject);
		server.listen(
			options.port ?? DEFAULT_MESH_PORT,
			options.host ?? "0.0.0.0",
			() => {
				const address = server.address();
				resolve(
					typeof address === "object" && address
						? address.port
						: (options.port ?? DEFAULT_MESH_PORT),
				);
			},
		);
	});
	return {
		port,
		close: () =>
			new Promise<void>((resolve) => {
				server.close(() => resolve());
				server.closeAllConnections?.();
			}),
	};
}
