import type { AgentAfterToolContext } from "@cline/shared"
import { describe, expect, it, vi } from "vitest"
import {
	createFolderRulesHooks,
	formatWorkspaceFolders,
	mentionsFolder,
	normalizeFolderPath,
	sharedParent,
} from "./workspace-folders"

const toolCall = (input: unknown) => ({ input }) as unknown as AgentAfterToolContext

describe("formatWorkspaceFolders", () => {
	it("says nothing for a single folder", () => {
		expect(formatWorkspaceFolders(["/repo/app"], "/repo/app")).toBe("")
		expect(formatWorkspaceFolders([], "/repo/app")).toBe("")
		expect(formatWorkspaceFolders(["/repo/app", "/repo/app/"], "/repo/app")).toBe("")
	})

	it("writes a shared parent once and the folders by name", () => {
		const text = formatWorkspaceFolders(
			["/home/me/src/app", "/home/me/src/workspace_2", "/home/me/src/lib"],
			"/home/me/src/app",
		)
		expect(text).toContain(
			"This workspace has 3 folders, all in /home/me/src/: app (the working directory), workspace_2, lib.",
		)
		expect(text).toContain("by absolute path")
		// The point of the shape: a few dozen tokens, not a block per folder.
		expect(text.length).toBeLessThan(330)
	})

	it("does the same for Windows paths, whatever their case", () => {
		const text = formatWorkspaceFolders(
			["C:\\Users\\me\\source\\repos\\app", "c:\\users\\me\\source\\repos\\tools"],
			"C:\\Users\\me\\source\\repos\\app",
		)
		expect(text).toContain("all in C:\\Users\\me\\source\\repos\\: app (the working directory), tools.")
	})

	it("lists full paths when the folders share nothing but the root, or nest", () => {
		const apart = formatWorkspaceFolders(["/srv/app", "/opt/tools"], "/opt/tools")
		expect(apart).toContain("- /srv/app\n- /opt/tools (the working directory)")
		const nested = formatWorkspaceFolders(["/repo", "/repo/packages/a"], "/repo")
		expect(nested).toContain("- /repo (the working directory)\n- /repo/packages/a")
		const drives = formatWorkspaceFolders(["C:\\app", "D:\\data"], "C:\\app")
		expect(drives).toContain("- C:\\app (the working directory)\n- D:\\data")
	})

	it("counts the folders past the listed ones instead of listing them", () => {
		const folders = Array.from({ length: 25 }, (_, i) => `/ws/f${i}`)
		const text = formatWorkspaceFolders(folders, "/ws/f0")
		expect(text).toContain("25 folders")
		expect(text).toContain("f19, and 5 more.")
		expect(text).not.toContain("f20")
	})
})

describe("path helpers", () => {
	it("normalizes separators, trailing slashes and Windows case", () => {
		expect(normalizeFolderPath("/repo/app/")).toBe("/repo/app")
		expect(normalizeFolderPath("C:\\Repo\\App\\")).toBe("c:/repo/app")
		expect(normalizeFolderPath("/")).toBe("/")
	})

	it("finds a parent worth naming, and none at the root", () => {
		expect(sharedParent(["/a/b/c", "/a/b/d"])).toBe("/a/b/")
		expect(sharedParent(["/a", "/b"])).toBeUndefined()
		// Nested is fine when they still share a real parent: "x, x/y".
		expect(sharedParent(["/a/x", "/a/x/y"])).toBe("/a/")
		expect(sharedParent(["/repo", "/repo/packages/a"])).toBeUndefined()
	})

	it("matches a folder only as a whole path component", () => {
		expect(mentionsFolder("/repo/app/src/index.ts", "/repo/app")).toBe(true)
		expect(mentionsFolder("cd /repo/app && ls", "/repo/app")).toBe(true)
		expect(mentionsFolder("/repo/app", "/repo/app")).toBe(true)
		expect(mentionsFolder("/repo/app-old/x", "/repo/app")).toBe(false)
		expect(mentionsFolder("/repo/apps/x", "/repo/app")).toBe(false)
		expect(mentionsFolder("C:/Repo/App/x.ts", "C:\\repo\\app")).toBe(true)
		expect(mentionsFolder("type C:\\repo\\app\\x.ts", "C:\\Repo\\App")).toBe(true)
	})
})

describe("createFolderRulesHooks", () => {
	it("is nothing for a single-folder workspace", () => {
		expect(createFolderRulesHooks({ folders: ["/ws/a"], primary: "/ws/a", loadRules: async () => "" })).toBeUndefined()
	})

	it("adds a folder's rules after the first tool call that goes into it, once", async () => {
		const loadRules = vi.fn(async (folder: string) => (folder === "/ws/b" ? "- Use tabs in b." : ""))
		const hooks = createFolderRulesHooks({ folders: ["/ws/a", "/ws/b", "/ws/c"], primary: "/ws/a", loadRules })
		const after = hooks?.afterTool
		expect(after).toBeDefined()

		// The working directory's own rules are in the prompt already.
		expect(await after?.(toolCall({ path: "/ws/a/readme.md" }))).toBeUndefined()
		expect(loadRules).not.toHaveBeenCalled()

		const first = await after?.(toolCall({ files: [{ path: "/ws/b/src/x.ts" }] }))
		expect(first?.appendContext).toContain("# Rules for the workspace folder /ws/b")
		expect(first?.appendContext).toContain("- Use tabs in b.")
		expect(await after?.(toolCall({ path: "/ws/b/src/y.ts" }))).toBeUndefined()
		expect(loadRules).toHaveBeenCalledTimes(1)

		// A folder with no rules is asked once and adds nothing.
		expect(await after?.(toolCall({ commands: ["ls /ws/c"] }))).toBeUndefined()
		expect(await after?.(toolCall({ commands: ["ls /ws/c/x"] }))).toBeUndefined()
		expect(loadRules).toHaveBeenCalledTimes(2)
	})

	it("survives a loader that fails, without trying again", async () => {
		const log = vi.fn()
		const loadRules = vi.fn(async () => {
			throw new Error("EACCES")
		})
		const hooks = createFolderRulesHooks({ folders: ["/ws/a", "/ws/b"], primary: "/ws/a", loadRules, log })
		expect(await hooks?.afterTool?.(toolCall({ path: "/ws/b/x" }))).toBeUndefined()
		expect(await hooks?.afterTool?.(toolCall({ path: "/ws/b/y" }))).toBeUndefined()
		expect(loadRules).toHaveBeenCalledTimes(1)
		expect(log.mock.calls[0][0]).toContain("could not load rules for /ws/b: EACCES")
	})
})
