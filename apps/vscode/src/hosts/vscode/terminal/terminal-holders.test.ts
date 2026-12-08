import { spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { describeTerminalHolders, listChildProcesses, terminalHolders, windowsChildrenScript } from "./terminal-holders"

const dirs: string[] = []
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function fakeProc(
	entries: Record<number, { ppid: number; cmdline?: string; comm: string }>,
	children?: Record<number, number[]>,
) {
	const root = mkdtempSync(join(tmpdir(), "holders-"))
	dirs.push(root)
	for (const [pid, entry] of Object.entries(entries)) {
		mkdirSync(join(root, pid, "task", pid), { recursive: true })
		writeFileSync(join(root, pid, "stat"), `${pid} (${entry.comm}) S ${entry.ppid} 1 1 0`)
		writeFileSync(join(root, pid, "cmdline"), entry.cmdline ? `${entry.cmdline.split(" ").join("\0")}\0` : "")
		writeFileSync(join(root, pid, "comm"), `${entry.comm}\n`)
		if (children) writeFileSync(join(root, pid, "task", pid, "children"), `${(children[Number(pid)] ?? []).join(" ")} `)
	}
	return root
}

describe("what holds a terminal", () => {
	it("reads a shell's children from /proc", async () => {
		const root = fakeProc(
			{
				100: { ppid: 1, cmdline: "bash", comm: "bash" },
				200: { ppid: 100, cmdline: "python3 -", comm: "python3" },
				300: { ppid: 1, comm: "x" },
			},
			{ 100: [200] },
		)
		expect(await listChildProcesses(100, { platform: "linux", procRoot: root })).toEqual([{ pid: 200, command: "python3 -" }])
	})

	it("finds them by parent when the kernel has no children files, a name with spaces included", async () => {
		const root = fakeProc({
			100: { ppid: 1, comm: "bash" },
			201: { ppid: 100, comm: "my (odd) prog" },
			202: { ppid: 7, comm: "other" },
		})
		expect(await listChildProcesses(100, { platform: "linux", procRoot: root })).toEqual([
			{ pid: 201, command: "my (odd) prog" },
		])
	})

	it("lists a real child of a real process", async () => {
		if (process.platform !== "linux") return
		const shell = spawn("sh", ["-c", "sleep 30 & wait"], { stdio: "ignore" })
		try {
			await new Promise((resolve) => setTimeout(resolve, 200))
			const held = await listChildProcesses(shell.pid)
			expect(held?.map((p) => p.command)).toEqual(["sleep 30"])
		} finally {
			shell.kill("SIGKILL")
		}
	})

	it("reads ps on macOS", async () => {
		const run = async () => "  100     1 -zsh\n  200   100 python3 -i\n  201   100 node\n  300   200 child-of-python\n"
		expect(await listChildProcesses(100, { platform: "darwin", run })).toEqual([
			{ pid: 200, command: "python3 -i" },
			{ pid: 201, command: "node" },
		])
	})

	it("asks PowerShell on Windows, encoded, and leaves out the console host", async () => {
		let seen: string[] = []
		const run = async (file: string, args: string[]) => {
			seen = [file, ...args]
			return "17840\tconhost.exe\t\\??\\C:\\Windows\\system32\\conhost.exe 0x4\r\n37764\tpython.exe\tpython  -\r\n4\tpy.exe\t\r\n"
		}
		expect(await listChildProcesses(48748, { platform: "win32", run })).toEqual([
			{ pid: 37764, command: "python -" },
			{ pid: 4, command: "py.exe" },
		])
		expect(seen[0]).toBe("powershell.exe")
		const encoded = seen[seen.indexOf("-EncodedCommand") + 1]
		expect(Buffer.from(encoded, "base64").toString("utf16le")).toBe(windowsChildrenScript(48748))
		expect(windowsChildrenScript(48748)).toContain('-Filter "ParentProcessId=48748"')
	})

	it("gives up in time and says nothing then", async () => {
		const run = () => new Promise<string>(() => {})
		const started = Date.now()
		expect(await listChildProcesses(5, { platform: "win32", run, timeoutMs: 100 })).toBeUndefined()
		expect(Date.now() - started).toBeLessThan(1000)
		expect(
			await listChildProcesses(5, { platform: "win32", run: async () => Promise.reject(new Error("no")) }),
		).toBeUndefined()
		expect(await listChildProcesses(undefined)).toBeUndefined()
		expect(await terminalHolders(Promise.reject(new Error("closed")))).toBeUndefined()
	})

	it("says what holds the terminal, or that nothing does", () => {
		expect(describeTerminalHolders(undefined)).toBeUndefined()
		expect(describeTerminalHolders([])).toBe("Nothing is running under the terminal's shell now.")
		expect(describeTerminalHolders([{ pid: 7, command: "python -" }])).toBe(
			"Still running under the terminal's shell: `python -` (pid 7).",
		)
		const many = Array.from({ length: 10 }, (_, i) => ({ pid: i, command: `p${i}` }))
		expect(describeTerminalHolders(many)).toContain(", and 2 more.")
	})
})
