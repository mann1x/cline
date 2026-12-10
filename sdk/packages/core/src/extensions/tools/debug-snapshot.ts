/**
 * The state of the program being debugged, for the model to read.
 *
 * Diagnosing a bug with an agent used to mean copying the call stack, the
 * variables and the Debug Console into the chat by hand, and whatever was not
 * copied did not exist for the model. VS Code 1.150 gave Copilot's chat a
 * "Debug Session" attachment; nothing of it is reachable by other extensions,
 * so this is the same idea built on the public debug API.
 *
 * Read-only by construction: the host asks the debug adapter only for
 * `threads`, `stackTrace`, `scopes`, `variables` and `exceptionInfo` -- the
 * requests the Variables and Call Stack views make on their own whenever the
 * program pauses. Nothing here steps, continues, sets a breakpoint or
 * evaluates an expression, so a call cannot change what the program does.
 *
 * The host collects a `DebugSnapshot` (apps/vscode, which has the debug API)
 * and this file turns it into text, so the `@debug` mention and the tool say
 * the same thing in the same words.
 */

import * as path from "node:path";
import { type AgentTool, createTool } from "@cline/shared";

export const DEBUG_SNAPSHOT_TOOL_NAME = "debug_snapshot";

export const DEBUG_SNAPSHOT_TOOL_DESCRIPTION = `Read the state of the program being debugged in VS Code: why it stopped, the call stack, the variables of a frame, the breakpoints, the exception if one was thrown, and the recent Debug Console output. Read-only: it never steps, continues or evaluates code. It needs a running debug session, and a paused one for the stack and variables.

Call it when the user is debugging, mentions a breakpoint or a paused program, or asks why a value is wrong at runtime, instead of asking them to copy that state. Each call is a fresh snapshot: call again after the user steps or the program pauses somewhere else.

Variables are shown one level deep. To see deeper, name the path in \`expand\`, scope first, e.g. \`Locals.request.headers\`.`;

export const DEBUG_SNAPSHOT_TOOL_INPUT_SCHEMA = {
	type: "object",
	properties: {
		session: {
			type: "string",
			description: "Session name, when several run. Default: the focused one.",
		},
		frame: {
			type: "integer",
			description:
				"Stack frame index, 0 = top. Default: the frame focused in VS Code.",
		},
		expand: {
			type: "array",
			items: { type: "string" },
			description: "Variable paths to open further, e.g. Locals.user.address.",
		},
		console_lines: {
			type: "integer",
			description: "Debug Console lines to include, default 30, at most 200.",
		},
	},
} as const;

export interface DebugSnapshotRequest {
	session?: string;
	frame?: number;
	expand?: string[];
	consoleLines?: number;
}

export interface DebugVariableNode {
	name: string;
	value: string;
	type?: string;
	/** Present when the variable was opened. */
	children?: DebugVariableNode[];
	/** Children that exist and were not listed. */
	omitted?: number;
	/** It has children and they were not opened. */
	expandable?: boolean;
}

export interface DebugSnapshot {
	/** No session at all: everything else is empty. */
	state: "none" | "running" | "paused";
	session?: { name: string; type: string; request?: string };
	/** Every session running, including the one shown. */
	sessions: string[];
	stopped?: {
		reason: string;
		description?: string;
		text?: string;
		threadId?: number;
	};
	exception?: {
		id?: string;
		description?: string;
		breakMode?: string;
		details?: string;
	};
	threads: { id: number; name: string; shown: boolean }[];
	thread?: { id: number; name: string };
	frames: {
		index: number;
		name: string;
		source?: string;
		line?: number;
		column?: number;
		/** Frames the adapter marks as not the user's code (`subtle`, `deemphasize`). */
		dim?: boolean;
	}[];
	totalFrames?: number;
	frameIndex?: number;
	scopes: {
		name: string;
		variables: DebugVariableNode[];
		omitted?: number;
		/** Why the variables were not fetched (an expensive scope, an error). */
		skipped?: string;
	}[];
	breakpoints: {
		kind: "source" | "function" | "other";
		location: string;
		enabled: boolean;
		condition?: string;
		hitCondition?: string;
		logMessage?: string;
	}[];
	console: { lines: string[]; earlier: number };
	/** What the host could not do or chose not to, said plainly. */
	notes: string[];
}

/** The most text one snapshot may be: about 4,000 tokens. */
export const DEBUG_SNAPSHOT_MAX_CHARS = 16_000;

function rel(cwd: string | undefined, file: string): string {
	if (!cwd || !path.isAbsolute(file)) return file;
	const relative = path.relative(cwd, file);
	return relative && !relative.startsWith("..") && !path.isAbsolute(relative)
		? relative.split(path.sep).join("/")
		: file;
}

function renderVariables(
	nodes: readonly DebugVariableNode[],
	indent: string,
	out: string[],
): void {
	for (const node of nodes) {
		const type = node.type ? ` (${node.type})` : "";
		const more = node.expandable && !node.children ? " …" : "";
		out.push(`${indent}${node.name} = ${node.value}${type}${more}`);
		if (node.children) renderVariables(node.children, `${indent}  `, out);
		if (node.omitted) out.push(`${indent}  …and ${node.omitted} more`);
	}
}

/** The snapshot as the model reads it. */
export function formatDebugSnapshot(
	snapshot: DebugSnapshot,
	cwd?: string,
): string {
	if (snapshot.state === "none" || !snapshot.session) {
		const lines = ["No debug session is running in VS Code."];
		if (snapshot.breakpoints.length > 0) {
			lines.push("", ...renderBreakpoints(snapshot, cwd));
		}
		return lines.join("\n");
	}

	const out: string[] = [];
	const { session } = snapshot;
	const kind = [session.type, session.request].filter(Boolean).join(", ");
	let headline = `Debug session "${session.name}" (${kind}): `;
	if (snapshot.state === "running") {
		headline += "running, not paused.";
	} else {
		const why =
			snapshot.stopped?.description || snapshot.stopped?.reason || "paused";
		headline += `paused (${why})`;
		if (snapshot.thread)
			headline += ` in thread ${snapshot.thread.id} "${snapshot.thread.name}"`;
		headline += ".";
	}
	out.push(headline);
	if (snapshot.stopped?.text) out.push(snapshot.stopped.text);
	const others = snapshot.sessions.filter((name) => name !== session.name);
	if (others.length > 0)
		out.push(`Other sessions: ${others.map((n) => `"${n}"`).join(", ")}.`);

	if (snapshot.exception) {
		const { id, description, breakMode, details } = snapshot.exception;
		out.push(
			"",
			`Exception${id ? ` ${id}` : ""}${breakMode ? ` (${breakMode})` : ""}:`,
		);
		if (description) out.push(`  ${description}`);
		if (details) out.push(...details.split("\n").map((line) => `  ${line}`));
	}

	if (snapshot.frames.length > 0) {
		const total = snapshot.totalFrames ?? snapshot.frames.length;
		const shown =
			total > snapshot.frames.length ? `, ${snapshot.frames.length} shown` : "";
		out.push(
			"",
			`Call stack (${total} frame${total === 1 ? "" : "s"}${shown}):`,
		);
		for (const frame of snapshot.frames) {
			const marker = frame.index === snapshot.frameIndex ? ">" : " ";
			const where = frame.source
				? `  ${rel(cwd, frame.source)}${frame.line ? `:${frame.line}` : ""}${frame.column ? `:${frame.column}` : ""}`
				: "";
			out.push(
				`${marker} #${frame.index} ${frame.name}${where}${frame.dim ? "  (library)" : ""}`,
			);
		}
	}

	if (snapshot.scopes.length > 0) {
		const frame = snapshot.frames.find((f) => f.index === snapshot.frameIndex);
		out.push(
			"",
			`Variables${frame ? ` (frame #${frame.index} ${frame.name})` : ""}:`,
		);
		for (const scope of snapshot.scopes) {
			if (scope.skipped) {
				out.push(`${scope.name}: ${scope.skipped}`);
				continue;
			}
			out.push(`${scope.name}:`);
			if (scope.variables.length === 0) out.push("  (none)");
			renderVariables(scope.variables, "  ", out);
			if (scope.omitted) out.push(`  …and ${scope.omitted} more`);
		}
	}

	const otherThreads = snapshot.threads.filter((t) => !t.shown);
	if (otherThreads.length > 0) {
		const listed = otherThreads.slice(0, 20).map((t) => `${t.id} "${t.name}"`);
		const more =
			otherThreads.length > 20 ? `, and ${otherThreads.length - 20} more` : "";
		out.push("", `Other threads: ${listed.join(", ")}${more}.`);
	}

	if (snapshot.breakpoints.length > 0)
		out.push("", ...renderBreakpoints(snapshot, cwd));

	if (snapshot.console.lines.length > 0) {
		const earlier =
			snapshot.console.earlier > 0
				? `, ${snapshot.console.earlier} earlier not shown`
				: "";
		out.push(
			"",
			`Debug Console (last ${snapshot.console.lines.length} lines${earlier}):`,
		);
		out.push(...snapshot.console.lines.map((line) => `  ${line}`));
	}

	if (snapshot.notes.length > 0)
		out.push("", ...snapshot.notes.map((note) => `Note: ${note}`));

	const text = out.join("\n");
	if (text.length <= DEBUG_SNAPSHOT_MAX_CHARS) return text;
	return `${text.slice(0, DEBUG_SNAPSHOT_MAX_CHARS)}\n…cut at ${DEBUG_SNAPSHOT_MAX_CHARS} characters. Ask for less: fewer console_lines, or expand one path at a time.`;
}

function renderBreakpoints(
	snapshot: DebugSnapshot,
	cwd: string | undefined,
): string[] {
	const lines = [`Breakpoints (${snapshot.breakpoints.length}):`];
	for (const bp of snapshot.breakpoints.slice(0, 50)) {
		const where = bp.kind === "source" ? rel(cwd, bp.location) : bp.location;
		const extras = [
			bp.enabled ? undefined : "disabled",
			bp.condition ? `if ${bp.condition}` : undefined,
			bp.hitCondition ? `hit ${bp.hitCondition}` : undefined,
			bp.logMessage ? `logs "${bp.logMessage}"` : undefined,
		].filter(Boolean);
		lines.push(`  ${where}${extras.length ? ` (${extras.join(", ")})` : ""}`);
	}
	if (snapshot.breakpoints.length > 50)
		lines.push(`  …and ${snapshot.breakpoints.length - 50} more`);
	return lines;
}

/** What the model sent, made safe to act on. */
export function parseDebugSnapshotRequest(raw: unknown): DebugSnapshotRequest {
	const input = (raw && typeof raw === "object" ? raw : {}) as Record<
		string,
		unknown
	>;
	const request: DebugSnapshotRequest = {};
	if (typeof input.session === "string" && input.session.trim())
		request.session = input.session.trim();
	const frame = Number(input.frame);
	if (
		input.frame !== undefined &&
		input.frame !== null &&
		Number.isInteger(frame) &&
		frame >= 0
	) {
		request.frame = frame;
	}
	// A model that sends one path as a string means a list of one.
	const expand =
		typeof input.expand === "string" ? [input.expand] : input.expand;
	if (Array.isArray(expand)) {
		const paths = expand
			.filter((p): p is string => typeof p === "string" && p.trim() !== "")
			.map((p) => p.trim());
		if (paths.length > 0) request.expand = paths.slice(0, 10);
	}
	const lines = Number(input.console_lines ?? input.consoleLines);
	if (Number.isFinite(lines) && lines >= 0)
		request.consoleLines = Math.min(200, Math.floor(lines));
	return request;
}

export interface DebugSnapshotToolOptions {
	cwd: string;
	capture: (request: DebugSnapshotRequest) => Promise<DebugSnapshot>;
}

export function createDebugSnapshotTool(
	options: DebugSnapshotToolOptions,
): AgentTool {
	return createTool({
		name: DEBUG_SNAPSHOT_TOOL_NAME,
		readOnly: true,
		description: DEBUG_SNAPSHOT_TOOL_DESCRIPTION,
		inputSchema: DEBUG_SNAPSHOT_TOOL_INPUT_SCHEMA,
		execute: async (rawInput: unknown) => {
			try {
				const snapshot = await options.capture(
					parseDebugSnapshotRequest(rawInput),
				);
				return formatDebugSnapshot(snapshot, options.cwd);
			} catch (error) {
				return `Could not read the debug session: ${error instanceof Error ? error.message : String(error)}`;
			}
		},
	});
}
