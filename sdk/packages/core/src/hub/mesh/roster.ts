/**
 * Other hubs as a mesh (PLAN-messaging-gateway, "A mesh, not pairs"): every
 * hub keeps the roster of members, each a certificate (its key is the id),
 * a name, the addresses it publishes and a version. A hub pairs once, with
 * any member, and gets the whole roster back; members swap rosters with the
 * members they reach, so a newcomer is known everywhere and anyone reaches
 * anyone directly. Removal is a tombstone that travels the same way.
 *
 * A member proves who it is by signing (with its certificate's key) the
 * callee's id, its own id, a time and a nonce: nothing secret travels.
 */
import {
	createPrivateKey,
	randomBytes,
	sign,
	verify,
	X509Certificate,
} from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { certificateFingerprint, type HubIdentity } from "./identity";
import type { HubPeer } from "./pairing";

export const MESH_AUTH_SCHEME = "CerebrilineHub";
/** How far apart two hubs' clocks may be for a signature to count. */
export const MESH_AUTH_WINDOW_MS = 5 * 60_000;

function authMessage(
	calleeId: string,
	callerId: string,
	ts: number,
	nonce: string,
): Buffer {
	return Buffer.from(
		`cerebriline-hub-mesh-v1|${calleeId}|${callerId}|${ts}|${nonce}`,
	);
}

/** The `Authorization` value this hub presents to the member `calleeId`. */
export function meshAuthorization(
	identity: Pick<HubIdentity, "keyPem" | "fingerprint">,
	calleeId: string,
	now = Date.now(),
): string {
	const nonce = randomBytes(16).toString("hex");
	const sig = sign(
		"sha256",
		authMessage(calleeId, identity.fingerprint, now, nonce),
		createPrivateKey(identity.keyPem),
	).toString("base64url");
	return `${MESH_AUTH_SCHEME} id=${identity.fingerprint},ts=${now},nonce=${nonce},sig=${sig}`;
}

/** Nonces seen inside the window: a signature counts once. */
export class NonceCache {
	private readonly seen = new Map<string, number>();
	check(nonce: string, now = Date.now()): boolean {
		for (const [key, at] of this.seen)
			if (now - at > MESH_AUTH_WINDOW_MS * 2) this.seen.delete(key);
		if (this.seen.has(nonce)) return false;
		this.seen.set(nonce, now);
		return true;
	}
}

/** The member a signed `Authorization` comes from, if it is one and the signature holds. */
export function memberForAuthorization(
	header: string | undefined,
	calleeId: string,
	members: readonly HubPeer[],
	nonces: NonceCache,
	now = Date.now(),
	/** Also verify a removed member (to tell it it was removed). */
	includeRemoved = false,
): HubPeer | undefined {
	const match = new RegExp(`^${MESH_AUTH_SCHEME}\\s+(.+)$`).exec(header ?? "");
	if (!match) return undefined;
	const fields = Object.fromEntries(
		match[1].split(",").map((part) => {
			const at = part.indexOf("=");
			return [part.slice(0, at).trim(), part.slice(at + 1).trim()];
		}),
	) as Record<string, string | undefined>;
	const { id, nonce, sig } = fields;
	const ts = Number(fields.ts);
	if (!id || !nonce || !sig || !Number.isFinite(ts)) return undefined;
	if (Math.abs(now - ts) > MESH_AUTH_WINDOW_MS) return undefined;
	const member = members.find(
		(m) => m.id === id && (includeRemoved || !m.removed),
	);
	if (!member) return undefined;
	let ok = false;
	try {
		ok = verify(
			"sha256",
			authMessage(calleeId, id, ts, nonce),
			new X509Certificate(member.certPem).publicKey,
			Buffer.from(sig, "base64url"),
		);
	} catch {
		return undefined;
	}
	return ok && nonces.check(nonce, now) ? member : undefined;
}

/** What travels in a roster: no tokens, nothing local. */
export interface RosterMember {
	id: string;
	name: string;
	certPem: string;
	addresses: string[];
	port: number;
	/** The record's version (ms): the newer one wins. */
	updatedAt: number;
	removed?: boolean;
	/** `process.platform` of the member: a folder from another OS is never its own. */
	platform?: string;
}

export function toRosterMember(peer: HubPeer): RosterMember | undefined {
	const addresses = [
		...new Set([
			...(peer.addresses ?? []),
			...(peer.address ? [peer.address] : []),
		]),
	];
	return {
		id: peer.id,
		name: peer.name,
		certPem: peer.certPem,
		addresses,
		port: peer.port ?? 38117,
		updatedAt: peer.updatedAt ?? (Date.parse(peer.addedAt) || 0),
		...(peer.removed ? { removed: true } : {}),
		...(peer.platform ? { platform: peer.platform } : {}),
	};
}

function validMember(m: unknown): m is RosterMember {
	const r = m as RosterMember;
	if (
		!r ||
		typeof r.id !== "string" ||
		typeof r.name !== "string" ||
		typeof r.certPem !== "string" ||
		!Array.isArray(r.addresses) ||
		typeof r.updatedAt !== "number"
	)
		return false;
	try {
		// The id is the key's hash: a record cannot claim another member's id.
		return certificateFingerprint(r.certPem) === r.id;
	} catch {
		return false;
	}
}

/**
 * Merges members into the kept ones: a newer record wins (a tombstone too),
 * the local fields (where this hub last reached it, its token) stay. This
 * hub's own id is never taken from outside. Returns the merged list and
 * whether anything changed.
 */
export function mergeRoster(
	kept: readonly HubPeer[],
	incoming: readonly unknown[],
	selfId: string,
): { members: HubPeer[]; changed: boolean } {
	const byId = new Map(kept.map((p) => [p.id, p]));
	let changed = false;
	for (const raw of incoming) {
		if (!validMember(raw) || raw.id === selfId) continue;
		const mine = byId.get(raw.id);
		const mineAt = mine ? (toRosterMember(mine)?.updatedAt ?? 0) : -1;
		if (raw.updatedAt <= mineAt) continue;
		byId.set(raw.id, {
			...(mine ?? { addedAt: new Date().toISOString() }),
			id: raw.id,
			name: raw.name.trim().slice(0, 64) || "hub",
			certPem: raw.certPem,
			addresses: raw.addresses
				.filter((a) => typeof a === "string" && a.length <= 64)
				.slice(0, 16),
			port: typeof raw.port === "number" ? raw.port : 38117,
			updatedAt: raw.updatedAt,
			removed: raw.removed === true ? true : undefined,
			platform:
				typeof raw.platform === "string" && raw.platform.length <= 16
					? raw.platform
					: undefined,
		});
		changed = true;
	}
	return { members: [...byId.values()], changed };
}

/** This hub's own record, versioned in `<dir>/self.json` when it changes. */
export function selfRosterMember(
	dir: string,
	identity: HubIdentity,
	name: string,
	addresses: string[],
	port: number,
	now = Date.now(),
	platform: string = process.platform,
): RosterMember {
	const file = join(dir, "self.json");
	let kept: Partial<RosterMember> = {};
	if (existsSync(file)) {
		try {
			kept = JSON.parse(readFileSync(file, "utf8")) as Partial<RosterMember>;
		} catch {
			kept = {};
		}
	}
	const sameList = (a: string[] = [], b: string[] = []) =>
		a.length === b.length && a.every((v) => b.includes(v));
	const unchanged =
		kept.name === name &&
		kept.port === port &&
		kept.certPem === identity.certPem &&
		sameList(kept.addresses, addresses) &&
		kept.platform === platform &&
		typeof kept.updatedAt === "number";
	const record: RosterMember = {
		id: identity.fingerprint,
		name,
		certPem: identity.certPem,
		addresses,
		port,
		updatedAt: unchanged ? (kept.updatedAt as number) : now,
		platform,
	};
	if (!unchanged) {
		const temp = `${file}.tmp`;
		writeFileSync(temp, `${JSON.stringify(record, null, "\t")}\n`);
		renameSync(temp, file);
	}
	return record;
}
