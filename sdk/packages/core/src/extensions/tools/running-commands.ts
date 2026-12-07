/**
 * Commands that outlive the `run_commands` call that started them.
 *
 * A call used to wait for its command to end or time out. A command sitting at
 * a prompt (PowerShell's `>>` after unbalanced quotes, a menu, a `Press any
 * key`) therefore held the model for the whole timeout, and all it got back was
 * "timed out" (pandorum, 2026-12-01). Now a call returns what the command has
 * printed so far once the command goes quiet or runs long, and the command
 * keeps running under an id. A later call with `input` reads more output,
 * sends text and keys, or stops it.
 */

import type { ToolOperationResult } from "./types";

/** Keys a model can send by name. */
export const COMMAND_KEY_NAMES = [
	"enter",
	"tab",
	"escape",
	"up",
	"down",
	"left",
	"right",
	"backspace",
	"space",
	"ctrl-c",
	"ctrl-d",
] as const;
export type CommandKey = (typeof COMMAND_KEY_NAMES)[number];

/**
 * What an executor offers for a running command's input. An executor that
 * cannot take input (it closed stdin) registers nothing, and the model is told
 * so rather than having text silently dropped.
 */
export interface CommandInputWriter {
	/** Text as given; no newline is added. */
	write(text: string): void;
	/** A named key; the executor maps it to what its process understands. */
	key(name: CommandKey): void | Promise<void>;
	/** The process the command runs in (a shell, for a terminal): for its windows. */
	processId?(): Promise<number | undefined>;
}

/** The byte sequences a key stands for on a pipe or a terminal. */
export function keySequence(
	name: CommandKey,
	target: "pipe" | "terminal",
): string {
	switch (name) {
		case "enter":
			return target === "terminal" ? "\r" : "\n";
		case "tab":
			return "\t";
		case "escape":
			return "\u001b";
		case "up":
			return "\u001b[A";
		case "down":
			return "\u001b[B";
		case "right":
			return "\u001b[C";
		case "left":
			return "\u001b[D";
		case "backspace":
			return "\u007f";
		case "space":
			return " ";
		case "ctrl-c":
			return "\u0003";
		case "ctrl-d":
			return "\u0004";
	}
}

/** Accepts the spellings models use: "Enter", "ctrl+c", "^C", "C-c", "arrow_down". */
export function normalizeKeyName(raw: string): CommandKey | undefined {
	const key = raw
		.trim()
		.toLowerCase()
		.replace(/^arrow[_ -]?/, "")
		.replace(/^(control|ctl)[-+_ ]?/, "ctrl-")
		.replace(/^ctrl[+_ ]/, "ctrl-")
		.replace(/^\^([a-z])$/, "ctrl-$1")
		.replace(/^c-([a-z])$/, "ctrl-$1");
	const aliases: Record<string, CommandKey> = {
		return: "enter",
		"\n": "enter",
		esc: "escape",
		bs: "backspace",
		"ctrl-z": "ctrl-d",
	};
	const name = aliases[key] ?? key;
	return (COMMAND_KEY_NAMES as readonly string[]).includes(name)
		? (name as CommandKey)
		: undefined;
}

const ANSI_PATTERN =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: escape sequences are what it removes
	/\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;

/** Unread output kept per command; older text is dropped with a count. */
const MAX_UNREAD_CHARS = 30_000;
/** Raw output kept for a screenshot: enough for a full screen and its history. */
const MAX_SCREEN_HISTORY_CHARS = 200_000;
/** After output stops on a complete line, how long a wait gives the program to exit. */
export const RUN_COMMANDS_EXIT_GRACE_MS = 1_500;

/** What a wait ended on. */
export type WaitEnd = "done" | "max" | "quiet";

/**
 * Escape sequences written out as text: `\e[33m` for ESC [ 33 m, `\a` for
 * the bell, so a model can read which codes a program emits.
 */
export function showEscapes(text: string): string {
	return text.replaceAll("\u001b", "\\e").replaceAll("\u0007", "\\a");
}

/** Removes the partial first line a cut left, and says how many characters went. */
function cutAtLine(
	text: string,
	dropped: number,
): { text: string; dropped: number } {
	if (dropped <= 0) return { text, dropped };
	const newline = text.indexOf("\n");
	if (newline < 0 || newline > 2_000) return { text, dropped };
	return { text: text.slice(newline + 1), dropped: dropped + newline + 1 };
}

export interface RunningCommand {
	readonly id: string;
	readonly query: string;
	readonly startedAt: number;
	lastOutputAt: number;
	lastTouchedAt: number;
	unread: string;
	droppedChars: number;
	/** `unread` with its escape sequences, for a call that asks for `colors`. */
	rawUnread: string;
	rawDroppedChars: number;
	/** Escape sequences were removed from `unread`. */
	escapesRemoved: boolean;
	/** The raw output, newest last, for a screenshot. */
	screenHistory: string;
	/** The last output ended a line (not a prompt waiting on the same line). */
	endsWithNewline: boolean;
	/** Everything streamed so far, to tell what of the final result is new. */
	seen: string;
	seenOverflow: boolean;
	/** The last few hundred characters printed, for the list form. */
	tail: string;
	writer?: CommandInputWriter;
	stop: AbortController;
	outcome?: ToolOperationResult;
	done: boolean;
	idleTimer?: NodeJS.Timeout;
	/** Bumped by output and completion, so a wait wakes promptly. */
	wake: Set<() => void>;
	/** When its windows were last looked for, and what was said of them. */
	windowsCheckedAt?: number;
	windowsNoted?: string;
}

export interface WaitPolicy {
	/** Return no later than this. */
	maxMs: number;
	/** Return once nothing new has arrived for this long... */
	quietMs: number;
	/** ...but not before this much of the wait has passed. */
	minMs: number;
	/** Once quiet on a finished line, wait this long more for the program to exit. */
	exitGraceMs?: number;
}

/** A colour or style code (SGR) that is not a bare reset. */
const COLOUR_CODE = new RegExp(`${String.fromCharCode(27)}\\[(?!0*m)[0-9;:]*m`);

/** The line a result carries when escape sequences were taken out of it. */
export const ESCAPES_REMOVED_NOTE =
	'[Colour and cursor codes were removed from this output; "colors": true shows them.]';

export class RunningCommands {
	private readonly commands = new Map<string, RunningCommand>();
	private next = 1;
	private fullHintGiven = false;

	constructor(private readonly idleLimitMs: number) {}

	start(query: string, stop: AbortController): RunningCommand {
		const now = Date.now();
		const command: RunningCommand = {
			id: `cmd-${this.next++}`,
			query,
			startedAt: now,
			lastOutputAt: 0,
			lastTouchedAt: now,
			unread: "",
			droppedChars: 0,
			rawUnread: "",
			rawDroppedChars: 0,
			escapesRemoved: false,
			screenHistory: "",
			endsWithNewline: false,
			seen: "",
			seenOverflow: false,
			tail: "",
			stop,
			done: false,
			wake: new Set(),
		};
		this.commands.set(command.id, command);
		return command;
	}

	get(id: string): RunningCommand | undefined {
		return this.commands.get(id.trim());
	}

	list(): RunningCommand[] {
		return [...this.commands.values()];
	}

	/** The commands still running, not the ones that ended unread. */
	active(): RunningCommand[] {
		return this.list().filter((command) => !command.done);
	}

	/**
	 * Output from the command. `raw` is the same text with its escape
	 * sequences, when the host removed them from `chunk` itself; otherwise
	 * `chunk` is taken as raw.
	 */
	append(command: RunningCommand, chunk: string, raw: string = chunk): void {
		const text = chunk.replace(ANSI_PATTERN, "");
		if (raw && raw !== text) {
			// Colour only: the Windows console adds cursor and title sequences of
			// its own to everything, and a notice on every result is noise
			// (oracle run, 2026-12-01). A reset alone is no colour either.
			command.escapesRemoved ||= COLOUR_CODE.test(raw);
			ANSI_PATTERN.lastIndex = 0;
		}
		if (raw) {
			command.rawUnread += raw;
			if (command.rawUnread.length > MAX_UNREAD_CHARS * 2) {
				const cut = command.rawUnread.length - MAX_UNREAD_CHARS * 2;
				command.rawDroppedChars += cut;
				command.rawUnread = command.rawUnread.slice(cut);
			}
			command.screenHistory = (command.screenHistory + raw).slice(
				-MAX_SCREEN_HISTORY_CHARS,
			);
		}
		if (!text) {
			if (raw) this.notify(command);
			return;
		}
		command.lastOutputAt = Date.now();
		command.endsWithNewline = /\n\s*$/.test(text);
		command.unread += text;
		command.tail = (command.tail + text).slice(-400);
		if (command.unread.length > MAX_UNREAD_CHARS) {
			const cut = command.unread.length - MAX_UNREAD_CHARS;
			command.droppedChars += cut;
			command.unread = command.unread.slice(cut);
		}
		if (!command.seenOverflow) {
			command.seen += text;
			if (command.seen.length > 4 * MAX_UNREAD_CHARS) {
				command.seenOverflow = true;
				command.seen = "";
			}
		}
		this.notify(command);
	}

	finish(command: RunningCommand, outcome: ToolOperationResult): void {
		command.outcome = outcome;
		command.done = true;
		if (command.idleTimer) clearTimeout(command.idleTimer);
		this.notify(command);
	}

	/** Drops a command the model has been given the end of. */
	forget(command: RunningCommand): void {
		if (command.idleTimer) clearTimeout(command.idleTimer);
		this.commands.delete(command.id);
	}

	/**
	 * Restarts the clock that stops a command nobody is reading. A model that
	 * has walked away from a running command must not leave it running for the
	 * life of the process.
	 */
	touch(command: RunningCommand): void {
		command.lastTouchedAt = Date.now();
		if (command.done) return;
		if (command.idleTimer) clearTimeout(command.idleTimer);
		command.idleTimer = setTimeout(() => {
			command.stop.abort(
				new Error(
					`Stopped: nothing read or sent for ${Math.round(this.idleLimitMs / 1000)} s`,
				),
			);
		}, this.idleLimitMs);
		command.idleTimer.unref?.();
	}

	/**
	 * What the model has not been shown. A cut never leaves part of a line at
	 * the top, where it read as the program's own output (oracle run,
	 * 2026-12-01: "1 xxxx" for "line 1931 xxxx"). With `colors`, the escape
	 * sequences are written out; without, a line says they were removed.
	 */
	takeUnread(
		command: RunningCommand,
		options: { colors?: boolean } = {},
	): string {
		const source = options.colors
			? cutAtLine(command.rawUnread, command.rawDroppedChars)
			: cutAtLine(command.unread, command.droppedChars);
		const dropped =
			source.dropped > 0
				? `[${source.dropped} earlier characters of output were dropped]\n`
				: "";
		const body = collapseCarriageReturns(source.text);
		const shown = options.colors ? showEscapes(body) : body;
		const note =
			!options.colors && command.escapesRemoved && shown.trim()
				? `\n${ESCAPES_REMOVED_NOTE}`
				: "";
		command.unread = "";
		command.droppedChars = 0;
		command.rawUnread = "";
		command.rawDroppedChars = 0;
		command.escapesRemoved = false;
		return dropped + shown + note;
	}

	/**
	 * Waits until the command ends, goes quiet, or the wait runs out. "Quiet"
	 * counts from the later of the wait's start and the last output, so output
	 * that arrived before the wait does not end it at once.
	 */
	async wait(command: RunningCommand, policy: WaitPolicy): Promise<WaitEnd> {
		const begin = Date.now();
		let graceUntil: number | undefined;
		let graceFrom = 0;
		while (!command.done) {
			const now = Date.now();
			const elapsed = now - begin;
			if (elapsed >= policy.maxMs) return "max";
			const lastActivity = Math.max(begin, command.lastOutputAt);
			if (elapsed >= policy.minMs && now - lastActivity >= policy.quietMs) {
				// Output that stopped on a finished line is often the program's
				// last: give it a moment to exit, so the result says "finished"
				// rather than "still running" (oracle run, 2026-12-01: "all keys
				// done. CODE: ..." then "[Still running ...]"). Only for a short
				// quiet wait, the one after input: a long silence already gave it
				// the time (the quiet test came back 1.5 s late). A prompt left on
				// its own line returns at once.
				const grace = policy.exitGraceMs ?? 0;
				if (
					grace <= 0 ||
					policy.quietMs >= grace * 2 ||
					!command.endsWithNewline
				) {
					return "quiet";
				}
				if (graceUntil === undefined || graceFrom !== command.lastOutputAt) {
					graceUntil = now + grace;
					graceFrom = command.lastOutputAt;
				}
				if (now >= graceUntil) return "quiet";
			}
			await new Promise<void>((resolve) => {
				const wake = () => {
					clearTimeout(timer);
					command.wake.delete(wake);
					resolve();
				};
				const timer = setTimeout(wake, 100);
				command.wake.add(wake);
			});
		}
		return "done";
	}

	/**
	 * The still-running line for a result: the full how-to the first time in
	 * this session, a one-line reminder after. The full text is about 600
	 * characters, and the oracle run of 2026-12-01 got it 25 times in four
	 * minutes, once after every key of a nine-key test; the tool description
	 * carries the same syntax, so the reminder loses nothing.
	 */
	stillRunningLine(
		command: RunningCommand,
		wait?: { end: WaitEnd; waitedMs: number },
	): string {
		const full = !this.fullHintGiven;
		this.fullHintGiven = true;
		return describeStillRunning(command, full, {
			...(wait ? { wait } : {}),
			running: this.commands.size,
		});
	}

	private notify(command: RunningCommand): void {
		for (const wake of [...command.wake]) wake();
	}
}

/**
 * Output as a terminal would show it: a line redrawn with carriage returns
 * (a progress bar) keeps only its last state. Unchanged, the oracle run of
 * 2026-12-01 got twenty redraws of one bar run together on one line.
 */
export function collapseCarriageReturns(text: string): string {
	if (!text.includes("\r")) return text;
	return text
		.replace(/\r\n/g, "\n")
		.split("\n")
		.map((line) => {
			if (!line.includes("\r")) return line;
			const states = line.split("\r").filter((state) => state !== "");
			return states[states.length - 1] ?? "";
		})
		.join("\n");
}

/** The last line a command printed, for the list form. */
function lastLine(command: RunningCommand): string {
	const lines = collapseCarriageReturns(command.tail)
		.split("\n")
		.map((line) => line.trimEnd())
		.filter((line) => line.trim() !== "");
	const line = lines[lines.length - 1] ?? "";
	return line.length > 160 ? `...${line.slice(-160)}` : line;
}

/**
 * The commands this session started that are still running, or have ended
 * without the model being given their end: the list form of the input. A
 * model that lost track of one (a compaction, a confusing result) has no
 * other way to find it, and starts another terminal instead (pandorum,
 * 2026-12-01).
 */
export function describeRunningCommands(running: RunningCommands): string {
	const now = Date.now();
	const commands = running.list();
	if (commands.length === 0) {
		return "[No command is running.]";
	}
	const rows = commands.map((command) => {
		const state = command.done
			? "finished, its end not read yet"
			: `running ${seconds(now - command.startedAt)}, ${
					command.lastOutputAt === 0
						? "nothing printed yet"
						: `quiet for ${seconds(now - command.lastOutputAt)}`
				}${command.writer ? "" : ", cannot take input"}`;
		const line = lastLine(command);
		return `${command.id}: ${command.query}\n  ${state}${line ? `\n  last line: ${line}` : ""}`;
	});
	return `${rows.join("\n")}\n[Read or drive one with {"input": {"id": "<id>", ...}}; end one with {"input": {"id": "<id>", "stop": true}}.]`;
}

/**
 * The output of a command that ended after the model last read it: what it
 * had not been shown yet, then the end. The final result normally repeats the
 * whole output, which the model has partly seen.
 */
export function finalTail(
	command: RunningCommand,
	finalResult: string,
	unread: string,
): string {
	// `seen` already includes `unread`: the model has been shown the rest.
	if (!command.seenOverflow && command.seen) {
		const normalizedFinal = finalResult.replace(ANSI_PATTERN, "");
		if (normalizedFinal.startsWith(command.seen)) {
			return collapseCarriageReturns(
				`${unread}${normalizedFinal.slice(command.seen.length)}`,
			);
		}
	}
	return unread;
}

function seconds(ms: number): string {
	return `${(ms / 1000).toFixed(1)} s`;
}

/**
 * The line that tells the model a command is still running and what it can
 * do: in full, or as a short reminder once the model has seen it in full.
 */
export function describeStillRunning(
	command: RunningCommand,
	full = true,
	context: { wait?: { end: WaitEnd; waitedMs: number }; running?: number } = {},
): string {
	const now = Date.now();
	const quietFor = now - Math.max(command.lastOutputAt, command.startedAt);
	// Why the call came back: "no new output for 0.1 s" on a command that
	// never paused read as a near miss (oracle runs, 2026-12-01).
	const waiting =
		command.lastOutputAt === 0
			? "it has printed nothing yet"
			: context.wait?.end === "max" && quietFor < 1_000
				? `it was still printing when the ${seconds(context.wait.waitedMs)} wait ended`
				: `no new output for ${seconds(quietFor)}`;
	if (!full) {
		const how = command.writer
			? "text/keys, wait_seconds to read more, or stop"
			: "wait_seconds to read more, or stop (it cannot take input)";
		const others =
			(context.running ?? 0) > 1
				? ` ${context.running} commands are running; {"input": {"list": true}} lists them.`
				: "";
		return `[Still running as ${command.id} after ${seconds(now - command.startedAt)}; ${waiting}. Continue with {"input": {"id": "${command.id}", ...}}: ${how}.${others}]`;
	}
	const inputHint = command.writer
		? `To answer a prompt or drive a menu, send text and/or keys: {"input": {"id": "${command.id}", "text": "2", "keys": ["enter"]}}. Ctrl+C: {"input": {"id": "${command.id}", "keys": ["ctrl-c"]}}.`
		: "This command cannot take input here.";
	return (
		`[Still running as ${command.id} after ${seconds(now - command.startedAt)}; ${waiting}. ` +
		`If it is waiting for input, the output above ends at its prompt. ` +
		`Call run_commands again with "input" instead of "commands": ` +
		`to read more output {"input": {"id": "${command.id}", "wait_seconds": 30}}. ${inputHint} ` +
		`To end it: {"input": {"id": "${command.id}", "stop": true}}.]`
	);
}

/**
 * Where a run_commands tool keeps its running commands, so the runtime can
 * ask at the end of a turn. A symbol property survives the `{...tool}`
 * spreads of the wrappers the runtime puts around tools.
 */
export const RUNNING_COMMANDS = Symbol.for("cline.run_commands.running");

export function runningCommandsOf(tool: unknown): RunningCommands | undefined {
	const held =
		tool && typeof tool === "object"
			? (tool as Record<symbol, unknown>)[RUNNING_COMMANDS]
			: undefined;
	return held instanceof RunningCommands ? held : undefined;
}

/** A command not read, driven or started for this long has been left behind. */
export const LEFT_BEHIND_MS = 60_000;

function sameWork(left: string, right: string): boolean {
	const norm = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase();
	const a = norm(left);
	const b = norm(right);
	if (!a || !b) return false;
	if (a === b) return true;
	// The same script typed again with a small change: pandorum, 2026-12-07,
	// a byte loop over a 105 MB file started as cmd-10, cmd-11 and again.
	const prefix = Math.min(40, a.length, b.length);
	return prefix >= 20 && a.slice(0, prefix) === b.slice(0, prefix);
}

function shortQuery(query: string): string {
	const flat = query.replace(/\s+/g, " ").trim();
	return flat.length > 100 ? `${flat.slice(0, 97)}...` : flat;
}

/**
 * Before a command starts: the running commands it repeats, and those nobody
 * has looked at for a minute. On pandorum (2026-12-07) the model left cmd-11,
 * a byte-by-byte string loop over a 105 MB file, running and wrote the same
 * loop as a script twice more; the only sign was "3 commands are running" at
 * the end of each result, and cmd-11 held a core and swung the terminal's
 * memory by hundreds of megabytes for 69 minutes.
 */
export function describeOtherRunning(
	running: RunningCommands,
	query: string,
	now = Date.now(),
): string | undefined {
	const rows: string[] = [];
	for (const command of running.active()) {
		const repeats = sameWork(command.query, query);
		const idle = now - command.lastTouchedAt;
		if (!repeats && idle < LEFT_BEHIND_MS) continue;
		rows.push(
			`${command.id} (${shortQuery(command.query)}), running ${seconds(now - command.startedAt)}${
				repeats
					? ", looks like the same work as this command"
					: `, not read for ${seconds(idle)}`
			}`,
		);
	}
	if (rows.length === 0) return undefined;
	return `[Still running from earlier: ${rows.join("; ")}. If this command replaces ${rows.length === 1 ? "it" : "them"}, stop ${rows.length === 1 ? "it" : "each"} with {"input": {"id": "<id>", "stop": true}}; a command left running keeps its CPU and memory.]`;
}

/**
 * The completion guard for commands left running: asks once per command, so
 * a server meant to keep running costs one reminder, not a loop.
 */
export function createRunningCommandsGuard(
	running: RunningCommands,
): () => string | undefined {
	const asked = new Set<string>();
	return () => {
		const left = running.active().filter((command) => !asked.has(command.id));
		if (left.length === 0) return undefined;
		for (const command of left) asked.add(command.id);
		const now = Date.now();
		const rows = left.map(
			(command) =>
				`- ${command.id}: ${shortQuery(command.query)} (running ${seconds(now - command.startedAt)})`,
		);
		return `Before you finish: ${left.length === 1 ? "a command you started is" : `${left.length} commands you started are`} still running.\n${rows.join("\n")}\nStop each one you no longer need with run_commands {"input": {"id": "<id>", "stop": true}}, or say in your answer why it should keep running (a server the user will use).`;
	};
}
