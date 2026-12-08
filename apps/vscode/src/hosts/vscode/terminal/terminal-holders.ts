import { execFile } from "node:child_process"
import { readdir, readFile } from "node:fs/promises"

/**
 * What is still running under a terminal's shell.
 *
 * When a command's end in a terminal cannot be trusted -- it ended at another
 * program's prompt (shell-prompt-verdict.ts), its completion could not be
 * observed at all (Command Prompt, a shell without integration), or it is
 * still going at the timeout -- the processes directly under the terminal's
 * shell say what holds the terminal: `python.exe`, a nested `bash`, `ssh`, or
 * nothing at all. The list is given to the model with the result; nothing is
 * decided from it here.
 *
 * Only for those ends, never for a command that finished normally: on Windows
 * the list costs one PowerShell start (330-420 ms on pandorum, 2026-12-08),
 * on Linux a few reads under /proc, on macOS one `ps`. Bounded by a timeout,
 * and `undefined` when it cannot be listed, which says nothing either way.
 */

export interface HeldProcess {
	pid: number
	/** The command line when the system gives it, else the executable's name. */
	command: string
}

/** The console host Windows starts beside every console program: never what holds a terminal. */
const WINDOWS_CONSOLE_HOSTS = new Set(["conhost.exe", "openconsole.exe"])

const DEFAULT_TIMEOUT_MS = 3000
const MAX_LISTED = 8
const MAX_COMMAND_CHARS = 120

export interface ListOptions {
	platform?: NodeJS.Platform
	timeoutMs?: number
	/** For tests: the /proc root. */
	procRoot?: string
	/** For tests: runs a program and gives its standard output. */
	run?: (file: string, args: string[], timeoutMs: number) => Promise<string>
}

function runProgram(file: string, args: string[], timeoutMs: number): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(file, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 }, (error, stdout) => {
			if (error) reject(error)
			else resolve(String(stdout))
		})
	})
}

function shorten(command: string): string {
	const flat = command.replace(/\s+/g, " ").trim()
	return flat.length > MAX_COMMAND_CHARS ? `${flat.slice(0, MAX_COMMAND_CHARS - 3)}...` : flat
}

async function linuxChildren(pid: number, procRoot: string): Promise<HeldProcess[]> {
	let children: number[] = []
	try {
		// Every thread's children: the kernel lists them per task.
		const tasks = await readdir(`${procRoot}/${pid}/task`)
		for (const task of tasks) {
			const text = await readFile(`${procRoot}/${pid}/task/${task}/children`, "utf8").catch(() => "")
			children.push(...text.split(/\s+/).filter(Boolean).map(Number))
		}
	} catch {
		children = []
	}
	if (children.length === 0) {
		// A kernel without the `children` files: find them by their parent.
		const entries = await readdir(procRoot).catch(() => [] as string[])
		for (const entry of entries) {
			if (!/^\d+$/.test(entry)) continue
			const stat = await readFile(`${procRoot}/${entry}/stat`, "utf8").catch(() => "")
			// pid (comm) state ppid ...: the name can hold spaces and parentheses.
			const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1])
			if (ppid === pid) children.push(Number(entry))
		}
	}
	const held: HeldProcess[] = []
	for (const child of [...new Set(children)]) {
		const cmdline = await readFile(`${procRoot}/${child}/cmdline`, "utf8").catch(() => "")
		const comm = cmdline ? "" : await readFile(`${procRoot}/${child}/comm`, "utf8").catch(() => "")
		const command = cmdline.split("\0").filter(Boolean).join(" ") || comm.trim()
		if (command) held.push({ pid: child, command: shorten(command) })
	}
	return held
}

async function macChildren(pid: number, run: NonNullable<ListOptions["run"]>, timeoutMs: number): Promise<HeldProcess[]> {
	const text = await run("ps", ["-A", "-o", "pid=,ppid=,command="], timeoutMs)
	const held: HeldProcess[] = []
	for (const line of text.split("\n")) {
		const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)
		if (match && Number(match[2]) === pid) held.push({ pid: Number(match[1]), command: shorten(match[3]) })
	}
	return held
}

/** The PowerShell that lists a process's children, one `pid<TAB>name<TAB>command line` per line. */
export function windowsChildrenScript(pid: number): string {
	return (
		"$ProgressPreference = 'SilentlyContinue'; " +
		`Get-CimInstance Win32_Process -Filter "ParentProcessId=${Math.trunc(pid)}" | ` +
		'ForEach-Object { "{0}`t{1}`t{2}" -f $_.ProcessId, $_.Name, $_.CommandLine }'
	)
}

async function windowsChildren(pid: number, run: NonNullable<ListOptions["run"]>, timeoutMs: number): Promise<HeldProcess[]> {
	const encoded = Buffer.from(windowsChildrenScript(pid), "utf16le").toString("base64")
	const text = await run("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], timeoutMs)
	const held: HeldProcess[] = []
	for (const line of text.split(/\r?\n/)) {
		const [id, name, commandLine] = line.split("\t")
		if (!id || !/^\d+$/.test(id) || !name) continue
		if (WINDOWS_CONSOLE_HOSTS.has(name.toLowerCase())) continue
		held.push({ pid: Number(id), command: shorten(commandLine?.trim() || name) })
	}
	return held
}

/** The processes directly under `pid`, or undefined when they cannot be listed in time. */
export async function listChildProcesses(pid: number | undefined, options: ListOptions = {}): Promise<HeldProcess[] | undefined> {
	if (pid === undefined || !Number.isInteger(pid) || pid <= 0) {
		return undefined
	}
	const platform = options.platform ?? process.platform
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
	const run = options.run ?? runProgram
	const listing =
		platform === "win32"
			? windowsChildren(pid, run, timeoutMs)
			: platform === "darwin"
				? macChildren(pid, run, timeoutMs)
				: linuxChildren(pid, options.procRoot ?? "/proc")
	let timer: NodeJS.Timeout | undefined
	const timeout = new Promise<undefined>((resolve) => {
		timer = setTimeout(() => resolve(undefined), timeoutMs)
		timer.unref?.()
	})
	try {
		return await Promise.race([listing.catch(() => undefined), timeout])
	} finally {
		clearTimeout(timer)
	}
}

/** One sentence for the model: what holds the terminal, or that nothing does. */
export function describeTerminalHolders(held: HeldProcess[] | undefined): string | undefined {
	if (held === undefined) {
		return undefined
	}
	if (held.length === 0) {
		return "Nothing is running under the terminal's shell now."
	}
	const listed = held.slice(0, MAX_LISTED).map((p) => `\`${p.command}\` (pid ${p.pid})`)
	const more = held.length > MAX_LISTED ? `, and ${held.length - MAX_LISTED} more` : ""
	return `Still running under the terminal's shell: ${listed.join(", ")}${more}.`
}

/** Both, for a terminal's shell process id; undefined when nothing could be listed. */
export async function terminalHolders(
	shellPid: Thenable<number | undefined> | number | undefined,
	options: ListOptions = {},
): Promise<string | undefined> {
	const pid = await Promise.resolve(shellPid).catch(() => undefined)
	return describeTerminalHolders(await listChildProcesses(pid, options))
}
