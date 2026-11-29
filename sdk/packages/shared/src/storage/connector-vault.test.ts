import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	connectorSecretKey,
	deleteConnectorSecret,
	readConnectorSecret,
	resolveConnectorVaultPath,
	writeConnectorSecret,
} from "./connector-vault";

describe("connector vault", () => {
	const previous = process.env.CLINE_CONNECTOR_DATA_DIR;
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "connector-vault-"));
		process.env.CLINE_CONNECTOR_DATA_DIR = dir;
	});
	afterEach(() => {
		if (previous === undefined) delete process.env.CLINE_CONNECTOR_DATA_DIR;
		else process.env.CLINE_CONNECTOR_DATA_DIR = previous;
		rmSync(dir, { recursive: true, force: true });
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
});
