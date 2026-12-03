import { type AgentTool, createTool } from "@cline/shared";
import { defaultMcpToolNameTransform } from "./name-transform";
import type {
	CreateMcpToolsOptions,
	McpToolDescriptor,
	McpToolProvider,
} from "./types";

/**
 * The description the model is given for an MCP tool.
 *
 * The server name has to be carried here, because it is carried nowhere else.
 * A provider takes a flat list of tools, so the only trace of which server a
 * tool came from is the `serverName__toolName` prefix -- and nothing tells the
 * model that the prefix denotes a server, or that the thing behind it is MCP
 * at all. Asked to "use the MCP LSP server" it does not connect the request to
 * the `lsp__*` tools in front of it.
 *
 * One clause per tool is the whole fix. It costs a handful of tokens on the
 * tools actually connected, where a prompt section naming every server would
 * be paid for on every request whether the servers are used or not -- and the
 * fixed price of tool schemas is already about a third of the window here.
 *
 * This used to return the server's own description untouched whenever it had
 * one, so the sentence naming the server was the branch that essentially never
 * ran: every real MCP server ships descriptions.
 */
function defaultMcpDescription(
	serverName: string,
	tool: McpToolDescriptor,
): string {
	const base = tool.description?.trim();
	const origin = `From the "${serverName}" MCP server.`;
	return base
		? `${base}\n\n${origin}`
		: `Execute MCP tool "${tool.name}". ${origin}`;
}

export async function createMcpTools(
	options: CreateMcpToolsOptions,
): Promise<AgentTool[]> {
	const descriptors = await options.provider.listTools(options.serverName);
	const nameTransform = options.nameTransform ?? defaultMcpToolNameTransform;

	return descriptors.map((descriptor) => {
		const agentToolName = nameTransform({
			serverName: options.serverName,
			toolName: descriptor.name,
		});

		return createTool({
			name: agentToolName,
			resultPolicy: "cache-oversized",
			description: defaultMcpDescription(options.serverName, descriptor),
			inputSchema: descriptor.inputSchema,
			// Counted apart from the agent's own schemas in the request's fixed
			// price. Every MCP tool the session sees is built here, the editor
			// bridge included, so this is the one place that has to say so.
			source: "mcp",
			readOnly: descriptor.readOnlyHint === true,
			timeoutMs: options.timeoutMs,
			retryable: options.retryable,
			maxRetries: options.maxRetries,
			execute: async (input: unknown, context) =>
				options.provider.callTool({
					serverName: options.serverName,
					toolName: descriptor.name,
					arguments:
						input && typeof input === "object" && !Array.isArray(input)
							? (input as Record<string, unknown>)
							: undefined,
					context,
				}),
		});
	});
}

/** The name of the one tool that reaches every on-call MCP server. */
export const MCP_CALL_TOOL_NAME = "mcp_call";

/** `metadata.toolExposure` on a server: its tools stay out of the list, reached through `mcp_call`. */
export function isOnCallMcpServer(registration: {
	metadata?: Record<string, unknown>;
}): boolean {
	return registration.metadata?.toolExposure === "on-call";
}

function firstLine(text: string | undefined): string {
	const line = (text ?? "").trim().split("\n")[0] ?? "";
	return line.length > 160 ? `${line.slice(0, 159)}…` : line;
}

/**
 * One tool for the MCP servers set to be on call: their tools' schemas are
 * never in the request (a server like REA brings 81 to 274 of them), and a
 * skill that knows the few it needs calls them by name. Without `tool` it
 * lists the server's tools, one line each; with `describe` it returns one
 * tool's input schema; otherwise it calls the tool. A server connects on its
 * first use, so an on-call server nobody calls costs nothing.
 */
export function createMcpCallTool(options: {
	provider: McpToolProvider;
	servers: ReadonlyArray<{ name: string; timeoutMs?: number }>;
}): AgentTool {
	const names = options.servers.map((server) => server.name);
	const timeoutMs = Math.max(
		60_000,
		...options.servers.map((server) => server.timeoutMs ?? 0),
	);
	const find = async (server: string, tool: string) => {
		const tools = await options.provider.listTools(server);
		return { tools, match: tools.find((entry) => entry.name === tool) };
	};
	return createTool({
		name: MCP_CALL_TOOL_NAME,
		resultPolicy: "cache-oversized",
		source: "mcp",
		timeoutMs,
		description: `Call a tool of an MCP server that is on call (its tools are not listed here): ${names.map((name) => `"${name}"`).join(", ")}. A skill names the tools to use. Without "tool" it lists the server's tools, one line each; with "describe": true it returns one tool's input schema; otherwise it calls "tool" with "arguments".`,
		inputSchema: {
			type: "object",
			properties: {
				server: { type: "string", enum: names },
				tool: {
					type: "string",
					description: "The server's tool name, as its list shows it.",
				},
				arguments: {
					type: "object",
					description: "The tool's arguments, as its schema asks.",
				},
				describe: {
					type: "boolean",
					description: "Return the tool's input schema instead of calling it.",
				},
			},
			required: ["server"],
		},
		execute: async (input: unknown, context) => {
			const request = (input ?? {}) as {
				server?: string;
				tool?: string;
				arguments?: unknown;
				describe?: boolean;
			};
			const server = request.server ?? "";
			if (!names.includes(server)) {
				throw new Error(
					`"${server}" is not an on-call MCP server here. On call: ${names.join(", ")}.`,
				);
			}
			const tool = request.tool?.trim();
			if (!tool) {
				const tools = await options.provider.listTools(server);
				return tools
					.map((entry) => `${entry.name}: ${firstLine(entry.description)}`)
					.join("\n");
			}
			if (request.describe) {
				const { match, tools } = await find(server, tool);
				if (!match) {
					throw new Error(
						`"${server}" has no tool "${tool}". Its tools: ${tools.map((entry) => entry.name).join(", ")}.`,
					);
				}
				return JSON.stringify(
					{
						name: match.name,
						description: match.description,
						inputSchema: match.inputSchema,
					},
					null,
					2,
				);
			}
			const args = request.arguments;
			return options.provider.callTool({
				serverName: server,
				toolName: tool,
				arguments:
					args && typeof args === "object" && !Array.isArray(args)
						? (args as Record<string, unknown>)
						: undefined,
				context,
			});
		},
	});
}
