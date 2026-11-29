import {
	chmodSync,
	mkdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { resolveConnectorDataDir } from "./paths";

/**
 * The connectors' credentials: bot tokens, signing secrets, API keys.
 *
 * Kept apart from the connector store and from every argument list. A token
 * on a command line is readable by every local user (`ps`, WMI), and the
 * store saved the arguments as given: Telegram's `-k <token>` sat there in
 * plain text (pandorum, 2026-11-29). One owner-only file (0600; on Windows
 * the profile's ACL) for now, as `secrets.json` keeps provider keys. This
 * module is the one place an encrypted backend replaces it.
 *
 * Entries are `channel` → `key` → value. A key is a configured field's flag
 * (`config:-k`) or a running instance (`instance:<bot>`).
 */

type Vault = Record<string, Record<string, string>>;

export function resolveConnectorVaultPath(): string {
	return join(resolveConnectorDataDir(), "vault.json");
}

function readVault(path = resolveConnectorVaultPath()): Vault {
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			return {};
		}
		const vault: Vault = {};
		for (const [channel, entries] of Object.entries(parsed)) {
			if (!entries || typeof entries !== "object" || Array.isArray(entries)) {
				continue;
			}
			vault[channel] = {};
			for (const [key, value] of Object.entries(entries)) {
				if (typeof value === "string") {
					vault[channel][key] = value;
				}
			}
		}
		return vault;
	} catch {
		return {};
	}
}

function writeVault(vault: Vault, path = resolveConnectorVaultPath()): void {
	mkdirSync(dirname(path), { recursive: true });
	const temp = `${path}.${process.pid}.tmp`;
	writeFileSync(temp, `${JSON.stringify(vault, null, "\t")}\n`, {
		mode: 0o600,
	});
	try {
		chmodSync(temp, 0o600);
	} catch {
		// Windows: the profile's ACL protects it; there is no mode to set.
	}
	renameSync(temp, path);
}

export function readConnectorSecret(
	channel: string,
	key: string,
): string | undefined {
	const value = readVault()[channel]?.[key];
	return value?.trim() ? value.trim() : undefined;
}

export function writeConnectorSecret(
	channel: string,
	key: string,
	value: string,
): void {
	const vault = readVault();
	vault[channel] = { ...(vault[channel] ?? {}), [key]: value.trim() };
	writeVault(vault);
}

/** One entry, or every entry of `channel` when `key` is omitted. */
export function deleteConnectorSecret(channel: string, key?: string): void {
	const vault = readVault();
	if (!vault[channel]) {
		return;
	}
	if (key === undefined) {
		delete vault[channel];
	} else {
		delete vault[channel][key];
	}
	writeVault(vault);
}

/** Vault keys: a configured field, or a running instance. */
export const connectorSecretKey = {
	field: (flag: string) => `config:${flag}`,
	instance: (instanceId: string) => `instance:${instanceId}`,
} as const;
