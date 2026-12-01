import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	ensureHubWorkspace,
	readHubWorkspaceSetting,
	resolveHubWorkspace,
	writeHubWorkspace,
} from "./hub-workspace";
import { resolveHomeDir, setHomeDir } from "./paths";

describe("hub sessions' folder", () => {
	const previousDataDir = process.env.CLINE_DATA_DIR;
	const previousHome = resolveHomeDir();
	let root: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "hub-workspace-"));
		process.env.CLINE_DATA_DIR = join(root, "data");
		setHomeDir(join(root, "home"));
	});

	afterEach(() => {
		process.env.CLINE_DATA_DIR = previousDataDir;
		setHomeDir(previousHome);
		rmSync(root, { recursive: true, force: true });
	});

	it("is ~/Cerebriline until chosen, created only when needed", () => {
		const folder = join(root, "home", "Cerebriline");
		expect(resolveHubWorkspace()).toBe(folder);
		expect(existsSync(folder)).toBe(false);
		expect(ensureHubWorkspace()).toBe(folder);
		expect(existsSync(folder)).toBe(true);
	});

	it("takes a chosen folder, refuses a missing one, and goes back on empty", () => {
		const chosen = join(root, "projects");
		mkdirSync(chosen);
		expect(writeHubWorkspace(chosen)).toBe(chosen);
		expect(readHubWorkspaceSetting()).toBe(chosen);
		expect(() => writeHubWorkspace(join(root, "typo"))).toThrow(
			/Folder not found/,
		);
		expect(resolveHubWorkspace()).toBe(chosen);
		expect(writeHubWorkspace("")).toBe(join(root, "home", "Cerebriline"));
		expect(readHubWorkspaceSetting()).toBeUndefined();
	});
});
