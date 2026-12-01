/**
 * Ask the shell's own parser whether a command is complete before running it.
 *
 * pandorum, 2026-12-01: a model wrote `powershell -Command "... -split "`r`n"; ..."`.
 * The inner quote ended the string early, the quotes stopped pairing, and the
 * terminal's PowerShell sat at its `>>` prompt waiting for the rest until the
 * tool gave up. A command the parser rejects cannot have run anyway, so
 * refusing it loses nothing and answers in a fraction of a second with the
 * parser's own reason.
 *
 * Only the shell's parser decides: PowerShell's `Parser.ParseInput`, and
 * `-n` (read without executing) for bash, zsh and sh. When the check itself
 * cannot run (no such shell, a timeout), the command runs as before.
 */

import { spawn } from "node:child_process";
import { getShellKind } from "@cline/shared";

export interface ShellSyntaxProblem {
	/** The input stops in the middle: the shell would wait for more. */
	incomplete: boolean;
	line?: number;
	column?: number;
	message: string;
}

export interface ShellSyntaxVerdict {
	shell: "powershell" | "posix";
	problems: ShellSyntaxProblem[];
}

const CHECK_TIMEOUT_MS = 8000;
const CACHE_LIMIT = 200;
const cache = new Map<string, ShellSyntaxVerdict | null>();

/** Prints one `incomplete|line|column|message` row per parse error. */
const POWERSHELL_PARSE_SCRIPT = [
	"$s = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:CLINE_SYNTAX_INPUT))",
	"$t = $null; $e = $null",
	"[void][System.Management.Automation.Language.Parser]::ParseInput($s, [ref]$t, [ref]$e)",
	"foreach ($x in $e) { [Console]::Out.WriteLine(('{0}|{1}|{2}|{3}' -f $x.IncompleteInput, $x.Extent.StartLineNumber, $x.Extent.StartColumnNumber, ($x.Message -replace '[\\r\\n]+', ' '))) }",
].join("\n");

function run(
	executable: string,
	args: string[],
	env: NodeJS.ProcessEnv,
): Promise<
	{ code: number | null; stdout: string; stderr: string } | undefined
> {
	return new Promise((resolve) => {
		let stdout = "";
		let stderr = "";
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(executable, args, {
				env,
				stdio: ["ignore", "pipe", "pipe"],
				windowsHide: true,
			});
		} catch {
			resolve(undefined);
			return;
		}
		const timer = setTimeout(() => {
			child.kill();
			resolve(undefined);
		}, CHECK_TIMEOUT_MS);
		child.stdout?.on("data", (d: Buffer) => {
			stdout += d.toString("utf8");
		});
		child.stderr?.on("data", (d: Buffer) => {
			stderr += d.toString("utf8");
		});
		child.once("error", () => {
			clearTimeout(timer);
			resolve(undefined);
		});
		child.once("close", (code) => {
			clearTimeout(timer);
			resolve({ code, stdout, stderr });
		});
	});
}

async function checkPowerShell(
	shell: string,
	command: string,
): Promise<ShellSyntaxVerdict | undefined> {
	const encoded = Buffer.from(POWERSHELL_PARSE_SCRIPT, "utf16le").toString(
		"base64",
	);
	const result = await run(
		shell,
		["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
		{
			...process.env,
			CLINE_SYNTAX_INPUT: Buffer.from(command, "utf8").toString("base64"),
		},
	);
	if (!result || result.code !== 0) return undefined;
	const problems: ShellSyntaxProblem[] = [];
	for (const row of result.stdout.split(/\r?\n/)) {
		const match = /^(True|False)\|(\d+)\|(\d+)\|(.*)$/.exec(row.trim());
		if (!match) continue;
		problems.push({
			incomplete: match[1] === "True",
			line: Number(match[2]),
			column: Number(match[3]),
			message: match[4].trim(),
		});
	}
	return { shell: "powershell", problems };
}

async function checkPosix(
	shell: string,
	command: string,
): Promise<ShellSyntaxVerdict | undefined> {
	const name = shell.replaceAll("\\", "/").split("/").pop()?.toLowerCase();
	if (!name || !/^(bash|zsh|sh|dash|ksh)(\.exe)?$/.test(name)) {
		return undefined;
	}
	const result = await run(shell, ["-n", "-c", command], process.env);
	if (!result) return undefined;
	if (result.code === 0) return { shell: "posix", problems: [] };
	// bash prints "/bin/bash: -c: line 1: <what>", one row per problem; the
	// line goes in its own field, so only <what> is kept.
	const rows = result.stderr
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
	const message = rows.join(" ");
	const reasons = rows.map((row) =>
		row.replace(/^.*?-c:\s*/, "").replace(/^line \d+:\s*/, ""),
	);
	// A shell that failed for another reason (a missing binary under another
	// name) prints no syntax error; then the check says nothing.
	if (
		!/syntax error|unexpected|unterminated|unmatched|parse error/i.test(message)
	) {
		return undefined;
	}
	const line = /line (\d+)/.exec(message)?.[1];
	return {
		shell: "posix",
		problems: [
			{
				incomplete:
					/unexpected end of file|unterminated|unmatched|unexpected EOF/i.test(
						message,
					),
				line: line ? Number(line) : undefined,
				message: reasons.join("; "),
			},
		],
	};
}

/**
 * The parser's verdict, or `undefined` when it could not be asked (the command
 * then runs as it always did). Structured commands are never checked: they run
 * without a shell.
 */
export async function checkShellSyntax(
	shell: string,
	command: string,
): Promise<ShellSyntaxVerdict | undefined> {
	if (!command.trim()) return undefined;
	const kind = getShellKind(shell);
	if (kind !== "powershell" && kind !== "posix") return undefined;
	const key = `${shell}\u0000${command}`;
	if (cache.has(key)) return cache.get(key) ?? undefined;
	const verdict =
		kind === "powershell"
			? await checkPowerShell(shell, command)
			: await checkPosix(shell, command);
	if (cache.size >= CACHE_LIMIT) {
		const oldest = cache.keys().next().value;
		if (oldest !== undefined) cache.delete(oldest);
	}
	cache.set(key, verdict ?? null);
	return verdict;
}

/** The refusal the model gets instead of a run, or `undefined` to run. */
export function describeSyntaxRefusal(
	verdict: ShellSyntaxVerdict | undefined,
): string | undefined {
	if (!verdict || verdict.problems.length === 0) return undefined;
	const shellName = verdict.shell === "powershell" ? "PowerShell" : "The shell";
	const first = verdict.problems[0];
	const where =
		first.line !== undefined
			? `Line ${first.line}${first.column !== undefined ? `, column ${first.column}` : ""}: `
			: "";
	const more =
		verdict.problems.length > 1
			? ` (${verdict.problems.length - 1} more parse error${verdict.problems.length > 2 ? "s" : ""} after it)`
			: "";
	const incomplete = verdict.problems.some((p) => p.incomplete);
	const consequence = incomplete
		? verdict.shell === "powershell"
			? `The command is incomplete: run as written, PowerShell would wait at its ">>" prompt for the rest and the command would never finish.`
			: "The command is incomplete: run as written, the shell would wait for the rest and the command would never finish."
		: "Run as written it would fail before doing anything.";
	const advice =
		verdict.shell === "powershell"
			? 'Usually an unclosed quote, bracket or brace. Inside a double-quoted string a " must be written `" (or use single quotes outside and double inside). For anything longer than one line, write a .ps1 file and run that file.'
			: "Usually an unclosed quote, bracket, `if`/`fi` or `do`/`done`. For anything longer than one line, write a script file and run that file.";
	return `[Not run: ${shellName} cannot parse this command. ${consequence} ${where}${first.message}${more}. ${advice}]`;
}
