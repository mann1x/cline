import { spawnSync } from "node:child_process";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import {
	chmodSync,
	existsSync,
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
 * plain text (pandorum, 2026-11-29).
 *
 * Entries are `channel` → `key` → value. A key is a configured field's flag
 * (`config:-k`) or a running instance (`instance:<bot>`).
 *
 * On Windows the vault is encrypted (AES-256-GCM) with a random key that
 * machine-scope DPAPI protects (`vault.key`). Machine scope, not the user's:
 * the hub service starts at boot with nobody logged on, when the user's DPAPI
 * keys are most likely not loaded (PLAN-messaging-gateway, service logon).
 * Any process on the machine can unprotect a machine-scope blob, so the file
 * ACL (the profile's: the user, SYSTEM, Administrators) still decides who
 * reads it. What the encryption adds: a copy of the disk, a backup or a
 * synced folder carries nothing usable off this machine.
 *
 * Elsewhere it stays an owner-only file (0600): a headless service on Linux
 * or macOS has no unlocked keyring at boot either.
 */

type Vault = Record<string, Record<string, string>>;

/** Protects the vault key; one per platform that has a way to. */
export interface ConnectorVaultKeyProtector {
	readonly name: string;
	protect(key: Buffer): string;
	unprotect(blob: string): Buffer;
}

interface EncryptedVaultFile {
	version: 2;
	protection: string;
	iv: string;
	tag: string;
	data: string;
}

interface VaultKeyFile {
	protection: string;
	blob: string;
}

export function resolveConnectorVaultPath(): string {
	return join(resolveConnectorDataDir(), "vault.json");
}

function resolveKeyPath(vaultPath: string): string {
	return join(dirname(vaultPath), "vault.key");
}

// ---------------------------------------------------------------------------
// DPAPI (Windows, machine scope)
// ---------------------------------------------------------------------------

/** Ties the blobs to this use: another program's Unprotect needs it too. */
const DPAPI_ENTROPY = "cerebriline-connector-vault-v1";

function powershellPath(): string {
	// By absolute path, so a `powershell.exe` earlier on PATH is not run.
	const root = process.env.SystemRoot?.trim() || "C:\\Windows";
	return `${root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
}

/** One ProtectedData call; the bytes go on stdin, never in arguments. */
function runDpapi(operation: "Protect" | "Unprotect", input: string): string {
	const script = [
		"$ErrorActionPreference = 'Stop'",
		"$ProgressPreference = 'SilentlyContinue'",
		"Add-Type -AssemblyName System.Security",
		"$in = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())",
		`$entropy = [Text.Encoding]::UTF8.GetBytes('${DPAPI_ENTROPY}')`,
		`$out = [Security.Cryptography.ProtectedData]::${operation}($in, $entropy, [Security.Cryptography.DataProtectionScope]::LocalMachine)`,
		"[Console]::Out.Write([Convert]::ToBase64String($out))",
	].join("; ");
	const result = spawnSync(
		powershellPath(),
		[
			"-NoProfile",
			"-NonInteractive",
			"-ExecutionPolicy",
			"Bypass",
			"-EncodedCommand",
			Buffer.from(script, "utf16le").toString("base64"),
		],
		{ input, encoding: "utf8", windowsHide: true, timeout: 30_000 },
	);
	if (result.error) {
		throw new Error(`DPAPI ${operation} failed: ${result.error.message}`);
	}
	const output = result.stdout?.trim() ?? "";
	if (result.status !== 0 || !output) {
		const detail = result.stderr?.trim().split(/\r?\n/)[0] ?? "";
		throw new Error(
			`DPAPI ${operation} failed (exit ${result.status ?? "?"})${detail ? `: ${detail}` : ""}`,
		);
	}
	return output;
}

export const dpapiMachineProtector: ConnectorVaultKeyProtector = {
	name: "dpapi-machine",
	protect: (key) => runDpapi("Protect", key.toString("base64")),
	unprotect: (blob) => Buffer.from(runDpapi("Unprotect", blob), "base64"),
};

let protectorOverride: ConnectorVaultKeyProtector | null | undefined;

/** Tests: a protector to use, `null` for the plain file, undefined to reset. */
export function setConnectorVaultProtectorForTests(
	protector: ConnectorVaultKeyProtector | null | undefined,
): void {
	protectorOverride = protector;
	keyCache.clear();
}

function activeProtector(): ConnectorVaultKeyProtector | undefined {
	if (protectorOverride !== undefined) {
		return protectorOverride ?? undefined;
	}
	return process.platform === "win32" ? dpapiMachineProtector : undefined;
}

// ---------------------------------------------------------------------------
// The key
// ---------------------------------------------------------------------------

/** One unprotect per process and key file: DPAPI costs a PowerShell start. */
const keyCache = new Map<string, Buffer>();

function writePrivateFile(path: string, content: string): void {
	mkdirSync(dirname(path), { recursive: true });
	const temp = `${path}.${process.pid}.tmp`;
	writeFileSync(temp, content, { mode: 0o600 });
	try {
		chmodSync(temp, 0o600);
	} catch {
		// Windows: the profile's ACL protects it; there is no mode to set.
	}
	renameSync(temp, path);
}

function readKeyFile(path: string): VaultKeyFile | undefined {
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as VaultKeyFile;
		return typeof parsed?.blob === "string" &&
			typeof parsed?.protection === "string"
			? parsed
			: undefined;
	} catch {
		return undefined;
	}
}

function loadKey(
	vaultPath: string,
	protector: ConnectorVaultKeyProtector,
): Buffer | undefined {
	const keyPath = resolveKeyPath(vaultPath);
	const cached = keyCache.get(keyPath);
	if (cached) {
		return cached;
	}
	const file = readKeyFile(keyPath);
	if (!file || file.protection !== protector.name) {
		return undefined;
	}
	const key = protector.unprotect(file.blob);
	if (key.length !== 32) {
		throw new Error("The connector vault key is not 32 bytes.");
	}
	keyCache.set(keyPath, key);
	return key;
}

function createKey(
	vaultPath: string,
	protector: ConnectorVaultKeyProtector,
): Buffer {
	const keyPath = resolveKeyPath(vaultPath);
	const key = randomBytes(32);
	const file: VaultKeyFile = {
		protection: protector.name,
		blob: protector.protect(key),
	};
	writePrivateFile(keyPath, `${JSON.stringify(file, null, "\t")}\n`);
	keyCache.set(keyPath, key);
	return key;
}

// ---------------------------------------------------------------------------
// The vault file
// ---------------------------------------------------------------------------

function normalize(parsed: unknown): Vault {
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
}

function isEncrypted(parsed: unknown): parsed is EncryptedVaultFile {
	const file = parsed as Partial<EncryptedVaultFile> | undefined;
	return (
		file?.version === 2 &&
		typeof file.protection === "string" &&
		typeof file.iv === "string" &&
		typeof file.tag === "string" &&
		typeof file.data === "string"
	);
}

function decrypt(file: EncryptedVaultFile, key: Buffer): Vault {
	const decipher = createDecipheriv(
		"aes-256-gcm",
		key,
		Buffer.from(file.iv, "base64"),
	);
	decipher.setAuthTag(Buffer.from(file.tag, "base64"));
	const plain = Buffer.concat([
		decipher.update(Buffer.from(file.data, "base64")),
		decipher.final(),
	]).toString("utf8");
	return normalize(JSON.parse(plain));
}

function encrypt(
	vault: Vault,
	key: Buffer,
	protection: string,
): EncryptedVaultFile {
	const iv = randomBytes(12);
	const cipher = createCipheriv("aes-256-gcm", key, iv);
	const data = Buffer.concat([
		cipher.update(JSON.stringify(vault), "utf8"),
		cipher.final(),
	]);
	return {
		version: 2,
		protection,
		iv: iv.toString("base64"),
		tag: cipher.getAuthTag().toString("base64"),
		data: data.toString("base64"),
	};
}

interface ReadResult {
	vault: Vault;
	/** Why this process cannot open the file; it is kept, never overwritten. */
	unreadable?: string;
	/** A plain vault, which an available protector encrypts. */
	plain?: boolean;
}

function readVaultFile(path: string): ReadResult {
	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch {
		return { vault: {} };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return { vault: {}, unreadable: "the file is not JSON" };
	}
	if (!isEncrypted(parsed)) {
		return { vault: normalize(parsed), plain: true };
	}
	const protector = activeProtector();
	if (!protector || protector.name !== parsed.protection) {
		return {
			vault: {},
			unreadable: `it is protected by ${parsed.protection}, which is not available here`,
		};
	}
	try {
		const key = loadKey(path, protector);
		if (!key) {
			return { vault: {}, unreadable: "its key file (vault.key) is missing" };
		}
		return { vault: decrypt(parsed, key) };
	} catch (error) {
		return {
			vault: {},
			unreadable: error instanceof Error ? error.message : String(error),
		};
	}
}

function writeVaultFile(vault: Vault, path: string): void {
	const protector = activeProtector();
	if (!protector) {
		writePrivateFile(path, `${JSON.stringify(vault, null, "\t")}\n`);
		return;
	}
	const key = loadKey(path, protector) ?? createKey(path, protector);
	writePrivateFile(
		path,
		`${JSON.stringify(encrypt(vault, key, protector.name), null, "\t")}\n`,
	);
}

/** Moves an unreadable vault (and its key) aside before a write replaces it. */
function setAside(path: string): void {
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	if (existsSync(path)) {
		renameSync(path, `${path}.unreadable-${stamp}`);
	}
	const keyPath = resolveKeyPath(path);
	if (existsSync(keyPath)) {
		renameSync(keyPath, `${keyPath}.unreadable-${stamp}`);
	}
	keyCache.delete(keyPath);
}

function readVault(path = resolveConnectorVaultPath()): Vault {
	const result = readVaultFile(path);
	if (result.plain && activeProtector() && Object.keys(result.vault).length) {
		// Written before encryption, or by a build without it.
		try {
			writeVaultFile(result.vault, path);
		} catch {
			// Still readable as it is; the next write tries again.
		}
	}
	return result.vault;
}

function updateVault(change: (vault: Vault) => boolean): void {
	const path = resolveConnectorVaultPath();
	const result = readVaultFile(path);
	if (!change(result.vault)) {
		return;
	}
	if (result.unreadable) {
		setAside(path);
	}
	writeVaultFile(result.vault, path);
}

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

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
	updateVault((vault) => {
		vault[channel] = { ...(vault[channel] ?? {}), [key]: value.trim() };
		return true;
	});
}

/** One entry, or every entry of `channel` when `key` is omitted. */
export function deleteConnectorSecret(channel: string, key?: string): void {
	updateVault((vault) => {
		if (!vault[channel]) {
			return false;
		}
		if (key === undefined) {
			delete vault[channel];
		} else {
			delete vault[channel][key];
		}
		return true;
	});
}

/** How the vault is kept, for `/status` and the logs. */
export function describeConnectorVault(): {
	path: string;
	protection: string;
	problem?: string;
} {
	const path = resolveConnectorVaultPath();
	const result = readVaultFile(path);
	return {
		path,
		protection: activeProtector()?.name ?? "file",
		...(result.unreadable ? { problem: result.unreadable } : {}),
	};
}

/** Vault keys: a configured field, or a running instance. */
export const connectorSecretKey = {
	field: (flag: string) => `config:${flag}`,
	instance: (instanceId: string) => `instance:${instanceId}`,
} as const;
