/**
 * Which version of a piece of software the user's work is on, and how a
 * book's own versions fit it.
 *
 * A Library shelf mixes editions: on pandorum's Godot shelf (2026-12-05) a
 * Godot 3.0 book from 2018 outranked the Godot 4 books and the official docs
 * for a Godot 4.7 project, and two books that say "Godot 4" in their titles
 * or years were written against Godot 3's API. Books say what they are
 * written for in `metadata.versions` (the librarian sets it from the code a
 * book uses); the project says what it uses in its own files. A passage from
 * another major version is ranked after every passage that fits, and marked
 * when it is passed on. It is never dropped: a Godot 3 chapter on scene
 * design still says something when nothing else does.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** A piece of software and the version the work is on. */
export interface VersionTarget {
	/** As books name it, compared without case: "Godot". */
	software: string;
	/** As found: "4.7". */
	version: string;
	/** Where it was found: "project.godot", or "the question". */
	from: string;
}

/** How a book fits the targets. */
export type VersionFit = "fits" | "other" | "unknown";

/** The major versions a version string names: "4.x" → [4], "3.x, 4.x" → [3, 4]. */
export function majorVersions(version: string): number[] {
	const majors = new Set<number>();
	for (const match of version.matchAll(/(?<![\d.])(\d+)(?:\.(?:\d+|x))*/gi)) {
		majors.add(Number(match[1]));
	}
	return [...majors];
}

interface Marker {
	file: string;
	read: (text: string) => VersionTarget[];
}

/**
 * Files that say what a project is built on. One entry per kind of project;
 * more can be added as shelves grow.
 */
const MARKERS: Marker[] = [
	{
		file: "project.godot",
		read: (text) => {
			// config/features=PackedStringArray("4.7", "Forward Plus")
			const features = text.match(
				/config\/features\s*=\s*PackedStringArray\(([^)]*)\)/,
			);
			const version = features?.[1].match(/"(\d+(?:\.\d+)*)"/)?.[1];
			if (version)
				return [{ software: "Godot", version, from: "project.godot" }];
			// Godot 4 writes config_version=5, Godot 3 wrote 4.
			const config = Number(text.match(/^config_version\s*=\s*(\d+)/m)?.[1]);
			if (config >= 5)
				return [{ software: "Godot", version: "4", from: "project.godot" }];
			if (config === 4)
				return [{ software: "Godot", version: "3", from: "project.godot" }];
			return [];
		},
	},
	{
		file: ".python-version",
		read: (text) => {
			const version = text.trim().match(/^(\d+(?:\.\d+)*)/)?.[1];
			return version
				? [{ software: "Python", version, from: ".python-version" }]
				: [];
		},
	},
	{
		file: "go.mod",
		read: (text) => {
			const version = text.match(/^go\s+(\d+(?:\.\d+)*)/m)?.[1];
			return version ? [{ software: "Go", version, from: "go.mod" }] : [];
		},
	},
];

/** What the workspace's own files say it is built on. Read errors find nothing. */
export function workspaceVersionTargets(
	cwd: string | undefined,
): VersionTarget[] {
	if (!cwd) return [];
	const targets: VersionTarget[] = [];
	for (const marker of MARKERS) {
		const path = join(cwd, marker.file);
		try {
			if (!existsSync(path)) continue;
			targets.push(...marker.read(readFileSync(path, "utf8").slice(0, 64_000)));
		} catch {
			// Unreadable: as if it were not there.
		}
	}
	return targets;
}

/**
 * Versions a question names for software the books know: "in Godot 4" says
 * Godot 4 whatever the workspace says.
 */
export function questionVersionTargets(
	question: string,
	knownSoftware: Iterable<string>,
): VersionTarget[] {
	const targets: VersionTarget[] = [];
	for (const software of knownSoftware) {
		const escaped = software.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		const match = question.match(
			new RegExp(`\\b${escaped}\\s*v?(\\d+(?:\\.\\d+)*)`, "i"),
		);
		if (match)
			targets.push({ software, version: match[1], from: "the question" });
	}
	return targets;
}

/** The question's versions first, then the workspace's for software the question does not name. */
export function mergeVersionTargets(
	question: VersionTarget[],
	workspace: VersionTarget[],
): VersionTarget[] {
	const named = new Set(
		question.map((target) => target.software.toLowerCase()),
	);
	return [
		...question,
		...workspace.filter((target) => !named.has(target.software.toLowerCase())),
	];
}

/** How a book's versions fit the targets. A book that names none of the targets' software is unknown. */
export function versionFit(
	versions: Record<string, string> | undefined,
	targets: readonly VersionTarget[],
): VersionFit {
	if (!versions || targets.length === 0) return "unknown";
	let compared = false;
	for (const target of targets) {
		const entry = Object.entries(versions).find(
			([name]) => name.toLowerCase() === target.software.toLowerCase(),
		);
		if (!entry) continue;
		const wanted = majorVersions(target.version)[0];
		const held = majorVersions(entry[1]);
		if (wanted === undefined || held.length === 0) continue;
		compared = true;
		if (held.includes(wanted)) return "fits";
	}
	return compared ? "other" : "unknown";
}

/** The line a passage from another version is passed on with. */
export function versionNote(
	versions: Record<string, string> | undefined,
	targets: readonly VersionTarget[],
): string | undefined {
	if (versionFit(versions, targets) !== "other" || !versions) return undefined;
	for (const target of targets) {
		const entry = Object.entries(versions).find(
			([name]) => name.toLowerCase() === target.software.toLowerCase(),
		);
		if (entry) {
			return `written for ${entry[0]} ${entry[1]}; ${target.from === "the question" ? "the question is about" : "this project uses"} ${target.software} ${target.version}, so names and calls may differ`;
		}
	}
	return undefined;
}

/**
 * The ranking tier of each collection for `retrieve`'s `prefer`: 0 fits or
 * unknown, 1 another version. Undefined when nothing is to be preferred.
 */
export function versionTiers(
	books: Iterable<{
		collectionId: number;
		metadata: { versions?: Record<string, string> };
	}>,
	targets: readonly VersionTarget[],
): ((collectionId: number) => number) | undefined {
	if (targets.length === 0) return undefined;
	const other = new Set<number>();
	for (const book of books) {
		if (versionFit(book.metadata.versions, targets) === "other")
			other.add(book.collectionId);
	}
	if (other.size === 0) return undefined;
	return (collectionId) => (other.has(collectionId) ? 1 : 0);
}

/** Stable: what fits keeps its order, other versions keep theirs, after it. */
export function preferByTier<T>(items: T[], tierOf: (item: T) => number): T[] {
	return items
		.map((item, index) => ({ item, index, tier: tierOf(item) }))
		.sort((a, b) => a.tier - b.tier || a.index - b.index)
		.map((entry) => entry.item);
}
