import { createPrivateKey, X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	certificateFingerprint,
	certificateNames,
	certificateNamesHost,
	createHubIdentity,
	HUB_TLS_NAME,
	loadOrCreateHubIdentity,
	localHubNames,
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
		expect(cert.subjectAltName?.startsWith(`DNS:${HUB_TLS_NAME}`)).toBe(true);
		expect(cert.subjectAltName).toContain("IP Address:127.0.0.1");
		expect(identity.fingerprint).toMatch(/^[0-9a-f]{64}$/);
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

	it("names its addresses, and is reissued with the same key when one moves", () => {
		const dir = mkdtempSync(join(tmpdir(), "hub-mesh-"));
		dirs.push(dir);
		const mesh = join(dir, "mesh");
		const first = loadOrCreateHubIdentity(mesh, {
			dns: [HUB_TLS_NAME, "pandorum"],
			ips: ["127.0.0.1", "192.168.178.30"],
		});
		expect(certificateNames(first.certPem)).toEqual({
			dns: [HUB_TLS_NAME, "pandorum"],
			ips: ["127.0.0.1", "192.168.178.30"],
		});
		expect(certificateNamesHost(first.certPem, "192.168.178.30")).toBe(true);
		expect(certificateNamesHost(first.certPem, "PANDORUM")).toBe(true);
		expect(certificateNamesHost(first.certPem, "192.168.178.31")).toBe(false);

		const moved = loadOrCreateHubIdentity(mesh, {
			dns: [HUB_TLS_NAME, "pandorum"],
			ips: ["127.0.0.1", "192.168.178.31"],
		});
		expect(moved.certPem).not.toBe(first.certPem);
		expect(moved.keyPem).toBe(first.keyPem);
		expect(moved.fingerprint).toBe(first.fingerprint);
		expect(certificateNamesHost(moved.certPem, "192.168.178.31")).toBe(true);
		expect(readFileSync(join(mesh, "hub-cert.pem"), "utf8")).toBe(
			moved.certPem,
		);
		// Unchanged addresses keep the certificate as it is.
		expect(
			loadOrCreateHubIdentity(mesh, {
				dns: [HUB_TLS_NAME, "pandorum"],
				ips: ["192.168.178.31", "127.0.0.1"],
			}).certPem,
		).toBe(moved.certPem);
		// One gone (a bridge filtered out): reissued without it, same key.
		const fewer = loadOrCreateHubIdentity(mesh, {
			dns: [HUB_TLS_NAME, "pandorum"],
			ips: ["127.0.0.1"],
		});
		expect(certificateNames(fewer.certPem).ips).toEqual(["127.0.0.1"]);
		expect(fewer.fingerprint).toBe(first.fingerprint);
	});

	it("leaves container bridges and the WSL switch out of its addresses", () => {
		const entry = (address: string, internal = false) => ({
			address,
			netmask: "255.255.255.0",
			family: "IPv4" as const,
			mac: "00:00:00:00:00:00",
			internal,
			cidr: null,
		});
		const names = localHubNames({
			lo: [entry("127.0.0.1", true)],
			eno1: [entry("192.168.178.2")],
			docker0: [entry("172.17.0.1")],
			"br-1a2b3c": [entry("172.18.0.1")],
			veth9f: [entry("169.254.1.1")],
			virbr0: [entry("192.168.122.1")],
			"vEthernet (WSL (Hyper-V firewall))": [entry("172.30.0.1")],
			"vEthernet (Default Switch)": [entry("172.31.0.1")],
			Ethernet: [entry("192.168.178.30")],
		});
		expect(names.ips).toEqual(["127.0.0.1", "192.168.178.2", "192.168.178.30"]);
	});
});
