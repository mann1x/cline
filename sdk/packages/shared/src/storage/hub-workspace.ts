import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { resolveClineDataDir, resolveHomeDir } from "./paths";

/**
 * The folder hub sessions work in: every session a bot starts, unless the
 * chat moved to another one (`/new <folder>`, `/cwd`). One setting for all
 * bots and all hub sessions; a session in VS Code keeps its window's folder.
 *
 * `~/Cerebriline` unless changed (the Messaging tab's Hub card), created when
 * first needed. Before it a bot took whatever folder the process starting it
 * was in: VS Code's install folder from the tab, a test folder from the CLI
 * (pandorum, 2026-12-01).
 */
export const HUB_WORKSPACE_DIRECTORY_NAME = "Cerebriline";

export function resolveHubSettingsPath(): string {
	return join(resolveClineDataDir(), "hub", "settings.json");
}

export function defaultHubWorkspace(): string {
	return join(resolveHomeDir(), HUB_WORKSPACE_DIRECTORY_NAME);
}

function readSettings(): Record<string, unknown> {
	try {
		const parsed = JSON.parse(readFileSync(resolveHubSettingsPath(), "utf8"));
		return parsed && typeof parsed === "object" ? parsed : {};
	} catch {
		return {};
	}
}

/** The folder chosen in the settings, if any. */
export function readHubWorkspaceSetting(): string | undefined {
	const folder = readSettings().workspace;
	return typeof folder === "string" && folder.trim()
		? folder.trim()
		: undefined;
}

/** The hub sessions' folder: the chosen one, else `~/Cerebriline`. */
export function resolveHubWorkspace(): string {
	return readHubWorkspaceSetting() ?? defaultHubWorkspace();
}

/** {@link resolveHubWorkspace}, created when missing. */
export function ensureHubWorkspace(): string {
	const folder = resolveHubWorkspace();
	mkdirSync(folder, { recursive: true });
	return folder;
}

/**
 * Chooses the folder; empty goes back to `~/Cerebriline`. A folder that does
 * not exist is refused rather than created: a typo should not make one.
 */
export function writeHubWorkspace(folder: string): string {
	const trimmed = folder.trim();
	if (trimmed && !existsSync(trimmed)) {
		throw new Error(`Folder not found: ${trimmed}`);
	}
	const path = resolveHubSettingsPath();
	mkdirSync(dirname(path), { recursive: true });
	const { workspace: _previous, ...rest } = readSettings();
	writeFileSync(
		path,
		`${JSON.stringify(trimmed ? { ...rest, workspace: trimmed } : rest, null, 2)}\n`,
	);
	return ensureHubWorkspace();
}

/**
 * How hub sessions are confined: the system stays readable, and commands and
 * file tools write only the session's folder, the extra folders and temp.
 * On unless switched off; a session in VS Code follows the plugin's own
 * setting instead.
 */
export interface HubSandboxSettings {
	enabled: boolean;
	/** More folders hub sessions may write, besides their own. */
	extraFolders: string[];
}

export function readHubSandbox(): HubSandboxSettings {
	const settings = readSettings();
	const extra = Array.isArray(settings.extraFolders)
		? settings.extraFolders
				.filter((value): value is string => typeof value === "string")
				.map((value) => value.trim())
				.filter(Boolean)
		: [];
	return { enabled: settings.sandbox !== false, extraFolders: extra };
}

/**
 * Changes the sandbox settings. Returns the folders taken off the list, which
 * on Windows the caller gives their Low label back. A folder that does not
 * exist is refused, like the hub folder.
 */
export function writeHubSandbox(change: Partial<HubSandboxSettings>): {
	settings: HubSandboxSettings;
	removed: string[];
} {
	const before = readHubSandbox();
	const extraFolders = change.extraFolders
		? [...new Set(change.extraFolders.map((f) => f.trim()).filter(Boolean))]
		: before.extraFolders;
	for (const folder of extraFolders) {
		if (!before.extraFolders.includes(folder) && !existsSync(folder)) {
			throw new Error(`Folder not found: ${folder}`);
		}
	}
	const enabled = change.enabled ?? before.enabled;
	const path = resolveHubSettingsPath();
	mkdirSync(dirname(path), { recursive: true });
	const { sandbox: _s, extraFolders: _e, ...rest } = readSettings();
	writeFileSync(
		path,
		`${JSON.stringify(
			{
				...rest,
				...(enabled ? {} : { sandbox: false }),
				...(extraFolders.length ? { extraFolders } : {}),
			},
			null,
			2,
		)}\n`,
	);
	return {
		settings: { enabled, extraFolders },
		removed: before.extraFolders.filter((f) => !extraFolders.includes(f)),
	};
}
