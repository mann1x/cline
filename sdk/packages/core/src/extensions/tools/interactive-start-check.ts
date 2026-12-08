/**
 * Commands that would sit waiting for someone to type.
 *
 * An interpreter with no program (`python -`, a bare `python` or `node`), a
 * shell inside the shell, `ssh` to a host with no command, a database client
 * with no query, an editor, a pager or a full-screen monitor: each waits for
 * keyboard input, and nobody can type it. In a VS Code terminal some of them
 * also look like a finished command. On pandorum (2026-12-08)
 * `python - 'c:\...\manic_miner.html'` (meant as "run Python on this file")
 * started an interactive Python whose `>>>` prompt the Python extension marks
 * like a shell prompt; the command was reported as finished and the next
 * eleven commands were typed into Python. Without a terminal (the CLI, Open
 * Terminal) the same commands wait, with a pipe for input, until the timeout.
 *
 * Refused before anything runs, with the forms that do work. The check is a
 * parse of the command line, microseconds per command, and it is meant to be
 * certain rather than complete: a program it does not know, or a form it
 * cannot read, runs. What the shell gives the program decides it as well:
 * input from a pipe, a file or a here-document is input, so `python - < x.py`
 * and `cat x | psql` run; a pager or a monitor only waits on a screen, so
 * `less` and `top` run where there is no terminal, and `man ls | head` runs
 * everywhere.
 */

/** How the shell reads the line: quoting, escapes and what `&` means. */
export type ShellDialect = "posix" | "powershell" | "cmd";

export interface InteractiveCheckContext {
	/**
	 * The command's output goes to a terminal screen (a VS Code terminal), so
	 * a pager or a full-screen program would hold it.
	 */
	terminal?: boolean;
	/** The shell that runs the command, as a path or a name. */
	shell?: string;
	/**
	 * Variables every command is run with: a `PAGER` set here means `man`
	 * does not page, and `TERM=unknown` means a pager cannot measure the
	 * screen, so `less -F` waits too.
	 */
	env?: Record<string, string>;
}

export type InteractiveKind =
	| "interpreter"
	| "shell"
	| "remote"
	| "database"
	| "editor"
	| "pager"
	| "screen"
	| "debugger"
	| "git"
	| "container";

export interface InteractiveStart {
	/** The part of the command that would wait, as written. */
	form: string;
	kind: InteractiveKind;
}

/** `C:\Program Files\Python314\python.exe` → `python`. */
export function programName(word: string): string {
	return (
		unquote(word)
			.replace(/[()]/g, "")
			.split(/[\\/]/)
			.pop()
			?.toLowerCase()
			.replace(/\.(exe|cmd|bat|com|ps1)$/, "") ?? ""
	);
}

export function shellDialect(shell: string | undefined): ShellDialect {
	const name = programName(shell ?? "");
	if (name === "pwsh" || name === "powershell" || name === "pwsh-preview") {
		return "powershell";
	}
	if (name === "cmd") return "cmd";
	return "posix";
}

// ---------------------------------------------------------------------------
// The line, split into simple commands
// ---------------------------------------------------------------------------

interface Segment {
	/** Words as written, quotes kept. */
	raw: string[];
	/** Its input comes from a pipe. */
	pipedIn: boolean;
	/** Its output goes into a pipe. */
	pipedOut: boolean;
	/** Run in the background (`cmd &` in a POSIX shell or PowerShell). */
	background: boolean;
}

/**
 * Text that is data, not commands: here-document bodies (POSIX) and
 * here-strings (PowerShell). A config file written with `cat <<EOF` may well
 * have a line that says `top`.
 */
function withoutHereText(line: string, dialect: ShellDialect): string {
	if (dialect === "powershell") {
		return line.replace(/@(['"])\r?\n[\s\S]*?\r?\n\1@/g, "''");
	}
	if (dialect !== "posix" || !line.includes("<<")) return line;
	const lines = line.split("\n");
	const out: string[] = [];
	for (let i = 0; i < lines.length; i++) {
		out.push(lines[i]);
		const opener = /<<(-?)\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2/.exec(
			lines[i].replace(/<<</g, ""),
		);
		if (!opener) continue;
		const [, dash, , word] = opener;
		while (i + 1 < lines.length) {
			i++;
			const body = dash ? lines[i].replace(/^\t+/, "") : lines[i];
			if (body.trimEnd() === word) break;
		}
	}
	return out.join("\n");
}

/**
 * Split a command line into simple commands. Quotes, escapes and
 * substitutions keep their separators to themselves; anything this does not
 * understand only makes it see fewer commands, never more.
 */
function splitLine(input: string, dialect: ShellDialect): Segment[] {
	const line = withoutHereText(input, dialect);
	const segments: Segment[] = [];
	let words: string[] = [];
	let word = "";
	let quote: string | undefined;
	let depth = 0;
	let pipedIn = false;
	const escapeChar =
		dialect === "posix" ? "\\" : dialect === "powershell" ? "`" : "^";
	const quotes = dialect === "cmd" ? ['"'] : ['"', "'"];

	const endWord = () => {
		if (word) words.push(word);
		word = "";
	};
	const endSegment = (
		nextPipedIn: boolean,
		how: { pipedOut?: boolean; background?: boolean } = {},
	) => {
		endWord();
		if (words.length > 0) {
			segments.push({
				raw: words,
				pipedIn,
				pipedOut: how.pipedOut === true,
				background: how.background === true,
			});
		}
		words = [];
		pipedIn = nextPipedIn;
	};
	const atStart = () => word === "" && words.length === 0;

	for (let i = 0; i < line.length; i++) {
		const ch = line[i];
		if (quote) {
			word += ch;
			if (
				ch === escapeChar &&
				quote === '"' &&
				dialect !== "cmd" &&
				i + 1 < line.length
			) {
				word += line[++i];
			} else if (ch === quote) {
				quote = undefined;
			}
			continue;
		}
		if (ch === escapeChar && i + 1 < line.length) {
			// A line continuation is no separator; any other escaped character is
			// part of the word. (In cmd, `^` before a newline continues too.)
			if (line[i + 1] === "\n") {
				i++;
				continue;
			}
			word += ch + line[++i];
			continue;
		}
		if (quotes.includes(ch)) {
			quote = ch;
			word += ch;
			continue;
		}
		if (ch === "#" && word === "" && dialect !== "cmd" && depth === 0) {
			// A comment, to the end of the line.
			while (i + 1 < line.length && line[i + 1] !== "\n") i++;
			continue;
		}
		if (ch === "(") {
			if (atStart() && depth === 0) continue; // `(python)`: a subshell; the parenthesis goes.
			depth++;
			word += ch;
			continue;
		}
		if (ch === ")") {
			if (depth > 0) {
				depth--;
				word += ch;
			} else {
				endWord();
			}
			continue;
		}
		if (dialect === "posix" && ch === "`") {
			// Backquote substitution: one word up to the closing backquote.
			const close = line.indexOf("`", i + 1);
			word += close === -1 ? line.slice(i) : line.slice(i, close + 1);
			i = close === -1 ? line.length : close;
			continue;
		}
		if (depth > 0) {
			word += ch;
			continue;
		}
		if (ch === " " || ch === "\t" || ch === "\r") {
			endWord();
			continue;
		}
		const next = line[i + 1];
		if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
			endSegment(false);
			i++;
			continue;
		}
		if (ch === ";" || ch === "\n") {
			endSegment(false);
			continue;
		}
		if (ch === "|") {
			if (next === "&") i++;
			endSegment(true, { pipedOut: true });
			continue;
		}
		if (
			(ch === "<" || ch === ">") &&
			word !== "" &&
			!/^(\d+|&|\*|[<>]+)$/.test(word)
		) {
			// `python -<script.py`: the redirection starts a word of its own.
			endWord();
		}
		if (ch === "&") {
			// Part of a redirection: `2>&1`, `>&2`, `&>file`, `&>>file`.
			const prev = word.at(-1);
			if (prev === ">" || prev === "<" || next === ">") {
				word += ch;
				continue;
			}
			// PowerShell's call operator, `& python -`.
			if (atStart()) continue;
			// cmd runs the two in turn; a POSIX shell and PowerShell background the first.
			endSegment(false, { background: dialect !== "cmd" });
			continue;
		}
		word += ch;
	}
	endSegment(false);
	return segments;
}

function unquote(word: string): string {
	if (word.length >= 2) {
		const first = word[0];
		if ((first === '"' || first === "'") && word.at(-1) === first) {
			return word.slice(1, -1);
		}
	}
	return word;
}

interface Words {
	/** The words, unquoted, with redirections taken out. */
	args: string[];
	/** Its input comes from a pipe, a file or a here-document. */
	inputGiven: boolean;
	/** Its output goes to a pipe or a file. */
	outputTaken: boolean;
}

const REDIRECT = /^(\d|&|\*)?(>>?|<<<|<<-?|<>|<)(&\d+|&-)?/;

function readWords(segment: Segment): Words {
	const args: string[] = [];
	let inputGiven = segment.pipedIn;
	let outputTaken = segment.pipedOut;
	for (let i = 0; i < segment.raw.length; i++) {
		const word = segment.raw[i];
		// `<(cmd)` and `>(cmd)` are file names, not redirections.
		const match = /^[<>]\(/.test(word) ? null : REDIRECT.exec(word);
		if (!match) {
			args.push(unquote(word));
			continue;
		}
		const [whole, fd, op, dup] = match;
		if (op.startsWith("<")) {
			if (fd === undefined || fd === "0") inputGiven = true;
		} else if (fd === undefined || fd === "1" || fd === "&" || fd === "*") {
			outputTaken = true;
		}
		// `> file` and `< file`: the target is the next word.
		if (whole === word && dup === undefined) i++;
	}
	return { args, inputGiven, outputTaken };
}

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

interface Spec {
	/** Options that run something given on the line, or print and exit. */
	runs?: readonly string[];
	/** Options that keep the program at its prompt afterwards. */
	interactive?: readonly string[];
	/** Options whose value is the next word. */
	values?: readonly string[];
	/** A word that is not an option: a script that runs, or something (a database name) that changes nothing. */
	positional: "runs" | "ignored";
	/** `-` alone: the program is read from standard input. */
	dash?: boolean;
	/** Letters that run, inside a cluster of short options: the `c` of `python -Bc`. */
	clusterRuns?: string;
	/** Letters that keep it interactive, inside a cluster: the `i` of `python -ui`. */
	clusterInteractive?: string;
	/** PowerShell and cmd options ignore case. */
	caseless?: boolean;
}

interface Walked {
	interactive: boolean;
	/** Where what runs starts: the option, or the script. */
	at?: number;
}

function optionKey(word: string): string {
	return word.startsWith("-") && word.includes("=")
		? word.slice(0, word.indexOf("="))
		: word;
}

function walk(args: readonly string[], spec: Spec, from = 1): Walked {
	let keep = false;
	const norm = (word: string) => (spec.caseless ? word.toLowerCase() : word);
	for (let i = from; i < args.length; i++) {
		const word = args[i];
		if (word === "-" && spec.dash) return { interactive: true };
		if (word === "--") {
			if (i + 1 < args.length && spec.positional === "runs") {
				return { interactive: keep, at: i + 1 };
			}
			break;
		}
		const key = norm(optionKey(word));
		if (spec.runs?.includes(key)) return { interactive: keep, at: i };
		if (spec.interactive?.includes(key)) {
			keep = true;
			continue;
		}
		if (spec.values?.includes(key)) {
			if (!word.includes("=")) i++;
			continue;
		}
		if (
			/^-[A-Za-z]{2,}$/.test(word) &&
			(spec.clusterRuns || spec.clusterInteractive)
		) {
			const letters = [...word.slice(1)];
			if (letters.some((c) => spec.clusterInteractive?.includes(c)))
				keep = true;
			if (letters.some((c) => spec.clusterRuns?.includes(c)))
				return { interactive: keep, at: i };
			continue;
		}
		if (word.startsWith("-") || (spec.caseless && word.startsWith("/")))
			continue;
		if (spec.positional === "runs") return { interactive: keep, at: i };
	}
	return { interactive: true };
}

/** Whether any of the options is given (`--opt=value` counts as `--opt`). */
function has(args: readonly string[], ...names: string[]): boolean {
	return args.some((word) => names.includes(optionKey(word)));
}

/** Short options split out: `-tAc` → `-t -A -c`, `-bn1` → `-b -n 1`. */
function spread(args: readonly string[]): string[] {
	return args.flatMap((word) => {
		const match = /^-([A-Za-z]{2,})(\d*)$/.exec(word);
		if (!match) return [word];
		return [
			...[...match[1]].map((c) => `-${c}`),
			...(match[2] ? [match[2]] : []),
		];
	});
}

/** The positions of the words that are not options, skipping the values of `values`. */
function positionals(
	args: readonly string[],
	values: readonly string[] = [],
	from = 1,
): number[] {
	const out: number[] = [];
	for (let i = from; i < args.length; i++) {
		const word = args[i];
		if (word === "--") {
			for (let j = i + 1; j < args.length; j++) out.push(j);
			break;
		}
		if (word.startsWith("-") && word !== "-") {
			if (values.includes(word)) i++;
			continue;
		}
		out.push(i);
	}
	return out;
}

/** The first word after the program that is not an option. */
function firstWord(args: readonly string[]): string | undefined {
	return args.slice(1).find((a) => !a.startsWith("-"));
}

// ---------------------------------------------------------------------------
// Programs
// ---------------------------------------------------------------------------

interface Ctx {
	terminal: boolean;
	dialect: ShellDialect;
	depth: number;
	env: Record<string, string>;
	/** What the enclosing command gives it: `bash -c 'python' < x.py`. */
	inputGiven: boolean;
	outputTaken: boolean;
}

/** Interactive, of this kind; or a command line inside it to look at in turn; or nothing to say. */
type Verdict =
	| { kind: InteractiveKind }
	| { inner: string; dialect: ShellDialect; terminal?: boolean }
	| undefined;

type Rule = (args: string[], words: Words, ctx: Ctx) => Verdict;

const interactiveIf = (cond: boolean, kind: InteractiveKind): Verdict =>
	cond ? { kind } : undefined;

/** An interpreter is a prompt unless its input is given or something to run is. */
const interpreter =
	(spec: Spec, extra?: (args: string[], walked: Walked) => boolean): Rule =>
	(args, words) => {
		if (words.inputGiven) return undefined;
		const walked = walk(args, spec);
		return interactiveIf(
			walked.interactive || (extra?.(args, walked) ?? false),
			"interpreter",
		);
	};

/** A prompt unless one of these options is given. */
const unless =
	(
		kind: InteractiveKind,
		options: readonly string[],
		how: { clusters?: boolean } = {},
	): Rule =>
	(args, words) => {
		if (words.inputGiven) return undefined;
		return interactiveIf(
			!has(how.clusters ? spread(args) : args, ...options),
			kind,
		);
	};

/** A subcommand that is a prompt (`deno repl`, `cabal repl`); `bare` when the program alone is one too. */
const subcommand =
	(kind: InteractiveKind, prompts: readonly string[], bare = false): Rule =>
	(args, words) => {
		if (words.inputGiven) return undefined;
		const first = firstWord(args);
		if (first === undefined) {
			return interactiveIf(
				bare &&
					!has(
						args,
						"-h",
						"--help",
						"-v",
						"-V",
						"--version",
						"-version",
						"-help",
					),
				kind,
			);
		}
		return interactiveIf(prompts.includes(first), kind);
	};

const PYTHON: Spec = {
	runs: [
		"-c",
		"-m",
		"-V",
		"-VV",
		"--version",
		"-h",
		"-?",
		"--help",
		"--help-all",
		"--help-env",
		"--help-xoptions",
		// The Windows launcher's listings.
		"-0",
		"-0p",
		"--list",
		"--list-paths",
	],
	interactive: ["-i"],
	values: ["-W", "-X", "--check-hash-based-pycs"],
	positional: "runs",
	dash: true,
	clusterRuns: "cm",
	clusterInteractive: "i",
};

/** Modules that are a prompt whatever follows: `python -m pdb x.py` is a debugger. */
const PYTHON_PROMPT_MODULES = ["code", "asyncio", "pdb", "_pyrepl"];
/** Modules that are a prompt unless given a script: `python -m IPython` versus `python -m IPython x.py`. */
const PYTHON_REPL_MODULES = ["IPython", "ptpython", "bpython"];

const pythonRule = interpreter(PYTHON, (args, walked) => {
	if (walked.interactive || walked.at === undefined) return false;
	const at = walked.at;
	if (args[at] === "-m") {
		const module = args[at + 1] ?? "";
		if (PYTHON_PROMPT_MODULES.includes(module)) return true;
		return (
			PYTHON_REPL_MODULES.includes(module) &&
			positionals(args, [], at + 2).length === 0
		);
	}
	// Framework shells: `python manage.py shell`.
	if (
		/(^|[\\/])manage\.py$/.test(args[at]) &&
		["shell", "dbshell", "shell_plus"].includes(args[at + 1] ?? "")
	) {
		return !has(args, "-c", "--command");
	}
	return false;
});

const NODE: Spec = {
	runs: [
		"-e",
		"--eval",
		"-p",
		"--print",
		"-v",
		"--version",
		"-h",
		"--help",
		"--v8-options",
		"-c",
		"--check",
		"--test",
		"--run",
		"--completion-bash",
	],
	interactive: ["-i", "--interactive"],
	values: [
		"-r",
		"--require",
		"--import",
		"--loader",
		"--experimental-loader",
		"--conditions",
		"-C",
		"--env-file",
		"--input-type",
		"--title",
		"--inspect-port",
	],
	positional: "runs",
	dash: true,
};

const SHELL_SPEC: Spec = {
	runs: ["--version", "--help"],
	interactive: ["-i", "-s"],
	values: ["-o", "+o", "-O", "+O", "--rcfile", "--init-file"],
	positional: "runs",
	clusterInteractive: "is",
};

const shellRule: Rule = (args, words) => {
	if (words.inputGiven) return undefined;
	// `bash -c '...'`, `bash -lc '...'`: what the string runs, interactive flag or not.
	for (let i = 1; i < args.length; i++) {
		const word = args[i];
		if (word === "--" || !word.startsWith("-")) break;
		if (word === "-c" || /^-[A-Za-z]*c[A-Za-z]*$/.test(word)) {
			const inner = args[i + 1];
			return inner === undefined ? undefined : { inner, dialect: "posix" };
		}
		if (SHELL_SPEC.values?.includes(word)) i++;
	}
	return interactiveIf(walk(args, SHELL_SPEC).interactive, "shell");
};

const PWSH: Spec = {
	runs: [
		"-c",
		"-command",
		"-com",
		"-comm",
		"-comma",
		"-comman",
		"-cwa",
		"-commandwithargs",
		"-f",
		"-file",
		"-fi",
		"-fil",
		"-e",
		"-ec",
		"-enc",
		"-encodedcommand",
		"-v",
		"-version",
		"-h",
		"-help",
		"-?",
		"/?",
	],
	interactive: ["-noe", "-noex", "-noexi", "-noexit"],
	values: [
		"-ex",
		"-ep",
		"-executionpolicy",
		"-wd",
		"-workingdirectory",
		"-w",
		"-windowstyle",
		"-o",
		"-of",
		"-outputformat",
		"-if",
		"-inputformat",
		"-config",
		"-configurationname",
		"-settingsfile",
		"-settings",
		"-custompipename",
		"-psconsolefile",
	],
	positional: "runs",
	caseless: true,
};

const pwshRule: Rule = (args, words) => {
	if (words.inputGiven) return undefined;
	const walked = walk(args, PWSH);
	if (walked.interactive) return { kind: "shell" };
	const at = walked.at;
	if (at === undefined) return undefined;
	const option = args[at].toLowerCase();
	const value = args[at + 1];
	if (
		value === "-" &&
		/^-(c|com|comm|comma|comman|command|f|fi|fil|file)$/.test(option)
	) {
		return { kind: "shell" };
	}
	if (/^-c(o(m(m(a(n(d)?)?)?)?)?)?$/.test(option) && value !== undefined) {
		return { inner: args.slice(at + 1).join(" "), dialect: "powershell" };
	}
	return undefined;
};

const cmdRule: Rule = (args, words) => {
	if (words.inputGiven) return undefined;
	for (let i = 1; i < args.length; i++) {
		const word = args[i].toLowerCase();
		if (word === "/?") return undefined;
		if (word.startsWith("/k")) return { kind: "shell" };
		if (word.startsWith("/c")) {
			const rest = [args[i].slice(2), ...args.slice(i + 1)]
				.filter(Boolean)
				.join(" ");
			return rest ? { inner: rest, dialect: "cmd" } : undefined;
		}
		if (!word.startsWith("/")) return undefined;
	}
	return { kind: "shell" };
};

const wslRule: Rule = (args, words) => {
	if (words.inputGiven) return undefined;
	const values = [
		"-d",
		"--distribution",
		"-u",
		"--user",
		"--cd",
		"--shell-type",
	];
	for (let i = 1; i < args.length; i++) {
		const word = args[i];
		if (word === "-e" || word === "--exec" || word === "--") {
			const rest = args.slice(i + 1).join(" ");
			return rest ? { inner: rest, dialect: "posix" } : { kind: "shell" };
		}
		if (word === "--debug-shell") return { kind: "shell" };
		if (values.includes(word)) {
			i++;
			continue;
		}
		if (word.startsWith("-")) return undefined;
		return { inner: args.slice(i).join(" "), dialect: "posix" };
	}
	return { kind: "shell" };
};

const SSH_VALUES = [
	"-b",
	"-c",
	"-D",
	"-E",
	"-e",
	"-F",
	"-I",
	"-i",
	"-J",
	"-L",
	"-l",
	"-m",
	"-O",
	"-o",
	"-p",
	"-Q",
	"-R",
	"-S",
	"-W",
	"-w",
	"-B",
	"-P",
];

const sshRule: Rule = (args, words, ctx) => {
	if (words.inputGiven) return undefined;
	if (has(args, "-V", "-G", "-N", "-W", "-O", "-Q", "-f")) return undefined;
	const places = positionals(args, SSH_VALUES);
	if (places.length === 0) return undefined;
	if (places.length === 1) {
		// Git hosts answer with a greeting and close: `ssh -T git@github.com`.
		return interactiveIf(!/^(git|hg)@/.test(args[places[0]]), "remote");
	}
	// Flags that take no value, so a cluster of them can ask for a terminal: `-tt`, `-At`.
	const tty = args.some(
		(a) => /^-[46AaCfGgKkMNnqsTtVvXxYy]+$/.test(a) && a.includes("t"),
	);
	return {
		inner: args.slice(places[1]).join(" "),
		dialect: "posix",
		terminal: ctx.terminal && tty,
	};
};

const sftpRule: Rule = (args, words) => {
	if (words.inputGiven || has(args, "-b")) return undefined;
	const values = [
		"-b",
		"-F",
		"-i",
		"-o",
		"-P",
		"-R",
		"-B",
		"-c",
		"-D",
		"-J",
		"-l",
		"-S",
		"-s",
		"-X",
	];
	const places = positionals(args, values);
	if (places.length !== 1) return undefined;
	// `sftp host:path` fetches the file and exits.
	return interactiveIf(
		!/^(\[[^\]]+\]|[^:]+):./.test(args[places[0]]),
		"remote",
	);
};

const sqliteRule: Rule = (args, words) => {
	if (words.inputGiven) return undefined;
	if (has(args, "-version", "--version", "-help", "--help", "-c", "-s"))
		return undefined;
	const values = [
		"-cmd",
		"--cmd",
		"-init",
		"--init",
		"-separator",
		"--separator",
		"-newline",
		"--newline",
		"-nullvalue",
		"--nullvalue",
		"-vfs",
	];
	return interactiveIf(positionals(args, values).length < 2, "database");
};

/** Images whose default command is a shell or an interpreter: `docker run -it ubuntu`. */
const PROMPT_IMAGES = new Set([
	"ubuntu",
	"debian",
	"alpine",
	"busybox",
	"fedora",
	"centos",
	"rockylinux",
	"almalinux",
	"archlinux",
	"amazonlinux",
	"opensuse/leap",
	"opensuse/tumbleweed",
	"python",
	"pypy",
	"node",
	"ruby",
	"php",
	"golang",
	"rust",
	"gcc",
	"julia",
	"r-base",
	"haskell",
	"elixir",
	"erlang",
	"clojure",
	"bash",
	"powershell",
	"mcr.microsoft.com/powershell",
]);

function imageBase(image: string): string {
	const withoutTag = image.replace(/@.*$/, "").replace(/:[^/]*$/, "");
	const parts = withoutTag.split("/");
	const pair = parts.slice(-2).join("/");
	if (PROMPT_IMAGES.has(withoutTag)) return withoutTag;
	return PROMPT_IMAGES.has(pair) ? pair : (parts.at(-1) ?? "");
}

const DOCKER_RUN_VALUES = [
	"-e",
	"--env",
	"--env-file",
	"-v",
	"--volume",
	"-p",
	"--publish",
	"--name",
	"-w",
	"--workdir",
	"--network",
	"--net",
	"-u",
	"--user",
	"--entrypoint",
	"--mount",
	"-l",
	"--label",
	"--add-host",
	"--cpus",
	"-m",
	"--memory",
	"--platform",
	"--restart",
	"-h",
	"--hostname",
	"--device",
	"--gpus",
	"--shm-size",
	"--ulimit",
	"--cap-add",
	"--cap-drop",
	"--dns",
	"--log-driver",
	"--log-opt",
	"--pid",
	"--ipc",
	"--security-opt",
	"--tmpfs",
	"--link",
	"--expose",
	"--runtime",
	"--isolation",
	"--stop-signal",
	"--pull",
	"--detach-keys",
	"--cidfile",
	"--group-add",
	"--volumes-from",
	"--uts",
	"--userns",
	"--cgroupns",
];

const shortFlag = (args: readonly string[], letter: string, long: string) =>
	args.some(
		(a) =>
			a === long ||
			a === `${long}=true` ||
			(/^-[A-Za-z]+$/.test(a) && a.includes(letter)),
	);

const dockerRule: Rule = (args, words, ctx) => {
	if (words.inputGiven) return undefined;
	// The subcommand, after the global options (`docker --context x exec ...`).
	const globals = [
		"--context",
		"-c",
		"-H",
		"--host",
		"--config",
		"-l",
		"--log-level",
	];
	let i = 1;
	while (i < args.length && args[i].startsWith("-")) {
		if (globals.includes(args[i])) i++;
		i++;
	}
	let sub = args[i];
	if (sub === "compose") {
		const at = args.findIndex((a, j) => j > i && !a.startsWith("-"));
		const verb = args[at];
		if (verb !== "exec" && verb !== "run") return undefined;
		// Compose gives exec and run a terminal unless told not to.
		if (has(args, "-T", "--no-TTY", "-d", "--detach")) return undefined;
		const values = [
			"-e",
			"--env",
			"-u",
			"--user",
			"-w",
			"--workdir",
			"--index",
			"-p",
			"--publish",
			"-v",
			"--volume",
			"--name",
			"--entrypoint",
			"-l",
			"--label",
		];
		const places = positionals(args, values, at + 1);
		if (places.length < 2) return undefined;
		return {
			inner: args.slice(places[1]).join(" "),
			dialect: "posix",
			terminal: ctx.terminal,
		};
	}
	if (sub === "container") {
		i = args.findIndex((a, j) => j > i && !a.startsWith("-"));
		sub = args[i];
	}
	if (sub === "attach")
		return interactiveIf(!has(args, "--no-stdin"), "container");
	if (sub === "start")
		return interactiveIf(
			shortFlag(args.slice(i + 1), "i", "--interactive"),
			"container",
		);
	if (sub !== "run" && sub !== "exec") return undefined;
	const rest = args.slice(i + 1);
	const values =
		sub === "exec"
			? [
					"-e",
					"--env",
					"--env-file",
					"-u",
					"--user",
					"-w",
					"--workdir",
					"--detach-keys",
				]
			: DOCKER_RUN_VALUES;
	// Only the options before the image or container count.
	const places = positionals(["docker", ...rest], values);
	if (places.length === 0) return undefined;
	const options = rest.slice(0, places[0] - 1);
	if (
		!shortFlag(options, "i", "--interactive") ||
		shortFlag(options, "d", "--detach")
	)
		return undefined;
	const tty = shortFlag(options, "t", "--tty");
	if (places.length === 1) {
		return interactiveIf(
			sub === "run" && PROMPT_IMAGES.has(imageBase(rest[places[0] - 1])),
			"container",
		);
	}
	return {
		inner: rest.slice(places[1] - 1).join(" "),
		dialect: "posix",
		terminal: ctx.terminal && tty,
	};
};

const kubectlRule: Rule = (args, words, ctx) => {
	if (words.inputGiven) return undefined;
	const sub = firstWord(args);
	if (sub !== "exec" && sub !== "run" && sub !== "attach" && sub !== "debug")
		return undefined;
	const dashDash = args.indexOf("--");
	const before = dashDash === -1 ? args : args.slice(0, dashDash);
	if (!shortFlag(before, "i", "--stdin")) return undefined;
	if (sub === "attach") return { kind: "container" };
	const tty = shortFlag(before, "t", "--tty");
	if (dashDash !== -1 && dashDash + 1 < args.length) {
		return {
			inner: args.slice(dashDash + 1).join(" "),
			dialect: "posix",
			terminal: ctx.terminal && tty,
		};
	}
	if (sub === "run" || sub === "debug") {
		const image = before
			.find((a) => a.startsWith("--image="))
			?.slice("--image=".length);
		return interactiveIf(
			image !== undefined && PROMPT_IMAGES.has(imageBase(image)),
			"container",
		);
	}
	return undefined;
};

/** Is the git subcommand going to open an editor? */
const gitRule: Rule = (args, _words, ctx) => {
	const values = [
		"-C",
		"-c",
		"--git-dir",
		"--work-tree",
		"--namespace",
		"--exec-path",
		"--super-prefix",
		"--config-env",
	];
	let i = 1;
	let editorSet = Boolean(
		ctx.env.GIT_EDITOR || ctx.env.EDITOR || ctx.env.VISUAL,
	);
	let sequenceEditorSet = Boolean(ctx.env.GIT_SEQUENCE_EDITOR) || editorSet;
	while (i < args.length && args[i].startsWith("-")) {
		if (args[i] === "-c") {
			const setting = (args[i + 1] ?? "").toLowerCase();
			if (setting.startsWith("core.editor="))
				editorSet = sequenceEditorSet = true;
			if (setting.startsWith("sequence.editor=")) sequenceEditorSet = true;
		}
		if (values.includes(args[i])) i++;
		i++;
	}
	const sub = args[i];
	const rest = args.slice(i + 1);
	const short = (letter: string) =>
		rest.some((a) => /^-[A-Za-z]+$/.test(a) && a.includes(letter));
	let opens = false;
	switch (sub) {
		case "commit":
			opens =
				has(rest, "-e", "--edit") ||
				!(
					short("m") ||
					short("F") ||
					short("C") ||
					has(
						rest,
						"--message",
						"--file",
						"--reuse-message",
						"--no-edit",
						"--fixup",
						"--dry-run",
						"-h",
						"--help",
					)
				);
			break;
		case "tag":
			opens =
				(short("a") ||
					short("s") ||
					has(rest, "--annotate", "--sign", "-u", "--local-user")) &&
				!(
					short("m") ||
					short("F") ||
					has(
						rest,
						"--message",
						"--file",
						"-d",
						"--delete",
						"-l",
						"--list",
						"-v",
						"--verify",
					)
				);
			break;
		case "merge":
			opens = has(rest, "-e", "--edit");
			break;
		case "rebase":
			return interactiveIf(
				(has(rest, "--interactive") || short("i")) && !sequenceEditorSet,
				"git",
			);
		case "add":
			return interactiveIf(
				has(rest, "--interactive", "--patch", "--edit") ||
					short("i") ||
					short("p") ||
					short("e"),
				"git",
			);
		case "difftool":
			return interactiveIf(
				!has(rest, "-y", "--no-prompt", "--tool-help", "-h"),
				"git",
			);
		case "mergetool":
			return interactiveIf(!has(rest, "--tool-help", "-h"), "git");
		default:
			return undefined;
	}
	return interactiveIf(opens && !editorSet, "git");
};

const manRule: Rule = (args, words, ctx) => {
	if (!ctx.terminal || words.outputTaken) return undefined;
	if (ctx.env.MANPAGER || ctx.env.PAGER) return undefined;
	if (
		has(
			args,
			"-f",
			"-k",
			"-w",
			"--where",
			"--path",
			"-h",
			"--help",
			"-V",
			"--version",
			"-P",
			"--pager",
			"-t",
			"-T",
			"--troff",
			"-Tutf8",
		)
	) {
		return undefined;
	}
	return interactiveIf(positionals(args).length > 0, "pager");
};

const pagerRule =
	(quitsOnShort: readonly string[] = []): Rule =>
	(args, words, ctx) => {
		if (!ctx.terminal || words.outputTaken) return undefined;
		// `-F` quits when the text fits the screen, which needs a known terminal.
		const knownScreen = !["", "unknown", "dumb"].includes(
			ctx.env.TERM ?? "xterm",
		);
		return interactiveIf(
			!(knownScreen && has(spread(args), ...quitsOnShort)),
			"pager",
		);
	};

const editorRule =
	(batch: readonly string[]): Rule =>
	(args) => {
		if (has(args, "--version", "-h", "--help", "-V", ...batch))
			return undefined;
		// A scripted vim that quits: `vim +PlugInstall +qall`, `-c 'wq'`.
		const quits =
			/(^|[|\s])(q|qa|qall|quit|wq|wqa|wqall|x|xa|xall|exit|cq)!?\s*$/;
		const scripted = args.some(
			(a, i) =>
				(a.startsWith("+") && quits.test(a.slice(1))) ||
				((args[i - 1] === "-c" || args[i - 1] === "--cmd") && quits.test(a)),
		);
		return interactiveIf(!scripted, "editor");
	};

const screenRule =
	(oneShot: readonly string[]): Rule =>
	(args, words, ctx) => {
		if (!ctx.terminal || words.outputTaken) return undefined;
		return interactiveIf(!has(spread(args), ...oneShot), "screen");
	};

const tmuxRule: Rule = (args, _words, ctx) => {
	if (!ctx.terminal) return undefined;
	const sub = firstWord(args);
	if (sub === undefined) return interactiveIf(!has(args, "-V", "-h"), "screen");
	if (["attach", "attach-session", "a", "at"].includes(sub))
		return { kind: "screen" };
	if (["new", "new-session"].includes(sub))
		return interactiveIf(!has(spread(args), "-d"), "screen");
	return undefined;
};

const gnuScreenRule: Rule = (args, _words, ctx) => {
	if (!ctx.terminal) return undefined;
	if (
		has(
			args,
			"-ls",
			"-list",
			"-v",
			"-X",
			"-Q",
			"-h",
			"--help",
			"-wipe",
			"-version",
		)
	)
		return undefined;
	const flags = spread(args);
	if (has(flags, "-d") && has(flags, "-m")) return undefined;
	return { kind: "screen" };
};

const debuggerRule =
	(batch: readonly string[], commandOptions: readonly string[]): Rule =>
	(args, words) => {
		if (words.inputGiven || has(args, ...batch)) return undefined;
		// A command list that ends by quitting: `gdb -ex run -ex bt -ex quit ./prog`.
		const quits = args.some(
			(a, i) =>
				commandOptions.includes(args[i - 1] ?? "") &&
				/^(q|quit|exit|kill)\b/.test(a),
		);
		return interactiveIf(!quits, "debugger");
	};

const RULES: Record<string, Rule> = {
	// Interpreters
	python: pythonRule,
	ipython: interpreter({
		runs: ["-c", "-m", "--version", "-h", "--help", "--help-all"],
		interactive: ["-i"],
		positional: "runs",
	}),
	bpython: interpreter({
		runs: ["-c", "--version", "-h", "--help"],
		interactive: ["-i"],
		positional: "runs",
	}),
	ptpython: interpreter({
		runs: ["--version", "-h", "--help"],
		interactive: ["-i"],
		positional: "runs",
	}),
	node: interpreter(
		NODE,
		(args, walked) =>
			!walked.interactive &&
			walked.at !== undefined &&
			args[walked.at] === "inspect",
	),
	"ts-node": interpreter(NODE),
	tsx: interpreter({
		runs: ["-e", "--eval", "-p", "--print", "-v", "--version", "-h", "--help"],
		positional: "runs",
	}),
	deno: subcommand("interpreter", ["repl"], true),
	bun: subcommand("interpreter", ["repl"]),
	ruby: interpreter({
		runs: ["-e", "-v", "--version", "-h", "--help", "-y", "--yydebug"],
		values: ["-I", "-r", "-E", "-C", "-F", "--encoding"],
		positional: "runs",
		dash: true,
		clusterRuns: "e",
	}),
	irb: interpreter({
		runs: ["-v", "--version", "-h", "--help"],
		positional: "runs",
	}),
	pry: unless("interpreter", [
		"-v",
		"--version",
		"-h",
		"--help",
		"-e",
		"--exec",
	]),
	rails: subcommand("interpreter", ["console", "c", "dbconsole", "db"]),
	flask: subcommand("interpreter", ["shell"]),
	php: interpreter(
		{
			runs: [
				"-r",
				"-f",
				"-v",
				"--version",
				"-h",
				"--help",
				"-m",
				"-i",
				"--info",
				"-S",
				"--ini",
				"-l",
				"--lint",
				"-s",
				"-w",
				"--rf",
				"--rc",
				"--re",
				"--rz",
				"--ri",
			],
			interactive: ["-a", "--interactive"],
			values: ["-c", "-d", "-z", "-t"],
			positional: "runs",
			dash: true,
		},
		// `php artisan tinker`
		(args, walked) =>
			!walked.interactive &&
			walked.at !== undefined &&
			/(^|[\\/])artisan$/.test(args[walked.at]) &&
			args[walked.at + 1] === "tinker" &&
			!has(args, "--execute"),
	),
	perl: interpreter(
		{
			runs: ["-e", "-E", "-v", "-V", "-h", "-c", "-n", "-p"],
			values: ["-I", "-M", "-m", "-x", "-l", "-0", "-C"],
			positional: "runs",
			dash: true,
			clusterRuns: "eEnp",
		},
		// The debugger: `perl -d x.pl`, `perl -de0`.
		(args) => args.some((a) => /^-d($|[:e])/.test(a)),
	),
	lua: interpreter({
		runs: ["-e", "-v", "-h", "--help"],
		interactive: ["-i"],
		values: ["-l"],
		positional: "runs",
		dash: true,
	}),
	r: unless("interpreter", [
		"CMD",
		"-e",
		"-f",
		"--file",
		"--version",
		"-h",
		"--help",
		"-g",
		"--slave",
		"--no-echo",
	]),
	rterm: unless("interpreter", [
		"-e",
		"-f",
		"--file",
		"--version",
		"-h",
		"--help",
	]),
	julia: interpreter({
		runs: [
			"-e",
			"-E",
			"--eval",
			"--print",
			"-v",
			"--version",
			"-h",
			"--help",
			"--help-hidden",
		],
		interactive: ["-i"],
		values: [
			"-p",
			"-t",
			"--threads",
			"-J",
			"-L",
			"-C",
			"--project",
			"--procs",
			"--sysimage",
			"--load",
		],
		positional: "runs",
		dash: true,
	}),
	octave: interpreter({
		runs: ["--eval", "-v", "--version", "-h", "--help"],
		interactive: ["--persist"],
		values: [
			"-p",
			"--path",
			"--exec-path",
			"--image-path",
			"--info-file",
			"--info-program",
		],
		positional: "runs",
	}),
	ghci: unless("interpreter", [
		"-e",
		"--version",
		"--numeric-version",
		"--help",
		"-?",
	]),
	stack: subcommand("interpreter", ["ghci", "repl"]),
	cabal: subcommand("interpreter", ["repl", "v2-repl", "new-repl", "v1-repl"]),
	iex: unless("interpreter", ["-v", "--version", "-h", "--help"]),
	erl: unless("interpreter", ["-noshell", "-noinput", "-detached", "-version"]),
	lein: subcommand("interpreter", ["repl"]),
	clojure: unless("interpreter", [
		"-X",
		"-T",
		"-e",
		"-m",
		"-P",
		"--version",
		"-h",
		"--help",
		"-Sdescribe",
		"-Spath",
		"-Stree",
		"-version",
	]),
	clj: unless("interpreter", [
		"-X",
		"-T",
		"-e",
		"-m",
		"-P",
		"--version",
		"-h",
		"--help",
		"-Sdescribe",
		"-Spath",
		"-Stree",
		"-version",
	]),
	sbt: subcommand(
		"interpreter",
		["console", "consoleQuick", "consoleProject", "shell"],
		true,
	),
	scala: subcommand("interpreter", ["repl", "console"], true),
	kotlinc: interpreter({
		runs: ["-script", "-e", "-expression", "-version", "-help", "-h", "-d"],
		positional: "runs",
	}),
	jshell: interpreter({
		runs: ["--version", "-version", "-h", "--help", "-?"],
		positional: "runs",
	}),
	swift: subcommand("interpreter", ["repl"], true),
	dotnet: (args, words) => {
		if (words.inputGiven || firstWord(args) !== "fsi") return undefined;
		const after = args.slice(args.indexOf("fsi") + 1);
		return interactiveIf(
			!after.some(
				(a) =>
					!a.startsWith("-") ||
					["--help", "-h", "--version", "--exec"].includes(a),
			),
			"interpreter",
		);
	},
	csharprepl: unless("interpreter", ["-v", "--version", "-h", "--help", "-?"]),
	ocaml: interpreter({
		runs: ["-version", "-vnum", "-help", "--help", "-e"],
		values: ["-I", "-open", "-init"],
		positional: "runs",
	}),
	utop: unless("interpreter", ["-version", "-help", "--help"]),
	guile: interpreter({
		runs: ["-c", "-s", "-v", "--version", "-h", "--help", "-e"],
		values: ["-l", "-L", "-x", "-C"],
		positional: "runs",
	}),
	racket: interpreter({
		runs: [
			"-e",
			"-v",
			"--version",
			"-h",
			"--help",
			"-f",
			"-r",
			"-t",
			"-l",
			"-k",
			"-p",
		],
		interactive: ["-i", "--repl"],
		positional: "runs",
	}),
	sbcl: unless("interpreter", [
		"--script",
		"--non-interactive",
		"--version",
		"--help",
		"--eval",
	]),
	bc: interpreter({
		runs: ["-v", "--version", "-h", "--help"],
		positional: "runs",
	}),
	dc: interpreter({
		runs: [
			"-e",
			"--expression",
			"-f",
			"--file",
			"-V",
			"--version",
			"-h",
			"--help",
		],
		positional: "runs",
	}),
	jupyter: subcommand("interpreter", ["console"]),

	// Shells inside the shell
	bash: shellRule,
	sh: shellRule,
	dash: shellRule,
	zsh: shellRule,
	ksh: shellRule,
	mksh: shellRule,
	ash: shellRule,
	tcsh: shellRule,
	csh: shellRule,
	fish: (args, words, ctx) => {
		if (has(args, "-C", "--init-command") && !has(args, "-c", "--command"))
			return { kind: "shell" };
		return shellRule(
			args.map((a) => (a === "--command" ? "-c" : a)),
			words,
			ctx,
		);
	},
	pwsh: pwshRule,
	powershell: pwshRule,
	"pwsh-preview": pwshRule,
	cmd: cmdRule,
	wsl: wslRule,
	su: unless("shell", ["-c", "--command", "-h", "--help", "-V", "--version"]),
	"nix-shell": unless("shell", ["--run", "--command", "--help", "--version"]),
	nix: (args) => {
		const sub = firstWord(args);
		if (sub !== "develop" && sub !== "shell") return undefined;
		return interactiveIf(!has(args, "-c", "--command", "--help"), "shell");
	},
	poetry: subcommand("shell", ["shell"]),
	pipenv: subcommand("shell", ["shell"]),
	hatch: subcommand("shell", ["shell"]),
	pixi: subcommand("shell", ["shell"]),
	devbox: subcommand("shell", ["shell"]),

	// Remote sessions
	ssh: sshRule,
	mosh: (args) =>
		interactiveIf(
			positionals(args, [
				"-p",
				"--port",
				"--ssh",
				"--server",
				"--client",
				"--predict",
			]).length === 1,
			"remote",
		),
	telnet: (_args, words) => interactiveIf(!words.inputGiven, "remote"),
	ftp: (args, words) =>
		interactiveIf(
			!words.inputGiven && !args.some((a) => a.toLowerCase().startsWith("-s:")),
			"remote",
		),
	sftp: sftpRule,
	vagrant: (args) =>
		interactiveIf(
			firstWord(args) === "ssh" &&
				!has(args, "-c", "--command", "-h", "--help"),
			"remote",
		),
	"enter-pssession": () => ({ kind: "remote" }),
	etsn: () => ({ kind: "remote" }),
	nslookup: (args, words, ctx) => {
		if (words.inputGiven) return undefined;
		// `-version` prints, then drops into the prompt when there is a terminal.
		if (!ctx.terminal && has(args, "-version")) return undefined;
		const first = args.slice(1).find((a) => !a.startsWith("-") || a === "-");
		return interactiveIf(first === undefined || first === "-", "remote");
	},
	netsh: (args, words) =>
		interactiveIf(!words.inputGiven && args.length === 1, "shell"),
	wmic: (args, words) =>
		interactiveIf(!words.inputGiven && args.length === 1, "shell"),
	diskpart: (args, words) =>
		interactiveIf(
			!words.inputGiven && !args.some((a) => a.toLowerCase() === "/s"),
			"shell",
		),

	// Database clients
	sqlite3: sqliteRule,
	duckdb: sqliteRule,
	mysql: unless("database", [
		"-e",
		"--execute",
		"-V",
		"--version",
		"--help",
		"-?",
	]),
	mariadb: unless("database", [
		"-e",
		"--execute",
		"-V",
		"--version",
		"--help",
		"-?",
	]),
	psql: unless(
		"database",
		[
			"-c",
			"--command",
			"-f",
			"--file",
			"-l",
			"--list",
			"-V",
			"--version",
			"-?",
			"--help",
		],
		{ clusters: true },
	),
	mongosh: (args, words) =>
		interactiveIf(
			!words.inputGiven &&
				!has(args, "--eval", "-f", "--file", "--version", "--help", "-h") &&
				!args.some((a) => /\.m?js$/.test(a)),
			"database",
		),
	mongo: (args, words) =>
		interactiveIf(
			!words.inputGiven &&
				!has(args, "--eval", "--version", "--help", "-h") &&
				!args.some((a) => /\.m?js$/.test(a)),
			"database",
		),
	"redis-cli": (args, words) => {
		if (words.inputGiven) return undefined;
		const oneShot = [
			"-v",
			"--version",
			"--help",
			"--scan",
			"--bigkeys",
			"--memkeys",
			"--hotkeys",
			"--stat",
			"--latency",
			"--latency-history",
			"--latency-dist",
			"--pipe",
			"-x",
			"--rdb",
			"--eval",
			"--functions-rdb",
			"--cluster",
		];
		if (has(args, ...oneShot)) return undefined;
		const values = [
			"-h",
			"-p",
			"-a",
			"-n",
			"-u",
			"--user",
			"--pass",
			"-s",
			"-r",
			"-i",
			"-d",
			"--cacert",
			"--cert",
			"--key",
			"--sni",
		];
		return interactiveIf(positionals(args, values).length === 0, "database");
	},
	sqlcmd: (args, words) => {
		if (words.inputGiven || has(args, "-Q", "-i", "-?", "--version", "--help"))
			return undefined;
		const values = ["-S", "-U", "-P", "-d", "-q", "-H", "-l", "-t", "-o", "-W"];
		return interactiveIf(positionals(args, values).length === 0, "database");
	},
	cqlsh: unless("database", [
		"-e",
		"--execute",
		"-f",
		"--file",
		"--version",
		"-h",
		"--help",
	]),
	"clickhouse-client": unless("database", [
		"-q",
		"--query",
		"--queries-file",
		"--version",
		"-h",
		"--help",
		"-V",
	]),

	// Editors
	vim: editorRule(["-es", "-Es", "-s", "--headless"]),
	vi: editorRule(["-es", "-Es", "-s"]),
	nvim: editorRule(["-es", "-Es", "--headless", "-l"]),
	view: editorRule([]),
	vimdiff: editorRule([]),
	ex: editorRule(["-s", "-es", "-Es"]),
	nano: editorRule([]),
	pico: editorRule([]),
	micro: editorRule(["-plugin", "-options"]),
	emacs: editorRule([
		"--batch",
		"-batch",
		"--script",
		"-script",
		"--daemon",
		"--bg-daemon",
		"--fg-daemon",
	]),
	joe: editorRule([]),
	mcedit: editorRule([]),
	kak: editorRule(["-l", "-p", "-f", "-d"]),
	hx: editorRule(["--health", "-g", "--grammar"]),
	helix: editorRule(["--health", "-g", "--grammar"]),
	ed: (args, words) =>
		interactiveIf(
			!words.inputGiven && !has(args, "--version", "-V", "-h", "--help"),
			"editor",
		),
	edit: (args, _words, ctx) =>
		interactiveIf(
			ctx.dialect !== "posix" && !has(args, "/?", "--help", "-h", "--version"),
			"editor",
		),
	sudoedit: editorRule([]),

	// Pagers and full-screen programs: only on a screen
	less: pagerRule(["-F", "--quit-if-one-screen", "-V", "--version", "--help"]),
	most: pagerRule(["-V", "--version"]),
	// util-linux `more` with a file and no terminal still reads its keys from
	// standard input, so it waits on an open pipe once the file is printed,
	// wherever its output goes; on a screen a short file ends by itself.
	more: (args, words, ctx) =>
		interactiveIf(
			!ctx.terminal &&
				ctx.dialect === "posix" &&
				!words.inputGiven &&
				positionals(args).length > 0 &&
				!has(args, "-V", "--version", "-h", "--help"),
			"pager",
		),
	pg: pagerRule([]),
	man: manRule,
	info: (args, words, ctx) =>
		has(
			args,
			"-o",
			"--output",
			"--subnodes",
			"-h",
			"--help",
			"--version",
			"-w",
			"--where",
			"--location",
		)
			? undefined
			: pagerRule()(args, words, ctx),
	top: screenRule(["-b", "-l", "-n", "-v", "-h", "-V"]),
	htop: screenRule(["-h", "--help", "-V", "--version"]),
	btop: screenRule(["-h", "--help", "-v", "--version"]),
	atop: screenRule(["-w", "-r", "-V", "-h"]),
	glances: screenRule([
		"--stdout",
		"--stdout-csv",
		"--stdout-json",
		"-w",
		"--webserver",
		"-s",
		"--server",
		"-V",
		"--version",
		"-h",
		"--help",
		"--export",
	]),
	nvtop: screenRule(["-v", "--version", "-h", "--help"]),
	iftop: screenRule(["-t", "-h"]),
	iotop: screenRule(["-b", "--batch", "-h", "--help", "--version"]),
	nethogs: screenRule(["-t", "-h", "-V"]),
	nmon: screenRule(["-f", "-F", "-h"]),
	k9s: (args, words, ctx) =>
		firstWord(args)
			? undefined
			: screenRule(["-h", "--help", "-v", "--version"])(args, words, ctx),
	lazygit: screenRule(["-v", "--version", "-h", "--help"]),
	lazydocker: screenRule(["-v", "--version", "-h", "--help"]),
	ranger: screenRule(["--version", "-h", "--help", "--copy-config"]),
	mc: screenRule(["-V", "--version", "-h", "--help", "-F", "--datadir-info"]),
	nnn: screenRule(["-V", "-h"]),
	ncdu: screenRule(["-o", "-v", "-h", "--help", "--version"]),
	tig: screenRule(["-v", "--version", "-h", "--help"]),
	tmux: tmuxRule,
	screen: gnuScreenRule,

	// Debuggers
	gdb: debuggerRule(
		[
			"-batch",
			"--batch",
			"--version",
			"-v",
			"--help",
			"-h",
			"--configuration",
			"-x",
			"--command",
		],
		["-ex", "--eval-command"],
	),
	lldb: debuggerRule(
		["-b", "--batch", "--version", "-v", "-h", "--help", "-s", "--source"],
		["-o", "--one-line"],
	),
	jdb: unless("debugger", ["-version", "-help", "-h", "-?"]),
	pdb: unless("debugger", ["-h", "--help"]),
	dlv: (args) => {
		const sub = firstWord(args);
		return interactiveIf(
			["debug", "exec", "attach", "test", "core", "replay"].includes(
				sub ?? "",
			) && !has(args, "--headless", "-h", "--help"),
			"debugger",
		);
	},

	// Version control and containers
	git: gitRule,
	docker: dockerRule,
	podman: dockerRule,
	nerdctl: dockerRule,
	"docker-compose": (args, words, ctx) =>
		dockerRule(["docker", "compose", ...args.slice(1)], words, ctx),
	kubectl: kubectlRule,
	oc: kubectlRule,
};

/** Names that are one program spelt several ways. */
function canonical(name: string): string {
	if (/^(python|pythonw|pypy)(\d+(\.\d+)*t?)?$/.test(name) || name === "py")
		return "python";
	if (/^ipython\d?$/.test(name)) return "ipython";
	if (name === "nodejs") return "node";
	if (/^lua(jit|\d(\.\d)?)?$/.test(name)) return "lua";
	if (name === "valkey-cli") return "redis-cli";
	return name;
}

// ---------------------------------------------------------------------------
// Wrappers: what they run is what counts
// ---------------------------------------------------------------------------

/** Peel what only sets up the command: `sudo -u x`, `env A=b`, `time`, `uv run`. */
function unwrap(
	args: string[],
	ctx: Ctx,
): { args: string[] } | { verdict: Verdict } {
	let list = args;
	const skipOptions = (values: readonly string[], from = 1): number => {
		let i = from;
		while (i < list.length && list[i].startsWith("-") && list[i] !== "--") {
			if (values.includes(list[i])) i++;
			i++;
		}
		if (list[i] === "--") i++;
		return i;
	};
	for (let guard = 0; guard < 8 && list.length > 0; guard++) {
		const first = list[0];
		// `A=b cmd`: a variable for one command, and one that may matter (GIT_EDITOR, PAGER).
		if (ctx.dialect === "posix" && /^[A-Za-z_][A-Za-z0-9_]*=/.test(first)) {
			const eq = first.indexOf("=");
			ctx.env[first.slice(0, eq)] = first.slice(eq + 1);
			list = list.slice(1);
			continue;
		}
		if (first === "{" || first === "}" || first === "!") {
			list = list.slice(1);
			continue;
		}
		const name = programName(first);
		switch (name) {
			case "command":
			case "builtin":
			case "exec":
			case "noglob":
			case "nocorrect":
			case "call":
			case "winpty":
			case "unbuffer":
			case "dotenv":
			case "xvfb-run":
			case "dbus-run-session":
				list = list.slice(skipOptions(["-a", "-n", "-s", "-e", "-c"]));
				continue;
			case "cross-env": {
				let i = 1;
				while (i < list.length && list[i].includes("=")) i++;
				list = list.slice(i);
				continue;
			}
			case "time":
				list = list.slice(skipOptions(["-f", "-o", "--format", "--output"]));
				continue;
			case "nice":
				list = list.slice(skipOptions(["-n", "--adjustment"]));
				continue;
			case "ionice":
				list = list.slice(
					skipOptions(["-c", "-n", "-p", "-P", "-u", "--class", "--classdata"]),
				);
				continue;
			case "stdbuf":
				list = list.slice(skipOptions(["-i", "-o", "-e"]));
				continue;
			case "taskset":
			case "chrt":
				list = list.slice(skipOptions([]) + 1);
				continue;
			case "strace":
			case "ltrace":
				list = list.slice(
					skipOptions(["-e", "-o", "-p", "-s", "-u", "-E", "-P", "-a", "-X"]),
				);
				continue;
			case "rlwrap":
				list = list.slice(
					skipOptions([
						"-a",
						"-b",
						"-f",
						"-H",
						"-l",
						"-p",
						"-P",
						"-s",
						"-S",
						"-z",
					]),
				);
				continue;
			case "nohup":
			case "xargs":
			case "setsid":
			case "start-process":
			case "saps":
			case "start":
			case "invoke-item":
			case "ii":
				// A new window, a detached session, or input from somewhere else.
				return { verdict: undefined };
			case "timeout": {
				// GNU timeout; Windows' `timeout /t 5` is a sleep.
				const i = skipOptions(["-s", "-k", "--signal", "--kill-after"]);
				if (!/^\d+(\.\d+)?[smhd]?$/.test(list[i] ?? ""))
					return { verdict: undefined };
				list = list.slice(i + 1);
				continue;
			}
			case "env": {
				let i = 1;
				while (i < list.length) {
					const word = list[i];
					if (
						word === "-u" ||
						word === "-C" ||
						word === "--unset" ||
						word === "--chdir"
					) {
						i += 2;
						continue;
					}
					if (word === "-S" || word === "--split-string") {
						return {
							verdict: list[i + 1]
								? { inner: list.slice(i + 1).join(" "), dialect: "posix" }
								: undefined,
						};
					}
					if (word.startsWith("-")) {
						i++;
						continue;
					}
					if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
						const eq = word.indexOf("=");
						ctx.env[word.slice(0, eq)] = word.slice(eq + 1);
						i++;
						continue;
					}
					break;
				}
				if (i >= list.length) return { verdict: undefined };
				list = list.slice(i);
				continue;
			}
			case "sudo":
			case "doas": {
				const values = [
					"-u",
					"-g",
					"-p",
					"-C",
					"-D",
					"-r",
					"-t",
					"-U",
					"-T",
					"--user",
					"--group",
					"--host",
					"--prompt",
					"--chdir",
				];
				let i = 1;
				let shell = false;
				while (i < list.length && list[i].startsWith("-") && list[i] !== "--") {
					const word = list[i];
					if (
						[
							"-l",
							"--list",
							"-v",
							"--validate",
							"-k",
							"-K",
							"-b",
							"--background",
							"-V",
							"--version",
							"-h",
							"--help",
						].includes(word)
					) {
						return { verdict: undefined };
					}
					if (word === "-e" || word === "--edit")
						return { verdict: { kind: "editor" } };
					if (
						word === "--login" ||
						word === "--shell" ||
						/^-[A-Za-z]*[is][A-Za-z]*$/.test(word)
					)
						shell = true;
					if (values.includes(word)) i++;
					i++;
				}
				if (list[i] === "--") i++;
				if (i >= list.length)
					return { verdict: shell ? { kind: "shell" } : undefined };
				list = list.slice(i);
				continue;
			}
			case "npx":
			case "bunx":
			case "uvx": {
				const values = [
					"-p",
					"--package",
					"--from",
					"--with",
					"--python",
					"--with-requirements",
					"--index",
					"--index-url",
				];
				let i = 1;
				while (i < list.length && list[i].startsWith("-")) {
					if (list[i] === "-c" || list[i] === "--call") {
						return {
							verdict: list[i + 1]
								? { inner: list[i + 1], dialect: "posix" }
								: undefined,
						};
					}
					if (values.includes(list[i])) i++;
					i++;
				}
				list = list.slice(i);
				continue;
			}
			case "uv":
			case "poetry":
			case "pdm":
			case "pipenv":
			case "hatch":
			case "rye":
			case "pixi":
			case "bundle":
			case "mise":
			case "pnpm":
			case "yarn":
			case "pipx": {
				const sub = list[1];
				const viaTool = name === "uv" && sub === "tool" && list[2] === "run";
				if (!["run", "exec", "x", "dlx"].includes(sub ?? "") && !viaTool)
					return { args: list };
				const values = [
					"--with",
					"--with-requirements",
					"-p",
					"--python",
					"--project",
					"--directory",
					"--env-file",
					"--extra",
					"--group",
					"--package",
					"--index",
					"--from",
					"-e",
					"--environment",
					"-C",
					"--cwd",
					"--manifest-path",
					"--spec",
				];
				list = list.slice(skipOptions(values, viaTool ? 3 : 2));
				continue;
			}
			default:
				return { args: list };
		}
	}
	return { args: list };
}

// ---------------------------------------------------------------------------
// The check
// ---------------------------------------------------------------------------

function check(line: string, ctx: Ctx): InteractiveStart | undefined {
	if (ctx.depth > 4) return undefined;
	for (const segment of splitLine(line, ctx.dialect)) {
		if (segment.background) continue;
		const read = readWords(segment);
		const words: Words = {
			args: read.args,
			inputGiven: read.inputGiven || ctx.inputGiven,
			outputTaken: read.outputTaken || ctx.outputTaken,
		};
		const local: Ctx = { ...ctx, env: { ...ctx.env } };
		const unwrapped = unwrap(words.args, local);
		let verdict: Verdict;
		if ("verdict" in unwrapped) {
			verdict = unwrapped.verdict;
		} else {
			const args = unwrapped.args;
			if (args.length === 0) continue;
			const rule = RULES[canonical(programName(args[0]))];
			verdict = rule ? rule(args, words, local) : undefined;
		}
		if (!verdict) continue;
		const form = shorten(segment.raw.join(" "));
		if ("kind" in verdict) return { form, kind: verdict.kind };
		const inner = check(unquote(verdict.inner), {
			...local,
			dialect: verdict.dialect,
			terminal: verdict.terminal ?? local.terminal,
			inputGiven: words.inputGiven,
			outputTaken: words.outputTaken,
			depth: ctx.depth + 1,
		});
		if (inner) return { form, kind: inner.kind };
	}
	return undefined;
}

function shorten(text: string): string {
	return text.length > 80 ? `${text.slice(0, 77)}...` : text;
}

/** The part of the command that would wait for keyboard input, or undefined. */
export function findInteractiveStart(
	command: string,
	context: InteractiveCheckContext = {},
): InteractiveStart | undefined {
	return check(command, {
		terminal: context.terminal === true,
		dialect: shellDialect(context.shell),
		depth: 0,
		env: { ...context.env },
		inputGiven: false,
		outputTaken: false,
	});
}

const WHAT: Record<InteractiveKind, string> = {
	interpreter:
		"starts an interactive interpreter that waits for keyboard input",
	shell: "starts another shell that waits for keyboard input",
	remote: "opens an interactive remote session that waits for keyboard input",
	database: "opens a database prompt that waits for keyboard input",
	editor: "opens an editor that waits for keyboard input",
	pager: "opens a pager that waits for keyboard input before it ends",
	screen: "starts a full-screen program that runs until someone quits it",
	debugger: "starts a debugger that waits at its prompt",
	git: "makes git open an editor or a prompt and wait for it",
	container: "attaches to an interactive prompt inside the container",
};

const ADVICE: Record<InteractiveKind, string> = {
	interpreter:
		'To run code, pass it as a script file (`python script.py`, `node script.js`), inline (`python -c "..."`, `node -e "..."`), or give the interpreter its input (`python - < script.py`).',
	shell:
		"Run the commands directly, or pass them to it (`bash -c '...'`, `cmd /c ...`, `pwsh -Command ...`).",
	remote:
		"Pass the command to run on the other side (`ssh host 'command'`, `nslookup name`), or use a non-interactive form (`sftp -b batchfile`, `Invoke-Command`).",
	database:
		'Pass the query (`psql -c`, `mysql -e`, `sqlite3 db.sqlite "SELECT ..."`, `redis-cli GET key`), or give it a file (`psql -f file.sql`, `sqlite3 db < file.sql`).',
	editor: "Change files with the editor tool, or `sed`, instead.",
	pager:
		"Print it instead: `cat`/`Get-Content`, `head`, `man ls | cat`, or pipe the output to a file.",
	screen:
		"Use a one-shot form instead: `top -b -n 1`, `ps aux`, `Get-Process`, `tmux new -d`.",
	debugger:
		"Use its batch mode: `gdb -batch -ex run -ex bt ./prog`, `lldb -b -o run ./prog`.",
	git: 'Give it what it would ask for on the line (`git commit -m "..."`, `git tag -a v1 -m "..."`), or a non-interactive form (`git add <paths>` instead of `-p`).',
	container:
		"Pass the command to run in the container (`docker exec c ls`), or drop `-i`/`-t`.",
};

/** The refusal for a command that would wait for keyboard input, or undefined. */
export function describeInteractiveStart(
	command: string,
	context: InteractiveCheckContext = {},
): string | undefined {
	const found = findInteractiveStart(command, context);
	if (!found) return undefined;
	const consequence = context.terminal
		? "Nothing can type into it from here: in a terminal it would hold the terminal, and later commands would be typed into it instead of the shell."
		: "Nothing can type into it from here: it would wait for input that never comes until the command times out.";
	return `Not run: \`${found.form}\` ${WHAT[found.kind]}. ${consequence} ${ADVICE[found.kind]}`;
}
