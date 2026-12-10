/**
 * Unit tests for the new `SessionRuntime` orchestrator (PLAN.md
 * Step 8d).
 *
 * Scope:
 *  - constructor wires every state owner (conversation store, mistake
 *    tracker, loop detector, hook bridge, event adapter) correctly;
 *  - `run()` drives the injected `AgentRuntime` and fans adapted
 *    legacy `AgentEvent`s to subscribers;
 *  - `abort()` forwards into the active runtime;
 *  - `subscribeEvents` delivers **legacy** `AgentEvent` shapes;
 *  - `addTools` / `updateConnection` / `clearHistory` / `restore`
 *    mutate state;
 *  - `canStartRun` / `shutdown` guards enforce the lifecycle rules.
 */

import {
	type AgentRuntime,
	type AgentRuntimeConfig,
	createAgentRuntime,
} from "@cline/agents";
import {
	type AgentConfig,
	type AgentEvent,
	type AgentExtension,
	type AgentExtensionContext,
	type AgentMessage,
	type AgentModel,
	type AgentRunResult,
	type AgentRuntimeEvent,
	type AgentRuntimeHooks,
	type AgentTool,
	type AgentToolContext,
	EMPTY_CONTENT_TEXT,
} from "@cline/shared";
import { describe, expect, it, vi } from "vitest";
import { createContextCompactionPrepareTurn } from "../../extensions/context/compaction";
import { MESSAGE_BUILDER_LIMIT_ENV } from "../../session/services/message-builder";
import type { CoreCompactionContext } from "../../types/config";
import {
	declaredNoOp,
	introducedRegression,
	SessionRuntime,
	type SessionRuntimeOrchestratorDeps,
} from "./session-runtime-orchestrator";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeAgentConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
	return {
		providerId: "anthropic",
		modelId: "claude-3-5-sonnet",
		apiKey: "test-key",
		systemPrompt: "You are a helpful assistant.",
		tools: [],
		...overrides,
	};
}

interface FakeAgentRuntimeScript {
	/** Events to emit synchronously when `run`/`continue` is called. */
	readonly events?: readonly AgentRuntimeEvent[];
	/** Result returned by `run`/`continue`. Defaults to a completed run. */
	readonly result?: Partial<AgentRunResult>;
	/** If true, reject with the provided error instead of returning. */
	readonly throwError?: Error;
}

/**
 * Build a lightweight fake `AgentRuntime` that records calls and
 * deterministically emits the scripted events/result.
 */
function makeFakeAgentRuntime(script: FakeAgentRuntimeScript = {}): {
	runtime: AgentRuntime;
	calls: { run: unknown[]; continue: unknown[]; abort: unknown[] };
	listeners: Set<(event: AgentRuntimeEvent) => void>;
} {
	const listeners = new Set<(event: AgentRuntimeEvent) => void>();
	const calls = {
		run: [] as unknown[],
		continue: [] as unknown[],
		abort: [] as unknown[],
	};

	const baseResult: AgentRunResult = {
		agentId: "agent_fake",
		runId: "run_fake",
		status: "completed",
		iterations: 1,
		outputText: "ok",
		messages: [],
		usage: {
			inputTokens: 10,
			outputTokens: 5,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			totalCost: 0,
		},
		...script.result,
	};

	const emit = (): void => {
		for (const event of script.events ?? []) {
			for (const listener of listeners) {
				listener(event);
			}
		}
	};

	const runtime = {
		async run(input: unknown) {
			calls.run.push(input);
			emit();
			if (script.throwError) {
				throw script.throwError;
			}
			return baseResult;
		},
		async continue(input: unknown) {
			calls.continue.push(input);
			emit();
			if (script.throwError) {
				throw script.throwError;
			}
			return baseResult;
		},
		abort(reason?: string) {
			calls.abort.push(reason);
		},
		subscribe(listener: (event: AgentRuntimeEvent) => void) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		snapshot() {
			return {
				agentId: "agent_fake",
				runId: "run_fake",
				status: "running" as const,
				iteration: 0,
				messages: [] as readonly AgentMessage[],
				pendingToolCalls: [] as readonly string[],
				usage: {
					inputTokens: 0,
					outputTokens: 0,
					cacheReadTokens: 0,
					cacheWriteTokens: 0,
					totalCost: 0,
				},
			};
		},
	} as unknown as AgentRuntime;

	return { runtime, calls, listeners };
}

function makeSnapshot() {
	return {
		agentId: "agent_fake",
		runId: "run_fake",
		status: "running" as const,
		iteration: 0,
		messages: [] as readonly AgentMessage[],
		pendingToolCalls: [] as readonly string[],
		usage: {
			inputTokens: 0,
			outputTokens: 0,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			totalCost: 0,
		},
	};
}

function makeAgentMessage(
	id: string,
	role: AgentMessage["role"],
	text: string,
): AgentMessage {
	return {
		id,
		role,
		content: [{ type: "text", text }],
		createdAt: Date.now(),
	};
}

/** Convenience to stitch a fake runtime into SessionRuntime deps. */
function withFakeRuntime(script: FakeAgentRuntimeScript = {}): {
	deps: SessionRuntimeOrchestratorDeps;
	calls: ReturnType<typeof makeFakeAgentRuntime>["calls"];
	listeners: ReturnType<typeof makeFakeAgentRuntime>["listeners"];
} {
	const { runtime, calls, listeners } = makeFakeAgentRuntime(script);
	return {
		deps: { createAgentRuntimeImpl: () => runtime },
		calls,
		listeners,
	};
}

function withCapturingFakeRuntime(script: FakeAgentRuntimeScript = {}): {
	deps: SessionRuntimeOrchestratorDeps;
	configs: Parameters<
		NonNullable<SessionRuntimeOrchestratorDeps["createAgentRuntimeImpl"]>
	>[0][];
} {
	const configs: AgentRuntimeConfig[] = [];
	return {
		deps: {
			createAgentRuntimeImpl: (config) => {
				configs.push(config);
				return makeFakeAgentRuntime(script).runtime;
			},
		},
		configs,
	};
}

// ---------------------------------------------------------------------------
// Construction
// ---------------------------------------------------------------------------

describe("SessionRuntime construction", () => {
	it("wires agentId, conversationId, and canStartRun", () => {
		const session = new SessionRuntime(makeAgentConfig());
		expect(session.getAgentId()).toMatch(/^agent_/);
		expect(session.getConversationId()).toMatch(/^conv_/);
		expect(session.canStartRun()).toBe(true);
		expect(session.getMessages()).toEqual([]);
	});

	it("seeds initial messages through ConversationStore", () => {
		const session = new SessionRuntime(
			makeAgentConfig({
				initialMessages: [
					{ role: "user", content: [{ type: "text", text: "hi" }] },
				],
			}),
		);
		expect(session.getMessages()).toHaveLength(1);
	});

	it("exposes an empty extension registry snapshot when no extensions are declared", () => {
		const session = new SessionRuntime(makeAgentConfig());
		const registry = session.getExtensionRegistry();
		expect(registry).toEqual({
			tools: [],
			commands: [],
			rules: [],
			messageBuilder: [],
			providers: [],
			automationEventTypes: [],
			mcpServers: [],
		});
	});
});

// ---------------------------------------------------------------------------
// getExtensionRegistry — real contribution-registry snapshot
// ---------------------------------------------------------------------------

describe("SessionRuntime.getExtensionRegistry", () => {
	it("returns tools/commands registered by extension setup() after the first run", async () => {
		const extTool: AgentTool = {
			name: "ext-echo",
			description: "extension tool",
			inputSchema: {},
			execute: async () => ({}),
		};
		const extCommand = {
			name: "ext-cmd",
			description: "extension command",
			execute: async () => ({}),
		};
		const extension = {
			name: "test-ext",
			manifest: { capabilities: ["tools", "commands"] },
			setup: (api: {
				registerTool: (t: AgentTool) => void;
				registerCommand: (c: typeof extCommand) => void;
			}) => {
				api.registerTool(extTool);
				api.registerCommand(extCommand);
			},
		};
		const { deps } = withFakeRuntime();
		const session = new SessionRuntime(
			makeAgentConfig({
				// @ts-expect-error — AgentExtension interface validates at runtime;
				// this fixture supplies only the fields ContributionRegistry needs.
				extensions: [extension],
			}),
			deps,
		);
		// Before run: registry is validated but not initialized yet.
		expect(session.getExtensionRegistry().tools).toEqual([]);

		await session.run("go");

		const registry = session.getExtensionRegistry();
		expect(registry.tools).toHaveLength(1);
		expect(registry.tools[0].name).toBe("ext-echo");
		expect(registry.commands).toHaveLength(1);
		expect(registry.commands[0].name).toBe("ext-cmd");
		expect(registry.automationEventTypes).toEqual([]);
		expect(registry.mcpServers).toEqual([]);
	});

	it("keeps plugin-registered MCP servers out of direct runtime tools", async () => {
		const extension: AgentExtension = {
			name: "mcp-ext",
			manifest: { capabilities: ["mcp"] },
			setup(api) {
				api.registerMcpServer({
					name: "plugin-mock",
					transport: {
						type: "stdio",
						command: process.execPath,
					},
				});
			},
		};
		const { deps, configs } = withCapturingFakeRuntime();
		const session = new SessionRuntime(
			makeAgentConfig({ extensions: [extension] }),
			deps,
		);

		await session.run("go");

		expect((configs[0]?.tools ?? []).map((tool) => tool.name)).not.toContain(
			"plugin-mock__echo",
		);
		expect(session.getExtensionRegistry().mcpServers).toEqual([
			expect.objectContaining({
				name: "plugin-mock",
				metadata: {
					source: "plugin",
					plugin: "mcp-ext",
				},
			}),
		]);
		await session.shutdown("test");
	});

	it("composes extension-registered rules into the runtime system prompt", async () => {
		const extension: AgentExtension = {
			name: "rules-ext",
			manifest: { capabilities: ["rules"] },
			setup: (api) => {
				api.registerRule({
					id: "rules-ext:primary",
					content: "Always preserve architectural boundaries.",
				});
			},
		};
		const { deps, configs } = withCapturingFakeRuntime();
		const session = new SessionRuntime(
			makeAgentConfig({
				systemPrompt: "Base prompt.",
				extensions: [extension],
			}),
			deps,
		);

		await session.run("go");

		expect(configs[0]?.systemPrompt).toBe(
			"Base prompt.\n\nAlways preserve architectural boundaries.",
		);
	});

	it("composes tool-conditional rules only when the tool is enabled", async () => {
		const conditionalRuleExtension: AgentExtension = {
			name: "conditional-tool-rule",
			manifest: { capabilities: ["rules"] },
			setup: (api) => {
				api.registerRule({
					id: "conditional-tool-rule:guidance",
					content: "Use tasks for durable follow-up work.",
					whenToolAvailable: "tasks",
				});
			},
		};
		const todoListTool: AgentTool = {
			name: "tasks",
			description: "Manage durable agenda items.",
			inputSchema: { type: "object", properties: {} },
			execute: async () => ({ ok: true }),
		};

		const enabledCapture = withCapturingFakeRuntime();
		const enabledSession = new SessionRuntime(
			makeAgentConfig({
				systemPrompt: "Base prompt.",
				tools: [todoListTool],
				extensions: [conditionalRuleExtension],
			}),
			enabledCapture.deps,
		);
		await enabledSession.run("go");

		expect(enabledCapture.configs[0]?.systemPrompt).toBe(
			"Base prompt.\n\nUse tasks for durable follow-up work.",
		);
		expect(enabledCapture.configs[0]?.tools).toContainEqual(todoListTool);

		const disabledCapture = withCapturingFakeRuntime();
		const disabledSession = new SessionRuntime(
			makeAgentConfig({
				systemPrompt: "Base prompt.",
				tools: [todoListTool],
				extensions: [conditionalRuleExtension],
				toolPolicies: { tasks: { enabled: false } },
			}),
			disabledCapture.deps,
		);
		await disabledSession.run("go");

		expect(disabledCapture.configs[0]?.systemPrompt).toBe("Base prompt.");
		expect(disabledCapture.configs[0]?.tools).toEqual([]);
	});

	it("passes session, caller, and logger context into extension setup()", async () => {
		const logger = {
			debug: vi.fn(),
			log: vi.fn(),
			error: vi.fn(),
		};
		const telemetry = {
			capture: vi.fn(),
		} as unknown as AgentConfig["telemetry"];
		const ingestEvent = vi.fn();
		let observed: AgentExtensionContext | undefined;
		const extension: AgentExtension = {
			name: "context-ext",
			manifest: { capabilities: ["tools", "automationEvents"] },
			setup: (_api, ctx) => {
				observed = ctx;
				ctx.logger?.log("plugin setup", {
					sessionId: ctx.session?.sessionId,
				});
			},
		};
		const { deps } = withFakeRuntime();
		const session = new SessionRuntime(
			makeAgentConfig({
				extensions: [extension],
				extensionContext: {
					session: { sessionId: "sess_plugin_context" },
					client: { name: "cline-sdk", version: "1.2.3" },
					user: { distinctId: "user-1" },
					workspace: { rootPath: "/tmp/workspace" },
					automation: { ingestEvent },
					logger,
					telemetry,
				},
			}),
			deps,
		);

		await session.run("go");

		expect(observed?.session?.sessionId).toBe("sess_plugin_context");
		expect(observed?.client).toEqual({
			name: "cline-sdk",
			version: "1.2.3",
		});
		expect(observed?.user?.distinctId).toBe("user-1");
		expect(observed?.workspaceInfo?.rootPath).toBe("/tmp/workspace");
		expect(observed?.automation?.ingestEvent).toBe(ingestEvent);
		expect(observed?.telemetry).toBe(telemetry);
		expect(logger.log).toHaveBeenCalledWith("plugin setup", {
			sessionId: "sess_plugin_context",
		});
	});

	it("passes effective telemetry into AgentRuntime config", async () => {
		const telemetry = {
			capture: vi.fn(),
		} as unknown as AgentConfig["telemetry"];
		const { deps, configs } = withCapturingFakeRuntime();
		const session = new SessionRuntime(makeAgentConfig({ telemetry }), deps);

		await session.run("go");

		expect(configs[0]?.telemetry).toBe(telemetry);
	});

	it("passes dependency telemetry into AgentRuntime config", async () => {
		const telemetry = {
			capture: vi.fn(),
		} as unknown as AgentConfig["telemetry"];
		const { deps, configs } = withCapturingFakeRuntime();
		const session = new SessionRuntime(makeAgentConfig(), {
			...deps,
			telemetry,
		});

		await session.run("go");

		expect(configs[0]?.telemetry).toBe(telemetry);
	});

	it("merges extension-registered tools into the AgentRuntime tools for the turn", async () => {
		const extTool: AgentTool = {
			name: "ext-tool-a",
			description: "ext tool a",
			inputSchema: {},
			execute: async () => ({}),
		};
		const configTool: AgentTool = {
			name: "config-tool-b",
			description: "config tool b",
			inputSchema: {},
			execute: async () => ({}),
		};
		const extension = {
			name: "tool-ext",
			manifest: { capabilities: ["tools"] },
			setup: (api: { registerTool: (t: AgentTool) => void }) => {
				api.registerTool(extTool);
			},
		};

		let observedTools: ReadonlyArray<{ readonly name: string }> = [];
		const { runtime } = makeFakeAgentRuntime();
		const session = new SessionRuntime(
			makeAgentConfig({
				tools: [configTool],
				// @ts-expect-error — minimal fixture, see note above.
				extensions: [extension],
			}),
			{
				createAgentRuntimeImpl: (config) => {
					observedTools = (config.tools ?? []) as ReadonlyArray<{
						readonly name: string;
					}>;
					return runtime;
				},
			},
		);
		await session.run("go");
		const toolNames = observedTools.map((t) => t.name).sort();
		expect(toolNames).toEqual(["config-tool-b", "ext-tool-a"]);
	});
});

describe("SessionRuntime message preparation", () => {
	it("runs registered message builders and API-safe normalization before model calls", async () => {
		const build = vi.fn(async (messages) => [
			...messages,
			{
				role: "user" as const,
				content: [
					{
						type: "text" as const,
						text: "<user_input>builder-added</user_input>",
					},
				],
			},
		]);
		const extension: AgentExtension = {
			name: "message-builder-ext",
			manifest: { capabilities: ["messageBuilders"] },
			setup(api) {
				api.registerMessageBuilder({
					name: "append-builder-message",
					build,
				});
			},
		};
		const { deps, configs } = makeRecordingRuntimeFactory();
		const session = new SessionRuntime(
			makeAgentConfig({ extensions: [extension] }),
			deps,
		);

		await session.run("go");
		const beforeModel = configs[0]?.hooks?.beforeModel;
		expect(beforeModel).toBeDefined();

		const result = await beforeModel?.({
			snapshot: makeSnapshot(),
			request: {
				systemPrompt: "system",
				messages: [
					{
						id: "m1",
						role: "user",
						content: [
							{
								type: "text",
								text: "<user_input>original</user_input>",
							},
						],
						createdAt: 1,
					},
				],
				tools: [],
			},
		});

		expect(build).toHaveBeenCalledTimes(1);
		expect(build.mock.calls[0]?.[0]).toEqual([
			{
				role: "user",
				content: [
					{
						type: "text",
						text: "<user_input>original</user_input>",
					},
				],
			},
		]);
		const textParts = result?.messages?.flatMap((message) =>
			message.content.flatMap((part) =>
				typeof part !== "string" && part.type === "text" ? [part.text] : [],
			),
		);
		expect(textParts).toEqual(["original", "builder-added"]);
	});

	it("aggregates beforeRun appendContext across config and extension hooks", async () => {
		const extension: AgentExtension = {
			name: "run-start-ext",
			manifest: { capabilities: ["hooks"] },
			hooks: {
				beforeRun: () => ({ appendContext: "ext-context" }),
			},
		};
		const { deps } = makeRecordingRuntimeFactory();
		const session = new SessionRuntime(
			makeAgentConfig({
				extensions: [extension],
				hooks: {
					beforeRun: () => ({ appendContext: "config-context" }),
				},
			}),
			deps,
		);

		await (
			session as unknown as {
				ensureExtensionsInitialized(): Promise<void>;
			}
		).ensureExtensionsInitialized();
		const hooks = (
			session as unknown as {
				createRuntimeHooks(): AgentRuntimeConfig["hooks"];
			}
		).createRuntimeHooks();
		const beforeRun = hooks?.beforeRun;
		expect(beforeRun).toBeDefined();

		const result = await beforeRun?.({ snapshot: makeSnapshot() });
		expect(result).toEqual({
			appendContext: "config-context\n\next-context",
		});
	});

	it("keeps an earlier afterTool layer's appendContext when a later layer returns it undefined", async () => {
		// mergeAgentHooks always sets the key, so a merged layer with nothing
		// to add returns `appendContext: undefined` -- which used to erase the
		// context of the layer before it (a workspace folder's rules).
		const extension: AgentExtension = {
			name: "after-tool-ext",
			manifest: { capabilities: ["hooks"] },
			hooks: {
				afterTool: () => ({ appendContext: undefined }),
			},
		};
		const { deps } = makeRecordingRuntimeFactory();
		const session = new SessionRuntime(
			makeAgentConfig({
				extensions: [extension],
				hooks: {
					afterTool: () => ({ appendContext: "folder-rules" }),
				},
			}),
			deps,
		);
		await (
			session as unknown as {
				ensureExtensionsInitialized(): Promise<void>;
			}
		).ensureExtensionsInitialized();
		const hooks = (
			session as unknown as {
				createRuntimeHooks(): AgentRuntimeConfig["hooks"];
			}
		).createRuntimeHooks();
		const result = await hooks?.afterTool?.({
			tool: { name: "read_files" },
			toolCall: { toolCallId: "tc1", toolName: "read_files" },
			input: {},
			result: { output: "ok", isError: false },
			snapshot: makeSnapshot(),
		} as unknown as Parameters<
			NonNullable<NonNullable<AgentRuntimeConfig["hooks"]>["afterTool"]>
		>[0]);
		expect(result?.appendContext).toBe("folder-rules");
	});

	it("returns a stopping beforeRun result without aggregating context into it", async () => {
		const { deps } = makeRecordingRuntimeFactory();
		const session = new SessionRuntime(
			makeAgentConfig({
				hooks: {
					beforeRun: () => ({ stop: true, reason: "blocked at start" }),
				},
			}),
			deps,
		);

		const hooks = (
			session as unknown as {
				createRuntimeHooks(): AgentRuntimeConfig["hooks"];
			}
		).createRuntimeHooks();
		const result = await hooks?.beforeRun?.({ snapshot: makeSnapshot() });
		expect(result).toEqual({ stop: true, reason: "blocked at start" });
	});

	it("merges beforeModel metadata through final message preparation", async () => {
		const extension: AgentExtension = {
			name: "metadata-ext",
			manifest: { capabilities: ["hooks"] },
			hooks: {
				beforeModel: () => ({
					options: {
						metadata: {
							runId: "run-plugin",
							iteration: 2,
						},
					},
				}),
			},
		};
		const { deps, configs } = makeRecordingRuntimeFactory();
		const session = new SessionRuntime(
			makeAgentConfig({
				extensions: [extension],
				hooks: {
					beforeModel: () => ({
						options: {
							metadata: {
								sessionId: "session-config",
								conversationId: "conversation-config",
							},
						},
					}),
				},
			}),
			deps,
		);

		await (
			session as unknown as {
				ensureExtensionsInitialized(): Promise<void>;
			}
		).ensureExtensionsInitialized();
		const hooks = (
			session as unknown as {
				createRuntimeHooks(): AgentRuntimeConfig["hooks"];
			}
		).createRuntimeHooks();
		const beforeModel = hooks?.beforeModel;
		expect(beforeModel).toBeDefined();

		const result = await beforeModel?.({
			snapshot: makeSnapshot(),
			request: {
				systemPrompt: "system",
				messages: [
					{
						id: "m1",
						role: "user",
						content: [
							{
								type: "text",
								text: "<user_input>original</user_input>",
							},
						],
						createdAt: 1,
					},
				],
				tools: [],
			},
		});

		expect(result?.options?.metadata).toMatchObject({
			sessionId: "session-config",
			conversationId: "conversation-config",
			runId: "run-plugin",
			iteration: 2,
		});
		expect(result?.messages?.[0]?.content).toEqual([
			{ type: "text", text: "original" },
		]);
		expect(configs).toHaveLength(0);
	});

	it("adapts prepareTurn with API-safe messages for runtime compaction", async () => {
		const prepareTurn = vi.fn(() => ({
			messages: [
				{
					role: "user" as const,
					content: "compacted transcript",
				},
			],
		}));
		const { deps, configs } = makeRecordingRuntimeFactory();
		const session = new SessionRuntime(
			makeAgentConfig({
				prepareTurn,
				knownModels: {
					"claude-3-5-sonnet": {
						id: "claude-3-5-sonnet",
						maxInputTokens: 200_000,
					},
				},
			}),
			deps,
		);

		await session.run("go");
		const runtimePrepareTurn = configs[0]?.prepareTurn;
		expect(runtimePrepareTurn).toBeDefined();

		const result = await runtimePrepareTurn?.({
			agentId: "agent-1",
			conversationId: "conv-1",
			parentAgentId: null,
			iteration: 1,
			messages: [
				{
					id: "m1",
					role: "user",
					content: [
						{
							type: "text",
							text: "<user_input>large context</user_input>",
						},
					],
					createdAt: 1,
				},
			],
			systemPrompt: "system",
			tools: [],
			model: {},
		});

		expect(prepareTurn).toHaveBeenCalledWith(
			expect.objectContaining({
				agentId: "agent-1",
				conversationId: "conv-1",
				parentAgentId: null,
				iteration: 1,
				messages: [
					expect.objectContaining({
						id: "m1",
						role: "user",
						content: [
							{
								type: "text",
								text: "<user_input>large context</user_input>",
							},
						],
						ts: 1,
					}),
				],
				apiMessages: [
					expect.objectContaining({
						id: "m1",
						role: "user",
						content: [{ type: "text", text: "large context" }],
						ts: 1,
					}),
				],
				model: {
					id: "claude-3-5-sonnet",
					provider: "anthropic",
					info: {
						id: "claude-3-5-sonnet",
						maxInputTokens: 200_000,
					},
				},
			}),
		);
		expect(result?.messages).toHaveLength(1);
		expect(result?.messages?.[0]?.content).toEqual([
			{ type: "text", text: "compacted transcript" },
		]);
		expect(Object.hasOwn(result ?? {}, "systemPrompt")).toBe(false);
	});

	it("forwards the previous request's actual input token count to prepareTurn", async () => {
		// Compaction triggers on the provider's real input count for the previous
		// request, so this bridge must not drop the field while rebuilding the
		// context — otherwise the estimate is the only signal in production.
		const prepareTurn = vi.fn(() => ({
			systemPrompt: "rewritten system prompt",
		}));
		const { deps, configs } = makeRecordingRuntimeFactory();
		const session = new SessionRuntime(makeAgentConfig({ prepareTurn }), deps);

		await session.run("go");
		const runtimePrepareTurn = configs[0]?.prepareTurn;
		expect(runtimePrepareTurn).toBeDefined();

		await runtimePrepareTurn?.({
			agentId: "agent-1",
			conversationId: "conv-1",
			parentAgentId: null,
			iteration: 2,
			messages: [
				{
					id: "m1",
					role: "user",
					content: [{ type: "text", text: "<user_input>task</user_input>" }],
					createdAt: 1,
				},
			],
			systemPrompt: "system",
			tools: [],
			model: {},
			previousRequestInputTokens: 123_456,
		});

		expect(prepareTurn).toHaveBeenCalledWith(
			expect.objectContaining({ previousRequestInputTokens: 123_456 }),
		);
	});

	it("passes the resolved model context limit to auto compaction", async () => {
		const modelId = "local-model";
		const contextWindow = 65_536;
		const compact = vi.fn((_context: CoreCompactionContext) => undefined);
		const prepareTurn = createContextCompactionPrepareTurn({
			providerId: "anthropic",
			modelId,
			compaction: { enabled: true, compact },
		});
		const { deps, configs } = makeRecordingRuntimeFactory();
		const session = new SessionRuntime(
			makeAgentConfig({
				modelId,
				// The discovered catalog entry has no limit; a selected-model
				// override supplies the limit used by the gateway request.
				knownModels: { [modelId]: { id: modelId, name: modelId } },
				providerConfig: {
					providerId: "anthropic",
					modelId,
					maxInputTokens: 128_000,
					modelInfo: { id: modelId, contextWindow },
				},
				prepareTurn,
			}),
			deps,
		);

		await session.run("go");
		await configs[0]?.prepareTurn?.({
			agentId: "agent-1",
			conversationId: "conv-1",
			parentAgentId: null,
			iteration: 1,
			messages: [makeAgentMessage("m1", "user", "x".repeat(300_000))],
			systemPrompt: "system",
			tools: [],
			model: {},
		});

		expect(compact).toHaveBeenCalledTimes(1);
		const context = compact.mock.calls[0]?.[0];
		expect(context?.model.info).toMatchObject({ contextWindow });
		expect(context?.budget.request.maxInputTokens).toBe(contextWindow);
		// Upstream triggers at 0.9 of the window. This fork also keeps the
		// reply's room clear of it, so its trigger sits lower; what the test is
		// about is that it was derived from the resolved window at all.
		expect(context?.budget.request.triggerTokens).toBeLessThanOrEqual(
			contextWindow * 0.9,
		);
		expect(context?.budget.request.triggerTokens).toBeGreaterThan(
			contextWindow / 2,
		);
	});

	it("allows prepareTurn to return only a system prompt", async () => {
		const prepareTurn = vi.fn(() => ({
			systemPrompt: "rewritten system prompt",
		}));
		const { deps, configs } = makeRecordingRuntimeFactory();
		const session = new SessionRuntime(makeAgentConfig({ prepareTurn }), deps);

		await session.run("go");
		const runtimePrepareTurn = configs[0]?.prepareTurn;
		expect(runtimePrepareTurn).toBeDefined();

		const result = await runtimePrepareTurn?.({
			agentId: "agent-1",
			conversationId: "conv-1",
			parentAgentId: null,
			iteration: 1,
			messages: [
				{
					id: "m1",
					role: "user",
					content: [{ type: "text", text: "keep me" }],
					createdAt: 1,
				},
			],
			systemPrompt: "system",
			tools: [],
			model: {},
		});

		expect(result).toEqual({
			systemPrompt: "rewritten system prompt",
		});
	});
});

// ---------------------------------------------------------------------------
// run() / continue()
// ---------------------------------------------------------------------------

it("derives tool image support metadata from resolved provider model catalog", async () => {
	const { deps, configs } = withCapturingFakeRuntime();
	const execute = vi.fn(async () => "ok");
	const telemetry = {
		capture: vi.fn(),
		captureRequired: vi.fn(),
	} as unknown as AgentConfig["telemetry"];
	const session = new SessionRuntime(
		makeAgentConfig({
			providerId: "cline",
			modelId: "anthropic/claude-sonnet-4.6",
			telemetry,
			tools: [
				{
					name: "read_file",
					description: "read a file",
					inputSchema: {},
					execute,
				},
			],
		}),
		deps,
	);

	await session.run("inspect image");

	expect(configs).toHaveLength(1);
	const runtimeConfig = configs[0];
	if (!runtimeConfig) {
		throw new Error("Expected runtime config");
	}
	const tool = runtimeConfig.tools?.[0];
	expect(tool?.execute).toBeDefined();
	if (!tool?.execute) {
		throw new Error("Expected adapted tool execute function");
	}
	const toolContext: AgentToolContext = {
		agentId: "agent-1",
		runId: "run-1",
		iteration: 0,
		toolCallId: "call-1",
		snapshot: {
			agentId: "agent-1",
			status: "running",
			iteration: 0,
			messages: [],
			pendingToolCalls: [],
			usage: {
				inputTokens: 0,
				outputTokens: 0,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
			},
		},
		emitUpdate: () => {},
	};
	const result = await tool.execute({}, toolContext);
	expect(result).toBe("ok");
	expect(execute).toHaveBeenCalledTimes(1);
	expect(execute.mock.calls[0]).toEqual([expect.anything(), toolContext]);
	expect(runtimeConfig.toolContextMetadata).toEqual(
		expect.objectContaining({
			modelSupportsImages: true,
		}),
	);
	// The live telemetry service is a host object with cyclic internals; it
	// must never ride on toolContextMetadata, which crosses process
	// boundaries over JSON IPC (plugin sandbox, hub clients).
	expect(Object.values(runtimeConfig.toolContextMetadata ?? {})).not.toContain(
		telemetry,
	);
	expect(runtimeConfig.toolContextMetadata?.telemetry).toBeUndefined();
});

it.each([
	["absent", undefined],
	["empty", []],
])("keeps image support enabled when the capability list is %s", async (_label, capabilities) => {
	const { deps, configs } = withCapturingFakeRuntime();
	const session = new SessionRuntime(
		makeAgentConfig({
			knownModels: {
				"claude-3-5-sonnet": {
					id: "claude-3-5-sonnet",
					...(capabilities === undefined ? {} : { capabilities }),
				},
			},
		}),
		deps,
	);

	await session.run("inspect image");

	expect(configs[0]?.toolContextMetadata).toEqual(
		expect.objectContaining({ modelSupportsImages: true }),
	);
});

it("disables image support when a populated capability list omits images", async () => {
	const { deps, configs } = withCapturingFakeRuntime();
	const session = new SessionRuntime(
		makeAgentConfig({
			knownModels: {
				"claude-3-5-sonnet": {
					id: "claude-3-5-sonnet",
					capabilities: ["tools", "prompt-cache"],
				},
			},
		}),
		deps,
	);

	await session.run("inspect image");

	expect(configs[0]?.toolContextMetadata).toEqual(
		expect.objectContaining({ modelSupportsImages: false }),
	);
});

describe("SessionRuntime.run", () => {
	it("invokes the injected AgentRuntime and returns an AgentResult", async () => {
		const { deps, calls } = withFakeRuntime({
			result: { outputText: "hello world", iterations: 2 },
		});
		const session = new SessionRuntime(makeAgentConfig(), deps);
		const result = await session.run("Say hi");
		expect(calls.run).toHaveLength(1);
		expect(result.text).toBe("hello world");
		expect(result.iterations).toBe(2);
		expect(result.finishReason).toBe("completed");
		expect(result.model.provider).toBe("anthropic");
		expect(result.model.id).toBe("claude-3-5-sonnet");
		expect(result.startedAt).toBeInstanceOf(Date);
		expect(result.endedAt).toBeInstanceOf(Date);
		expect(typeof result.durationMs).toBe("number");
	});

	it("disables tools and completion-tool policy for dedicated image models", async () => {
		const { deps, configs } = withCapturingFakeRuntime();
		const modelId = "openai/gpt-5-image";
		const session = new SessionRuntime(
			makeAgentConfig({
				modelId,
				knownModels: {
					[modelId]: {
						id: modelId,
						operation: "image-generation",
						capabilities: ["tools", "images"],
						modalities: {
							input: ["text", "image"],
							output: ["image"],
						},
					},
				},
				tools: [
					{
						name: "read_files",
						description: "Read files",
						inputSchema: { type: "object" },
						execute: async () => "contents",
					},
				],
				completionPolicy: { requireCompletionTool: true },
			}),
			deps,
		);

		await session.run("Generate an image");

		expect(configs).toHaveLength(1);
		expect(configs[0]?.tools).toEqual([]);
		expect(configs[0]?.completionPolicy).toBeUndefined();
	});

	it("preserves tools and completion-tool policy for mixed image models", async () => {
		const { deps, configs } = withCapturingFakeRuntime();
		const modelId = "openai/gpt-5-image";
		const completionPolicy = { requireCompletionTool: true };
		const session = new SessionRuntime(
			makeAgentConfig({
				modelId,
				knownModels: {
					[modelId]: {
						id: modelId,
						capabilities: ["tools", "images"],
						modalities: {
							input: ["text", "image"],
							output: ["image", "text"],
						},
					},
				},
				tools: [
					{
						name: "read_files",
						description: "Read files",
						inputSchema: { type: "object" },
						execute: async () => "contents",
					},
				],
				completionPolicy,
			}),
			deps,
		);

		await session.run("Answer normally or generate an image");

		expect(configs).toHaveLength(1);
		expect(configs[0]?.tools?.map((tool) => tool.name)).toEqual(["read_files"]);
		expect(configs[0]?.completionPolicy).toEqual(completionPolicy);
	});

	it("disables tools and completion-tool policy for tool-less mixed image models", async () => {
		const { deps, configs } = withCapturingFakeRuntime();
		const modelId = "google/gemini-2.5-flash-image";
		const session = new SessionRuntime(
			makeAgentConfig({
				modelId,
				knownModels: {
					[modelId]: {
						id: modelId,
						capabilities: ["images"],
						modalities: {
							input: ["text", "image"],
							output: ["text", "image"],
						},
					},
				},
				tools: [
					{
						name: "read_files",
						description: "Read files",
						inputSchema: { type: "object" },
						execute: async () => "contents",
					},
				],
				completionPolicy: { requireCompletionTool: true },
			}),
			deps,
		);

		await session.run("Generate an image");

		expect(configs).toHaveLength(1);
		expect(configs[0]?.tools).toEqual([]);
		expect(configs[0]?.completionPolicy).toBeUndefined();
	});

	it("appends the user turn into the conversation store", async () => {
		const { deps } = withFakeRuntime();
		const session = new SessionRuntime(makeAgentConfig(), deps);
		await session.run("question one");
		// After run.resetForRun() + append, the conversation should
		// contain at least the user message we appended.
		const messages = session.getMessages();
		const userMessage = messages.find((m) => m.role === "user");
		expect(userMessage).toBeDefined();
	});

	it("fans legacy events to subscribers (not new AgentRuntimeEvent shape)", async () => {
		const { deps } = withFakeRuntime({
			events: [
				{
					type: "turn-started",
					iteration: 1,
					snapshot: makeSnapshot(),
				},
			],
		});
		const session = new SessionRuntime(makeAgentConfig(), deps);
		const received: AgentEvent[] = [];
		session.subscribeEvents((event) => received.push(event));
		await session.run("go");

		// Legacy shape: iteration_start, not turn-started.
		const iterationStart = received.find((e) => e.type === "iteration_start");
		expect(iterationStart).toBeDefined();
		expect(
			received.some((e) => (e as { type: string }).type === "turn-started"),
		).toBe(false);
	});

	it("maps run-failed errors into AgentResult via thrown error", async () => {
		const { deps } = withFakeRuntime({ throwError: new Error("boom") });
		const session = new SessionRuntime(makeAgentConfig(), deps);
		await expect(session.run("go")).rejects.toThrow("boom");
		expect(session.getMessages().at(-1)).toMatchObject({
			content: [{ type: "text", text: "boom" }],
			metadata: { displayOnly: true, displayRole: "error" },
		});
	});

	it("rejects re-entrant run while the previous run is still active", async () => {
		let release: (() => void) | undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const slowRuntime = {
			async run() {
				await gate;
				return {
					agentId: "agent_fake",
					runId: "run_fake",
					status: "completed" as const,
					iterations: 1,
					outputText: "",
					messages: [] as readonly AgentMessage[],
					usage: {
						inputTokens: 0,
						outputTokens: 0,
						cacheReadTokens: 0,
						cacheWriteTokens: 0,
						totalCost: 0,
					},
				};
			},
			async continue() {
				await gate;
				return {
					agentId: "agent_fake",
					runId: "run_fake",
					status: "completed" as const,
					iterations: 1,
					outputText: "",
					messages: [] as readonly AgentMessage[],
					usage: {
						inputTokens: 0,
						outputTokens: 0,
						cacheReadTokens: 0,
						cacheWriteTokens: 0,
						totalCost: 0,
					},
				};
			},
			abort() {},
			subscribe() {
				return () => {};
			},
			snapshot() {
				return {
					agentId: "a",
					status: "running" as const,
					iteration: 0,
					messages: [],
					pendingToolCalls: [],
					usage: {
						inputTokens: 0,
						outputTokens: 0,
						cacheReadTokens: 0,
						cacheWriteTokens: 0,
						totalCost: 0,
					},
				};
			},
		} as unknown as AgentRuntime;

		const capture = vi.fn();
		const session = new SessionRuntime(
			makeAgentConfig({
				telemetry: { capture } as unknown as AgentConfig["telemetry"],
			}),
			{
				createAgentRuntimeImpl: () => slowRuntime,
			},
		);
		const first = session.run("one");
		await Promise.resolve();
		expect(session.canStartRun()).toBe(false);
		const before = session.getMessages();
		const events: AgentEvent[] = [];
		session.subscribeEvents((event) => events.push(event));
		await expect(session.continue("two")).rejects.toThrow(/"running"/i);
		await expect(session.run("three")).rejects.toThrow(/"running"/i);
		expect(session.getMessages()).toEqual(before);
		expect(
			capture.mock.calls.filter(
				([event]) => event.event === "session.error_recorded",
			),
		).toHaveLength(0);
		expect(events.filter((event) => event.type === "error")).toHaveLength(0);
		release?.();
		await first;
		expect(session.canStartRun()).toBe(true);
	});
});

describe("SessionRuntime.continue", () => {
	it("delegates to AgentRuntime.continue", async () => {
		const { deps, calls } = withFakeRuntime();
		const session = new SessionRuntime(makeAgentConfig(), deps);
		await session.continue("more");
		expect(calls.continue).toHaveLength(1);
		expect(calls.run).toHaveLength(0);
	});
});

describe("SessionRuntime iteration cap", () => {
	it("finishes a run that used every turn with max_iterations, not error", async () => {
		const { deps } = withFakeRuntime({
			result: {
				status: "failed",
				iterations: 4,
				error: new Error("Agent runtime exceeded maxIterations (4)"),
				limit: "max_iterations",
				outputText: "got halfway",
			},
		});
		const session = new SessionRuntime(
			makeAgentConfig({ maxIterations: 4 }),
			deps,
		);
		const result = await session.run("go");
		expect(result.finishReason).toBe("max_iterations");
		expect(result.iterations).toBe(4);
		// Its last words are the work; the cap is in finishReason.
		expect(result.text).toBe("got halfway");
	});

	it("runs the next continuation with the cap it was given", async () => {
		const { deps, configs } = withCapturingFakeRuntime();
		const session = new SessionRuntime(
			makeAgentConfig({ maxIterations: 4 }),
			deps,
		);
		await session.run("go");
		session.setMaxIterations(10);
		await session.continue("carry on");
		expect(configs.map((config) => config.maxIterations)).toEqual([4, 10]);
		expect(session.getMaxIterations()).toBe(10);
	});
});

// ---------------------------------------------------------------------------
// abort
// ---------------------------------------------------------------------------

describe("SessionRuntime.abort", () => {
	it("forwards the reason into the active AgentRuntime", async () => {
		let release: (() => void) | undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const abortCalls: unknown[] = [];
		const runtime = {
			async run() {
				await gate;
				return {
					agentId: "agent_fake",
					runId: "run_fake",
					status: "aborted" as const,
					iterations: 0,
					outputText: "",
					messages: [] as readonly AgentMessage[],
					usage: {
						inputTokens: 0,
						outputTokens: 0,
						cacheReadTokens: 0,
						cacheWriteTokens: 0,
						totalCost: 0,
					},
				};
			},
			async continue() {
				await gate;
				return {
					agentId: "agent_fake",
					runId: "run_fake",
					status: "aborted" as const,
					iterations: 0,
					outputText: "",
					messages: [] as readonly AgentMessage[],
					usage: {
						inputTokens: 0,
						outputTokens: 0,
						cacheReadTokens: 0,
						cacheWriteTokens: 0,
						totalCost: 0,
					},
				};
			},
			abort(reason?: unknown) {
				abortCalls.push(reason);
				release?.();
			},
			subscribe() {
				return () => {};
			},
			snapshot() {
				return makeSnapshot();
			},
		} as unknown as AgentRuntime;

		const session = new SessionRuntime(makeAgentConfig(), {
			createAgentRuntimeImpl: () => runtime,
		});
		const runPromise = session.run("slow");
		// Wait for the session to install the active runtime. The
		// `buildUserTurnContent` dynamic-import + handler/tool setup
		// yield a handful of microtasks before `runtime.run()` is
		// awaited. Poll until `abort()` produces a call record.
		for (let i = 0; i < 50 && abortCalls.length === 0; i++) {
			session.abort("user cancelled");
			if (abortCalls.length === 0) {
				await new Promise((resolve) => setTimeout(resolve, 5));
			}
		}
		const result = await runPromise;
		expect(abortCalls).toEqual(["user cancelled"]);
		expect(result.finishReason).toBe("aborted");
	});

	it("does not swallow the caller-visible rejection when abort rejects the run", async () => {
		let rejectRun: ((error: Error) => void) | undefined;
		const runGate = new Promise<AgentRunResult>((_resolve, reject) => {
			rejectRun = reject;
		});
		let markRunStarted: (() => void) | undefined;
		const runStarted = new Promise<void>((resolve) => {
			markRunStarted = resolve;
		});
		const abortCalls: unknown[] = [];
		const runtime = {
			async run() {
				markRunStarted?.();
				return await runGate;
			},
			async continue() {
				markRunStarted?.();
				return await runGate;
			},
			abort(reason?: unknown) {
				abortCalls.push(reason);
				rejectRun?.(new Error(String(reason ?? "aborted")));
			},
			subscribe() {
				return () => {};
			},
			snapshot() {
				return makeSnapshot();
			},
		} as unknown as AgentRuntime;

		const session = new SessionRuntime(makeAgentConfig(), {
			createAgentRuntimeImpl: () => runtime,
		});
		const runPromise = session.run("slow");
		await runStarted;
		session.abort("user cancelled");

		await expect(runPromise).rejects.toThrow("user cancelled");
		expect(abortCalls).toEqual(["user cancelled"]);
	});

	it("observes an abort rejection before the caller awaits the run", async () => {
		let rejectRun: ((error: Error) => void) | undefined;
		const runGate = new Promise<AgentRunResult>((_resolve, reject) => {
			rejectRun = reject;
		});
		let markRunStarted: (() => void) | undefined;
		const runStarted = new Promise<void>((resolve) => {
			markRunStarted = resolve;
		});
		const abortCalls: unknown[] = [];
		const runtime = {
			async run() {
				markRunStarted?.();
				return await runGate;
			},
			async continue() {
				markRunStarted?.();
				return await runGate;
			},
			abort(reason?: unknown) {
				abortCalls.push(reason);
				rejectRun?.(new Error(String(reason ?? "aborted")));
			},
			subscribe() {
				return () => {};
			},
			snapshot() {
				return makeSnapshot();
			},
		} as unknown as AgentRuntime;
		const unhandledReasons: unknown[] = [];
		const onUnhandledRejection = (reason: unknown): void => {
			unhandledReasons.push(reason);
		};

		process.prependListener("unhandledRejection", onUnhandledRejection);
		try {
			const session = new SessionRuntime(makeAgentConfig(), {
				createAgentRuntimeImpl: () => runtime,
			});
			const runPromise = session.run("slow");
			await runStarted;
			session.abort("user cancelled");
			await new Promise((resolve) => setTimeout(resolve, 0));

			expect(unhandledReasons).toEqual([]);
			await expect(runPromise).rejects.toThrow("user cancelled");
			expect(abortCalls).toEqual(["user cancelled"]);
		} finally {
			process.off("unhandledRejection", onUnhandledRejection);
		}
	});

	it("is a no-op when no run is active", () => {
		const { deps } = withFakeRuntime();
		const session = new SessionRuntime(makeAgentConfig(), deps);
		expect(() => session.abort()).not.toThrow();
	});
});

// ---------------------------------------------------------------------------
// state mutators
// ---------------------------------------------------------------------------

describe("SessionRuntime.addTools / updateConnection / clearHistory / restore", () => {
	const echoTool: AgentTool = {
		name: "echo",
		description: "e",
		inputSchema: {},
		execute: async () => ({}),
	};

	it("addTools is a no-op when the list is empty", () => {
		const session = new SessionRuntime(makeAgentConfig({ tools: [echoTool] }));
		session.addTools([]);
		expect(session.canStartRun()).toBe(true);
	});

	it("addTools merges new tools and skips duplicates by name", () => {
		const session = new SessionRuntime(makeAgentConfig({ tools: [echoTool] }));
		session.addTools([echoTool, { ...echoTool, name: "other" }]);
		expect(session.canStartRun()).toBe(true);
	});

	it("updateConnection mutates provider/model/api fields for next run", async () => {
		const { deps, calls } = withFakeRuntime();
		const session = new SessionRuntime(makeAgentConfig(), deps);
		session.updateConnection({ modelId: "claude-4", apiKey: "new-key" });
		const result = await session.run("go");
		expect(result.model.id).toBe("claude-4");
		expect(calls.run).toHaveLength(1);
	});

	it("updateConnection clears stale reasoning fields for next run", async () => {
		const { deps, configs } = withCapturingFakeRuntime();
		const session = new SessionRuntime(
			makeAgentConfig({
				thinking: true,
				reasoningEffort: "high",
				thinkingBudgetTokens: 1024,
			}),
			deps,
		);
		session.updateConnection({
			thinking: null,
			reasoningEffort: null,
			thinkingBudgetTokens: null,
		});
		await session.run("go");
		expect(configs[0]?.modelOptions).toBeUndefined();
	});

	it("updateConnection lets explicit thinking disable override a simultaneous budget", async () => {
		const { deps, configs } = withCapturingFakeRuntime();
		const session = new SessionRuntime(
			makeAgentConfig({
				thinking: true,
				reasoningEffort: "high",
				thinkingBudgetTokens: 1024,
			}),
			deps,
		);
		session.updateConnection({
			thinking: false,
			reasoningEffort: "high",
			thinkingBudgetTokens: 2048,
		});
		await session.run("go");
		expect(configs[0]?.modelOptions).toEqual({ thinking: false });
	});

	it("updateConnection enables thinking when a positive budget is supplied", async () => {
		const { deps, configs } = withCapturingFakeRuntime();
		const session = new SessionRuntime(makeAgentConfig(), deps);
		session.updateConnection({ thinkingBudgetTokens: 2048 });
		await session.run("go");
		expect(configs[0]?.modelOptions).toEqual({
			thinking: true,
			thinkingBudgetTokens: 2048,
		});
	});

	it("clearHistory resets the conversation store", () => {
		const session = new SessionRuntime(
			makeAgentConfig({
				initialMessages: [
					{ role: "user", content: [{ type: "text", text: "hi" }] },
				],
			}),
		);
		expect(session.getMessages()).toHaveLength(1);
		session.clearHistory();
		expect(session.getMessages()).toEqual([]);
	});

	it("restore replaces the conversation store with provided messages", () => {
		const session = new SessionRuntime(makeAgentConfig());
		session.restore([
			{ role: "user", content: [{ type: "text", text: "first" }] },
			{ role: "assistant", content: [{ type: "text", text: "second" }] },
		]);
		const messages = session.getMessages();
		expect(messages).toHaveLength(2);
		expect(messages[0].role).toBe("user");
		expect(messages[1].role).toBe("assistant");
	});

	it("caps tool results at the size the host configured", () => {
		// The setting is the point of the plumbing: without it the cap is only
		// reachable through an environment variable, which no settings screen
		// can offer.
		const { deps } = makeRecordingRuntimeFactory();
		const session = new SessionRuntime(
			makeAgentConfig({ maxToolResultChars: 300 }),
			deps,
		);

		const built = session.messageBuilder.buildForApi([
			{
				role: "assistant",
				content: [
					{
						type: "tool_use",
						id: "call_1",
						name: "read_files",
						input: { files: [{ path: "/repo/a.ts" }] },
					},
				],
			},
			{
				role: "user",
				content: [
					{
						type: "tool_result",
						tool_use_id: "call_1",
						name: "read_files",
						content: "x".repeat(20_000),
					},
				],
			},
		]);

		const block = Array.isArray(built[1].content)
			? built[1].content[0]
			: undefined;
		if (block?.type !== "tool_result" || typeof block.content !== "string") {
			throw new Error("expected a tool_result block with string content");
		}
		expect(block.content.length).toBeLessThanOrEqual(300);
	});

	it("restore clears stale MessageBuilder rewrite state when tool ids are reused", async () => {
		const previousThresholdEnv =
			process.env[MESSAGE_BUILDER_LIMIT_ENV.minOutdatedRewriteBytes];
		process.env[MESSAGE_BUILDER_LIMIT_ENV.minOutdatedRewriteBytes] = "7000";
		const { deps, configs } = makeRecordingRuntimeFactory();
		const session = new SessionRuntime(makeAgentConfig(), deps);
		if (previousThresholdEnv === undefined) {
			delete process.env[MESSAGE_BUILDER_LIMIT_ENV.minOutdatedRewriteBytes];
		} else {
			process.env[MESSAGE_BUILDER_LIMIT_ENV.minOutdatedRewriteBytes] =
				previousThresholdEnv;
		}
		await session.run("go");
		const beforeModel = configs[0]?.hooks?.beforeModel;
		if (!beforeModel) {
			throw new Error("expected beforeModel hook");
		}

		const staleRead = "export const x = 1;\n".repeat(7_000);
		const latestRead = "export const x = 2;\n".repeat(7_000);
		const beforeRestore = await beforeModel({
			snapshot: makeSnapshot(),
			request: {
				systemPrompt: "system",
				messages: [
					{
						id: "m0",
						role: "user",
						content: [{ type: "text", text: "task" }],
						createdAt: 1,
					},
					{
						id: "m1",
						role: "assistant",
						content: [
							{
								type: "tool-call",
								toolCallId: "t1",
								toolName: "read_files",
								input: { files: [{ path: "src/a.ts" }] },
							},
						],
						createdAt: 2,
					},
					{
						id: "m2",
						role: "tool",
						content: [
							{
								type: "tool-result",
								toolCallId: "t1",
								toolName: "read_files",
								output: JSON.stringify([
									{ path: "src/a.ts", result: staleRead },
								]),
							},
						],
						createdAt: 3,
					},
					{
						id: "m3",
						role: "assistant",
						content: [
							{
								type: "tool-call",
								toolCallId: "t2",
								toolName: "read_files",
								input: { files: [{ path: "src/a.ts" }] },
							},
						],
						createdAt: 4,
					},
					{
						id: "m4",
						role: "tool",
						content: [
							{
								type: "tool-result",
								toolCallId: "t2",
								toolName: "read_files",
								output: JSON.stringify([
									{ path: "src/a.ts", result: latestRead },
								]),
							},
						],
						createdAt: 5,
					},
				],
				tools: [],
			},
		});
		expect(JSON.stringify(beforeRestore?.messages?.[2])).toContain("outdated");

		session.restore([]);
		const afterRestore = await beforeModel({
			snapshot: makeSnapshot(),
			request: {
				systemPrompt: "system",
				messages: [
					{
						id: "r1",
						role: "assistant",
						content: [
							{
								type: "tool-call",
								toolCallId: "t1",
								toolName: "read_files",
								input: { files: [{ path: "src/a.ts" }] },
							},
						],
						createdAt: 6,
					},
					{
						id: "r2",
						role: "tool",
						content: [
							{
								type: "tool-result",
								toolCallId: "t1",
								toolName: "read_files",
								output: JSON.stringify([
									{ path: "src/a.ts", result: staleRead },
								]),
							},
						],
						createdAt: 7,
					},
				],
				tools: [],
			},
		});

		expect(JSON.stringify(afterRestore?.messages)).not.toContain("outdated");
		expect(JSON.stringify(afterRestore?.messages)).toContain(
			"export const x = 1;",
		);
	});
});

// ---------------------------------------------------------------------------
// real AgentRuntime smoke
// ---------------------------------------------------------------------------

describe("SessionRuntime real AgentRuntime smoke", () => {
	it("does not replay ERROR: EMPTY CONTENT after an empty upstream failure", async () => {
		const modelRequests: AgentMessage[][] = [];
		const scriptedModel: AgentModel = {
			async stream(request) {
				modelRequests.push(request.messages.map((message) => ({ ...message })));
				const turn = modelRequests.length;

				return (async function* () {
					if (turn === 1) {
						yield {
							type: "finish" as const,
							reason: "error" as const,
							error: "upstream failed",
						};
						return;
					}
					yield { type: "text-delta" as const, text: "second ok" };
					yield { type: "finish" as const, reason: "stop" as const };
				})();
			},
		};
		const session = new SessionRuntime(
			makeAgentConfig({
				providerId: "cline",
				modelId: "openai/gpt-5.5",
				apiKey: "test-key",
			}),
			{
				createAgentRuntimeImpl: (config) =>
					createAgentRuntime({ ...config, model: scriptedModel }),
			},
		);

		const first = await session.run("first");
		expect(first.finishReason).toBe("error");
		expect(first.text).toBe("upstream failed");
		expect(first.messages.at(-1)).toMatchObject({
			content: [{ type: "text", text: "upstream failed" }],
			metadata: { displayOnly: true, displayRole: "error" },
		});
		// Exercise a disk round-trip before retrying.
		session.restore(JSON.parse(JSON.stringify(first.messages)));

		const second = await session.continue("second");
		expect(second.finishReason).toBe("completed");
		expect(second.text).toBe("second ok");
		expect(
			second.messages.filter((message) => message.metadata?.displayOnly),
		).toHaveLength(1);
		expect(second.messages.map((message) => message.role)).toEqual([
			"user",
			"assistant",
			"user",
			"assistant",
		]);
		expect(modelRequests).toHaveLength(2);
		expect(
			modelRequests[1]?.some((message) =>
				message.content.some(
					(part) =>
						typeof part !== "string" &&
						part.type === "text" &&
						part.text === EMPTY_CONTENT_TEXT,
				),
			),
		).toBe(false);
		expect(modelRequests[1]?.map((message) => message.role)).toEqual([
			"user",
			"user",
		]);
	});

	it("uses the error message instead of replaying prior assistant text after a tool-call stream failure", async () => {
		const scriptedModel: AgentModel = {
			async stream(request) {
				const turn = request.messages.filter(
					(message) => message.role === "assistant",
				).length;

				return (async function* () {
					if (turn === 0) {
						yield {
							type: "text-delta" as const,
							text: "I am going to make one more cleanup.",
						};
						yield {
							type: "tool-call-delta" as const,
							toolCallId: "call_cleanup",
							toolName: "cleanup",
							inputText: JSON.stringify({ ok: true }),
						};
						yield { type: "finish" as const, reason: "tool-calls" as const };
						return;
					}
					yield {
						type: "finish" as const,
						reason: "error" as const,
						error: "upstream failed after tool result",
					};
				})();
			},
		};
		const session = new SessionRuntime(
			makeAgentConfig({
				providerId: "cline",
				modelId: "openai/gpt-5.5",
				apiKey: "test-key",
				tools: [
					{
						name: "cleanup",
						description: "cleanup",
						inputSchema: { type: "object" },
						execute: async () => ({ ok: true }),
					},
				],
			}),
			{
				createAgentRuntimeImpl: (config) =>
					createAgentRuntime({ ...config, model: scriptedModel }),
			},
		);

		const result = await session.run("first");

		expect(result.finishReason).toBe("error");
		expect(result.text).toBe("upstream failed after tool result");
		expect(result.text).not.toContain("one more cleanup");
		expect(session.getMessages().map((message) => message.role)).toEqual([
			"user",
			"assistant",
			"user",
			"assistant",
		]);
		const lastContent = session.getMessages().at(-2)?.content[0];
		expect(typeof lastContent === "object" ? lastContent.type : undefined).toBe(
			"tool_result",
		);
	});
});

// ---------------------------------------------------------------------------
// external abort signal
// ---------------------------------------------------------------------------

describe("SessionRuntime external abort signal", () => {
	it("observes the parent signal only while a run is active", async () => {
		const controller = new AbortController();
		const addEventListener = vi.spyOn(controller.signal, "addEventListener");
		const removeEventListener = vi.spyOn(
			controller.signal,
			"removeEventListener",
		);
		const { deps } = withFakeRuntime();
		const session = new SessionRuntime(
			makeAgentConfig({ abortSignal: controller.signal }),
			deps,
		);

		expect(addEventListener).not.toHaveBeenCalled();
		await session.run("delegated task");

		expect(addEventListener).toHaveBeenCalledOnce();
		expect(removeEventListener).toHaveBeenCalledOnce();
	});

	it("does not retain the parent signal when extension startup fails", async () => {
		const controller = new AbortController();
		const addEventListener = vi.spyOn(controller.signal, "addEventListener");
		const extension: AgentExtension = {
			name: "failing-startup",
			manifest: { capabilities: ["tools"] },
			setup: () => {
				throw new Error("startup failed");
			},
		};
		const session = new SessionRuntime(
			makeAgentConfig({
				abortSignal: controller.signal,
				extensions: [extension],
				hookErrorMode: "throw",
			}),
		);

		await expect(session.run("delegated task")).rejects.toThrow(
			"startup failed",
		);
		expect(addEventListener).not.toHaveBeenCalled();
	});

	it.each([
		"before",
		"during",
	] as const)("retains a parent abort received %s delegated startup", async (timing) => {
		const controller = new AbortController();
		let releaseStartup: (() => void) | undefined;
		// AgentRuntime plugin setup has no cancellation contract. Release this
		// finite startup explicitly and verify the retained abort is applied before
		// the model runs; making arbitrary plugin initialization abortable is not
		// part of SessionRuntime cancellation propagation.
		const startupGate = new Promise<void>((resolve) => {
			releaseStartup = resolve;
		});
		let markStartupEntered: (() => void) | undefined;
		const startupEntered = new Promise<void>((resolve) => {
			markStartupEntered = resolve;
		});
		const modelStream = vi.fn(async () =>
			(async function* () {
				yield { type: "text-delta" as const, text: "should not run" };
				yield { type: "finish" as const, reason: "stop" as const };
			})(),
		);
		const scriptedModel: AgentModel = { stream: modelStream };

		if (timing === "before") {
			controller.abort("parent session aborted");
		}
		const session = new SessionRuntime(
			makeAgentConfig({ abortSignal: controller.signal }),
			{
				createAgentRuntimeImpl: (config) =>
					createAgentRuntime({
						...config,
						model: scriptedModel,
						plugins: [
							...(config.plugins ?? []),
							{
								name: "delayed-startup",
								async setup() {
									markStartupEntered?.();
									await startupGate;
									return {};
								},
							},
						],
					}),
			},
		);
		const runPromise = session.run("delegated task");
		await startupEntered;
		if (timing === "during") {
			controller.abort("parent session aborted");
		}
		releaseStartup?.();

		await expect(runPromise).resolves.toMatchObject({
			finishReason: "aborted",
		});
		expect(modelStream).not.toHaveBeenCalled();
		await session.shutdown();
	});
});

// ---------------------------------------------------------------------------
// shutdown
// ---------------------------------------------------------------------------

describe("SessionRuntime.shutdown", () => {
	it("rejects new runs without changing a stopped transcript", async () => {
		const capture = vi.fn();
		const session = new SessionRuntime(
			makeAgentConfig({
				telemetry: { capture } as unknown as AgentConfig["telemetry"],
			}),
			withFakeRuntime().deps,
		);
		await session.run("done");
		await session.shutdown();
		const before = session.getMessages();
		const events: AgentEvent[] = [];
		session.subscribeEvents((event) => events.push(event));
		await expect(session.run("again")).rejects.toThrow("after shutdown");
		await expect(session.continue("again")).rejects.toThrow("after shutdown");
		expect(session.getMessages()).toEqual(before);
		expect(events).toEqual([]);
		expect(
			capture.mock.calls.filter(
				([event]) => event.event === "session.error_recorded",
			),
		).toHaveLength(0);
	});
	it("completes successfully when no run is active and locks out future runs", async () => {
		const session = new SessionRuntime(makeAgentConfig());
		await expect(session.shutdown()).resolves.toBeUndefined();
		expect(session.canStartRun()).toBe(false);
	});

	it("is idempotent across repeat calls", async () => {
		const session = new SessionRuntime(makeAgentConfig());
		await session.shutdown();
		await expect(session.shutdown()).resolves.toBeUndefined();
	});

	it("waits for an aborted in-flight run before shutting down", async () => {
		let releaseRun: (() => void) | undefined;
		let markRunEntered: (() => void) | undefined;
		const runEntered = new Promise<void>((resolve) => {
			markRunEntered = resolve;
		});
		const abortCalls: unknown[] = [];
		const runtime = {
			async run() {
				await new Promise<void>((resolve) => {
					releaseRun = resolve;
					markRunEntered?.();
				});
				return {
					agentId: "agent_fake",
					runId: "run_fake",
					status: "aborted" as const,
					iterations: 1,
					outputText: "",
					messages: [],
					usage: {
						inputTokens: 0,
						outputTokens: 0,
						cacheReadTokens: 0,
						cacheWriteTokens: 0,
						totalCost: 0,
					},
				};
			},
			async continue() {
				throw new Error("not used");
			},
			abort(reason?: unknown) {
				abortCalls.push(reason);
				releaseRun?.();
			},
			subscribe() {
				return () => {};
			},
			snapshot() {
				return makeSnapshot();
			},
		} as unknown as AgentRuntime;

		const session = new SessionRuntime(makeAgentConfig(), {
			createAgentRuntimeImpl: () => runtime,
		});

		const runPromise = session.run("slow");
		await runEntered;
		session.abort("session_stop");
		expect(abortCalls).toEqual(["session_stop"]);
		await expect(session.shutdown("session_stop")).resolves.toBeUndefined();
		await expect(runPromise).resolves.toMatchObject({
			finishReason: "aborted",
		});
		expect(session.canStartRun()).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// subscribeEvents lifecycle
// ---------------------------------------------------------------------------

describe("SessionRuntime.subscribeEvents", () => {
	it("still delivers a tool's updates after the run that started it has ended", async () => {
		// A background round outlives the lead's run: its agents' rows are
		// updated through the spawn call's `emitUpdate`, on that run's runtime.
		const { deps, listeners } = withFakeRuntime();
		const session = new SessionRuntime(makeAgentConfig(), deps);
		const received: AgentEvent[] = [];
		session.subscribeEvents((event) => received.push(event));

		await session.run("spawn a round in the background");
		received.length = 0;

		const late: AgentRuntimeEvent[] = [
			{
				type: "tool-updated",
				snapshot: makeSnapshot(),
				iteration: 1,
				toolCall: {
					type: "tool-call",
					toolCallId: "call_spawn",
					toolName: "spawn_agent",
					input: {},
				},
				update: { member: 0, finished: { finishReason: "aborted" } },
			} as unknown as AgentRuntimeEvent,
			// Anything else from an ended run is a straggler, and stays dropped.
			{
				type: "turn-started",
				snapshot: makeSnapshot(),
				iteration: 2,
			} as unknown as AgentRuntimeEvent,
		];
		for (const event of late) {
			for (const listener of listeners) {
				listener(event);
			}
		}

		expect(received).toHaveLength(1);
		expect(received[0]).toEqual(
			expect.objectContaining({
				type: "content_update",
				contentType: "tool",
				toolCallId: "call_spawn",
				update: { member: 0, finished: { finishReason: "aborted" } },
			}),
		);
	});

	it("makes assistant messages visible to getMessages as soon as the runtime emits them", async () => {
		const userMessage = makeAgentMessage("msg_user", "user", "go");
		const assistantMessage = makeAgentMessage(
			"msg_assistant",
			"assistant",
			"saved before run end",
		);
		const snapshot = {
			...makeSnapshot(),
			messages: [userMessage, assistantMessage],
		};
		const { deps } = withFakeRuntime({
			events: [
				{
					type: "message-added",
					snapshot,
					message: assistantMessage,
				},
				{
					type: "assistant-message",
					snapshot,
					iteration: 1,
					message: assistantMessage,
					finishReason: "stop",
				},
			],
		});
		const session = new SessionRuntime(makeAgentConfig(), deps);

		await session.run("go");

		expect(session.getMessages()).toMatchObject([
			{ role: "user", content: [{ type: "text", text: "go" }] },
			{
				role: "assistant",
				content: [{ type: "text", text: "saved before run end" }],
			},
		]);
	});

	it("appends fallback event messages instead of replacing history when the runtime snapshot is empty", async () => {
		const assistantMessage = makeAgentMessage(
			"msg_assistant",
			"assistant",
			"new answer",
		);
		const { deps } = withFakeRuntime({
			events: [
				{
					type: "assistant-message",
					snapshot: makeSnapshot(),
					iteration: 1,
					message: assistantMessage,
					finishReason: "stop",
				},
			],
		});
		const session = new SessionRuntime(
			makeAgentConfig({
				initialMessages: [
					{
						role: "user",
						content: [{ type: "text", text: "prior question" }],
					},
					{
						role: "assistant",
						content: [{ type: "text", text: "prior answer" }],
					},
				],
			}),
			deps,
		);

		await session.continue("next question");

		expect(session.getMessages()).toMatchObject([
			{
				role: "user",
				content: [{ type: "text", text: "prior question" }],
			},
			{
				role: "assistant",
				content: [{ type: "text", text: "prior answer" }],
			},
			{
				role: "user",
				content: "next question",
			},
			{
				role: "assistant",
				content: [{ type: "text", text: "new answer" }],
			},
		]);
	});

	it("unsubscribes cleanly", async () => {
		const { deps } = withFakeRuntime({
			events: [
				{
					type: "turn-finished",
					iteration: 1,
					toolCallCount: 0,
					snapshot: makeSnapshot(),
				},
			],
		});
		const session = new SessionRuntime(makeAgentConfig(), deps);
		const received: AgentEvent[] = [];
		const unsubscribe = session.subscribeEvents((event) =>
			received.push(event),
		);
		unsubscribe();
		await session.run("go");
		expect(received).toHaveLength(0);
	});

	it("swallows listener errors without breaking fanout", async () => {
		const { deps } = withFakeRuntime({
			events: [
				{
					type: "turn-finished",
					iteration: 1,
					toolCallCount: 0,
					snapshot: makeSnapshot(),
				},
			],
		});
		const session = new SessionRuntime(makeAgentConfig(), {
			...deps,
			logger: {
				debug: vi.fn(),
				log: vi.fn(),
				error: vi.fn(),
			},
		});
		const good = vi.fn();
		session.subscribeEvents(() => {
			throw new Error("listener boom");
		});
		session.subscribeEvents(good);
		await session.run("go");
		expect(good).toHaveBeenCalled();
	});
});

// ===========================================================================
// P1 defect regression suites (#1, #2, #3) — added by impl-session-fixer.
// ===========================================================================

/**
 * Build a runtime-factory that records the `AgentRuntimeConfig` it
 * receives on every call and returns an `AgentRunResult` produced by
 * the caller-supplied `producer`. Used to assert seeding / hook wiring.
 */
function makeRecordingRuntimeFactory(
	producer: (
		call: number,
	) => Pick<AgentRunResult, "messages" | "outputText"> | undefined = () =>
		undefined,
): {
	deps: SessionRuntimeOrchestratorDeps;
	configs: Array<
		Parameters<
			NonNullable<SessionRuntimeOrchestratorDeps["createAgentRuntimeImpl"]>
		>[0]
	>;
} {
	const configs: Array<
		Parameters<
			NonNullable<SessionRuntimeOrchestratorDeps["createAgentRuntimeImpl"]>
		>[0]
	> = [];
	const deps: SessionRuntimeOrchestratorDeps = {
		createAgentRuntimeImpl: (config) => {
			configs.push(config);
			const callIndex = configs.length;
			const produced = producer(callIndex);
			const baseResult: AgentRunResult = {
				agentId: "agent_fake",
				runId: `run_fake_${callIndex}`,
				status: "completed",
				iterations: 1,
				outputText: produced?.outputText ?? "",
				messages: produced?.messages ?? [],
				usage: {
					inputTokens: 0,
					outputTokens: 0,
					cacheReadTokens: 0,
					cacheWriteTokens: 0,
					totalCost: 0,
				},
			};
			return {
				async run() {
					return baseResult;
				},
				async continue() {
					return baseResult;
				},
				abort() {},
				subscribe() {
					return () => {};
				},
				snapshot: makeSnapshot,
			} as unknown as AgentRuntime;
		},
	};
	return { deps, configs };
}

// ---------------------------------------------------------------------------
// [#1] initialMessages seeding (P1 defect #1)
// ---------------------------------------------------------------------------

describe("SessionRuntime.run — initialMessages seeding (P1 #1)", () => {
	it("seeds prior transcript into every subsequent run's runtime config", async () => {
		const { deps, configs } = makeRecordingRuntimeFactory((call) => {
			if (call === 1) {
				return {
					outputText: "hi back",
					messages: [
						{
							id: "m1",
							role: "user",
							content: [{ type: "text", text: "hello" }],
							createdAt: 1,
						},
						{
							id: "m2",
							role: "assistant",
							content: [{ type: "text", text: "hi back" }],
							createdAt: 2,
						},
					],
				};
			}
			return undefined;
		});
		const session = new SessionRuntime(makeAgentConfig(), deps);
		await session.run("hello");
		await session.continue("again");
		expect(configs).toHaveLength(2);
		// Turn 1 seeds: just the current-turn user message.
		const firstSeed = configs[0].initialMessages ?? [];
		expect(firstSeed.length).toBe(1);
		expect(firstSeed[0].role).toBe("user");
		// Turn 2 seeds: turn-1 user + assistant + turn-2 user.
		const secondSeed = configs[1].initialMessages ?? [];
		expect(secondSeed.length).toBeGreaterThanOrEqual(3);
		expect(secondSeed.some((m) => m.role === "assistant")).toBe(true);
	});

	it("preserves multi-turn transcript in getMessages() across run + continue", async () => {
		const { deps } = makeRecordingRuntimeFactory((call) => {
			if (call === 1) {
				return {
					outputText: "one",
					messages: [
						{
							id: "u1",
							role: "user",
							content: [{ type: "text", text: "q1" }],
							createdAt: 1,
						},
						{
							id: "a1",
							role: "assistant",
							content: [{ type: "text", text: "one" }],
							createdAt: 2,
						},
					],
				};
			}
			return {
				outputText: "two",
				messages: [
					{
						id: "u1",
						role: "user",
						content: [{ type: "text", text: "q1" }],
						createdAt: 1,
					},
					{
						id: "a1",
						role: "assistant",
						content: [{ type: "text", text: "one" }],
						createdAt: 2,
					},
					{
						id: "u2",
						role: "user",
						content: [{ type: "text", text: "q2" }],
						createdAt: 3,
					},
					{
						id: "a2",
						role: "assistant",
						content: [{ type: "text", text: "two" }],
						createdAt: 4,
					},
				],
			};
		});
		const session = new SessionRuntime(makeAgentConfig(), deps);
		await session.run("q1");
		await session.continue("q2");
		const messages = session.getMessages();
		expect(messages).toHaveLength(4);
		expect(messages.map((m) => m.role)).toEqual([
			"user",
			"assistant",
			"user",
			"assistant",
		]);
	});

	it("seeds runtime with messages provided via restore()", async () => {
		const { deps, configs } = makeRecordingRuntimeFactory();
		const session = new SessionRuntime(makeAgentConfig(), deps);
		session.restore([
			{ role: "user", content: [{ type: "text", text: "prior-user" }] },
			{
				role: "assistant",
				content: [{ type: "text", text: "prior-assistant" }],
			},
		]);
		await session.continue("followup");
		expect(configs).toHaveLength(1);
		const seed = configs[0].initialMessages ?? [];
		expect(seed.length).toBeGreaterThanOrEqual(3);
		expect(seed.some((m) => m.role === "assistant")).toBe(true);
	});
});

// ---------------------------------------------------------------------------
// [#3] MistakeTracker + LoopDetectionTracker wiring (P1 defect #3)
// ---------------------------------------------------------------------------

/**
 * Build a manual AgentRuntime stub that exposes listener fan-out so
 * tests can drive the tracker pipeline by emitting scripted
 * `AgentRuntimeEvent`s synchronously from `run()`/`continue()`.
 */
function makeScriptedRuntime(script: {
	events: readonly AgentRuntimeEvent[];
	/**
	 * Answer each started tool call through the runtime's `afterTool` hook,
	 * as the real runtime does before the next call: failing or succeeding.
	 * The loop guard's verdicts wait for that answer.
	 */
	answerTools?: "fail" | "succeed";
	/**
	 * Answer each started call with this output and then finish it, as the
	 * real runtime does: `afterTool` first, then `tool-finished` with what the
	 * hook returned. Takes the place of `answerTools`.
	 */
	respond?: (call: {
		toolName: string;
		input: unknown;
		toolCallId: string;
	}) => { output: unknown; isError?: boolean };
}): {
	deps: SessionRuntimeOrchestratorDeps;
	abortCalls: string[];
} {
	const abortCalls: string[] = [];
	const baseResult: AgentRunResult = {
		agentId: "agent_fake",
		runId: "run_fake",
		status: "completed",
		iterations: 1,
		outputText: "",
		messages: [],
		usage: {
			inputTokens: 0,
			outputTokens: 0,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			totalCost: 0,
		},
	};
	let listener: ((e: AgentRuntimeEvent) => void) | undefined;
	let hooks: Partial<AgentRuntimeHooks> | undefined;
	const play = async () => {
		for (const e of script.events) {
			listener?.(e);
			if (script.respond && e.type === "tool-started") {
				const answer = script.respond(e.toolCall);
				const after = await hooks?.afterTool?.({
					snapshot: makeSnapshot(),
					tool: { name: e.toolCall.toolName },
					toolCall: e.toolCall,
					input: e.toolCall.input,
					result: answer,
					startedAt: new Date(),
					endedAt: new Date(),
					durationMs: 1,
				} as never);
				const result =
					(after as { result?: typeof answer } | undefined)?.result ?? answer;
				listener?.({
					type: "tool-finished",
					iteration: e.iteration,
					toolCall: e.toolCall,
					message: {
						id: `m${e.toolCall.toolCallId}`,
						role: "tool",
						content: [
							{
								type: "tool-result",
								toolCallId: e.toolCall.toolCallId,
								toolName: e.toolCall.toolName,
								output: result.output,
								isError: result.isError === true,
							},
						],
						createdAt: 1,
					},
					snapshot: makeSnapshot(),
				} as AgentRuntimeEvent);
				continue;
			}
			if (script.answerTools && e.type === "tool-started") {
				await hooks?.afterTool?.({
					snapshot: makeSnapshot(),
					tool: { name: e.toolCall.toolName },
					toolCall: e.toolCall,
					input: e.toolCall.input,
					result:
						script.answerTools === "succeed"
							? {
									output: {
										query: e.toolCall.toolName,
										result: "fine",
										success: true,
									},
								}
							: {
									output: {
										query: e.toolCall.toolName,
										result: "",
										error: "no",
										success: false,
									},
									isError: true,
								},
					startedAt: new Date(),
					endedAt: new Date(),
					durationMs: 1,
				} as never);
			}
		}
	};
	const runtime = {
		async run() {
			await play();
			return baseResult;
		},
		async continue() {
			await play();
			return baseResult;
		},
		abort(reason?: string) {
			abortCalls.push(reason ?? "");
		},
		subscribe(l: (e: AgentRuntimeEvent) => void) {
			listener = l;
			return () => {
				listener = undefined;
			};
		},
		snapshot: makeSnapshot,
	} as unknown as AgentRuntime;
	return {
		deps: {
			createAgentRuntimeImpl: (config: AgentRuntimeConfig) => {
				hooks = config.hooks as Partial<AgentRuntimeHooks>;
				return runtime;
			},
		},
		abortCalls,
	};
}

function failedToolTurnEvents(): AgentRuntimeEvent[] {
	return [
		{ type: "turn-started", iteration: 1, snapshot: makeSnapshot() },
		{
			type: "tool-started",
			iteration: 1,
			toolCall: {
				type: "tool-call",
				toolCallId: "tc",
				toolName: "t",
				input: { n: 1 },
			},
			snapshot: makeSnapshot(),
		},
		{
			type: "tool-finished",
			iteration: 1,
			toolCall: {
				type: "tool-call",
				toolCallId: "tc",
				toolName: "t",
				input: { n: 1 },
			},
			message: {
				id: "m",
				role: "tool",
				content: [
					{
						type: "tool-result",
						toolCallId: "tc",
						toolName: "t",
						output: "fail",
						isError: true,
					},
				],
				createdAt: 1,
			},
			snapshot: makeSnapshot(),
		},
		{
			type: "turn-finished",
			iteration: 1,
			toolCallCount: 1,
			snapshot: makeSnapshot(),
		},
	];
}

function failedStructuredToolTurnEvents(): AgentRuntimeEvent[] {
	return [
		{ type: "turn-started", iteration: 1, snapshot: makeSnapshot() },
		{
			type: "tool-started",
			iteration: 1,
			toolCall: {
				type: "tool-call",
				toolCallId: "tc_structured",
				toolName: "exec",
				input: { cmd: "pwd" },
			},
			snapshot: makeSnapshot(),
		},
		{
			type: "tool-finished",
			iteration: 1,
			toolCall: {
				type: "tool-call",
				toolCallId: "tc_structured",
				toolName: "exec",
				input: { cmd: "pwd" },
			},
			message: {
				id: "m_structured",
				role: "tool",
				content: [
					{
						type: "tool-result",
						toolCallId: "tc_structured",
						toolName: "exec",
						output: {
							message: "sandbox denied",
							code: "EPERM",
						},
						isError: true,
					},
				],
				createdAt: 1,
			},
			snapshot: makeSnapshot(),
		},
		{
			type: "turn-finished",
			iteration: 1,
			toolCallCount: 1,
			snapshot: makeSnapshot(),
		},
	];
}

describe("SessionRuntime.run — tracker wiring (P1 #3)", () => {
	it("aborts after maxConsecutiveMistakes failed-tool turns", async () => {
		const { deps, abortCalls } = makeScriptedRuntime({
			events: failedToolTurnEvents(),
		});
		const session = new SessionRuntime(
			makeAgentConfig({ execution: { maxConsecutiveMistakes: 2 } }),
			deps,
		);
		await session.run("one");
		// First failed turn — counter 1 < 2, no abort yet.
		expect(abortCalls).toHaveLength(0);
		await session.continue("two");
		// Second failed turn — counter reaches 2, tracker calls abort.
		expect(abortCalls.length).toBeGreaterThanOrEqual(1);
	});

	it("serializes structured tool errors in mistake details", async () => {
		const errors: string[] = [];
		const { deps } = makeScriptedRuntime({
			events: failedStructuredToolTurnEvents(),
		});
		const session = new SessionRuntime(
			makeAgentConfig({ execution: { maxConsecutiveMistakes: 1 } }),
			{
				...deps,
				telemetry: undefined,
				logger: {
					log() {},
					debug() {},
					error() {},
				},
			},
		);
		session.subscribeEvents((event) => {
			if (event.type === "error") {
				errors.push(event.error.message);
			}
		});

		await session.run("run tool");

		expect(errors).toContain(
			'1 tool call(s) failed: [exec] {"message":"sandbox denied","code":"EPERM"}',
		);
	});

	it("names a sub-agent's parent on the notices it makes itself, not only on translated events", async () => {
		const notices: Array<Record<string, unknown>> = [];
		const { deps } = makeScriptedRuntime({
			events: failedStructuredToolTurnEvents(),
		});
		const session = new SessionRuntime(
			{
				...makeAgentConfig({ execution: { maxConsecutiveMistakes: 1 } }),
				parentAgentId: "agent_lead",
			},
			{
				...deps,
				telemetry: undefined,
				logger: { log() {}, debug() {}, error() {} },
			},
		);
		session.subscribeEvents((event) => {
			if (event.type === "error") {
				notices.push(event as unknown as Record<string, unknown>);
			}
		});

		await session.run("run tool");

		expect(notices.length).toBeGreaterThan(0);
		for (const notice of notices) {
			expect(notice.parentAgentId).toBe("agent_lead");
			expect(notice.agentId).toBe(session.getAgentId());
		}
	});

	it("resets mistake tracking when run() starts a fresh conversation", async () => {
		const { deps, abortCalls } = makeScriptedRuntime({
			events: failedToolTurnEvents(),
		});
		const session = new SessionRuntime(
			makeAgentConfig({ execution: { maxConsecutiveMistakes: 2 } }),
			deps,
		);
		await session.run("task one");
		expect(abortCalls).toHaveLength(0);
		await session.run("task two");
		expect(abortCalls).toHaveLength(0);
	});

	it("captures task.mistake_limit_reached telemetry exactly once when the limit is hit", async () => {
		const capture = vi.fn();
		const telemetry = {
			capture,
			captureRequired: vi.fn(),
			setDistinctId: vi.fn(),
			setMetadata: vi.fn(),
			updateMetadata: vi.fn(),
			setCommonProperties: vi.fn(),
			updateCommonProperties: vi.fn(),
			isEnabled: vi.fn(() => true),
			recordCounter: vi.fn(),
			recordHistogram: vi.fn(),
			recordGauge: vi.fn(),
			flush: vi.fn(async () => {}),
			dispose: vi.fn(async () => {}),
		};
		const { deps } = makeScriptedRuntime({
			events: failedToolTurnEvents(),
		});
		const session = new SessionRuntime(
			makeAgentConfig({
				execution: { maxConsecutiveMistakes: 2 },
				sessionId: "sess_mistakes",
				telemetry,
			}),
			deps,
		);

		await session.run("one");
		// First failed turn — counter 1 < 2, no telemetry yet.
		const limitEvents = () =>
			capture.mock.calls
				.map((call) => call[0])
				.filter((event) => event.event === "task.mistake_limit_reached");
		expect(limitEvents()).toHaveLength(0);

		await session.continue("two");
		// Second failed turn hits the limit: exactly one event, even though
		// no `onConsecutiveMistakeLimitReached` callback is configured (the
		// tracker falls back to the default stop decision).
		const events = limitEvents();
		expect(events).toHaveLength(1);
		expect(events[0].properties).toMatchObject({
			ulid: "sess_mistakes",
			model: "claude-3-5-sonnet",
			provider: "anthropic",
			reason: "tool_execution_failed",
			consecutiveMistakes: 2,
			maxConsecutiveMistakes: 2,
			isSubagent: false,
		});
		expect(events[0].properties.agentId).toMatch(/^agent_/);
	});

	// One hard verdict is a last warning, not a stop. Measured on a 34-iteration
	// run that had made nine edits and six checks in twenty-four minutes and was
	// ended by a single repeated `editor` call: every soft warning counted
	// strikes down, and then the run ended without the model ever being told the
	// countdown had run out.
	const identicalCall = (i: number): AgentRuntimeEvent => ({
		type: "tool-started",
		iteration: i,
		toolCall: {
			type: "tool-call",
			toolCallId: `tc${i}`,
			toolName: "same",
			input: { a: 1 },
		},
		snapshot: makeSnapshot(),
	});

	const runIdenticalCalls = async (
		count: number,
		answerTools: "fail" | "succeed" = "fail",
	) => {
		const { deps, abortCalls } = makeScriptedRuntime({
			events: [
				{ type: "turn-started", iteration: 1, snapshot: makeSnapshot() },
				...Array.from({ length: count }, (_, i) => identicalCall(i + 1)),
			],
			answerTools,
		});
		const session = new SessionRuntime(
			makeAgentConfig({
				execution: {
					maxConsecutiveMistakes: 6,
					loopDetection: { softThreshold: 2, hardThreshold: 3 },
				},
			}),
			deps,
		);
		await session.run("loop-me");
		return abortCalls;
	};

	// pandorum 2026-09-23 (6djrz): asked for 15 agents of each of five types,
	// the lead sent 75 calls in one message, 15 identical per type. Counted as
	// consecutive attempts, the fifth warned and the sixth stopped the run --
	// no answer had come back between any of them.
	it("counts identical calls in one message once", async () => {
		const { deps, abortCalls } = makeScriptedRuntime({
			events: [
				{ type: "turn-started", iteration: 1, snapshot: makeSnapshot() },
				...Array.from(
					{ length: 15 },
					(_, i): AgentRuntimeEvent => ({
						type: "tool-started",
						iteration: 1,
						toolCall: {
							type: "tool-call",
							toolCallId: `fan${i}`,
							toolName: "same",
							input: { a: 1 },
						},
						snapshot: makeSnapshot(),
					}),
				),
			],
		});
		const session = new SessionRuntime(
			makeAgentConfig({
				execution: {
					maxConsecutiveMistakes: 6,
					loopDetection: { softThreshold: 2, hardThreshold: 3 },
				},
			}),
			deps,
		);
		await session.run("fan-out");
		expect(abortCalls).toHaveLength(0);
	});

	it("warns rather than aborting on the first hard loop verdict", async () => {
		expect(await runIdenticalCalls(3)).toHaveLength(0);
	});

	it("aborts on the second hard loop verdict, naming the loop", async () => {
		const abortCalls = await runIdenticalCalls(4);
		expect(abortCalls.length).toBeGreaterThanOrEqual(1);
		// The reason has to say a loop stopped it. Reporting a forced stop as
		// "maximum consecutive mistakes reached (6)" names a limit that was never
		// approached -- the count here is 2 of 6, and the limit is where a reader
		// then goes looking.
		expect(String(abortCalls[0])).toContain("loop");
		expect(String(abortCalls[0])).not.toContain("(6)");
	});

	// pandorum h0o2o (2026-09-28): the lead read "LOOPING, loop guard stopped it
	// at iteration 21" about three agents and could not tell what any of them
	// had been repeating, so its resume instructions were generic. The abort
	// reason is what that notice quotes.
	it("names the repeated call in the abort reason", async () => {
		const abortCalls = await runIdenticalCalls(4);
		expect(String(abortCalls[0])).toContain("it kept sending `same` {a: 1}");
	});

	// User ruling (2026-11-14): "dont think a successful repeat should count
	// as a mistake". The verdict is formed before the call runs; a repeat
	// that works records nothing and stops nothing.
	it("neither stops nor records a mistake for repeats that succeed", async () => {
		expect(await runIdenticalCalls(8, "succeed")).toHaveLength(0);
	});

	// A success clears only its own call's escalation, so failures in between
	// still add up to the stop.
	it("still stops a repeat that keeps failing", async () => {
		expect((await runIdenticalCalls(4, "fail")).length).toBeGreaterThanOrEqual(
			1,
		);
	});

	/**
	 * The restore-and-reapply carousel: each round the same `editor` call
	 * lands on the same text with the same result, and `restore_file` puts
	 * the text back. Every call succeeds. `landedResult` gives the editor's
	 * answer for a round.
	 */
	const runCarousel = async (
		rounds: number,
		landedResult: (round: number) => string = () =>
			"Replaced line 3 in /w/a.js\n```diff\n-3: b\n+3: B\n```",
	) => {
		const events: AgentRuntimeEvent[] = [
			{ type: "turn-started", iteration: 1, snapshot: makeSnapshot() },
		];
		for (let round = 1; round <= rounds; round++) {
			for (const [name, input] of [
				["editor", { path: "/w/a.js", start_line: 3, new_text: "B" }],
				["restore_file", { path: "/w/a.js", revision: "1" }],
			] as const) {
				events.push({
					type: "tool-started",
					iteration: round,
					toolCall: {
						type: "tool-call",
						toolCallId: `${name}-${round}`,
						toolName: name,
						input,
					},
					snapshot: makeSnapshot(),
				});
			}
		}
		const { deps, abortCalls } = makeScriptedRuntime({
			events,
			respond: (call) => {
				const round = Number(call.toolCallId.split("-").pop());
				return {
					output: {
						query: call.toolName,
						result:
							call.toolName === "editor"
								? `${landedResult(round)}\nThe file is now revision #${round * 2}.`
								: `\`/w/a.js\` is back to revision #1. That is now revision #${round * 2 + 1}.`,
						success: true,
					},
				};
			},
		});
		const session = new SessionRuntime(
			makeAgentConfig({
				execution: {
					maxConsecutiveMistakes: 6,
					loopDetection: { softThreshold: 2, hardThreshold: 3 },
				},
			}),
			deps,
		);
		const notices: Array<Record<string, unknown>> = [];
		session.subscribeEvents((event) => {
			if (
				event.type === "notice" &&
				event.metadata?.kind === "loop_detection"
			) {
				notices.push(event.metadata);
			}
		});
		await session.run("carousel");
		return { notices, abortCalls };
	};

	// The user, on 4.100.280: "avoiding nudging a single successful retry and
	// keep the loop detection for a sequence should be possible". A carousel
	// is a sequence of successes, and it is still warned and stopped.
	it("warns and then stops an edit that keeps landing on the same text", async () => {
		const { notices, abortCalls } = await runCarousel(8);
		const editorPhases = notices
			.filter((notice) => notice.toolName === "editor")
			.map((notice) => notice.phase);
		expect(editorPhases).toEqual([
			"soft",
			"soft",
			"soft",
			"hard",
			"hard",
			"stopped",
		]);
		// Rounds 3, 4 and 5 warn; 6 is the last warning; 7 stops.
		expect(
			notices
				.filter((notice) => notice.toolName === "editor")
				.map((notice) => notice.iteration),
		).toEqual([3, 4, 5, 6, 7, 7]);
		expect(abortCalls.length).toBeGreaterThanOrEqual(1);
		expect(String(abortCalls[0])).toContain("loop");
		// The restores in between are not what is warned about.
		expect(
			notices.filter((notice) => notice.toolName === "restore_file"),
		).toEqual([]);
	});

	it("says nothing about an edit that lands with a different result each round", async () => {
		const { notices, abortCalls } = await runCarousel(
			8,
			(round) =>
				`Replaced line 3 in /w/a.js\n\`\`\`diff\n-3: b\n+3: B${round}\n\`\`\``,
		);
		expect(notices).toEqual([]);
		expect(abortCalls).toHaveLength(0);
	});

	// automaticum #1811: a harness arm that stops at the first guard trip saw
	// the reasoning-loop and intent cuts on the event stream and nothing at all
	// from this guard -- the warning rode on the tool result and the stop on
	// the mistake tracker, neither of which names the loop guard.
	/**
	 * The notices one run of four identical calls produces. A warning's notice
	 * goes out when the warning reaches the call's result, so each call is
	 * answered through `afterTool` -- failing, unless `succeed` -- and the
	 * notices are put back in the order the calls came in.
	 */
	const loopNoticesFor = async (
		overrides: Partial<AgentConfig> = {},
		succeed = false,
	) => {
		const { deps } = makeScriptedRuntime({
			events: [
				{ type: "turn-started", iteration: 1, snapshot: makeSnapshot() },
				...Array.from({ length: 4 }, (_, i) => identicalCall(i + 1)),
			],
			answerTools: succeed ? "succeed" : "fail",
		});
		const session = new SessionRuntime(
			makeAgentConfig({
				execution: {
					maxConsecutiveMistakes: 6,
					loopDetection: { softThreshold: 2, hardThreshold: 3 },
				},
				...overrides,
			}),
			deps,
		);
		const notices: Array<Record<string, unknown>> = [];
		session.subscribeEvents((event) => {
			if (
				event.type === "notice" &&
				event.metadata?.kind === "loop_detection"
			) {
				notices.push(event.metadata);
			}
		});
		await session.run("loop-me");
		// Stable: a call's own notices keep their order.
		return [...notices].sort(
			(a, b) => (a.iteration as number) - (b.iteration as number),
		);
	};

	it("shows no warning for a repeat that succeeded, since none was given", async () => {
		// pandorum kf07w: a read straight after `restore_file` was shown as
		// "warning it to change approach" while the model was told nothing.
		const notices = await loopNoticesFor({}, true);
		expect(notices.map((notice) => notice.phase)).not.toContain("soft");
	});

	it("announces each loop-detection action as a status notice", async () => {
		const notices = await loopNoticesFor();
		expect(notices.map((notice) => notice.phase)).toEqual([
			"soft",
			"hard",
			"hard",
			"stopped",
		]);
		expect(notices[0]).toMatchObject({
			reason: "loop_detection",
			iteration: 2,
			toolName: "same",
		});
		expect(notices.slice(1).map((notice) => notice.escalation)).toEqual([
			1, 2, 2,
		]);
		expect(notices[3]).toMatchObject({ escalationLimit: 2, iteration: 4 });
	});

	it("does not announce a stop the host answered with continue", async () => {
		const notices = await loopNoticesFor({
			onConsecutiveMistakeLimitReached: () => ({ action: "continue" }),
		});
		expect(notices.map((notice) => notice.phase)).toEqual([
			"soft",
			"hard",
			"hard",
		]);
	});

	// The warning used to be appended to the conversation store, which the run
	// had already snapshotted and would overwrite when it finished. Measured on
	// a live session: the guard counted six refusals of one `editor` call, and
	// not one of the twenty-six requests on the wire carried a word of it.
	it("puts the strike countdown into the tool result the model reads", async () => {
		const noChange =
			"Editor operation failed: No change: lines 94-98 already reads exactly this way in game.html.";
		const call = (id: string) => ({
			type: "tool-call" as const,
			toolCallId: id,
			toolName: "editor",
			input: { path: "game.html", start_line: 94 },
		});
		const refusal = (id: string): AgentRuntimeEvent => ({
			type: "tool-finished",
			iteration: 1,
			toolCall: call(id),
			message: {
				id: `m${id}`,
				role: "tool",
				content: [
					{
						type: "tool-result",
						toolCallId: id,
						toolName: "editor",
						output: {
							query: "edit",
							result: "",
							error: noChange,
							success: false,
						},
						isError: true,
					},
				],
				createdAt: 1,
			},
			snapshot: makeSnapshot(),
		});
		const { deps } = makeScriptedRuntime({
			events: [
				{ type: "turn-started", iteration: 1, snapshot: makeSnapshot() },
				{
					type: "tool-started",
					iteration: 1,
					toolCall: call("tc1"),
					snapshot: makeSnapshot(),
				},
				refusal("tc1"),
				// The repeat. This is the one the guard has something to say about.
				{
					type: "tool-started",
					iteration: 2,
					toolCall: call("tc2"),
					snapshot: makeSnapshot(),
				},
			],
		});
		let capturedHooks: Partial<AgentRuntimeHooks> | undefined;
		const createRuntime = deps.createAgentRuntimeImpl as (
			config: AgentRuntimeConfig,
		) => AgentRuntime;
		const session = new SessionRuntime(makeAgentConfig({}), {
			createAgentRuntimeImpl: (config: AgentRuntimeConfig) => {
				capturedHooks = config.hooks as Partial<AgentRuntimeHooks>;
				return createRuntime(config);
			},
		});

		await session.run("fix the game");

		const after = await capturedHooks?.afterTool?.({
			snapshot: makeSnapshot(),
			tool: { name: "editor" },
			toolCall: call("tc2"),
			input: {},
			result: {
				output: { query: "edit", result: "", error: noChange, success: false },
				isError: true,
			},
			startedAt: new Date(),
			endedAt: new Date(),
			durationMs: 1,
		} as never);

		const error = (after?.result?.output as { error: string }).error;
		expect(error).toContain("No change");
		expect(error).toContain("strikes left");
	});

	it("resets loop detection when run() starts a fresh conversation", async () => {
		const identical = (i: number): AgentRuntimeEvent => ({
			type: "tool-started",
			iteration: i,
			toolCall: {
				type: "tool-call",
				toolCallId: `tc${i}`,
				toolName: "same",
				input: { a: 1 },
			},
			snapshot: makeSnapshot(),
		});
		const { deps, abortCalls } = makeScriptedRuntime({
			events: [
				{ type: "turn-started", iteration: 1, snapshot: makeSnapshot() },
				identical(1),
				identical(1),
			],
		});
		const session = new SessionRuntime(
			makeAgentConfig({
				execution: {
					maxConsecutiveMistakes: 6,
					loopDetection: { softThreshold: 2, hardThreshold: 3 },
				},
			}),
			deps,
		);
		await session.run("task one");
		expect(abortCalls).toHaveLength(0);
		await session.run("task two");
		expect(abortCalls).toHaveLength(0);
	});

	it("does not trigger loop-detection when execution.loopDetection === false", async () => {
		const identical = (i: number): AgentRuntimeEvent => ({
			type: "tool-started",
			iteration: i,
			toolCall: {
				type: "tool-call",
				toolCallId: `tc${i}`,
				toolName: "same",
				input: { a: 1 },
			},
			snapshot: makeSnapshot(),
		});
		const { deps, abortCalls } = makeScriptedRuntime({
			events: [
				{ type: "turn-started", iteration: 1, snapshot: makeSnapshot() },
				identical(1),
				identical(1),
				identical(1),
				identical(1),
				identical(1),
			],
		});
		const session = new SessionRuntime(
			makeAgentConfig({ execution: { loopDetection: false } }),
			deps,
		);
		await session.run("many-identical");
		expect(abortCalls).toHaveLength(0);
	});

	it("does not abort on productive turns (successful tool calls)", async () => {
		const events: AgentRuntimeEvent[] = [
			{ type: "turn-started", iteration: 1, snapshot: makeSnapshot() },
			{
				type: "tool-started",
				iteration: 1,
				toolCall: {
					type: "tool-call",
					toolCallId: "ok",
					toolName: "t",
					input: { n: 1 },
				},
				snapshot: makeSnapshot(),
			},
			{
				type: "tool-finished",
				iteration: 1,
				toolCall: {
					type: "tool-call",
					toolCallId: "ok",
					toolName: "t",
					input: { n: 1 },
				},
				message: {
					id: "m",
					role: "tool",
					content: [
						{
							type: "tool-result",
							toolCallId: "ok",
							toolName: "t",
							output: "ok",
						},
					],
					createdAt: 1,
				},
				snapshot: makeSnapshot(),
			},
			{
				type: "turn-finished",
				iteration: 1,
				toolCallCount: 1,
				snapshot: makeSnapshot(),
			},
		];
		const { deps, abortCalls } = makeScriptedRuntime({ events });
		const session = new SessionRuntime(
			makeAgentConfig({ execution: { maxConsecutiveMistakes: 2 } }),
			deps,
		);
		await session.run("a");
		await session.continue("b");
		await session.continue("c");
		expect(abortCalls).toHaveLength(0);
	});
});

// ---------------------------------------------------------------------------
// Auth retry
// ---------------------------------------------------------------------------

describe("SessionRuntime auth retry", () => {
	const authFailure = {
		status: "failed",
		error: new Error(
			"Unauthorized: Please make sure you're using the latest version of Cline and re-authenticate your Cline account.",
		),
	} satisfies Partial<AgentRunResult>;

	/** Runtime factory that scripts each successive AgentRuntime build. */
	function withSequencedRuntimes(scripts: FakeAgentRuntimeScript[]): {
		deps: SessionRuntimeOrchestratorDeps;
		createdCount: () => number;
	} {
		let created = 0;
		const deps: SessionRuntimeOrchestratorDeps = {
			createAgentRuntimeImpl: () => {
				const script = scripts[Math.min(created, scripts.length - 1)];
				created += 1;
				return makeFakeAgentRuntime(script).runtime;
			},
		};
		return { deps, createdCount: () => created };
	}

	it("retries once with refreshed credentials when a run fails with an auth error", async () => {
		const onAuthError = vi.fn(async () => true);
		const capture = vi.fn();
		const telemetry = { capture } as unknown as AgentConfig["telemetry"];
		const { deps, createdCount } = withSequencedRuntimes([
			{
				result: authFailure,
				events: [
					{
						type: "run-failed",
						snapshot: makeSnapshot(),
						error: authFailure.error,
					},
				],
			},
			{ result: { outputText: "recovered" } },
		]);
		const session = new SessionRuntime(
			makeAgentConfig({ onAuthError, telemetry }),
			deps,
		);

		const terminalEvents: AgentEvent[] = [];
		session.subscribeEvents((event) => terminalEvents.push(event));
		const result = await session.run("go");

		expect(onAuthError).toHaveBeenCalledTimes(1);
		expect(createdCount()).toBe(2);
		expect(result.finishReason).toBe("completed");
		expect(result.text).toBe("recovered");
		expect(
			terminalEvents.filter(
				(event) => event.type === "error" && !event.recoverable,
			),
		).toHaveLength(0);
		expect(
			result.messages.some((message) => message.metadata?.displayOnly),
		).toBe(false);
		expect(
			session.getMessages().some((message) => message.metadata?.displayOnly),
		).toBe(false);
		expect(
			capture.mock.calls.some(
				([event]) => event.event === "session.error_recorded",
			),
		).toBe(false);
		expect(capture).toHaveBeenCalledWith({
			event: "user.auth_run_retry",
			properties: { provider: "anthropic", recovered: true },
		});
	});

	it("records and reports only the final failed authentication attempt", async () => {
		const capture = vi.fn();
		const { deps } = withSequencedRuntimes([
			{
				result: authFailure,
				events: [
					{
						type: "run-failed",
						snapshot: makeSnapshot(),
						error: authFailure.error,
					},
				],
			},
			{
				result: {
					status: "failed",
					error: new Error("API key expired after refresh"),
				},
			},
		]);
		const session = new SessionRuntime(
			makeAgentConfig({
				onAuthError: async () => true,
				telemetry: { capture } as unknown as AgentConfig["telemetry"],
			}),
			deps,
		);
		const events: AgentEvent[] = [];
		session.subscribeEvents((event) => events.push(event));
		const result = await session.run("go");
		expect(
			result.messages.filter((message) => message.metadata?.displayOnly),
		).toEqual([
			expect.objectContaining({
				content: [{ type: "text", text: "API key expired after refresh" }],
			}),
		]);
		expect(
			events.filter((event) => event.type === "error" && !event.recoverable),
		).toHaveLength(1);
		const recorded = capture.mock.calls.filter(
			([event]) => event.event === "session.error_recorded",
		);
		expect(recorded).toHaveLength(1);
		expect(recorded[0]?.[0].properties).toEqual({
			sessionId: undefined,
			provider: "anthropic",
			model: "claude-3-5-sonnet",
			source: "result",
		});
	});

	it("returns the failed result when the host cannot refresh credentials", async () => {
		const onAuthError = vi.fn(async () => false);
		const { deps, createdCount } = withSequencedRuntimes([
			{
				result: authFailure,
				events: [
					{
						type: "run-failed",
						snapshot: makeSnapshot(),
						error: authFailure.error,
					},
				],
			},
		]);
		const session = new SessionRuntime(makeAgentConfig({ onAuthError }), deps);

		const result = await session.run("go");

		expect(onAuthError).toHaveBeenCalledTimes(1);
		expect(createdCount()).toBe(1);
		expect(result.finishReason).toBe("error");
	});

	it("does not invoke onAuthError for non-auth failures", async () => {
		const onAuthError = vi.fn(async () => true);
		const { deps, createdCount } = withSequencedRuntimes([
			{
				result: {
					status: "failed",
					error: new Error("Model stream failed"),
				},
			},
		]);
		const session = new SessionRuntime(makeAgentConfig({ onAuthError }), deps);

		const result = await session.run("go");

		expect(onAuthError).not.toHaveBeenCalled();
		expect(createdCount()).toBe(1);
		expect(result.finishReason).toBe("error");
	});
});

describe("introducedRegression", () => {
	// The measured failure this exists for: eight consecutive `editor` calls,
	// every one `success: true`, the file's diagnostics going 2 -> 20 and the
	// class under repair written into the file three times. Judged on failure
	// alone all eight looked productive, so the barren-repeat counter reset on
	// each and the loop stop could never fire.
	it("sees the mark the host puts on an edit that broke the file", () => {
		expect(
			introducedRegression({
				query: "edit:game.html",
				result: "Replaced lines 84-98",
				success: true,
				regressed: true,
			}),
		).toBe(true);
	});

	it("leaves a successful, clean edit alone", () => {
		expect(
			introducedRegression({
				query: "edit:game.html",
				result: "Replaced lines 84-98",
				success: true,
			}),
		).toBe(false);
	});

	it("finds the mark on any entry of a batched result", () => {
		expect(
			introducedRegression([
				{ query: "edit:a.ts", result: "ok", success: true },
				{ query: "edit:b.ts", result: "ok", success: true, regressed: true },
			]),
		).toBe(true);
	});

	it("reads anything unrecognised as no regression", () => {
		// Same conservative rule as `allOperationsFailed`: this feeds a loop
		// stop, and the cost of guessing wrong is ending a task that worked.
		expect(introducedRegression(undefined)).toBe(false);
		expect(introducedRegression("edited")).toBe(false);
		expect(introducedRegression({ regressed: "yes" })).toBe(false);
		expect(introducedRegression([])).toBe(false);
	});
});

describe("declaredNoOp", () => {
	const noChange =
		"Editor operation failed: No change: lines 94-96 already reads exactly this way in game.html. The file was not modified.";

	it("recognises the tool refusing an edit that asks for nothing", () => {
		expect(
			declaredNoOp({
				query: "edit:game.html",
				result: "",
				error: noChange,
				success: false,
			}),
		).toBe(true);
	});

	it("recognises it inside a multi-operation result", () => {
		expect(
			declaredNoOp([
				{ query: "edit:a.ts", result: "changed", success: true },
				{
					query: "edit:game.html",
					result: "",
					error: noChange,
					success: false,
				},
			]),
		).toBe(true);
	});

	// The other refusal reached the same way, and the one that was missing.
	// Measured live on pandorum: one 4,991-character whole-class replacement at
	// line 84, sent seven times, refused identically every time -- seven because
	// this fell through to the ordinary six-strike ladder instead of the short
	// one, for want of the marker being recognised here.
	it("recognises the tool refusing an edit that would duplicate the range", () => {
		expect(
			declaredNoOp({
				query: "edit:game.html",
				result: "",
				error:
					"Editor operation failed: Duplicated instead of replaced: the edit to lines 84-98 in game.html was not applied.",
				success: false,
			}),
		).toBe(true);
	});

	// An ordinary failure may stop failing next time; this one cannot, which is
	// the whole distinction the loop tracker acts on.
	it("does not fire on an ordinary failure", () => {
		expect(
			declaredNoOp({
				query: "edit:game.html",
				result: "",
				error:
					"Editor operation failed: No replacement performed: text not found in game.html.",
				success: false,
			}),
		).toBe(false);
	});

	it("does not fire on success, whatever the text says", () => {
		expect(
			declaredNoOp({
				query: "edit:game.html",
				result: noChange,
				success: true,
			}),
		).toBe(false);
	});

	it("ignores shapes it does not recognise", () => {
		expect(declaredNoOp(undefined)).toBe(false);
		expect(declaredNoOp("No change: something")).toBe(false);
		expect(declaredNoOp([{ success: false }])).toBe(false);
	});
});

describe("a tool result that arrives already serialised", () => {
	// `editor` sends the `{query, result, success, error}` envelope as a JSON
	// string, not an object. Every predicate here used to fall through the
	// `typeof entry === "object"` test to its safe answer, and the safe answer
	// is "productive" -- which clears the loop tally. Measured live: the
	// identical `editor` call six times against six `No change` refusals, each
	// recorded as a productive call, so neither the warning nor the stop fired.
	const noChange = JSON.stringify({
		query: "edit:manic_miner.html",
		result: "",
		success: false,
		error:
			"Editor operation failed: No change: lines 89-97 already reads exactly this way in c:\\src\\manic_miner.html",
	});

	it("is read as a no-op when it says so", () => {
		expect(declaredNoOp(noChange)).toBe(true);
	});

	it("is read as a regression when it says so", () => {
		expect(
			introducedRegression(
				JSON.stringify({ query: "edit:x", success: true, regressed: true }),
			),
		).toBe(true);
	});

	// The conservative half: an unrecognised string must never be taken for
	// failure, because this feeds a loop stop and the cost of guessing wrong is
	// ending a task that was working.
	it("is left alone when it is not the envelope", () => {
		expect(declaredNoOp("No change: just some file text")).toBe(false);
		expect(declaredNoOp("{not json")).toBe(false);
		expect(introducedRegression("regressed")).toBe(false);
	});
});
