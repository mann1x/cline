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

export interface RunningCommand {
	readonly id: string;
	readonly query: string;
	readonly startedAt: number;
	lastOutputAt: number;
	lastTouchedAt: number;
	unread: string;
	droppedChars: number;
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
}

export interface WaitPolicy {
	/** Return no later than this. */
	maxMs: number;
	/** Return once nothing new has arrived for this long... */
	quietMs: number;
	/** ...but not before this much of the wait has passed. */
	minMs: number;
}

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

	append(command: RunningCommand, chunk: string): void {
		const text = chunk.replace(ANSI_PATTERN, "");
		if (!text) return;
		command.lastOutputAt = Date.now();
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

	takeUnread(command: RunningCommand): string {
		const dropped =
			command.droppedChars > 0
				? `[${command.droppedChars} earlier characters of output were dropped]\n`
				: "";
		const text = dropped + collapseCarriageReturns(command.unread);
		command.unread = "";
		command.droppedChars = 0;
		return text;
	}

	/**
	 * Waits until the command ends, goes quiet, or the wait runs out. "Quiet"
	 * counts from the later of the wait's start and the last output, so output
	 * that arrived before the wait does not end it at once.
	 */
	async wait(command: RunningCommand, policy: WaitPolicy): Promise<void> {
		const begin = Date.now();
		while (!command.done) {
			const now = Date.now();
			const elapsed = now - begin;
			if (elapsed >= policy.maxMs) return;
			const lastActivity = Math.max(begin, command.lastOutputAt);
			if (elapsed >= policy.minMs && now - lastActivity >= policy.quietMs) {
				return;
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
	}

	/**
	 * The still-running line for a result: the full how-to the first time in
	 * this session, a one-line reminder after. The full text is about 600
	 * characters, and the oracle run of 2026-12-01 got it 25 times in four
	 * minutes, once after every key of a nine-key test; the tool description
	 * carries the same syntax, so the reminder loses nothing.
	 */
	stillRunningLine(command: RunningCommand): string {
		const full = !this.fullHintGiven;
		this.fullHintGiven = true;
		return describeStillRunning(command, full);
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
): string {
	const now = Date.now();
	const quietFor = now - Math.max(command.lastOutputAt, command.startedAt);
	const waiting =
		command.lastOutputAt === 0
			? "it has printed nothing yet"
			: `no new output for ${seconds(quietFor)}`;
	if (!full) {
		const how = command.writer
			? "text/keys, wait_seconds to read more, or stop"
			: "wait_seconds to read more, or stop (it cannot take input)";
		return `[Still running as ${command.id} after ${seconds(now - command.startedAt)}; ${waiting}. Continue with {"input": {"id": "${command.id}", ...}}: ${how}.]`;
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
