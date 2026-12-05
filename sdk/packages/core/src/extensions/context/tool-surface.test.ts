import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

describe("tool surface", () => {
	let dir: string;
	let previous: string | undefined;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "tool-surface-"));
		previous = process.env.CEREBRILINE_DATA_DIR;
		process.env.CEREBRILINE_DATA_DIR = dir;
	});
	afterEach(() => {
		if (previous === undefined) delete process.env.CEREBRILINE_DATA_DIR;
		else process.env.CEREBRILINE_DATA_DIR = previous;
		rmSync(dir, { recursive: true, force: true });
	});

	it("keeps the last surface per provider, whole, for the panel", async () => {
		const { readToolSurface, toolSurfacePath, writeToolSurface } = await import(
			"./tool-surface"
		);
		expect(readToolSurface("xollama")).toBeUndefined();
		const surface = {
			at: "2026-12-05T12:51:37.639Z",
			providerId: "xollama",
			modelId: "omnimerge-v6",
			tools: [
				{ name: "run_commands", tokens: 1858, source: "builtin" as const },
				{
					name: "freecad__get_view",
					tokens: 377,
					source: "mcp" as const,
					server: "freecad",
				},
			],
		};
		writeToolSurface(surface);
		expect(readToolSurface("xollama")).toEqual(surface);
		expect(toolSurfacePath("open/ai:x")).toMatch(/open_ai_x\.json$/);
	});

	it("names an MCP tool's server from its name", async () => {
		const { mcpServerOf } = await import("./tool-surface");
		expect(mcpServerOf("freecad__create_object")).toBe("freecad");
		expect(mcpServerOf("mcp_call")).toBeUndefined();
	});
});
