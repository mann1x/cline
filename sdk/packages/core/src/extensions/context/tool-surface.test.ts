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

	it("records the lead's turn with or without a preparation to wrap, and never a delegated agent's", async () => {
		const { readToolSurface, withToolSurfaceRecording } = await import(
			"./tool-surface"
		);
		const tools = [
			{ name: "editor", description: "Writes files.", inputSchema: {} },
			{
				name: "freecad__get_view",
				description: "A view.",
				inputSchema: {},
				source: "mcp",
			},
		];
		// Auto Compact off: no compaction pass to wrap.
		const bare = withToolSurfaceRecording(undefined, {
			providerId: "lead-only",
			modelId: "m",
			sessionId: "s-bare",
		});
		await (bare as (context: unknown) => unknown)({
			parentAgentId: "lead-1",
			tools,
		});
		expect(readToolSurface("lead-only")).toBeUndefined();
		await (bare as (context: unknown) => unknown)({
			parentAgentId: null,
			tools,
		});
		const surface = readToolSurface("lead-only");
		expect(surface?.tools.map((tool) => tool.name).sort()).toEqual([
			"editor",
			"freecad__get_view",
		]);
		expect(surface?.tools.find((tool) => tool.source === "mcp")?.server).toBe(
			"freecad",
		);
		expect(surface?.charsPerToken).toBeGreaterThan(0);
		// A wrapped preparation still runs and its answer comes back.
		const wrapped = withToolSurfaceRecording(
			((context: { iteration: number }) => context.iteration + 1) as never,
			{ providerId: "wrapped", modelId: "m", sessionId: "s-wrapped" },
		);
		expect(
			(wrapped as (context: unknown) => unknown)({
				parentAgentId: null,
				iteration: 1,
				tools,
			}),
		).toBe(2);
		expect(readToolSurface("wrapped")).toBeDefined();
	});
});
