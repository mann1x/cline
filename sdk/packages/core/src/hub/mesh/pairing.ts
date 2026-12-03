/**
 * Pairing two hubs, once (PLAN-messaging-gateway, "Other hubs: the link").
 *
 * The hub to join shows a code: 8 digits, 10 minutes, single use, voided
 * after 5 wrong tries. The other hub reads the first hub's certificate over
 * an untrusted TLS connection (`fpB`), then sends its own (`fpA`) with
 * `HMAC(code, "pair-a" | fpB | fpA)`. A man in the middle shows another
 * certificate, so the proof fails. The answer carries a token and
 * `HMAC(code, "pair-b" | fpA | fpB)`, checked before anything is kept.
 *
 * Each hub keeps the mesh's members in `<data>/hub/mesh/peers.json` (see
 * roster.ts): name, certificate, addresses, version. Members authenticate by
 * signature; the per-pair tokens of the first version are still accepted.
 */
import {
	createHash,
	createHmac,
	randomBytes,
	randomInt,
	timingSafeEqual,
} from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";

export const PAIR_CODE_TTL_MS = 10 * 60_000;
export const PAIR_CODE_TRIES = 5;

export interface PairCode {
	/** 8 digits, shown as `1234 5678`. */
	code: string;
	expiresAt: number;
	triesLeft: number;
}

export function createPairCode(now = Date.now()): PairCode {
	const code = randomInt(0, 100_000_000).toString().padStart(8, "0");
	return {
		code,
		expiresAt: now + PAIR_CODE_TTL_MS,
		triesLeft: PAIR_CODE_TRIES,
	};
}

/** The code as typed: spaces and dashes are not part of it. */
export function normalizePairCode(typed: string): string {
	return typed.replace(/[\s-]/g, "");
}

export function formatPairCode(code: string): string {
	return `${code.slice(0, 4)} ${code.slice(4)}`;
}

function proof(
	code: string,
	label: string,
	first: string,
	second: string,
): string {
	return createHmac("sha256", normalizePairCode(code))
		.update(`${label}|${first}|${second}`)
		.digest("hex");
}

/** What the joining hub sends: binds the code to both certificates. */
export function pairProofA(
	code: string,
	fpTarget: string,
	fpJoining: string,
): string {
	return proof(code, "pair-a", fpTarget, fpJoining);
}

/** What the target hub answers with. */
export function pairProofB(
	code: string,
	fpJoining: string,
	fpTarget: string,
): string {
	return proof(code, "pair-b", fpJoining, fpTarget);
}

export function sameProof(a: string, b: string): boolean {
	const x = Buffer.from(a, "hex");
	const y = Buffer.from(b, "hex");
	return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}

export type PairCheck =
	| { ok: true }
	| { ok: false; reason: "no-code" | "expired" | "wrong" | "used-up" };

/**
 * Checks a joining hub's proof against the code on show. A wrong proof costs
 * a try; the last try voids the code. `code` is changed in place.
 */
export function checkPairProof(
	code: PairCode | undefined,
	proofA: string,
	fpTarget: string,
	fpJoining: string,
	now = Date.now(),
): PairCheck {
	if (!code) return { ok: false, reason: "no-code" };
	if (now > code.expiresAt) return { ok: false, reason: "expired" };
	if (code.triesLeft <= 0) return { ok: false, reason: "used-up" };
	if (sameProof(proofA, pairProofA(code.code, fpTarget, fpJoining)))
		return { ok: true };
	code.triesLeft -= 1;
	return { ok: false, reason: code.triesLeft <= 0 ? "used-up" : "wrong" };
}

export function createPeerToken(): string {
	return randomBytes(32).toString("base64url");
}

export function hashPeerToken(token: string): string {
	return createHash("sha256").update(token).digest("hex");
}

export interface HubPeer {
	/** The peer's certificate fingerprint: its id. */
	id: string;
	name: string;
	certPem: string;
	/** Hash of the token the peer presents to this hub. */
	tokenHash?: string;
	/** Where this hub last reached the member (tried first). */
	address?: string;
	/** The addresses the member publishes (roster). */
	addresses?: string[];
	port?: number;
	addedAt: string;
	/** The record's version (ms), as the member or its remover stamped it. */
	updatedAt?: number;
	/** Removed from the mesh: kept as a tombstone so the removal travels. */
	removed?: boolean;
	/** When a roster swap with it last went through (local). */
	lastSeenAt?: number;
	/** The member's OS (`process.platform`), as it publishes it: which folders exist there. */
	platform?: string;
}

/** The members in the mesh: tombstones left out. */
export function activeHubPeers(peers: readonly HubPeer[]): HubPeer[] {
	return peers.filter((p) => !p.removed);
}

export function readHubPeers(dir: string): HubPeer[] {
	const file = join(dir, "peers.json");
	if (!existsSync(file)) return [];
	try {
		const raw = JSON.parse(readFileSync(file, "utf8")) as { peers?: HubPeer[] };
		return Array.isArray(raw.peers)
			? raw.peers.filter((p) => typeof p?.id === "string")
			: [];
	} catch {
		return [];
	}
}

export function writeHubPeers(dir: string, peers: HubPeer[]): void {
	mkdirSync(dir, { recursive: true });
	const file = join(dir, "peers.json");
	const temp = `${file}.tmp`;
	writeFileSync(temp, `${JSON.stringify({ peers }, null, "\t")}\n`, {
		mode: 0o600,
	});
	renameSync(temp, file);
}

/** Adds or replaces a peer (by id), keeping what the new record leaves out. */
export function upsertHubPeer(dir: string, peer: HubPeer): HubPeer[] {
	const peers = readHubPeers(dir);
	const at = peers.findIndex((p) => p.id === peer.id);
	const next =
		at >= 0
			? peers.map((p, i) => (i === at ? { ...p, ...peer } : p))
			: [...peers, peer];
	writeHubPeers(dir, next);
	return next;
}

export function removeHubPeer(dir: string, id: string): HubPeer[] {
	const next = readHubPeers(dir).filter((p) => p.id !== id);
	writeHubPeers(dir, next);
	return next;
}

/** The peer a presented token belongs to. */
export function peerForToken(
	peers: readonly HubPeer[],
	token: string,
): HubPeer | undefined {
	const hash = hashPeerToken(token);
	return peers.find(
		(p) => p.tokenHash !== undefined && sameProof(p.tokenHash, hash),
	);
}
