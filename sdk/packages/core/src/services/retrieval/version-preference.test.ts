import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	majorVersions,
	mergeVersionTargets,
	preferByTier,
	questionVersionTargets,
	versionFit,
	versionNote,
	versionTiers,
	workspaceVersionTargets,
} from "./version-preference";

describe("majorVersions", () => {
	it("reads the major versions a book's version names", () => {
		expect(majorVersions("4.x")).toEqual([4]);
		expect(majorVersions("3.0")).toEqual([3]);
		expect(majorVersions("3.x, 4.x")).toEqual([3, 4]);
		expect(majorVersions("4.7.2")).toEqual([4]);
		expect(majorVersions("stable")).toEqual([]);
	});
});

describe("workspaceVersionTargets", () => {
	let root: string;
	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "versions-"));
	});
	afterEach(async () => {
		await rm(root, { recursive: true, force: true });
	});

	it("reads Godot's version from project.godot's features", async () => {
		// TheWarden's own file, 2026-12-01.
		await writeFile(
			join(root, "project.godot"),
			'config_version=5\n\n[application]\n\nconfig/name="TheWarden"\nconfig/features=PackedStringArray("4.7", "Forward Plus")\n',
		);
		expect(workspaceVersionTargets(root)).toEqual([
			{ software: "Godot", version: "4.7", from: "project.godot" },
		]);
	});

	it("falls back to config_version, and finds nothing where there is no marker", async () => {
		await writeFile(join(root, "project.godot"), "config_version=4\n");
		expect(workspaceVersionTargets(root)[0]).toMatchObject({
			software: "Godot",
			version: "3",
		});
		expect(workspaceVersionTargets(join(root, "missing"))).toEqual([]);
		expect(workspaceVersionTargets(undefined)).toEqual([]);
	});
});

describe("version fit and preference", () => {
	const project = [
		{ software: "Godot", version: "4.7", from: "project.godot" },
	];

	it("tells a book for the project's major version from one for another, and one that does not say", () => {
		expect(versionFit({ Godot: "4.x" }, project)).toBe("fits");
		expect(versionFit({ godot: "3.x, 4.x" }, project)).toBe("fits");
		expect(versionFit({ Godot: "3.0" }, project)).toBe("other");
		expect(versionFit({ Python: "3.12" }, project)).toBe("unknown");
		expect(versionFit(undefined, project)).toBe("unknown");
		expect(versionFit({ Godot: "3.0" }, [])).toBe("unknown");
	});

	it("says why a passage from another version is marked", () => {
		expect(versionNote({ Godot: "3.0" }, project)).toBe(
			"written for Godot 3.0; this project uses Godot 4.7, so names and calls may differ",
		);
		expect(versionNote({ Godot: "4.x" }, project)).toBeUndefined();
	});

	it("lets the question's version stand over the workspace's", () => {
		const asked = questionVersionTargets("How does yield work in Godot 3?", [
			"Godot",
		]);
		expect(asked).toEqual([
			{ software: "Godot", version: "3", from: "the question" },
		]);
		expect(mergeVersionTargets(asked, project)).toEqual(asked);
		expect(mergeVersionTargets([], project)).toEqual(project);
	});

	it("puts other versions after everything else, each keeping its order", () => {
		const tiers = versionTiers(
			[
				{ collectionId: 1, metadata: { versions: { Godot: "3.0" } } },
				{ collectionId: 2, metadata: { versions: { Godot: "4.x" } } },
				{ collectionId: 3, metadata: {} },
			],
			project,
		);
		expect(tiers).toBeDefined();
		const ranked = preferByTier(
			[
				{ id: "a", collection: 1 },
				{ id: "b", collection: 3 },
				{ id: "c", collection: 1 },
				{ id: "d", collection: 2 },
			],
			(entry) => tiers?.(entry.collection) ?? 0,
		);
		expect(ranked.map((entry) => entry.id)).toEqual(["b", "d", "a", "c"]);
		expect(
			versionTiers(
				[{ collectionId: 2, metadata: { versions: { Godot: "4.x" } } }],
				project,
			),
		).toBeUndefined();
	});
});
