/**
 * `run_commands` and the windows its commands open (gui-windows.ts): the
 * `window` input, and the line a still-running result gains when the command
 * has a window up, so a model learns of a dialog nobody sees in the terminal.
 */

import type { CommandWindow, WindowDriver } from "./gui-windows";
import type { RunningCommand } from "./running-commands";
import type { ToolOperationResult } from "./types";

export interface WindowRequest {
	handle?: string;
	click?: number[];
	double?: boolean;
	right?: boolean;
	text?: string;
	keys?: string[];
	close?: boolean;
}

type Part =
	| { type: "text"; text: string }
	| { type: "image"; data: string; mediaType: string };

/** How long after an action the window is pictured: it has redrawn by then. */
const SETTLE_MS = 700;
/** A still-running command's windows are looked for at most this often. */
const RECHECK_MS = 15_000;
/** ...and not before it has run this long (a window takes a moment). */
const FIRST_CHECK_MS = 3_000;

const NO_DRIVER =
	"Windows cannot be reached on this machine: it needs Windows, or Linux with X11 and xdotool.";

function describe(window: CommandWindow): string {
	return `${window.handle}: "${window.title || "untitled"}" ${window.width}×${window.height}`;
}

async function windowsOf(
	entry: RunningCommand,
	driver: WindowDriver,
): Promise<CommandWindow[] | string> {
	const pid = await entry.writer?.processId?.().catch(() => undefined);
	if (!pid) {
		return `This host cannot tell which process ${entry.id} runs in, so its windows cannot be found.`;
	}
	return await driver.list(pid);
}

/** The `window` input: list, act, and picture the window after. */
export async function runWindowRequest(
	entry: RunningCommand,
	request: WindowRequest,
	options: {
		driver: WindowDriver | undefined;
		seesImages: boolean;
		sleep?: (ms: number) => Promise<void>;
	},
): Promise<ToolOperationResult[] | Part[]> {
	const label = `${entry.id} window`;
	const fail = (error: string): ToolOperationResult[] => [
		{ query: label, result: "", error, success: false },
	];
	const { driver } = options;
	if (!driver) return fail(NO_DRIVER);
	let windows: CommandWindow[] | string;
	try {
		windows = await windowsOf(entry, driver);
	} catch (error) {
		return fail(`Could not list its windows: ${message(error)}`);
	}
	if (typeof windows === "string") return fail(windows);
	if (windows.length === 0) {
		return [
			{
				query: label,
				result: `${entry.id} has no window open.`,
				success: true,
			},
		];
	}
	const target = request.handle
		? windows.find((window) => window.handle === request.handle)
		: windows[0];
	if (!target) {
		return fail(
			`No window ${request.handle} of ${entry.id}. Its windows: ${windows.map(describe).join("; ")}.`,
		);
	}
	const done: string[] = [];
	try {
		if (request.click) {
			const [x, y] = request.click;
			if (
				typeof x !== "number" ||
				typeof y !== "number" ||
				x < 0 ||
				y < 0 ||
				x >= target.width ||
				y >= target.height
			) {
				return fail(
					`click needs [x, y] inside the window, which is ${target.width}×${target.height}.`,
				);
			}
			await driver.click(target, x, y, {
				double: request.double === true,
				right: request.right === true,
			});
			done.push(
				`${request.right ? "right-" : ""}${request.double ? "double-" : ""}clicked at ${Math.round(x)},${Math.round(y)}`,
			);
		}
		if (request.text || request.keys?.length) {
			await driver.type(target, request.text ?? "", request.keys ?? []);
			done.push(
				[
					request.text ? `typed ${JSON.stringify(request.text)}` : "",
					request.keys?.length ? `pressed ${request.keys.join(", ")}` : "",
				]
					.filter(Boolean)
					.join(" and "),
			);
		}
		if (request.close) {
			await driver.close(target);
			done.push("asked it to close");
		}
	} catch (error) {
		return fail(`Could not act on ${describe(target)}: ${message(error)}`);
	}
	if (done.length > 0) {
		await (options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(
			SETTLE_MS,
		);
		try {
			const after = await windowsOf(entry, driver);
			windows = typeof after === "string" ? [] : after;
		} catch {
			windows = [];
		}
	}
	const still = windows.find((window) => window.handle === target.handle);
	const lines = [
		...(done.length > 0 ? [`In ${describe(target)}: ${done.join("; ")}.`] : []),
		windows.length > 0
			? `Windows of ${entry.id}:\n${windows.map((window) => `- ${describe(window)}`).join("\n")}`
			: `${entry.id} has no window open now.`,
	];
	if (!still) {
		return [{ query: label, result: lines.join("\n"), success: true }];
	}
	if (!options.seesImages) {
		lines.push("[No picture: you cannot see images here.]");
		return [{ query: label, result: lines.join("\n"), success: true }];
	}
	try {
		const picture = await driver.capture(still);
		lines.push(
			`[Picture: ${describe(still)}, ${picture.width}×${picture.height} pixels; click takes [x, y] in it.]`,
		);
		return [
			{ type: "text", text: `${label}\n${lines.join("\n")}` },
			{
				type: "image",
				data: picture.png.toString("base64"),
				mediaType: "image/png",
			},
		];
	} catch (error) {
		lines.push(`[No picture: ${message(error)}.]`);
		return [{ query: label, result: lines.join("\n"), success: true }];
	}
}

/**
 * A still-running command's windows, as one line for its result, or nothing.
 * Looked for at most every few seconds; the last answer is reused between.
 */
export async function windowNote(
	entry: RunningCommand,
	driver: WindowDriver | undefined,
	now: number = Date.now(),
): Promise<string | undefined> {
	if (!driver || entry.done || !entry.writer?.processId) return undefined;
	if (now - entry.startedAt < FIRST_CHECK_MS) return undefined;
	if (
		entry.windowsCheckedAt === undefined ||
		now - entry.windowsCheckedAt >= RECHECK_MS
	) {
		entry.windowsCheckedAt = now;
		try {
			const windows = await windowsOf(entry, driver);
			entry.windowsNoted =
				typeof windows === "string" || windows.length === 0
					? undefined
					: `[${entry.id} has ${windows.length === 1 ? "a window" : `${windows.length} windows`} open: ${windows
							.slice(0, 3)
							.map(
								(window) =>
									`"${window.title || "untitled"}" ${window.width}×${window.height}`,
							)
							.join(
								", ",
							)}. {"input": {"id": "${entry.id}", "window": {}}} shows it; click, text, keys and close act on it.]`;
		} catch {
			entry.windowsNoted = undefined;
		}
	}
	return entry.windowsNoted;
}

/** Adds the window line to every still-running result in `results`. */
export async function noteCommandWindows(
	results: ToolOperationResult[],
	find: (id: string) => RunningCommand | undefined,
	driver: () => Promise<WindowDriver | undefined>,
): Promise<ToolOperationResult[]> {
	const out: ToolOperationResult[] = [];
	for (const result of results) {
		const text = typeof result.result === "string" ? result.result : "";
		const id = /Still running as (cmd-\d+)/.exec(text)?.[1];
		const entry = id ? find(id) : undefined;
		const note = entry ? await windowNote(entry, await driver()) : undefined;
		out.push(note ? { ...result, result: `${text}\n${note}` } : result);
	}
	return out;
}

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
