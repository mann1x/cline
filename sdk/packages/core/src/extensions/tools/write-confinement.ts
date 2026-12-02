/**
 * The file tools' half of command confinement: when a session's commands may
 * write only to its workspace, its extra folders and temp (the native
 * launcher's direct mode), the editor, `apply_patch` and an in-place `sed`
 * are held to the same folders. Otherwise a model refused by the shell would
 * write the same file through the editor.
 *
 * Paths are resolved against the session's folder and through links: a link
 * inside the workspace that points outside is outside. A path that does not
 * exist yet is judged by its nearest existing parent.
 */

import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ApplyPatchInput, EditFileInput } from "./schemas";
import type { ToolExecutors } from "./types";

/** Each part of a patch that names a file. */
const PATCH_PATHS =
	/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm;

function resolveThroughLinks(target: string): string {
	let current = path.resolve(target);
	const rest: string[] = [];
	for (;;) {
		try {
			const real = realpathSync.native(current);
			return rest.length ? path.join(real, ...rest.reverse()) : real;
		} catch {
			const parent = path.dirname(current);
			if (parent === current) return path.resolve(target);
			rest.push(path.basename(current));
			current = parent;
		}
	}
}

function samePath(a: string, b: string): boolean {
	return process.platform === "win32"
		? a.toLowerCase() === b.toLowerCase()
		: a === b;
}

function inside(child: string, root: string): boolean {
	const relative = path.relative(root, child);
	if (relative === "") return true;
	if (process.platform === "win32" && samePath(child, root)) return true;
	return !relative.startsWith("..") && !path.isAbsolute(relative);
}

export interface WriteConfinement {
	/** The folders writes may go to, besides the system temp folder. */
	roots: readonly string[];
	/** Undefined when `target` may be written; else why not, for the model. */
	refuse(target: string, cwd: string): string | undefined;
}

export function createWriteConfinement(
	roots: readonly string[],
): WriteConfinement {
	const allowed = [...roots, tmpdir()].map((root) => resolveThroughLinks(root));
	const named = roots.join(", ");
	return {
		roots,
		refuse(target, cwd) {
			const resolved = resolveThroughLinks(path.resolve(cwd, target));
			if (allowed.some((root) => inside(resolved, root))) return undefined;
			return `${target} is outside the folders this session may write (${named}, and the temp folder). Its commands and file tools are confined to them; write inside one of them.`;
		},
	};
}

/** The paths a patch adds, changes, deletes or moves to. */
export function patchPaths(patch: string): string[] {
	return [...patch.matchAll(PATCH_PATHS)].map((match) => match[1].trim());
}

/**
 * The executors with every write held to the confinement. Reads, searches and
 * the shell (confined by the launcher) are left as they are.
 */
export function confineFileWrites(
	executors: ToolExecutors,
	confinement: WriteConfinement,
): ToolExecutors {
	const out: ToolExecutors = { ...executors };
	const { editor, applyPatch, sed } = executors;
	if (editor) {
		out.editor = async (input: EditFileInput, cwd, context) => {
			const refused = confinement.refuse(input.path, cwd);
			if (refused) throw new Error(refused);
			return editor(input, cwd, context);
		};
	}
	if (applyPatch) {
		out.applyPatch = async (input: ApplyPatchInput, cwd, context) => {
			for (const target of patchPaths(input.input)) {
				const refused = confinement.refuse(target, cwd);
				if (refused) throw new Error(refused);
			}
			return applyPatch(input, cwd, context);
		};
	}
	if (sed) {
		out.sed = async (input, cwd, context) => {
			if (input.in_place) {
				for (const target of input.files ?? []) {
					const refused = confinement.refuse(target, cwd);
					if (refused) throw new Error(refused);
				}
			}
			return sed(input, cwd, context);
		};
	}
	return out;
}
