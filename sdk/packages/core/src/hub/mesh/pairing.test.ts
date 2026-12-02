import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	checkPairProof,
	createPairCode,
	createPeerToken,
	formatPairCode,
	hashPeerToken,
	pairProofA,
	pairProofB,
	peerForToken,
	readHubPeers,
	removeHubPeer,
	upsertHubPeer,
} from "./pairing";

describe("pairing two hubs", () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const dir of dirs.splice(0))
			rmSync(dir, { recursive: true, force: true });
	});

	it("accepts the proof made with the code and both certificates", () => {
		const code = createPairCode(0);
		expect(code.code).toMatch(/^\d{8}$/);
		const typed = formatPairCode(code.code);
		expect(
			checkPairProof(code, pairProofA(typed, "fpB", "fpA"), "fpB", "fpA", 1000),
		).toEqual({ ok: true });
	});

	it("refuses a proof made against another certificate: a man in the middle", () => {
		const code = createPairCode(0);
		const proof = pairProofA(code.code, "fpMitm", "fpA");
		expect(checkPairProof(code, proof, "fpB", "fpA", 1000)).toEqual({
			ok: false,
			reason: "wrong",
		});
	});

	it("voids the code after five wrong tries, and when it expires", () => {
		const code = createPairCode(0);
		for (let i = 0; i < 4; i += 1) {
			expect(checkPairProof(code, "00", "fpB", "fpA", 1000).ok).toBe(false);
		}
		expect(checkPairProof(code, "00", "fpB", "fpA", 1000)).toEqual({
			ok: false,
			reason: "used-up",
		});
		expect(
			checkPairProof(
				code,
				pairProofA(code.code, "fpB", "fpA"),
				"fpB",
				"fpA",
				1000,
			),
		).toEqual({
			ok: false,
			reason: "used-up",
		});
		const late = createPairCode(0);
		expect(
			checkPairProof(
				late,
				pairProofA(late.code, "fpB", "fpA"),
				"fpB",
				"fpA",
				late.expiresAt + 1,
			),
		).toEqual({
			ok: false,
			reason: "expired",
		});
	});

	it("answers with a proof the joining hub can check, distinct from its own", () => {
		expect(pairProofB("12345678", "fpA", "fpB")).not.toBe(
			pairProofA("12345678", "fpB", "fpA"),
		);
	});

	it("keeps peers and finds them by the token they present", () => {
		const dir = mkdtempSync(join(tmpdir(), "hub-peers-"));
		dirs.push(dir);
		const token = createPeerToken();
		upsertHubPeer(dir, {
			id: "fp1",
			name: "solidpc",
			certPem: "PEM",
			tokenHash: hashPeerToken(token),
			addedAt: "now",
		});
		upsertHubPeer(dir, {
			id: "fp2",
			name: "macmini",
			certPem: "PEM2",
			addedAt: "now",
		});
		expect(peerForToken(readHubPeers(dir), token)?.name).toBe("solidpc");
		expect(peerForToken(readHubPeers(dir), createPeerToken())).toBeUndefined();
		upsertHubPeer(dir, {
			id: "fp1",
			name: "solidPC",
			certPem: "PEM",
			addedAt: "later",
		});
		expect(readHubPeers(dir).find((p) => p.id === "fp1")?.tokenHash).toBe(
			hashPeerToken(token),
		);
		expect(removeHubPeer(dir, "fp1").map((p) => p.id)).toEqual(["fp2"]);
	});
});
