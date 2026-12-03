import { describe, expect, it } from "vitest";
import { createMcpCallTool, createMcpTools, isOnCallMcpServer } from "./tools";

function provider(tools: Array<{ name: string; description?: string }>) {
	return {
		listTools: async () =>
			tools.map((t) => ({
				...t,
				inputSchema: { type: "object" as const, properties: {} },
			})),
		callTool: async () => ({ content: [] }),
	};
}

describe("createMcpTools", () => {
	// A provider takes a flat tool list, so the server survives only as a name
	// prefix -- and nothing tells the model the prefix denotes a server. Asked
	// to "use the MCP LSP server" it cannot connect that to lsp__* tools.
	it("names the server even when the tool has its own description", async () => {
		const [tool] = await createMcpTools({
			serverName: "lsp",
			// biome-ignore lint/suspicious/noExplicitAny: a stub provider, not the real transport
			provider: provider([
				{ name: "find_definition", description: "Jump to a symbol." },
			]) as any,
		});

		expect(tool.description).toContain("Jump to a symbol.");
		expect(tool.description).toContain('From the "lsp" MCP server.');
	});

	it("still names the server when the tool has no description", async () => {
		const [tool] = await createMcpTools({
			serverName: "lsp",
			// biome-ignore lint/suspicious/noExplicitAny: a stub provider, not the real transport
			provider: provider([{ name: "find_definition" }]) as any,
		});

		expect(tool.description).toContain("find_definition");
		expect(tool.description).toContain('From the "lsp" MCP server.');
	});

	// The editor bridge routes through this same builder under the synthetic
	// server name, so bridged tools say where they came from too.
	it("names the bridge for tools borrowed from VS Code", async () => {
		const [tool] = await createMcpTools({
			serverName: "vscode",
			// biome-ignore lint/suspicious/noExplicitAny: a stub provider, not the real transport
			provider: provider([
				{ name: "search", description: "Search the workspace." },
			]) as any,
		});

		expect(tool.description).toContain('From the "vscode" MCP server.');
	});

	// The name is load-bearing: isToolAutoApproved resolves a tool by splitting
	// on "__" and looking the server up, so this must not drift.
	it("keeps the serverName__toolName form the auto-approve lookup parses", async () => {
		const [tool] = await createMcpTools({
			serverName: "lsp",
			// biome-ignore lint/suspicious/noExplicitAny: a stub provider, not the real transport
			provider: provider([
				{ name: "find_definition", description: "x" },
			]) as any,
		});

		expect(tool.name).toBe("lsp__find_definition");
		expect(tool.source).toBe("mcp");
	});

	// xOllama's council offers its readers only read-only tools (#372 D2); an
	// MCP tool is one when its server says so, and only then.
	it("takes readOnly from the server's readOnlyHint", async () => {
		const tools = await createMcpTools({
			serverName: "docs",
			provider: {
				listTools: async () => [
					{ name: "search", inputSchema: {}, readOnlyHint: true },
					{ name: "write", inputSchema: {} },
				],
				callTool: async () => ({ content: [] }),
				// biome-ignore lint/suspicious/noExplicitAny: a stub provider, not the real transport
			} as any,
		});

		expect(tools.map((tool) => tool.readOnly === true)).toEqual([true, false]);
	});
});

describe("MCP result policy", () => {
	it("opts in independently of naming and preserves the provider response", async () => {
		const output = { content: [{ type: "text", text: "original" }] };
		const tools = await createMcpTools({
			serverName: "github",
			nameTransform: () => "custom_name",
			provider: {
				listTools: async () => [
					{ name: "get_diff", inputSchema: { type: "object" } },
				],
				callTool: async () => output,
			},
		});
		expect(tools[0].resultPolicy).toBe("cache-oversized");
		expect(await tools[0].execute({}, { agentId: "agent", iteration: 1 })).toBe(
			output,
		);
	});
});

describe("mcp_call for on-call servers", () => {
	const calls: unknown[] = [];
	const provider = {
		listTools: async (server: string) =>
			server === "rea"
				? [
						{
							name: "open_binary",
							description: "Open a binary.\nLong text.",
							inputSchema: {
								type: "object",
								properties: { path: { type: "string" } },
							},
						},
						{
							name: "close_binary",
							description: "Close it.",
							inputSchema: { type: "object" },
						},
					]
				: [],
		callTool: async (request: unknown) => {
			calls.push(request);
			return "ok";
		},
	};
	const tool = createMcpCallTool({
		provider,
		servers: [{ name: "rea", timeoutMs: 600_000 }],
	});
	const run = (input: unknown) =>
		(tool.execute as (input: unknown, context: unknown) => Promise<unknown>)(
			input,
			{},
		);

	it("lists, describes and calls a server's tools by name; only on-call servers", async () => {
		expect(tool.name).toBe("mcp_call");
		expect(await run({ server: "rea" })).toBe(
			"open_binary: Open a binary.\nclose_binary: Close it.",
		);
		expect(
			String(await run({ server: "rea", tool: "open_binary", describe: true })),
		).toContain('"path"');
		await expect(
			run({ server: "rea", tool: "nope", describe: true }),
		).rejects.toThrow(/no tool "nope". Its tools: open_binary, close_binary/);
		expect(
			await run({
				server: "rea",
				tool: "open_binary",
				arguments: { path: "/workspace/a" },
			}),
		).toBe("ok");
		expect(calls.at(-1)).toMatchObject({
			serverName: "rea",
			toolName: "open_binary",
			arguments: { path: "/workspace/a" },
		});
		await expect(run({ server: "github" })).rejects.toThrow(
			/not an on-call MCP server/,
		);
	});

	it("is chosen by metadata.toolExposure", () => {
		expect(isOnCallMcpServer({ metadata: { toolExposure: "on-call" } })).toBe(
			true,
		);
		expect(isOnCallMcpServer({})).toBe(false);
	});
});
