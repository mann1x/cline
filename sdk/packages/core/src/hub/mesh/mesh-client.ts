/**
 * The joining side of pairing, and the pinned TLS options a peer is reached
 * with. Bun ignores `checkServerIdentity`, so a peer is pinned by trusting
 * its certificate alone (`ca`). Bun 1.4 also ignores `servername` and checks
 * the address dialled, so the certificate names the hub's addresses and is
 * reissued (same key) when they change: `freshPeerCertificate` takes the new
 * one only when it carries the key the peer was paired with.
 */
import { X509Certificate } from "node:crypto";
import https from "node:https";
import tls from "node:tls";
import {
	certificateFingerprint,
	certificateNamesHost,
	HUB_TLS_NAME,
	type HubIdentity,
} from "./identity";
import type { PairRequest, PairResponse } from "./mesh-server";
import {
	type HubPeer,
	normalizePairCode,
	pairProofA,
	pairProofB,
	sameProof,
} from "./pairing";
import { meshAuthorization, type RosterMember } from "./roster";

/** TLS options that accept only this peer's certificate. */
export function pinnedTls(certPem: string): { ca: string; servername: string } {
	return { ca: certPem, servername: HUB_TLS_NAME };
}

/**
 * The certificate to pin for a peer at `host`: the stored one when it names
 * `host`; otherwise the one the peer presents now, if it carries the same key
 * (its id). Undefined when the peer presents another key.
 */
export async function freshPeerCertificate(
	stored: string,
	id: string,
	host: string,
	port: number,
): Promise<string | undefined> {
	if (certificateNamesHost(stored, host)) return stored;
	const live = await readHubCertificate(host, port);
	return certificateFingerprint(live) === id ? live : undefined;
}

/** Reads a hub's certificate without trusting it: the first step of pairing. */
export function readHubCertificate(
	host: string,
	port: number,
	timeoutMs = 10_000,
): Promise<string> {
	return new Promise((resolve, reject) => {
		const socket = tls.connect(
			{ host, port, servername: HUB_TLS_NAME, rejectUnauthorized: false },
			() => {
				const peer = socket.getPeerCertificate(true) as { raw?: Buffer };
				socket.end();
				if (!peer?.raw) {
					reject(new Error("The hub sent no certificate."));
					return;
				}
				resolve(new X509Certificate(peer.raw).toString());
			},
		);
		socket.setTimeout(timeoutMs, () => {
			socket.destroy();
			reject(new Error(`No answer from ${host}:${port}.`));
		});
		socket.on("error", (error) => reject(error));
	});
}

function postJson(
	host: string,
	port: number,
	path: string,
	certPem: string,
	body: unknown,
	authorization?: string,
): Promise<{ status: number; body: unknown }> {
	return new Promise((resolve, reject) => {
		const text = JSON.stringify(body);
		const req = https.request(
			{
				host,
				port,
				path,
				method: "POST",
				...pinnedTls(certPem),
				headers: {
					"Content-Type": "application/json",
					"Content-Length": Buffer.byteLength(text),
					...(authorization ? { Authorization: authorization } : {}),
				},
				timeout: 15_000,
			},
			(res) => {
				const chunks: Buffer[] = [];
				res.on("data", (c: Buffer) => chunks.push(c));
				res.on("end", () => {
					try {
						resolve({
							status: res.statusCode ?? 0,
							body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
						});
					} catch {
						resolve({ status: res.statusCode ?? 0, body: undefined });
					}
				});
			},
		);
		req.on("timeout", () =>
			req.destroy(new Error(`No answer from ${host}:${port}.`)),
		);
		req.on("error", reject);
		req.end(text);
	});
}

const REFUSALS: Record<string, string> = {
	"no-code": "That hub shows no pairing code. Make one on its Hub card first.",
	expired: "The code expired. Make a new one on the other hub.",
	wrong: "Wrong code.",
	"used-up":
		"Too many wrong tries: the code is void. Make a new one on the other hub.",
};

export interface PairedHub {
	peer: HubPeer;
	/** The token this hub presents to the peer (first version): keep it secret. */
	token: string;
	/** The roster the hub answered with (it first), when it sends one. */
	members: unknown[];
}

/** Pairs with the hub at `host:port` using the code it shows. */
export async function pairWithHub(options: {
	host: string;
	port: number;
	code: string;
	identity: HubIdentity;
	name: string;
	/** This hub's roster record, so the other hub can reach it back. */
	self?: RosterMember;
}): Promise<PairedHub> {
	const code = normalizePairCode(options.code);
	if (!/^\d{8}$/.test(code)) throw new Error("A pairing code is 8 digits.");
	const certPem = await readHubCertificate(options.host, options.port);
	const fpTarget = certificateFingerprint(certPem);
	if (fpTarget === options.identity.fingerprint)
		throw new Error("That address is this hub itself.");
	const request: PairRequest = {
		name: options.name,
		certPem: options.identity.certPem,
		proof: pairProofA(code, fpTarget, options.identity.fingerprint),
		...(options.self ? { self: options.self } : {}),
	};
	const reply = await postJson(
		options.host,
		options.port,
		"/mesh/pair",
		certPem,
		request,
	);
	if (reply.status !== 200) {
		const reason = (reply.body as { error?: string } | undefined)?.error ?? "";
		throw new Error(REFUSALS[reason] ?? `The hub refused (${reply.status}).`);
	}
	const answer = reply.body as PairResponse;
	if (
		typeof answer?.token !== "string" ||
		typeof answer.proof !== "string" ||
		!sameProof(
			answer.proof,
			pairProofB(code, options.identity.fingerprint, fpTarget),
		)
	) {
		throw new Error(
			"The hub's answer does not prove it knows the code: not paired.",
		);
	}
	return {
		peer: {
			id: fpTarget,
			name:
				(typeof answer.name === "string" && answer.name.trim().slice(0, 64)) ||
				options.host,
			certPem,
			address: options.host,
			port: options.port,
			addedAt: new Date().toISOString(),
		},
		token: answer.token,
		members: Array.isArray(answer.members) ? answer.members : [],
	};
}

/** A member answered that this hub was removed from the mesh. */
export class MeshRemovedError extends Error {
	constructor(readonly by: string) {
		super(`${by} says this hub was removed from the mesh.`);
	}
}

export interface RosterExchange {
	/** The address that answered. */
	address: string;
	/** The certificate pinned for it (re-pinned by key when it moved). */
	certPem: string;
	members: unknown[];
}

/**
 * Swaps rosters with a member: each of its addresses in turn (the one that
 * last answered first), pinned to its key, signed as this hub.
 */
export async function exchangeRoster(
	member: HubPeer,
	identity: HubIdentity,
	members: RosterMember[],
): Promise<RosterExchange> {
	const port = member.port ?? 38117;
	const addresses = [
		...new Set([
			...(member.address ? [member.address] : []),
			...(member.addresses ?? []),
		]),
	];
	let last: unknown;
	for (const address of addresses) {
		try {
			const certPem = await freshPeerCertificate(
				member.certPem,
				member.id,
				address,
				port,
			);
			if (!certPem) {
				last = new Error(`${address} presents another key`);
				continue;
			}
			const reply = await postJson(
				address,
				port,
				"/mesh/roster",
				certPem,
				{ members },
				meshAuthorization(identity, member.id),
			);
			if (
				reply.status === 403 &&
				(reply.body as { error?: string } | undefined)?.error === "removed"
			) {
				throw new MeshRemovedError(member.name);
			}
			if (reply.status !== 200) {
				last = new Error(`${address} refused (${reply.status})`);
				continue;
			}
			const body = reply.body as { members?: unknown[] } | undefined;
			return {
				address,
				certPem,
				members: Array.isArray(body?.members) ? body.members : [],
			};
		} catch (error) {
			if (error instanceof MeshRemovedError) throw error;
			last = error;
		}
	}
	throw last instanceof Error
		? last
		: new Error(`${member.name} has no address to reach.`);
}
