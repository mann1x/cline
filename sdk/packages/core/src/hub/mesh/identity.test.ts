import { createPrivateKey, X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	certificateFingerprint,
	createHubIdentity,
	HUB_TLS_NAME,
	loadOrCreateHubIdentity,
} from "./identity";

describe("the hub's identity", () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const dir of dirs.splice(0))
			rmSync(dir, { recursive: true, force: true });
	});

	it("is a valid self-signed certificate for the fixed name, with its key", () => {
		const identity = createHubIdentity(new Date("2026-12-02T12:00:00Z"));
		const cert = new X509Certificate(identity.certPem);
		expect(cert.subject).toBe(`CN=${HUB_TLS_NAME}`);
		expect(cert.subjectAltName).toBe(`DNS:${HUB_TLS_NAME}`);
		expect(cert.ca).toBe(true);
		expect(cert.verify(cert.publicKey)).toBe(true);
		expect(cert.checkPrivateKey(createPrivateKey(identity.keyPem))).toBe(true);
		expect(new Date(cert.validTo).getUTCFullYear()).toBe(2046);
		expect(certificateFingerprint(identity.certPem)).toBe(identity.fingerprint);
	});

	it("is made once and kept", () => {
		const dir = mkdtempSync(join(tmpdir(), "hub-mesh-"));
		dirs.push(dir);
		const first = loadOrCreateHubIdentity(join(dir, "mesh"));
		const again = loadOrCreateHubIdentity(join(dir, "mesh"));
		expect(again.fingerprint).toBe(first.fingerprint);
		expect(readFileSync(join(dir, "mesh", "hub-key.pem"), "utf8")).toBe(
			first.keyPem,
		);
		expect(createHubIdentity().fingerprint).not.toBe(first.fingerprint);
	});
});
