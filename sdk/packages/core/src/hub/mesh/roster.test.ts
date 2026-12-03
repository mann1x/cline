import { describe, expect, it } from "vitest";
import { createHubIdentity } from "./identity";
import type { HubPeer } from "./pairing";
import {
	MESH_AUTH_WINDOW_MS,
	memberForAuthorization,
	mergeRoster,
	meshAuthorization,
	NonceCache,
	toRosterMember,
} from "./roster";

const names = { dns: ["cerebriline-hub"], ips: ["127.0.0.1"] };
const callee = createHubIdentity(new Date(), { names });
const caller = createHubIdentity(new Date(), { names });
const member = (id = caller, extra: Partial<HubPeer> = {}): HubPeer => ({
	id: id.fingerprint,
	name: "pandorum",
	certPem: id.certPem,
	addedAt: "2026-12-02T00:00:00Z",
	...extra,
});

describe("mesh signatures", () => {
	it("let a member in once, for this hub, inside the window", () => {
		const nonces = new NonceCache();
		const now = Date.now();
		const header = meshAuthorization(caller, callee.fingerprint, now);
		expect(
			memberForAuthorization(
				header,
				callee.fingerprint,
				[member()],
				nonces,
				now,
			)?.name,
		).toBe("pandorum");
		// Replayed: refused.
		expect(
			memberForAuthorization(
				header,
				callee.fingerprint,
				[member()],
				nonces,
				now,
			),
		).toBeUndefined();
		// Meant for another hub: refused.
		const other = meshAuthorization(caller, "f".repeat(64), now);
		expect(
			memberForAuthorization(
				other,
				callee.fingerprint,
				[member()],
				nonces,
				now,
			),
		).toBeUndefined();
		// Too old: refused.
		const old = meshAuthorization(
			caller,
			callee.fingerprint,
			now - MESH_AUTH_WINDOW_MS - 1000,
		);
		expect(
			memberForAuthorization(old, callee.fingerprint, [member()], nonces, now),
		).toBeUndefined();
		// Removed, or not a member: refused.
		const fresh = () => meshAuthorization(caller, callee.fingerprint, now);
		expect(
			memberForAuthorization(
				fresh(),
				callee.fingerprint,
				[member(caller, { removed: true })],
				nonces,
				now,
			),
		).toBeUndefined();
		expect(
			memberForAuthorization(fresh(), callee.fingerprint, [], nonces, now),
		).toBeUndefined();
	});

	it("cannot be made with another key under a member's id", () => {
		const intruder = createHubIdentity(new Date(), { names });
		const forged = meshAuthorization(
			{ keyPem: intruder.keyPem, fingerprint: caller.fingerprint },
			callee.fingerprint,
		);
		expect(
			memberForAuthorization(
				forged,
				callee.fingerprint,
				[member()],
				new NonceCache(),
			),
		).toBeUndefined();
	});
});

describe("merging rosters", () => {
	it("takes newer records and tombstones, keeps local fields, never takes this hub or a forged id", () => {
		const kept = [member(caller, { address: "192.168.178.30", updatedAt: 10 })];
		const newer = {
			...toRosterMember(kept[0]!),
			name: "PANDORUM",
			addresses: ["192.168.178.31"],
			updatedAt: 20,
		};
		const third = createHubIdentity(new Date(), { names });
		const forged = {
			...toRosterMember(member(third))!,
			id: caller.fingerprint,
			updatedAt: 99,
		};
		const self = { ...toRosterMember(member(callee))!, updatedAt: 99 };
		const { members, changed } = mergeRoster(
			kept,
			[newer, forged, self],
			callee.fingerprint,
		);
		expect(changed).toBe(true);
		expect(members).toHaveLength(1);
		expect(members[0]).toMatchObject({
			name: "PANDORUM",
			address: "192.168.178.30",
			addresses: ["192.168.178.31"],
			updatedAt: 20,
		});
		// Older or equal: nothing changes.
		expect(
			mergeRoster(
				members,
				[{ ...newer, name: "old", updatedAt: 15 }],
				callee.fingerprint,
			).changed,
		).toBe(false);
		// A tombstone, newer: the member is removed.
		const removed = mergeRoster(
			members,
			[{ ...newer, removed: true, updatedAt: 30 }],
			callee.fingerprint,
		);
		expect(removed.members[0]?.removed).toBe(true);
	});
});

describe("a member's platform", () => {
	it("travels in the roster and survives a merge; nonsense is dropped", () => {
		const kept = [member(caller, { updatedAt: 10 })];
		const linux = {
			...toRosterMember(kept[0]!)!,
			platform: "linux",
			updatedAt: 20,
		};
		const merged = mergeRoster(kept, [linux], callee.fingerprint).members[0]!;
		expect(merged.platform).toBe("linux");
		expect(toRosterMember(merged)?.platform).toBe("linux");
		const junk = { ...linux, platform: "x".repeat(40), updatedAt: 30 };
		expect(
			mergeRoster([merged], [junk], callee.fingerprint).members[0]?.platform,
		).toBeUndefined();
	});
});
