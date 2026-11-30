import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	type ConnectorVaultKeyProtector,
	connectorSecretKey,
	deleteConnectorSecret,
	describeConnectorVault,
	readConnectorSecret,
	resolveConnectorVaultPath,
	setConnectorVaultProtectorForTests,
	writeConnectorSecret,
} from "./connector-vault";

describe("connector vault", () => {
	const previous = process.env.CLINE_CONNECTOR_DATA_DIR;
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "connector-vault-"));
		process.env.CLINE_CONNECTOR_DATA_DIR = dir;
		// The plain file, whatever the platform; the encrypted form below.
		setConnectorVaultProtectorForTests(null);
	});
	afterEach(() => {
		if (previous === undefined) delete process.env.CLINE_CONNECTOR_DATA_DIR;
		else process.env.CLINE_CONNECTOR_DATA_DIR = previous;
		rmSync(dir, { recursive: true, force: true });
		setConnectorVaultProtectorForTests(undefined);
	});

	it("keeps credentials owner-only and reads them back", () => {
		expect(readConnectorSecret("telegram", "config:-k")).toBeUndefined();
		writeConnectorSecret("telegram", connectorSecretKey.field("-k"), " 1:tok ");
		writeConnectorSecret(
			"telegram",
			connectorSecretKey.instance("bot"),
			"2:tok",
		);
		expect(resolveConnectorVaultPath()).toBe(join(dir, "vault.json"));
		if (process.platform !== "win32") {
			expect(statSync(resolveConnectorVaultPath()).mode & 0o777).toBe(0o600);
		}
		expect(readConnectorSecret("telegram", "config:-k")).toBe("1:tok");
		expect(readConnectorSecret("telegram", "instance:bot")).toBe("2:tok");
	});

	it("deletes one entry, or a channel", () => {
		writeConnectorSecret("telegram", "config:-k", "1:tok");
		writeConnectorSecret("telegram", "instance:bot", "2:tok");
		writeConnectorSecret("slack", "config:--bot-token", "xoxb");
		deleteConnectorSecret("telegram", "config:-k");
		expect(readConnectorSecret("telegram", "config:-k")).toBeUndefined();
		expect(readConnectorSecret("telegram", "instance:bot")).toBe("2:tok");
		deleteConnectorSecret("telegram");
		expect(readConnectorSecret("telegram", "instance:bot")).toBeUndefined();
		expect(readConnectorSecret("slack", "config:--bot-token")).toBe("xoxb");
	});

	describe("encrypted (a key protector, DPAPI on Windows)", () => {
		/** Stands in for DPAPI: reversible, and counts its calls. */
		function fakeProtector(name = "fake") {
			const calls = { protect: 0, unprotect: 0 };
			const protector: ConnectorVaultKeyProtector = {
				name,
				protect: (key) => {
					calls.protect++;
					return `P:${key.toString("hex")}`;
				},
				unprotect: (blob) => {
					calls.unprotect++;
					if (!blob.startsWith("P:")) throw new Error("bad blob");
					return Buffer.from(blob.slice(2), "hex");
				},
			};
			return { protector, calls };
		}

		it("keeps no secret in plain text and reads it back", () => {
			const { protector, calls } = fakeProtector();
			setConnectorVaultProtectorForTests(protector);
			writeConnectorSecret("telegram", "instance:bot", "123:SECRET-TOKEN");
			const onDisk = readFileSync(resolveConnectorVaultPath(), "utf8");
			expect(onDisk).not.toContain("SECRET-TOKEN");
			expect(onDisk).not.toContain("instance:bot");
			expect(JSON.parse(onDisk)).toMatchObject({
				version: 2,
				protection: "fake",
			});
			expect(existsSync(join(dir, "vault.key"))).toBe(true);
			expect(readConnectorSecret("telegram", "instance:bot")).toBe(
				"123:SECRET-TOKEN",
			);
			// A fresh process unprotects the key once, then reads from memory.
			setConnectorVaultProtectorForTests(protector);
			readConnectorSecret("telegram", "instance:bot");
			readConnectorSecret("telegram", "instance:bot");
			expect(calls).toEqual({ protect: 1, unprotect: 1 });
			expect(describeConnectorVault()).toMatchObject({ protection: "fake" });
		});

		it("encrypts a vault written in plain text on first read", () => {
			writeConnectorSecret("telegram", "instance:bot", "123:OLD-PLAIN");
			expect(readFileSync(resolveConnectorVaultPath(), "utf8")).toContain(
				"OLD-PLAIN",
			);
			setConnectorVaultProtectorForTests(fakeProtector().protector);
			expect(readConnectorSecret("telegram", "instance:bot")).toBe(
				"123:OLD-PLAIN",
			);
			expect(readFileSync(resolveConnectorVaultPath(), "utf8")).not.toContain(
				"OLD-PLAIN",
			);
		});

		it("sets an unreadable vault aside instead of overwriting it", () => {
			setConnectorVaultProtectorForTests(fakeProtector().protector);
			writeConnectorSecret("telegram", "instance:bot", "123:LOST");
			writeFileSync(
				join(dir, "vault.key"),
				'{"protection":"fake","blob":"garbage"}',
			);
			setConnectorVaultProtectorForTests(fakeProtector().protector);
			expect(readConnectorSecret("telegram", "instance:bot")).toBeUndefined();
			expect(describeConnectorVault().problem).toMatch(/bad blob/);
			writeConnectorSecret("telegram", "instance:bot", "123:NEW");
			expect(readConnectorSecret("telegram", "instance:bot")).toBe("123:NEW");
			const kept = readdirSync(dir).filter((name) =>
				name.includes(".unreadable-"),
			);
			expect(kept.some((name) => name.startsWith("vault.json"))).toBe(true);
			expect(kept.some((name) => name.startsWith("vault.key"))).toBe(true);
		});

		it("says why when the protector is another platform's or the key is gone", () => {
			setConnectorVaultProtectorForTests(fakeProtector().protector);
			writeConnectorSecret("telegram", "instance:bot", "123:X");
			setConnectorVaultProtectorForTests(null);
			expect(readConnectorSecret("telegram", "instance:bot")).toBeUndefined();
			expect(describeConnectorVault().problem).toMatch(
				/fake, which is not available/,
			);
			setConnectorVaultProtectorForTests(fakeProtector().protector);
			rmSync(join(dir, "vault.key"));
			expect(describeConnectorVault().problem).toMatch(
				/vault.key\) is missing/,
			);
		});
	});
});
