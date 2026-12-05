/**
 * The tools a provider's last conversation was actually sent, and what each
 * one cost, kept where the settings panel can read it.
 *
 * The panel used to price a hand-kept list. On pandorum (2026-12-05) it said
 * 10.6k tokens while the conversation's context bar said 24.5k for 33 tools:
 * the list left out every tool another setting switches on (the subagent
 * tools, the agent-management tools, the task graph, skills, ask_question,
 * restore_file) and its figure for run_commands was a third of what the
 * live schema had grown to. A number the user decides by has to come from
 * what was sent, so it is written from the session, per provider, and the
 * panel lists every row of it.
 *
 * Only the lead's: a delegated agent has a tool set of its own, and writing
 * it here would show the panel a surface the user's conversation never had.
 *
 * Best-effort, as the manifest beside it is: a write that fails leaves the
 * previous surface in place and never touches the turn.
 */

import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { resolveClineDataDir } from "@cline/shared/storage";

export interface ToolSurfaceTool {
	name: string;
	/** Name, description and schema as sent, in tokens at the session's ratio. */
	tokens: number;
	source: "builtin" | "mcp";
	/** For an MCP tool: the server it came from, when its name says. */
	server?: string;
}

export interface ToolSurface {
	/** When it was recorded (ISO). */
	at: string;
	providerId: string;
	modelId: string;
	sessionId?: string;
	/** Most expensive first. */
	tools: ToolSurfaceTool[];
}

/** MCP tools are named `<server>__<tool>`; the on-call tool has no server. */
export function mcpServerOf(name: string): string | undefined {
	const at = name.indexOf("__");
	return at > 0 ? name.slice(0, at) : undefined;
}

export function toolSurfacePath(providerId: string): string {
	return join(
		resolveClineDataDir(),
		"tool-surface",
		`${providerId.replace(/[^\w.-]/g, "_")}.json`,
	);
}

export function writeToolSurface(surface: ToolSurface): void {
	try {
		const path = toolSurfacePath(surface.providerId);
		mkdirSync(join(path, ".."), { recursive: true });
		const temporary = `${path}.${process.pid}.tmp`;
		writeFileSync(temporary, `${JSON.stringify(surface, null, 1)}\n`);
		// Whole or not at all: the panel may read it at any moment.
		renameSync(temporary, path);
	} catch {
		// Best-effort; the previous surface stays.
	}
}

/** The surface last recorded for a provider, or undefined when none was. */
export function readToolSurface(providerId: string): ToolSurface | undefined {
	try {
		const path = toolSurfacePath(providerId);
		if (!existsSync(path)) return undefined;
		const surface = JSON.parse(readFileSync(path, "utf8")) as ToolSurface;
		return Array.isArray(surface?.tools) ? surface : undefined;
	} catch {
		return undefined;
	}
}
