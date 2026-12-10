import * as path from "node:path"
import type { AgentAfterToolContext, AgentHooks } from "@cline/shared"

/**
 * The other folders of a multi-root workspace, for the model.
 *
 * A session runs in one folder, the first. Tools reach any path, so the model
 * can work in the others -- but only if it knows they exist, and it was never
 * told (multiroot.test.ts, 2026-12-10): the prompt named the first folder only,
 * and only the first folder's rules were loaded.
 *
 * Both halves are kept small on purpose. The prompt gets one line naming the
 * folders, with their shared parent written once -- usually some 10-30 tokens
 * -- instead of a block per folder. A folder's rules, which can be kilobytes,
 * are not put in the prompt at all: they arrive the first time a tool uses a
 * path inside that folder, after that tool's result. A folder the model never
 * opens costs nothing, and the system prompt stays the same for the whole
 * session, so the cached prefix is not disturbed.
 */

/** Folders listed by name; beyond this, a count. */
const MAX_LISTED_FOLDERS = 20

function pathApi(p: string): path.PlatformPath {
	return /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("\\\\") ? path.win32 : path.posix
}

/** A comparable form: one separator, no trailing one, case-folded on Windows. */
export function normalizeFolderPath(p: string): string {
	const api = pathApi(p)
	let normalized = api.normalize(p).replace(/\\/g, "/")
	if (normalized.length > 1 && normalized.endsWith("/") && !/^[A-Za-z]:\/$/.test(normalized)) {
		normalized = normalized.slice(0, -1)
	}
	return api === path.win32 ? normalized.toLowerCase() : normalized
}

/**
 * The directory every folder sits in, with its trailing separator, when there
 * is one worth naming: not the filesystem root, and not one of the folders
 * itself (nested folders are listed in full).
 */
export function sharedParent(folders: readonly string[]): string | undefined {
	if (folders.length < 2) return undefined
	const api = pathApi(folders[0])
	if (folders.some((folder) => pathApi(folder) !== api)) return undefined
	const parents = folders.map((folder) => api.dirname(api.normalize(folder)))
	const split = (p: string) => p.split(/[\\/]/)
	const fold = (s: string) => (api === path.win32 ? s.toLowerCase() : s)
	let common = split(parents[0])
	for (const parent of parents.slice(1)) {
		const parts = split(parent)
		let i = 0
		while (i < common.length && i < parts.length && fold(common[i]) === fold(parts[i])) i++
		common = common.slice(0, i)
	}
	const joined = common.join(api.sep)
	// "" is the posix root ("/".split gives ["", ""]) and "C:" a bare drive.
	if (!joined || /^[A-Za-z]:$/.test(joined) || joined === api.sep) return undefined
	return joined.endsWith(api.sep) ? joined : joined + api.sep
}

/**
 * The text naming a multi-root workspace's folders, without a heading, or ""
 * for a single folder. `primary` is the session's working directory. It goes
 * to `buildClineSystemPrompt({ workspaceFolders })`, which places it: a
 * section of its own, or on opencoti a span of the environment turn, so a
 * multi-root session keeps the shared system turn.
 */
export function formatWorkspaceFolders(folders: readonly string[], primary: string): string {
	const unique: string[] = []
	for (const folder of folders) {
		if (!folder.trim()) continue
		if (!unique.some((seen) => normalizeFolderPath(seen) === normalizeFolderPath(folder))) unique.push(folder)
	}
	if (unique.length < 2) return ""
	const isPrimary = (folder: string) => normalizeFolderPath(folder) === normalizeFolderPath(primary)
	const listed = unique.slice(0, MAX_LISTED_FOLDERS)
	const more = unique.length - listed.length
	const parent = sharedParent(listed)
	const label = (folder: string, shown: string) => (isPrimary(folder) ? `${shown} (the working directory)` : shown)
	const lines: string[] = []
	if (parent) {
		const names = listed.map((folder) => label(folder, folder.slice(parent.length).replace(/[\\/]+$/, "")))
		lines.push(
			`This workspace has ${unique.length} folders, all in ${parent}: ${names.join(", ")}${more > 0 ? `, and ${more} more` : ""}.`,
		)
	} else {
		lines.push(`This workspace has ${unique.length} folders:`)
		for (const folder of listed) lines.push(`- ${label(folder, folder)}`)
		if (more > 0) lines.push(`- and ${more} more`)
	}
	lines.push(
		"Reach files outside the working directory by absolute path. A folder's own rules are added the first time a tool uses a path inside it.",
	)
	return lines.join("\n")
}

/** Every string anywhere in a tool's input: paths, commands, patterns. */
function stringsIn(value: unknown, out: string[] = [], depth = 0): string[] {
	if (depth > 6) return out
	if (typeof value === "string") out.push(value)
	else if (Array.isArray(value)) for (const item of value) stringsIn(item, out, depth + 1)
	else if (value && typeof value === "object") for (const item of Object.values(value)) stringsIn(item, out, depth + 1)
	return out
}

/** Whether `text` names `folder` or something inside it, as a whole path component. */
export function mentionsFolder(text: string, folder: string): boolean {
	const windows = pathApi(folder) === path.win32
	const haystack = windows ? text.replace(/\\/g, "/").toLowerCase() : text
	const needle = normalizeFolderPath(folder)
	let at = haystack.indexOf(needle)
	while (at !== -1) {
		const next = haystack.charAt(at + needle.length)
		// "/repo/app" must not match "/repo/app-old".
		if (next === "" || next === "/" || !/[\w.-]/.test(next)) return true
		at = haystack.indexOf(needle, at + 1)
	}
	return false
}

export interface FolderRulesHookOptions {
	/** Every workspace folder; the primary is skipped, its rules are in the prompt. */
	folders: readonly string[]
	primary: string
	/** The folder's own rules as prompt text, "" when it has none. */
	loadRules: (folder: string) => Promise<string>
	log?: (message: string) => void
}

/**
 * Adds a folder's rules after the first tool call that uses a path inside it.
 * Once per folder per session; a failed or empty load is not retried.
 */
export function createFolderRulesHooks(options: FolderRulesHookOptions): AgentHooks | undefined {
	const primary = normalizeFolderPath(options.primary)
	const others = options.folders.filter((folder) => folder.trim() && normalizeFolderPath(folder) !== primary)
	if (others.length === 0) return undefined
	const announced = new Set<string>()
	return {
		async afterTool(ctx: AgentAfterToolContext) {
			const pending = others.filter((folder) => !announced.has(normalizeFolderPath(folder)))
			if (pending.length === 0) return undefined
			const strings = stringsIn(ctx.input)
			const touched = pending.filter((folder) => strings.some((text) => mentionsFolder(text, folder)))
			if (touched.length === 0) return undefined
			const blocks: string[] = []
			for (const folder of touched) {
				announced.add(normalizeFolderPath(folder))
				try {
					const rules = (await options.loadRules(folder)).trim()
					options.log?.(`[workspace-folders] rules for ${folder}: ${rules.length} chars`)
					if (rules) {
						blocks.push(
							`# Rules for the workspace folder ${folder}\n\nThese come from that folder and apply to work inside it.\n\n${rules}`,
						)
					}
				} catch (error) {
					options.log?.(
						`[workspace-folders] could not load rules for ${folder}: ${error instanceof Error ? error.message : String(error)}`,
					)
				}
			}
			return blocks.length > 0 ? { appendContext: blocks.join("\n\n") } : undefined
		},
	}
}
