import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { expect } from "@playwright/test"
import { E2E_MULTIROOT_PROBE_TOOL_CALLS, MULTIROOT_PROBE_CREATED_FILE } from "./fixtures/server/api"
import { e2e } from "./utils/helpers"

/**
 * Multi-root workspaces: what the agent can do in the second folder.
 *
 * The session's cwd is the first folder of `multiroots.code-workspace`; the
 * second (`workspace_2`) is reached only by absolute path. The mock model
 * makes one call per turn into it -- read a file, list the folder, create a
 * file -- and the requests it receives carry each call's result, so this
 * reports what actually happens rather than what the code suggests.
 *
 * Asserted: reading, listing and creating files in the second folder by
 * absolute path work; the @ menu finds its files and a mention of one is
 * inlined with its absolute path; the first folder's rules reach the prompt;
 * the prompt names the second folder (workspace-folders.ts), and the second
 * folder's rules arrive once, after the first tool call into it, not in the
 * prompt. Set MULTIROOT_PROBE_OUT to a path to get the full report as JSON.
 */

interface ChatMessage {
	role?: string
	content?: unknown
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content
	if (Array.isArray(content)) {
		return content
			.map((part) => (typeof part === "string" ? part : ((part as { text?: string })?.text ?? JSON.stringify(part))))
			.join("\n")
	}
	return JSON.stringify(content ?? "")
}

/** A rule file in each folder, each with its own marker, to see whose rules reach the prompt. */
const RULE_FILES = [
	{
		dir: path.join(path.dirname(MULTIROOT_PROBE_CREATED_FILE), "..", "workspace", ".clinerules"),
		marker: "MULTIROOT_RULE_FIRST",
	},
	{ dir: path.join(path.dirname(MULTIROOT_PROBE_CREATED_FILE), ".clinerules"), marker: "MULTIROOT_RULE_SECOND" },
]

e2e.extend({ workspaceType: "multi" })(
	"Multi-root: the agent works in the second folder",
	async ({ helper, sidebar, server }) => {
		const createdRuleDirs: string[] = []
		try {
			for (const rule of RULE_FILES) {
				if (!existsSync(rule.dir)) {
					mkdirSync(rule.dir)
					createdRuleDirs.push(rule.dir)
				}
				writeFileSync(path.join(rule.dir, "multiroot-probe.md"), `${rule.marker}\n`)
			}
			await helper.signin(sidebar)
			const before = server?.multirootRequests.length ?? 0

			const inputbox = sidebar.getByTestId("chat-input")
			await expect(inputbox).toBeVisible()
			await inputbox.fill("multiroot_probe")
			await sidebar.getByTestId("send-button").click({ delay: 50 })
			await expect(sidebar.getByText("MULTIROOT_PROBE_DONE").first()).toBeVisible({ timeout: 90_000 })

			const requests = (server?.multirootRequests ?? [])
				.slice(before)
				.map((body) => JSON.parse(body) as { messages?: ChatMessage[] })
			const last = requests[requests.length - 1]?.messages ?? []
			const system = textOf(requests[0]?.messages?.find((m) => m.role === "system")?.content)
			const toolResults = last.filter((m) => m.role === "tool").map((m) => textOf(m.content))

			const findings = {
				requests: requests.length,
				systemPromptMentionsSecondRoot: /workspace_2|Workspace 2/.test(system),
				rulesFromFirstFolder: system.includes("MULTIROOT_RULE_FIRST"),
				// Not in the prompt: they arrive after the first tool call into
				// the folder, as hook context in a later request.
				rulesFromSecondFolderInPrompt: system.includes("MULTIROOT_RULE_SECOND"),
				rulesFromSecondFolder: last.some(
					(m) => m.role !== "system" && textOf(m.content).includes("MULTIROOT_RULE_SECOND"),
				),
				rulesFromSecondFolderTimes:
					last
						.filter((m) => m.role !== "system")
						.map((m) => textOf(m.content))
						.join("\n")
						.split("MULTIROOT_RULE_SECOND").length - 1,
				secondFolderRulesMessage: (
					last
						.filter((m) => m.role !== "system")
						.map((m) => textOf(m.content))
						.find((text) => text.includes("MULTIROOT_RULE_SECOND")) ?? ""
				).slice(0, 800),
				systemPromptWorkspaceLines: system
					.split("\n")
					.filter((line) => /workspace|working directory|cwd/i.test(line))
					.slice(0, 20),
				results: E2E_MULTIROOT_PROBE_TOOL_CALLS.map((call, index) => ({
					tool: call.name,
					result: (toolResults[index] ?? "(none)").slice(0, 1500),
				})),
				createdFileExists: existsSync(MULTIROOT_PROBE_CREATED_FILE),
			}

			// The @ menu: does a search find files in the second folder?
			await inputbox.fill("")
			await inputbox.pressSequentially("@provid", { delay: 30 })
			await sidebar.waitForTimeout(1500)
			const menuText =
				(await sidebar
					.locator('[data-testid="context-menu"], [role="listbox"]')
					.first()
					.textContent()
					.catch(() => "")) ?? ""
			const mentionFindsSecondRoot = /providers/i.test(menuText)

			// Pick a second-folder file from the menu and send it: what does the
			// model receive for the mention?
			let mentionInserted = ""
			let mentionResolved = ""
			if (mentionFindsSecondRoot) {
				await sidebar.locator('[role="listbox"] >> text=xai.py').first().click()
				mentionInserted = await inputbox.inputValue()
				await inputbox.pressSequentially(" multiroot_probe mention", { delay: 10 })
				const sent = server?.multirootRequests.length ?? 0
				await sidebar.getByTestId("send-button").click({ delay: 50 })
				await expect.poll(() => server?.multirootRequests.length ?? 0, { timeout: 30_000 }).toBeGreaterThan(sent)
				const mentionRequest = JSON.parse(server?.multirootRequests[sent] ?? "{}") as { messages?: ChatMessage[] }
				const users = (mentionRequest.messages ?? []).filter((m) => m.role === "user")
				mentionResolved = textOf(users[users.length - 1]?.content).slice(0, 1200)
			} else {
				await inputbox.press("Escape")
			}

			const report = {
				...findings,
				mentionFindsSecondRoot,
				mentionMenu: menuText.slice(0, 500),
				mentionInserted,
				mentionResolved,
			}
			const out = process.env.MULTIROOT_PROBE_OUT
			if (out) writeFileSync(out, JSON.stringify(report, null, 2))
			console.log("[multiroot-probe]", JSON.stringify(report, null, 2))

			// The probe ran to the end: three tool calls answered, then the closing turn.
			expect(requests.length).toBeGreaterThanOrEqual(E2E_MULTIROOT_PROBE_TOOL_CALLS.length + 1)
			expect(findings.results[0].result).toContain("# Test Workspace 2")
			expect(findings.results[1].result).toContain("providers/")
			expect(findings.results[2].result).toContain("File created successfully")
			expect(findings.createdFileExists).toBe(true)
			expect(mentionFindsSecondRoot).toBe(true)
			expect(mentionResolved).toContain('workspace="workspace_2"')
			// The path says which folder: a follow-up read by it must not land in the first.
			expect(mentionResolved).toContain(
				`path="${path.join(path.dirname(MULTIROOT_PROBE_CREATED_FILE), "providers", "xai.py")}"`,
			)
			expect(mentionResolved).toContain("xai_sdk")
			expect(findings.rulesFromFirstFolder).toBe(true)
			// The other folder is named in the prompt, and its rules arrive once a
			// tool goes into it, and only once.
			expect(findings.systemPromptMentionsSecondRoot).toBe(true)
			expect(findings.rulesFromSecondFolderInPrompt).toBe(false)
			expect(findings.rulesFromSecondFolder).toBe(true)
			expect(findings.rulesFromSecondFolderTimes).toBe(1)
		} finally {
			// Only what this test created.
			if (existsSync(MULTIROOT_PROBE_CREATED_FILE)) rmSync(MULTIROOT_PROBE_CREATED_FILE)
			for (const rule of RULE_FILES) rmSync(path.join(rule.dir, "multiroot-probe.md"), { force: true })
			for (const dir of createdRuleDirs) rmSync(dir, { recursive: true, force: true })
		}
	},
)
