import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SentMessage } from "chat";
import { afterEach, describe, expect, it, vi } from "vitest";
import { enqueueThreadTurn } from "./chat-runtime";
import {
	CONNECTOR_APPROVE_ACTION,
	CONNECTOR_DENY_ACTION,
	connectorApprovalTag,
	describeAutoDelay,
	escapeCardText,
	handleConnectorAnswerAction,
	handleConnectorApprovalAction,
	handleConnectorAutoApproveAction,
	handleConnectorNewCardAction,
	handleConnectorUserTurn,
	maybeHandleConnectorApprovalReply,
	maybeHandleConnectorQuestionReply,
	parseAutoDelay,
	postConnectorApprovalPrompt,
	postConnectorQuestion,
	setConnectorCardSettler,
} from "./connector-host";

vi.mock("./hooks", () => ({
	authorizeConnectorEvent: vi.fn(async () => ({ action: "allow" })),
	dispatchConnectorHook: vi.fn(async () => undefined),
}));

// Get references to the mocked functions after the mock is set up
import {
	CONNECTOR_ANSWER_ACTION,
	connectorAnswerValue,
} from "./connector-questions";
import { authorizeConnectorEvent, dispatchConnectorHook } from "./hooks";
import { NEW_CARD_START_TOKEN } from "./new-card";

const authorizeConnectorEventMock = vi.mocked(authorizeConnectorEvent);
const dispatchConnectorHookMock = vi.mocked(dispatchConnectorHook);

type TestState = {
	sessionId?: string;
	enableTools?: boolean;
	autoApproveTools?: boolean;
	cwd?: string;
	workspaceRoot?: string;
	systemPrompt?: string;
	participantKey?: string;
	participantLabel?: string;
	welcomeSentAt?: string;
};

function createThread(initialState: TestState = {}, isDM = true) {
	let state = { ...initialState };
	const posts: unknown[] = [];
	return {
		thread: {
			id: "thread-1",
			channelId: "channel-1",
			isDM,
			get state() {
				return Promise.resolve(state);
			},
			async setState(nextState: TestState) {
				state = { ...nextState };
			},
			async post(message: unknown) {
				// Real thread implementations drain async-iterable replies; the
				// connector streams runtime output straight into post() for
				// transports without a custom final-reply hook.
				if (
					message &&
					typeof message === "object" &&
					Symbol.asyncIterator in message
				) {
					let streamed = "";
					for await (const chunk of message as AsyncIterable<string>) {
						streamed += chunk;
					}
					posts.push(streamed);
				} else {
					posts.push(message);
				}
				const sentMessage = {
					edit: async (nextMessage: unknown) => {
						posts.push(nextMessage);
						return sentMessage as unknown as SentMessage;
					},
					delete: async () => undefined,
				};
				return sentMessage as unknown as SentMessage;
			},
			async startTyping() {},
			toJSON() {
				return {
					id: "thread-1",
					channelId: "channel-1",
					isDM,
					state,
				};
			},
		},
		posts,
		getState: () => state,
	};
}

function baseStartRequest(overrides: Partial<TestState> = {}) {
	return {
		enableTools: overrides.enableTools ?? false,
		autoApproveTools: overrides.autoApproveTools ?? false,
		cwd: overrides.cwd ?? "/tmp/work",
		workspaceRoot: overrides.workspaceRoot ?? "/tmp/work",
		systemPrompt: overrides.systemPrompt ?? "system",
		provider: "cline",
		model: "test-model",
		mode: "act",
	};
}

function createRuntimeClient(
	responseText: string,
	messages: unknown[] = [
		{
			role: "assistant",
			content: [{ type: "text", text: responseText }],
		},
	],
) {
	const startRuntimeSession = vi.fn(async () => ({ sessionId: "session-1" }));
	const updateSession = vi.fn(async () => undefined);
	const getSession = vi.fn(
		async (sessionId: string): Promise<{ sessionId: string } | undefined> => ({
			sessionId,
		}),
	);
	const abortRuntimeSession = vi.fn(async () => undefined);
	const deleteSession = vi.fn(async () => undefined);
	const sendRuntimeSession = vi.fn(
		async (
			_sessionId: string,
			_request?: unknown,
			_options?: unknown,
		): Promise<{
			result?: { text: string; finishReason: string; iterations: number };
		}> => ({
			result: {
				text: responseText,
				finishReason: "stop",
				iterations: 1,
			},
		}),
	);
	const readMessages = vi.fn(async () => messages);
	return {
		client: {
			startRuntimeSession,
			updateSession,
			getSession,
			abortRuntimeSession,
			stopRuntimeSession: abortRuntimeSession,
			deleteSession,
			sendRuntimeSession,
			readMessages,
			streamEvents: vi.fn(() => () => undefined),
		},
		startRuntimeSession,
		updateSession,
		getSession,
		sendRuntimeSession,
		readMessages,
	};
}

function messageText(message: unknown): string {
	if (typeof message === "string") {
		return message;
	}
	if (message && typeof message === "object" && "raw" in message) {
		const raw = (message as { raw: unknown }).raw;
		return typeof raw === "string" ? raw : String(raw);
	}
	return String(message);
}

async function runTurnImmediately(work: () => Promise<void>): Promise<void> {
	await work();
}

describe("handleConnectorUserTurn", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		authorizeConnectorEventMock.mockReset();
		authorizeConnectorEventMock.mockResolvedValue({ action: "allow" });
		dispatchConnectorHookMock.mockReset();
		for (const dir of tempDirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("passes a picture sent without words to the conversation", async () => {
		const dir = mkdtempSync(join(tmpdir(), "connector-host-test-"));
		tempDirs.push(dir);
		const bindingsPath = join(dir, "threads.json");
		const { thread } = createThread({
			cwd: "/tmp/work",
			workspaceRoot: "/tmp/work",
			participantKey: "telegram:user:1",
		});
		const runtime = createRuntimeClient("a cat");
		await handleConnectorUserTurn({
			thread: thread as never,
			client: runtime.client as never,
			pendingApprovals: new Map(),
			baseStartRequest: baseStartRequest() as never,
			explicitSystemPrompt: undefined,
			clientId: "client-1",
			logger: {
				core: { debug: vi.fn(), log: vi.fn(), error: vi.fn() },
			} as never,
			transport: "telegram",
			botUserName: "bot",
			requestStop: vi.fn(),
			bindingsPath,
			systemRules: "rules",
			errorLabel: "Telegram",
			getSessionMetadata: () => ({}),
			reusedLogMessage: "reused",
			startedLogMessage: "started",
			text: "",
			attachments: [
				{ type: "image", mimeType: "image/png", data: Buffer.from("png") },
			],
		});
		expect(runtime.sendRuntimeSession).toHaveBeenCalledWith(
			"session-1",
			expect.objectContaining({
				prompt: expect.stringMatching(
					/sent the attached file[\s\S]*attached image: .*image-1\.png/,
				),
			}),
			{ timeoutMs: null },
		);
	});

	it("posts no greeting when the adapter configures none", async () => {
		// Slack deliberately configures no first-contact message: the greeting is
		// gated on per-thread state, so a restart or a cleared history replayed it
		// on the user's next message.
		const dir = mkdtempSync(join(tmpdir(), "connector-host-test-"));
		tempDirs.push(dir);
		const bindingsPath = join(dir, "threads.json");
		const { thread, posts } = createThread({
			enableTools: false,
			autoApproveTools: false,
			cwd: "/tmp/work",
			workspaceRoot: "/tmp/work",
			participantKey: "slack:user:alice",
			participantLabel: "alice",
		});

		await handleConnectorUserTurn({
			thread: thread as never,
			client: {} as never,
			pendingApprovals: new Map(),
			baseStartRequest: baseStartRequest() as never,
			explicitSystemPrompt: undefined,
			clientId: "client-1",
			logger: {
				core: { debug: vi.fn(), log: vi.fn(), error: vi.fn() },
			} as never,
			transport: "slack",
			botUserName: "cline-slack",
			requestStop: vi.fn(),
			bindingsPath,
			systemRules: "rules",
			errorLabel: "Slack",
			getSessionMetadata: () => ({}),
			reusedLogMessage: "reused",
			text: "/whereami",
		});

		expect(
			posts.filter((message) => messageText(message).includes("Connected")),
		).toEqual([]);
		// The turn itself still answers.
		expect(messageText(posts.at(-1))).toContain(
			"participantKey=slack:user:alice",
		);
	});

	it("sends a first-contact message only once per persisted thread state", async () => {
		const dir = mkdtempSync(join(tmpdir(), "connector-host-test-"));
		tempDirs.push(dir);
		const bindingsPath = join(dir, "threads.json");
		const { thread, posts, getState } = createThread({
			enableTools: false,
			autoApproveTools: false,
			cwd: "/tmp/work",
			workspaceRoot: "/tmp/work",
			participantKey: "telegram:user:alice",
			participantLabel: "alice",
		});

		const commonInput = {
			thread: thread as never,
			client: {} as never,
			pendingApprovals: new Map(),
			baseStartRequest: baseStartRequest() as never,
			explicitSystemPrompt: undefined,
			clientId: "client-1",
			logger: {
				core: { debug: vi.fn(), log: vi.fn(), error: vi.fn() },
			} as never,
			transport: "telegram",
			botUserName: "ClineAdapterBot",
			requestStop: vi.fn(),
			bindingsPath,
			systemRules: "rules",
			errorLabel: "Telegram",
			firstContactMessage: "Connected.\nWelcome.",
			getSessionMetadata: () => ({}),
			reusedLogMessage: "reused",
		};

		await handleConnectorUserTurn({
			...commonInput,
			text: "/whereami",
		});

		await handleConnectorUserTurn({
			...commonInput,
			text: "/whereami",
		});

		expect(posts[0]).toEqual({ raw: "Connected.\nWelcome." });
		expect(
			posts.filter(
				(message) => messageText(message) === "Connected.\nWelcome.",
			),
		).toHaveLength(1);
		expect(messageText(posts.at(-1))).toContain(
			"participantKey=telegram:user:alice",
		);
		expect(getState().welcomeSentAt).toBeTruthy();
	});

	it("blocks unauthorized inbound messages through the shared authorization hook", async () => {
		authorizeConnectorEventMock.mockResolvedValue({
			action: "deny",
			message: "Access denied.",
			reason: "not_on_allowlist",
		});
		const dir = mkdtempSync(join(tmpdir(), "connector-host-test-"));
		tempDirs.push(dir);
		const bindingsPath = join(dir, "threads.json");
		const { thread, posts, getState } = createThread({
			enableTools: false,
			autoApproveTools: false,
			cwd: "/tmp/work",
			workspaceRoot: "/tmp/work",
			participantKey: "slack:team:T123:user:U123",
			participantLabel: "alice",
		});

		await handleConnectorUserTurn({
			thread: thread as never,
			text: "hello",
			client: {} as never,
			pendingApprovals: new Map(),
			baseStartRequest: baseStartRequest() as never,
			explicitSystemPrompt: undefined,
			clientId: "client-1",
			logger: {
				core: { debug: vi.fn(), log: vi.fn(), error: vi.fn() },
			} as never,
			transport: "slack",
			botUserName: "ClineAdapterBot",
			requestStop: vi.fn(),
			bindingsPath,
			hookCommand: "echo noop",
			systemRules: "rules",
			errorLabel: "Slack",
			firstContactMessage: "Connected.\nWelcome.",
			getSessionMetadata: () => ({}),
			reusedLogMessage: "reused",
		});

		expect(posts).toEqual(["Access denied."]);
		expect(dispatchConnectorHookMock).toHaveBeenCalledWith(
			"echo noop",
			expect.objectContaining({
				event: "message.denied",
				payload: expect.objectContaining({
					participantKey: "slack:team:T123:user:U123",
					reason: "not_on_allowlist",
				}),
			}),
			expect.anything(),
		);
		expect(getState().welcomeSentAt).toBeUndefined();
	});

	it("denies a stranger from the built-in allowlist without asking the hook", async () => {
		const dir = mkdtempSync(join(tmpdir(), "connector-host-test-"));
		tempDirs.push(dir);
		const bindingsPath = join(dir, "threads.json");
		const { thread, posts } = createThread({
			participantKey: "telegram:id:999",
			participantLabel: "stranger",
		});
		const turn = (allowedParticipantKeys: string[]) =>
			handleConnectorUserTurn({
				thread: thread as never,
				text: "hello",
				client: {} as never,
				pendingApprovals: new Map(),
				baseStartRequest: baseStartRequest() as never,
				explicitSystemPrompt: undefined,
				clientId: "client-1",
				logger: {
					core: { debug: vi.fn(), log: vi.fn(), error: vi.fn() },
				} as never,
				transport: "telegram",
				botUserName: "cerebriline_bot",
				requestStop: vi.fn(),
				bindingsPath,
				allowedParticipantKeys,
				systemRules: "rules",
				errorLabel: "Telegram",
				getSessionMetadata: () => ({}),
				reusedLogMessage: "reused",
			});
		await turn(["telegram:id:175"]);
		expect(posts).toEqual([{ raw: "You are not authorized to use this bot." }]);
		expect(authorizeConnectorEventMock).not.toHaveBeenCalled();
	});

	it("ignores bare connector slash commands in shared threads", async () => {
		const dir = mkdtempSync(join(tmpdir(), "connector-host-test-"));
		tempDirs.push(dir);
		const bindingsPath = join(dir, "threads.json");
		const { thread, posts, getState } = createThread(
			{
				sessionId: "session-1",
				enableTools: false,
				autoApproveTools: false,
				cwd: "/tmp/work",
				workspaceRoot: "/tmp/work",
				participantKey: "discord:user:owner",
				participantLabel: "owner",
			},
			false,
		);
		const runtime = createRuntimeClient("unused");

		await handleConnectorUserTurn({
			thread: thread as never,
			text: "/new",
			client: runtime.client as never,
			pendingApprovals: new Map(),
			baseStartRequest: baseStartRequest() as never,
			explicitSystemPrompt: undefined,
			clientId: "client-1",
			logger: {
				core: { debug: vi.fn(), log: vi.fn(), error: vi.fn() },
			} as never,
			transport: "discord",
			botUserName: "ClineAdapterBot",
			ownerParticipantKeys: ["discord:user:owner"],
			requestStop: vi.fn(),
			bindingsPath,
			systemRules: "rules",
			errorLabel: "Discord",
			getSessionMetadata: () => ({}),
			reusedLogMessage: "reused",
		});

		expect(posts).toEqual([]);
		expect(getState().sessionId).toBe("session-1");
		expect(runtime.client.abortRuntimeSession).not.toHaveBeenCalled();
		expect(runtime.sendRuntimeSession).not.toHaveBeenCalled();
	});

	it("runs a platform slash command in a shared thread without @bot", async () => {
		const dir = mkdtempSync(join(tmpdir(), "connector-host-test-"));
		tempDirs.push(dir);
		const bindingsPath = join(dir, "threads.json");
		const { thread, posts, getState } = createThread(
			{
				sessionId: "session-1",
				enableTools: false,
				autoApproveTools: false,
				cwd: "/tmp/work",
				workspaceRoot: "/tmp/work",
				participantKey: "discord:user:owner",
				participantLabel: "owner",
			},
			false,
		);
		const runtime = createRuntimeClient("unused");

		await handleConnectorUserTurn({
			thread: thread as never,
			text: "/clear",
			addressedToBot: true,
			client: runtime.client as never,
			pendingApprovals: new Map(),
			baseStartRequest: baseStartRequest() as never,
			explicitSystemPrompt: undefined,
			clientId: "client-1",
			logger: {
				core: { debug: vi.fn(), log: vi.fn(), error: vi.fn() },
			} as never,
			transport: "discord",
			botUserName: "ClineAdapterBot",
			ownerParticipantKeys: ["discord:user:owner"],
			requestStop: vi.fn(),
			bindingsPath,
			systemRules: "rules",
			errorLabel: "Discord",
			getSessionMetadata: () => ({}),
			reusedLogMessage: "reused",
		});

		expect(posts).toEqual(["Started a fresh session."]);
		expect(getState().sessionId).toBeUndefined();
		expect(runtime.sendRuntimeSession).not.toHaveBeenCalled();
	});

	it("allows owner-addressed connector slash commands in shared threads", async () => {
		const dir = mkdtempSync(join(tmpdir(), "connector-host-test-"));
		tempDirs.push(dir);
		const bindingsPath = join(dir, "threads.json");
		const { thread, posts, getState } = createThread(
			{
				sessionId: "session-1",
				enableTools: false,
				autoApproveTools: false,
				cwd: "/tmp/work",
				workspaceRoot: "/tmp/work",
				participantKey: "discord:user:owner",
				participantLabel: "owner",
			},
			false,
		);
		const runtime = createRuntimeClient("unused");

		await handleConnectorUserTurn({
			thread: thread as never,
			text: "/clear@ClineAdapterBot",
			client: runtime.client as never,
			pendingApprovals: new Map(),
			baseStartRequest: baseStartRequest() as never,
			explicitSystemPrompt: undefined,
			clientId: "client-1",
			logger: {
				core: { debug: vi.fn(), log: vi.fn(), error: vi.fn() },
			} as never,
			transport: "discord",
			botUserName: "ClineAdapterBot",
			ownerParticipantKeys: ["discord:user:owner"],
			requestStop: vi.fn(),
			bindingsPath,
			hookCommand: "echo noop",
			systemRules: "rules",
			errorLabel: "Discord",
			getSessionMetadata: () => ({}),
			reusedLogMessage: "reused",
		});

		expect(posts).toEqual(["Started a fresh session."]);
		expect(getState().sessionId).toBeUndefined();
		expect(runtime.client.abortRuntimeSession).toHaveBeenCalledWith(
			"session-1",
		);
		expect(dispatchConnectorHookMock).toHaveBeenCalledWith(
			"echo noop",
			expect.objectContaining({ event: "session.reset" }),
			expect.anything(),
		);
	});

	it("denies non-owner connector slash commands", async () => {
		const dir = mkdtempSync(join(tmpdir(), "connector-host-test-"));
		tempDirs.push(dir);
		const bindingsPath = join(dir, "threads.json");
		const { thread, posts, getState } = createThread(
			{
				sessionId: "session-1",
				enableTools: false,
				autoApproveTools: false,
				cwd: "/tmp/work",
				workspaceRoot: "/tmp/work",
				participantKey: "discord:user:not-owner",
				participantLabel: "not-owner",
			},
			false,
		);
		const runtime = createRuntimeClient("unused");

		await handleConnectorUserTurn({
			thread: thread as never,
			text: "/new@ClineAdapterBot",
			client: runtime.client as never,
			pendingApprovals: new Map(),
			baseStartRequest: baseStartRequest() as never,
			explicitSystemPrompt: undefined,
			clientId: "client-1",
			logger: {
				core: { debug: vi.fn(), log: vi.fn(), error: vi.fn() },
			} as never,
			transport: "discord",
			botUserName: "ClineAdapterBot",
			ownerParticipantKeys: ["discord:user:owner"],
			requestStop: vi.fn(),
			bindingsPath,
			systemRules: "rules",
			errorLabel: "Discord",
			getSessionMetadata: () => ({}),
			reusedLogMessage: "reused",
		});

		expect(posts).toEqual(["Only the connector owner can use slash commands."]);
		expect(getState().sessionId).toBe("session-1");
		expect(runtime.client.abortRuntimeSession).not.toHaveBeenCalled();
	});

	it("keeps bare connector slash commands available in DMs", async () => {
		const dir = mkdtempSync(join(tmpdir(), "connector-host-test-"));
		tempDirs.push(dir);
		const bindingsPath = join(dir, "threads.json");
		const { thread, posts, getState } = createThread({
			sessionId: "session-1",
			enableTools: false,
			autoApproveTools: false,
			cwd: "/tmp/work",
			workspaceRoot: "/tmp/work",
			participantKey: "discord:user:owner",
			participantLabel: "owner",
		});
		const runtime = createRuntimeClient("unused");

		await handleConnectorUserTurn({
			thread: thread as never,
			text: "/clear",
			client: runtime.client as never,
			pendingApprovals: new Map(),
			baseStartRequest: baseStartRequest() as never,
			explicitSystemPrompt: undefined,
			clientId: "client-1",
			logger: {
				core: { debug: vi.fn(), log: vi.fn(), error: vi.fn() },
			} as never,
			transport: "discord",
			botUserName: "ClineAdapterBot",
			ownerParticipantKeys: ["discord:user:owner"],
			requestStop: vi.fn(),
			bindingsPath,
			systemRules: "rules",
			errorLabel: "Discord",
			getSessionMetadata: () => ({}),
			reusedLogMessage: "reused",
		});

		expect(posts).toEqual(["Started a fresh session."]);
		expect(getState().sessionId).toBeUndefined();
		expect(runtime.client.abortRuntimeSession).toHaveBeenCalledWith(
			"session-1",
		);
	});

	it("keeps tools disabled when connector startup forced no-tools", async () => {
		const dir = mkdtempSync(join(tmpdir(), "connector-host-test-"));
		tempDirs.push(dir);
		const bindingsPath = join(dir, "threads.json");
		const { thread, posts } = createThread({
			enableTools: true,
			autoApproveTools: true,
			cwd: "/tmp/work",
			workspaceRoot: "/tmp/work",
		});

		const commonInput = {
			thread: thread as never,
			client: {} as never,
			pendingApprovals: new Map(),
			baseStartRequest: baseStartRequest({
				enableTools: false,
				autoApproveTools: false,
			}) as never,
			explicitSystemPrompt: undefined,
			clientId: "client-1",
			logger: {
				core: { debug: vi.fn(), log: vi.fn(), error: vi.fn() },
			} as never,
			transport: "telegram",
			botUserName: "ClineAdapterBot",
			requestStop: vi.fn(),
			bindingsPath,
			systemRules: "rules",
			errorLabel: "Telegram",
			getSessionMetadata: () => ({}),
			reusedLogMessage: "reused",
			forceDisableTools: true,
		};

		await handleConnectorUserTurn({
			...commonInput,
			text: "/whereami",
		});

		expect(messageText(posts.at(-1))).toContain("tools=off");
		expect(messageText(posts.at(-1))).toContain("yolo=off");

		await handleConnectorUserTurn({
			...commonInput,
			text: "/tools on",
		});

		expect(posts.at(-1)).toEqual({
			raw: "tools=off (disabled by connector startup)",
		});

		await handleConnectorUserTurn({
			...commonInput,
			text: "/tools@ClineAdapterBot on",
		});

		expect(posts.at(-1)).toEqual({
			raw: "tools=off (disabled by connector startup)",
		});

		const runtime = createRuntimeClient("not a local tools command");
		await handleConnectorUserTurn({
			...commonInput,
			text: "/tools@OtherBot on",
			client: runtime.client as never,
			startedLogMessage: "started",
		});

		expect(posts.at(-1)).toEqual({ raw: "not a local tools command" });
		expect(runtime.sendRuntimeSession).toHaveBeenCalledWith(
			"session-1",
			expect.objectContaining({
				prompt: expect.stringContaining("/tools@OtherBot on"),
				config: expect.objectContaining({
					enableTools: false,
					autoApproveTools: false,
				}),
			}),
			{ timeoutMs: null },
		);

		await handleConnectorUserTurn({
			...commonInput,
			text: "/yolo@ClineAdapterBot on",
		});

		expect(posts.at(-1)).toEqual({
			raw: "yolo=off (disabled by connector startup)",
		});
	});

	it("recovers from a stale thread session mapping by starting a new session", async () => {
		const dir = mkdtempSync(join(tmpdir(), "connector-host-test-"));
		tempDirs.push(dir);
		const bindingsPath = join(dir, "threads.json");
		const { thread, posts, getState } = createThread({
			enableTools: false,
			autoApproveTools: false,
			cwd: "/tmp/work",
			workspaceRoot: "/tmp/work",
			sessionId: "dead-session",
			welcomeSentAt: new Date().toISOString(),
		});

		const runtime = createRuntimeClient("recovered reply");
		// The hub still reports the persisted session row, so the connector reuses
		// the stale mapping...
		runtime.getSession.mockImplementation(async (sessionId: string) => ({
			sessionId,
		}));
		// ...but sending input to the dead session fails with session_not_found
		// until a fresh session id is used.
		runtime.startRuntimeSession.mockResolvedValue({
			sessionId: "fresh-session",
		});
		runtime.sendRuntimeSession.mockImplementation(async (sessionId: string) => {
			if (sessionId === "dead-session") {
				throw Object.assign(new Error("session not found: dead-session"), {
					code: "session_not_found",
				});
			}
			return {
				result: {
					text: "recovered reply",
					finishReason: "stop",
					iterations: 1,
				},
			};
		});

		await handleConnectorUserTurn({
			thread: thread as never,
			text: "are you there?",
			client: runtime.client as never,
			pendingApprovals: new Map(),
			baseStartRequest: baseStartRequest() as never,
			explicitSystemPrompt: undefined,
			clientId: "client-1",
			logger: {
				core: { debug: vi.fn(), log: vi.fn(), error: vi.fn() },
			} as never,
			transport: "slack",
			botUserName: "ClineAdapterBot",
			requestStop: vi.fn(),
			bindingsPath,
			systemRules: "rules",
			errorLabel: "Slack",
			getSessionMetadata: () => ({}),
			reusedLogMessage: "reused",
			startedLogMessage: "started",
		});

		expect(
			runtime.sendRuntimeSession.mock.calls.map((call) => call[0]),
		).toEqual(["dead-session", "fresh-session"]);
		expect(runtime.startRuntimeSession).toHaveBeenCalledTimes(1);
		expect(getState().sessionId).toBe("fresh-session");
		expect(messageText(posts.at(-1))).toBe("recovered reply");
		expect(
			posts.some((message) =>
				messageText(message).includes("session not found"),
			),
		).toBe(false);
	});

	it("recovers when the bound session is wedged on a run that never drained", async () => {
		// Cline Mom's failure: the thread pointed at a session whose runtime still
		// had a run in flight, so every message came back as "SessionRuntime.shutdown
		// called while a run is in progress" instead of answering.
		const dir = mkdtempSync(join(tmpdir(), "connector-host-test-"));
		tempDirs.push(dir);
		const bindingsPath = join(dir, "threads.json");
		const { thread, posts, getState } = createThread({
			enableTools: false,
			autoApproveTools: false,
			cwd: "/tmp/work",
			workspaceRoot: "/tmp/work",
			sessionId: "wedged-session",
			welcomeSentAt: new Date().toISOString(),
		});

		const runtime = createRuntimeClient("recovered reply");
		runtime.getSession.mockImplementation(async (sessionId: string) => ({
			sessionId,
		}));
		runtime.startRuntimeSession.mockResolvedValue({
			sessionId: "fresh-session",
		});
		runtime.sendRuntimeSession.mockImplementation(async (sessionId: string) => {
			if (sessionId === "wedged-session") {
				// Crossing the hub's JSON boundary strips the error class, so only the
				// message survives — which is exactly what the connector sees.
				throw new Error(
					"SessionRuntime.shutdown called while a run is in progress (agentId=agent_123)",
				);
			}
			return {
				result: {
					text: "recovered reply",
					finishReason: "stop",
					iterations: 1,
				},
			};
		});

		await handleConnectorUserTurn({
			thread: thread as never,
			text: "are you there?",
			client: runtime.client as never,
			pendingApprovals: new Map(),
			baseStartRequest: baseStartRequest() as never,
			explicitSystemPrompt: undefined,
			clientId: "client-1",
			logger: {
				core: { debug: vi.fn(), log: vi.fn(), error: vi.fn() },
			} as never,
			transport: "slack",
			botUserName: "ClineAdapterBot",
			requestStop: vi.fn(),
			bindingsPath,
			systemRules: "rules",
			errorLabel: "Slack",
			getSessionMetadata: () => ({}),
			reusedLogMessage: "reused",
			startedLogMessage: "started",
		});

		expect(
			runtime.sendRuntimeSession.mock.calls.map((call) => call[0]),
		).toEqual(["wedged-session", "fresh-session"]);
		// The stale mapping is replaced, so the thread is not wedged next time.
		expect(getState().sessionId).toBe("fresh-session");
		expect(messageText(posts.at(-1))).toBe("recovered reply");
		expect(
			posts.some((message) =>
				messageText(message).includes("run is in progress"),
			),
		).toBe(false);
	});

	it("does not retry forever when the replacement session is also missing", async () => {
		const dir = mkdtempSync(join(tmpdir(), "connector-host-test-"));
		tempDirs.push(dir);
		const bindingsPath = join(dir, "threads.json");
		const { thread } = createThread({
			enableTools: false,
			autoApproveTools: false,
			cwd: "/tmp/work",
			workspaceRoot: "/tmp/work",
			sessionId: "dead-session",
			welcomeSentAt: new Date().toISOString(),
		});

		const runtime = createRuntimeClient("never delivered");
		runtime.getSession.mockImplementation(async (sessionId: string) => ({
			sessionId,
		}));
		runtime.startRuntimeSession.mockResolvedValue({
			sessionId: "also-dead-session",
		});
		runtime.sendRuntimeSession.mockImplementation(async () => {
			throw Object.assign(new Error("session not found"), {
				code: "session_not_found",
			});
		});

		await expect(
			handleConnectorUserTurn({
				thread: thread as never,
				text: "are you there?",
				client: runtime.client as never,
				pendingApprovals: new Map(),
				baseStartRequest: baseStartRequest() as never,
				explicitSystemPrompt: undefined,
				clientId: "client-1",
				logger: {
					core: { debug: vi.fn(), log: vi.fn(), error: vi.fn() },
				} as never,
				transport: "slack",
				botUserName: "ClineAdapterBot",
				requestStop: vi.fn(),
				bindingsPath,
				systemRules: "rules",
				errorLabel: "Slack",
				getSessionMetadata: () => ({}),
				reusedLogMessage: "reused",
				startedLogMessage: "started",
			}),
		).rejects.toThrow(/session not found/);

		expect(runtime.sendRuntimeSession).toHaveBeenCalledTimes(2);
	});

	it("starts a new session when steering an active turn hits a dead session", async () => {
		const dir = mkdtempSync(join(tmpdir(), "connector-host-test-"));
		tempDirs.push(dir);
		const bindingsPath = join(dir, "threads.json");
		const { thread, posts, getState } = createThread({
			enableTools: false,
			autoApproveTools: false,
			cwd: "/tmp/work",
			workspaceRoot: "/tmp/work",
			sessionId: "dead-session",
			welcomeSentAt: new Date().toISOString(),
		});

		const runtime = createRuntimeClient("recovered reply");
		runtime.getSession.mockImplementation(async (sessionId: string) => ({
			sessionId,
		}));
		runtime.startRuntimeSession.mockResolvedValue({
			sessionId: "fresh-session",
		});
		runtime.sendRuntimeSession.mockImplementation(async (sessionId: string) => {
			if (sessionId === "dead-session") {
				throw Object.assign(new Error("session not found: dead-session"), {
					code: "session_not_found",
				});
			}
			return {
				result: {
					text: "recovered reply",
					finishReason: "stop",
					iterations: 1,
				},
			};
		});
		const activeTurns = new Map([
			["thread-1", { sessionId: "dead-session", threadId: "thread-1" }],
		]);

		await handleConnectorUserTurn({
			thread: thread as never,
			text: "actually do this instead",
			client: runtime.client as never,
			pendingApprovals: new Map(),
			baseStartRequest: baseStartRequest() as never,
			explicitSystemPrompt: undefined,
			clientId: "client-1",
			logger: {
				core: { debug: vi.fn(), log: vi.fn(), error: vi.fn() },
			} as never,
			transport: "slack",
			botUserName: "ClineAdapterBot",
			requestStop: vi.fn(),
			bindingsPath,
			systemRules: "rules",
			errorLabel: "Slack",
			getSessionMetadata: () => ({}),
			reusedLogMessage: "reused",
			startedLogMessage: "started",
			activeTurns: activeTurns as never,
			enqueueTurn: runTurnImmediately,
			turnKey: "thread-1",
		});

		expect(runtime.startRuntimeSession).toHaveBeenCalledTimes(1);
		expect(getState().sessionId).toBe("fresh-session");
		expect(messageText(posts.at(-1))).toBe("recovered reply");
		expect(
			posts.some((message) =>
				messageText(message).includes("Steering current task."),
			),
		).toBe(false);
	});

	it("serializes concurrent recovery from the same stale active turn", async () => {
		const dir = mkdtempSync(join(tmpdir(), "connector-host-test-"));
		tempDirs.push(dir);
		const bindingsPath = join(dir, "threads.json");
		const { thread, posts, getState } = createThread({
			enableTools: false,
			autoApproveTools: false,
			cwd: "/tmp/work",
			workspaceRoot: "/tmp/work",
			sessionId: "dead-session",
			welcomeSentAt: new Date().toISOString(),
		});

		const runtime = createRuntimeClient("unused");
		runtime.getSession.mockImplementation(async (sessionId: string) => ({
			sessionId,
		}));
		runtime.startRuntimeSession.mockResolvedValue({
			sessionId: "fresh-session",
		});

		let releaseStaleSteers = () => {};
		const bothStaleSteersStarted = new Promise<void>((resolve) => {
			releaseStaleSteers = resolve;
		});
		let staleSteerCount = 0;
		runtime.sendRuntimeSession.mockImplementation(
			async (sessionId: string, request?: unknown) => {
				if (sessionId === "dead-session") {
					staleSteerCount += 1;
					if (staleSteerCount === 2) {
						releaseStaleSteers();
					}
					await bothStaleSteersStarted;
					throw Object.assign(new Error("session not found: dead-session"), {
						code: "session_not_found",
					});
				}
				const prompt =
					request && typeof request === "object" && "prompt" in request
						? String((request as { prompt?: unknown }).prompt)
						: "";
				return {
					result: {
						text: `recovered: ${prompt}`,
						finishReason: "stop",
						iterations: 1,
					},
				};
			},
		);

		const activeTurns = new Map([
			["thread-1", { sessionId: "dead-session", threadId: "thread-1" }],
		]);
		const threadQueues = new Map<string, Promise<void>>();
		const enqueueTurn = (work: () => Promise<void>) =>
			enqueueThreadTurn(threadQueues, "thread-1", work);
		const commonInput = {
			thread: thread as never,
			client: runtime.client as never,
			pendingApprovals: new Map(),
			baseStartRequest: baseStartRequest() as never,
			explicitSystemPrompt: undefined,
			clientId: "client-1",
			logger: {
				core: { debug: vi.fn(), log: vi.fn(), error: vi.fn() },
			} as never,
			transport: "slack",
			botUserName: "ClineAdapterBot",
			requestStop: vi.fn(),
			bindingsPath,
			systemRules: "rules",
			errorLabel: "Slack",
			getSessionMetadata: () => ({}),
			reusedLogMessage: "reused",
			startedLogMessage: "started",
			activeTurns,
			enqueueTurn,
			turnKey: "thread-1",
		};

		await Promise.all([
			handleConnectorUserTurn({
				...commonInput,
				text: "first recovery message",
			}),
			handleConnectorUserTurn({
				...commonInput,
				text: "second recovery message",
			}),
		]);

		expect(runtime.startRuntimeSession).toHaveBeenCalledTimes(1);
		expect(
			runtime.sendRuntimeSession.mock.calls.map((call) => call[0]),
		).toEqual([
			"dead-session",
			"dead-session",
			"fresh-session",
			"fresh-session",
		]);
		expect(getState().sessionId).toBe("fresh-session");
		expect(activeTurns.size).toBe(0);
		expect(posts.map(messageText)).toEqual([
			"recovered: first recovery message",
			"recovered: second recovery message",
		]);
	});

	it("creates schedules with forced-disabled runtime options", async () => {
		const dir = mkdtempSync(join(tmpdir(), "connector-host-test-"));
		tempDirs.push(dir);
		const bindingsPath = join(dir, "threads.json");
		const { thread, posts } = createThread({
			enableTools: true,
			autoApproveTools: true,
			cwd: "/tmp/work",
			workspaceRoot: "/tmp/work",
			participantKey: "telegram:user:alice",
			participantLabel: "alice",
		});
		const createSchedule = vi.fn(async () => ({
			name: "nightly",
			scheduleId: "schedule-1",
			cronPattern: "0 * * * *",
			nextRunAt: "2026-05-01T20:00:00.000Z",
		}));

		await handleConnectorUserTurn({
			thread: thread as never,
			text: '/schedule create "nightly" --cron "0 * * * *" --prompt "check repo"',
			client: { createSchedule } as never,
			pendingApprovals: new Map(),
			baseStartRequest: baseStartRequest({
				enableTools: false,
				autoApproveTools: false,
			}) as never,
			explicitSystemPrompt: undefined,
			clientId: "client-1",
			logger: {
				core: { debug: vi.fn(), log: vi.fn(), error: vi.fn() },
			} as never,
			transport: "telegram",
			botUserName: "ClineAdapterBot",
			requestStop: vi.fn(),
			bindingsPath,
			systemRules: "rules",
			errorLabel: "Telegram",
			getSessionMetadata: () => ({}),
			reusedLogMessage: "reused",
			forceDisableTools: true,
		});

		expect(createSchedule).toHaveBeenCalledWith(
			expect.objectContaining({
				name: "nightly",
				cronPattern: "0 * * * *",
				prompt: "check repo",
				runtimeOptions: {
					enableTools: false,
					enableSpawn: false,
					enableTeams: false,
					autoApproveTools: false,
				},
				metadata: expect.objectContaining({
					delivery: expect.objectContaining({
						adapter: "telegram",
						bindingKey: "thread-1",
						participantKey: "telegram:user:alice",
					}),
				}),
			}),
		);
		expect(messageText(posts.at(-1))).toContain('Scheduled "nightly".');
	});

	it("handles schedule commands directly in connector chats", async () => {
		const dir = mkdtempSync(join(tmpdir(), "connector-host-test-"));
		tempDirs.push(dir);
		const bindingsPath = join(dir, "threads.json");
		const { thread, posts } = createThread({
			cwd: "/tmp/work",
			workspaceRoot: "/tmp/work",
			participantKey: "telegram:user:alice",
			participantLabel: "alice",
		});
		const createSchedule = vi.fn(async () => ({
			name: "nightly",
			scheduleId: "schedule-1",
			cronPattern: "0 * * * *",
			nextRunAt: "2026-05-01T20:00:00.000Z",
		}));
		const listSchedules = vi.fn(async () => [
			{
				name: "nightly",
				scheduleId: "schedule-1",
				cronPattern: "0 * * * *",
				nextRunAt: "2026-05-01T20:00:00.000Z",
				enabled: true,
				metadata: {
					delivery: {
						adapter: "telegram",
						bindingKey: "thread-1",
						participantKey: "telegram:user:alice",
						threadId: "thread-1",
					},
				},
			},
			{
				name: "other",
				scheduleId: "schedule-2",
				cronPattern: "0 9 * * *",
				enabled: true,
				metadata: {
					delivery: {
						adapter: "telegram",
						bindingKey: "thread-2",
						participantKey: "telegram:user:bob",
						threadId: "thread-2",
					},
				},
			},
		]);
		const triggerScheduleNow = vi.fn(async () => ({
			executionId: "execution-1",
			status: "queued",
		}));
		const deleteSchedule = vi.fn(async () => true);
		const commonInput = {
			thread: thread as never,
			client: {
				createSchedule,
				listSchedules,
				triggerScheduleNow,
				deleteSchedule,
			} as never,
			pendingApprovals: new Map(),
			baseStartRequest: baseStartRequest() as never,
			explicitSystemPrompt: undefined,
			clientId: "client-1",
			logger: {
				core: { debug: vi.fn(), log: vi.fn(), error: vi.fn() },
			} as never,
			transport: "telegram",
			botUserName: "ClineAdapterBot",
			requestStop: vi.fn(),
			bindingsPath,
			systemRules: "rules",
			errorLabel: "Telegram",
			getSessionMetadata: () => ({}),
			reusedLogMessage: "reused",
		};

		await handleConnectorUserTurn({
			...commonInput,
			text: '/schedule create "nightly" --cron "0 * * * *" --prompt "check repo"',
		});
		await handleConnectorUserTurn({ ...commonInput, text: "/schedule list" });
		await handleConnectorUserTurn({
			...commonInput,
			text: "/schedule trigger schedule-1",
		});
		await handleConnectorUserTurn({
			...commonInput,
			text: "/schedule delete schedule-1",
		});

		expect(createSchedule).toHaveBeenCalledWith(
			expect.objectContaining({
				name: "nightly",
				cronPattern: "0 * * * *",
				prompt: "check repo",
				metadata: expect.objectContaining({
					delivery: expect.objectContaining({
						adapter: "telegram",
						threadId: "thread-1",
						bindingKey: "thread-1",
						participantKey: "telegram:user:alice",
						userName: "ClineAdapterBot",
					}),
				}),
			}),
		);
		expect(messageText(posts.at(-4))).toContain('Scheduled "nightly".');
		expect(messageText(posts.at(-3))).toContain("schedule-1 [enabled]");
		expect(messageText(posts.at(-3))).not.toContain("schedule-2");
		expect(messageText(posts.at(-2))).toContain(
			"Triggered schedule schedule-1.",
		);
		expect(triggerScheduleNow).toHaveBeenCalledWith("schedule-1");
		expect(messageText(posts.at(-1))).toBe("Deleted schedule schedule-1.");
		expect(deleteSchedule).toHaveBeenCalledWith("schedule-1");
	});

	it("posts Telegram runtime replies as raw text and disables tools in runtime config", async () => {
		const dir = mkdtempSync(join(tmpdir(), "connector-host-test-"));
		tempDirs.push(dir);
		const bindingsPath = join(dir, "threads.json");
		const { thread, posts } = createThread({
			enableTools: true,
			autoApproveTools: true,
			cwd: "/tmp/work",
			workspaceRoot: "/tmp/work",
		});
		const runtime = createRuntimeClient(
			"Here is dangling markdown: **repo `sdk",
		);

		await handleConnectorUserTurn({
			thread: thread as never,
			text: "hello",
			client: runtime.client as never,
			pendingApprovals: new Map(),
			baseStartRequest: baseStartRequest({
				enableTools: false,
				autoApproveTools: false,
			}) as never,
			explicitSystemPrompt: undefined,
			clientId: "client-1",
			logger: {
				core: { debug: vi.fn(), log: vi.fn(), error: vi.fn() },
			} as never,
			transport: "telegram",
			botUserName: "ClineAdapterBot",
			requestStop: vi.fn(),
			bindingsPath,
			systemRules: "rules",
			errorLabel: "Telegram",
			getSessionMetadata: () => ({}),
			reusedLogMessage: "reused",
			startedLogMessage: "started",
			forceDisableTools: true,
		});

		expect(runtime.startRuntimeSession).toHaveBeenCalledWith(
			expect.objectContaining({
				enableTools: false,
				enableSpawn: false,
				enableTeams: false,
				autoApproveTools: false,
			}),
		);
		expect(runtime.sendRuntimeSession).toHaveBeenCalledWith(
			"session-1",
			expect.objectContaining({
				config: expect.objectContaining({
					enableTools: false,
					enableSpawn: false,
					enableTeams: false,
					autoApproveTools: false,
				}),
			}),
			{ timeoutMs: null },
		);
		expect(posts.at(-1)).toEqual({
			raw: "Here is dangling markdown: **repo `sdk",
		});
	});

	it("lets Telegram adapters override final runtime reply delivery", async () => {
		const dir = mkdtempSync(join(tmpdir(), "connector-host-test-"));
		tempDirs.push(dir);
		const bindingsPath = join(dir, "threads.json");
		const { thread, posts } = createThread({
			enableTools: true,
			autoApproveTools: true,
			cwd: "/tmp/work",
			workspaceRoot: "/tmp/work",
		});
		const runtime = createRuntimeClient("**Formatted** reply");
		const postFinalReply = vi.fn(async () => undefined);

		await handleConnectorUserTurn({
			thread: thread as never,
			text: "hello",
			client: runtime.client as never,
			pendingApprovals: new Map(),
			baseStartRequest: baseStartRequest() as never,
			explicitSystemPrompt: undefined,
			clientId: "client-1",
			logger: {
				core: { debug: vi.fn(), log: vi.fn(), error: vi.fn() },
			} as never,
			transport: "telegram",
			botUserName: "ClineAdapterBot",
			requestStop: vi.fn(),
			bindingsPath,
			systemRules: "rules",
			errorLabel: "Telegram",
			getSessionMetadata: () => ({}),
			reusedLogMessage: "reused",
			startedLogMessage: "started",
			postFinalReply,
		});

		expect(postFinalReply).toHaveBeenCalledWith({
			thread,
			text: "**Formatted** reply",
		});
		expect(posts).not.toContainEqual({ raw: "**Formatted** reply" });
	});

	it("suppresses connector /idle control replies", async () => {
		const dir = mkdtempSync(join(tmpdir(), "connector-host-test-"));
		tempDirs.push(dir);
		const bindingsPath = join(dir, "threads.json");
		const { thread, posts } = createThread({
			enableTools: true,
			autoApproveTools: true,
			cwd: "/tmp/work",
			workspaceRoot: "/tmp/work",
		});
		const runtime = createRuntimeClient(" /idle\n");
		const postFinalReply = vi.fn(async () => undefined);

		await handleConnectorUserTurn({
			thread: thread as never,
			text: "other bot replied in the thread",
			client: runtime.client as never,
			pendingApprovals: new Map(),
			baseStartRequest: baseStartRequest() as never,
			explicitSystemPrompt: undefined,
			clientId: "client-1",
			logger: {
				core: { debug: vi.fn(), log: vi.fn(), error: vi.fn() },
			} as never,
			transport: "discord",
			botUserName: "ClineAdapterBot",
			requestStop: vi.fn(),
			bindingsPath,
			systemRules: "rules",
			errorLabel: "Discord",
			getSessionMetadata: () => ({}),
			reusedLogMessage: "reused",
			startedLogMessage: "started",
			postFinalReply,
		});

		expect(postFinalReply).not.toHaveBeenCalled();
		expect(posts).toEqual([]);
	});

	it("mutes a connector thread until /unmute", async () => {
		const dir = mkdtempSync(join(tmpdir(), "connector-host-test-"));
		tempDirs.push(dir);
		const bindingsPath = join(dir, "threads.json");
		const { thread, posts } = createThread({
			enableTools: true,
			autoApproveTools: true,
			cwd: "/tmp/work",
			workspaceRoot: "/tmp/work",
			welcomeSentAt: new Date().toISOString(),
		});
		const runtime = createRuntimeClient("runtime reply");
		const commonInput = {
			thread: thread as never,
			client: runtime.client as never,
			pendingApprovals: new Map(),
			baseStartRequest: baseStartRequest() as never,
			explicitSystemPrompt: undefined,
			clientId: "client-1",
			logger: {
				core: { debug: vi.fn(), log: vi.fn(), error: vi.fn() },
			} as never,
			transport: "discord",
			botUserName: "ClineAdapterBot",
			requestStop: vi.fn(),
			bindingsPath,
			systemRules: "rules",
			errorLabel: "Discord",
			getSessionMetadata: () => ({}),
			reusedLogMessage: "reused",
			startedLogMessage: "started",
			postFinalReply: async ({ text }: { text: string }) => {
				posts.push(text);
			},
		};

		await handleConnectorUserTurn({
			...commonInput,
			text: "/mute",
		});
		await handleConnectorUserTurn({
			...commonInput,
			text: "a bot keeps talking",
		});

		expect(posts).toEqual([
			"Thread muted. I will ignore messages here until /unmute.",
		]);
		expect(runtime.startRuntimeSession).not.toHaveBeenCalled();
		expect(runtime.sendRuntimeSession).not.toHaveBeenCalled();

		await handleConnectorUserTurn({
			...commonInput,
			text: "/unmute",
		});
		await handleConnectorUserTurn({
			...commonInput,
			text: "hello again",
		});

		expect(posts.at(-2)).toBe("Thread unmuted.");
		expect(posts.at(-1)).toBe("runtime reply");
		expect(runtime.sendRuntimeSession).toHaveBeenCalledTimes(1);
	});

	it("aborts active turns when muting a connector thread", async () => {
		const dir = mkdtempSync(join(tmpdir(), "connector-host-test-"));
		tempDirs.push(dir);
		const bindingsPath = join(dir, "threads.json");
		const { thread, posts } = createThread({
			enableTools: true,
			autoApproveTools: true,
			cwd: "/tmp/work",
			workspaceRoot: "/tmp/work",
			welcomeSentAt: new Date().toISOString(),
		});
		const runtime = createRuntimeClient("unused");
		const activeTurns = new Map([
			["other-participant", { sessionId: "session-1", threadId: "thread-1" }],
		]);

		await handleConnectorUserTurn({
			thread: thread as never,
			text: "/mute",
			client: runtime.client as never,
			pendingApprovals: new Map(),
			baseStartRequest: baseStartRequest() as never,
			explicitSystemPrompt: undefined,
			clientId: "client-1",
			logger: {
				core: { debug: vi.fn(), log: vi.fn(), error: vi.fn() },
			} as never,
			transport: "discord",
			botUserName: "ClineAdapterBot",
			requestStop: vi.fn(),
			bindingsPath,
			systemRules: "rules",
			errorLabel: "Discord",
			getSessionMetadata: () => ({}),
			reusedLogMessage: "reused",
			startedLogMessage: "started",
			activeTurns,
			enqueueTurn: runTurnImmediately,
			turnKey: "current-participant",
		});

		expect(runtime.client.abortRuntimeSession).toHaveBeenCalledWith(
			"session-1",
		);
		expect(posts).toEqual([
			"Thread muted. I will ignore messages here until /unmute.",
		]);
	});

	it("mutes a specific participant in the current connector thread", async () => {
		const dir = mkdtempSync(join(tmpdir(), "connector-host-test-"));
		tempDirs.push(dir);
		const bindingsPath = join(dir, "threads.json");
		const alice = createThread(
			{
				enableTools: true,
				autoApproveTools: true,
				cwd: "/tmp/work",
				workspaceRoot: "/tmp/work",
				participantKey: "discord:user:alice",
				participantLabel: "Alice",
				welcomeSentAt: new Date().toISOString(),
			},
			false,
		);
		const bob = createThread(
			{
				enableTools: true,
				autoApproveTools: true,
				cwd: "/tmp/work",
				workspaceRoot: "/tmp/work",
				participantKey: "discord:user:bob",
				participantLabel: "Bob",
				welcomeSentAt: new Date().toISOString(),
			},
			false,
		);
		const runtime = createRuntimeClient("runtime reply");
		const commonInput = {
			client: runtime.client as never,
			pendingApprovals: new Map(),
			baseStartRequest: baseStartRequest() as never,
			explicitSystemPrompt: undefined,
			clientId: "client-1",
			logger: {
				core: { debug: vi.fn(), log: vi.fn(), error: vi.fn() },
			} as never,
			transport: "discord",
			botUserName: "ClineAdapterBot",
			requestStop: vi.fn(),
			bindingsPath,
			systemRules: "rules",
			errorLabel: "Discord",
			getSessionMetadata: () => ({}),
			reusedLogMessage: "reused",
			startedLogMessage: "started",
			resolveMuteTarget: ({ target }: { target: string }) =>
				target === "<@bob>"
					? {
							participantKey: "discord:user:bob",
							participantLabel: "<@bob>",
						}
					: undefined,
		};

		await handleConnectorUserTurn({
			...commonInput,
			thread: alice.thread as never,
			text: "/mute@ClineAdapterBot <@bob>",
		});
		await handleConnectorUserTurn({
			...commonInput,
			thread: bob.thread as never,
			text: "bob keeps talking",
		});
		await handleConnectorUserTurn({
			...commonInput,
			thread: alice.thread as never,
			text: "alice is still allowed",
			postFinalReply: async ({ text }: { text: string }) => {
				alice.posts.push(text);
			},
		});

		expect(alice.posts[0]).toBe(
			"Muted <@bob> in this thread. I will ignore their messages until /unmute <@bob>.",
		);
		expect(bob.posts).toEqual([]);
		expect(alice.posts.at(-1)).toBe("runtime reply");
		expect(runtime.sendRuntimeSession).toHaveBeenCalledTimes(1);

		await handleConnectorUserTurn({
			...commonInput,
			thread: alice.thread as never,
			text: "/unmute@ClineAdapterBot <@bob>",
		});
		await handleConnectorUserTurn({
			...commonInput,
			thread: bob.thread as never,
			text: "bob is back",
			postFinalReply: async ({ text }: { text: string }) => {
				bob.posts.push(text);
			},
		});

		expect(alice.posts.at(-1)).toBe("Unmuted <@bob> in this thread.");
		expect(bob.posts.at(-1)).toBe("runtime reply");
		expect(runtime.sendRuntimeSession).toHaveBeenCalledTimes(2);
	});

	it("does not report thread unmuted when only participant-specific mutes are active", async () => {
		const dir = mkdtempSync(join(tmpdir(), "connector-host-test-"));
		tempDirs.push(dir);
		const bindingsPath = join(dir, "threads.json");
		const alice = createThread(
			{
				enableTools: true,
				autoApproveTools: true,
				cwd: "/tmp/work",
				workspaceRoot: "/tmp/work",
				participantKey: "discord:user:alice",
				participantLabel: "Alice",
				welcomeSentAt: new Date().toISOString(),
			},
			false,
		);
		const bob = createThread(
			{
				enableTools: true,
				autoApproveTools: true,
				cwd: "/tmp/work",
				workspaceRoot: "/tmp/work",
				participantKey: "discord:user:bob",
				participantLabel: "Bob",
				welcomeSentAt: new Date().toISOString(),
			},
			false,
		);
		const runtime = createRuntimeClient("runtime reply");
		const commonInput = {
			client: runtime.client as never,
			pendingApprovals: new Map(),
			baseStartRequest: baseStartRequest() as never,
			explicitSystemPrompt: undefined,
			clientId: "client-1",
			logger: {
				core: { debug: vi.fn(), log: vi.fn(), error: vi.fn() },
			} as never,
			transport: "discord",
			botUserName: "ClineAdapterBot",
			requestStop: vi.fn(),
			bindingsPath,
			systemRules: "rules",
			errorLabel: "Discord",
			getSessionMetadata: () => ({}),
			reusedLogMessage: "reused",
			startedLogMessage: "started",
			resolveMuteTarget: ({ target }: { target: string }) =>
				target === "<@bob>"
					? {
							participantKey: "discord:user:bob",
							participantLabel: "<@bob>",
						}
					: undefined,
		};

		await handleConnectorUserTurn({
			...commonInput,
			thread: alice.thread as never,
			text: "/mute@ClineAdapterBot <@bob>",
		});
		await handleConnectorUserTurn({
			...commonInput,
			thread: alice.thread as never,
			text: "/unmute@ClineAdapterBot",
		});
		await handleConnectorUserTurn({
			...commonInput,
			thread: bob.thread as never,
			text: "bob is still muted",
			postFinalReply: async ({ text }: { text: string }) => {
				bob.posts.push(text);
			},
		});

		expect(alice.posts).toEqual([
			"Muted <@bob> in this thread. I will ignore their messages until /unmute <@bob>.",
			"No thread-level mute is active. Participant-specific mutes are still active for <@bob>. Use /unmute <target> to clear one.",
		]);
		expect(bob.posts).toEqual([]);
		expect(runtime.sendRuntimeSession).not.toHaveBeenCalled();
	});

	it("aborts active turns for a participant-specific mute", async () => {
		const dir = mkdtempSync(join(tmpdir(), "connector-host-test-"));
		tempDirs.push(dir);
		const bindingsPath = join(dir, "threads.json");
		const { thread, posts } = createThread({
			enableTools: true,
			autoApproveTools: true,
			cwd: "/tmp/work",
			workspaceRoot: "/tmp/work",
			participantKey: "discord:user:alice",
			welcomeSentAt: new Date().toISOString(),
		});
		const runtime = createRuntimeClient("unused");
		const activeTurns = new Map([
			[
				"discord:user:bob",
				{
					sessionId: "session-bob",
					threadId: "thread-1",
					participantKey: "discord:user:bob",
				},
			],
			[
				"discord:user:alice",
				{
					sessionId: "session-alice",
					threadId: "thread-1",
					participantKey: "discord:user:alice",
				},
			],
		]);

		await handleConnectorUserTurn({
			thread: thread as never,
			text: "/mute <@bob>",
			client: runtime.client as never,
			pendingApprovals: new Map(),
			baseStartRequest: baseStartRequest() as never,
			explicitSystemPrompt: undefined,
			clientId: "client-1",
			logger: {
				core: { debug: vi.fn(), log: vi.fn(), error: vi.fn() },
			} as never,
			transport: "discord",
			botUserName: "ClineAdapterBot",
			requestStop: vi.fn(),
			bindingsPath,
			systemRules: "rules",
			errorLabel: "Discord",
			getSessionMetadata: () => ({}),
			reusedLogMessage: "reused",
			startedLogMessage: "started",
			activeTurns,
			enqueueTurn: runTurnImmediately,
			resolveMuteTarget: () => ({
				participantKey: "discord:user:bob",
				participantLabel: "<@bob>",
			}),
		});

		expect(runtime.client.abortRuntimeSession).toHaveBeenCalledTimes(1);
		expect(runtime.client.abortRuntimeSession).toHaveBeenCalledWith(
			"session-bob",
		);
		expect(posts).toEqual([
			"Muted <@bob> in this thread. I will ignore their messages until /unmute <@bob>.",
		]);
	});

	it("posts adapter fallback replies when the runtime stream is empty", async () => {
		const dir = mkdtempSync(join(tmpdir(), "connector-host-test-"));
		tempDirs.push(dir);
		const bindingsPath = join(dir, "threads.json");
		const { thread, posts } = createThread({
			enableTools: true,
			autoApproveTools: true,
			cwd: "/tmp/work",
			workspaceRoot: "/tmp/work",
		});
		const runtime = createRuntimeClient("");
		const resolveFallbackText = vi.fn(
			async () => "Summary from adapter fallback.",
		);
		const createEmptyRuntimeReplyResolver = vi.fn(
			async () => resolveFallbackText,
		);

		await handleConnectorUserTurn({
			thread: thread as never,
			text: "read README.md",
			client: runtime.client as never,
			pendingApprovals: new Map(),
			baseStartRequest: baseStartRequest({
				enableTools: true,
				autoApproveTools: true,
			}) as never,
			explicitSystemPrompt: undefined,
			clientId: "client-1",
			logger: {
				core: { debug: vi.fn(), log: vi.fn(), error: vi.fn() },
			} as never,
			transport: "discord",
			botUserName: "ClineAdapterBot",
			requestStop: vi.fn(),
			bindingsPath,
			systemRules: "rules",
			errorLabel: "Discord",
			getSessionMetadata: () => ({}),
			reusedLogMessage: "reused",
			startedLogMessage: "started",
			createEmptyRuntimeReplyResolver,
		});

		expect(createEmptyRuntimeReplyResolver).toHaveBeenCalledWith({
			client: runtime.client,
			sessionId: "session-1",
		});
		expect(resolveFallbackText).toHaveBeenCalledTimes(1);
		expect(runtime.readMessages).not.toHaveBeenCalled();
		expect(posts.at(-1)).toBe("Summary from adapter fallback.");
	});

	it("does not post stale fallback replies when no current-turn reply exists", async () => {
		const dir = mkdtempSync(join(tmpdir(), "connector-host-test-"));
		tempDirs.push(dir);
		const bindingsPath = join(dir, "threads.json");
		const { thread, posts } = createThread({
			enableTools: true,
			autoApproveTools: true,
			cwd: "/tmp/work",
			workspaceRoot: "/tmp/work",
		});
		const runtime = createRuntimeClient("");
		const resolveFallbackText = vi.fn(async () => undefined);
		const createEmptyRuntimeReplyResolver = vi.fn(
			async () => resolveFallbackText,
		);

		await expect(
			handleConnectorUserTurn({
				thread: thread as never,
				text: "run ls /tmp",
				client: runtime.client as never,
				pendingApprovals: new Map(),
				baseStartRequest: baseStartRequest({
					enableTools: true,
					autoApproveTools: true,
				}) as never,
				explicitSystemPrompt: undefined,
				clientId: "client-1",
				logger: {
					core: { debug: vi.fn(), log: vi.fn(), error: vi.fn() },
				} as never,
				transport: "discord",
				botUserName: "ClineAdapterBot",
				requestStop: vi.fn(),
				bindingsPath,
				systemRules: "rules",
				errorLabel: "Discord",
				getSessionMetadata: () => ({}),
				reusedLogMessage: "reused",
				startedLogMessage: "started",
				createEmptyRuntimeReplyResolver,
			}),
		).rejects.toThrow("Runtime completed without assistant reply text.");

		expect(createEmptyRuntimeReplyResolver).toHaveBeenCalledWith({
			client: runtime.client,
			sessionId: "session-1",
		});
		expect(resolveFallbackText).toHaveBeenCalledTimes(1);
		expect(runtime.readMessages).not.toHaveBeenCalled();
		expect(posts).not.toContain("Previous reply.");
	});

	it("keeps Telegram empty-stream behavior from reading session history", async () => {
		const dir = mkdtempSync(join(tmpdir(), "connector-host-test-"));
		tempDirs.push(dir);
		const bindingsPath = join(dir, "threads.json");
		const { thread, posts } = createThread({
			enableTools: true,
			autoApproveTools: true,
			cwd: "/tmp/work",
			workspaceRoot: "/tmp/work",
		});
		const runtime = createRuntimeClient("", [
			{
				role: "assistant",
				content: [{ type: "text", text: "Previous reply." }],
			},
		]);

		await handleConnectorUserTurn({
			thread: thread as never,
			text: "run ls /tmp",
			client: runtime.client as never,
			pendingApprovals: new Map(),
			baseStartRequest: baseStartRequest({
				enableTools: true,
				autoApproveTools: true,
			}) as never,
			explicitSystemPrompt: undefined,
			clientId: "client-1",
			logger: {
				core: { debug: vi.fn(), log: vi.fn(), error: vi.fn() },
			} as never,
			transport: "telegram",
			botUserName: "ClineAdapterBot",
			requestStop: vi.fn(),
			bindingsPath,
			systemRules: "rules",
			errorLabel: "Telegram",
			getSessionMetadata: () => ({}),
			reusedLogMessage: "reused",
			startedLogMessage: "started",
		});

		expect(runtime.readMessages).not.toHaveBeenCalled();
		// Nothing to say is not a message: Telegram refuses empty text, which
		// surfaced as a bridge error after every /abort.
		expect(posts).not.toContainEqual({ raw: " " });
	});

	it("steers active Telegram turns without the hub command timeout", async () => {
		const dir = mkdtempSync(join(tmpdir(), "connector-host-test-"));
		tempDirs.push(dir);
		const bindingsPath = join(dir, "threads.json");
		const { thread, posts } = createThread({
			enableTools: true,
			autoApproveTools: true,
			cwd: "/tmp/work",
			workspaceRoot: "/tmp/work",
			welcomeSentAt: new Date().toISOString(),
		});
		const runtime = createRuntimeClient("unused");
		const activeTurns = new Map([["thread-1", { sessionId: "session-1" }]]);

		await handleConnectorUserTurn({
			thread: thread as never,
			text: "add this detail while you are working",
			client: runtime.client as never,
			pendingApprovals: new Map(),
			baseStartRequest: baseStartRequest() as never,
			explicitSystemPrompt: undefined,
			clientId: "client-1",
			logger: {
				core: { debug: vi.fn(), log: vi.fn(), error: vi.fn() },
			} as never,
			transport: "telegram",
			botUserName: "ClineAdapterBot",
			requestStop: vi.fn(),
			bindingsPath,
			systemRules: "rules",
			errorLabel: "Telegram",
			getSessionMetadata: () => ({}),
			reusedLogMessage: "reused",
			activeTurns,
			enqueueTurn: runTurnImmediately,
		});

		expect(runtime.startRuntimeSession).not.toHaveBeenCalled();
		expect(runtime.sendRuntimeSession).toHaveBeenCalledWith(
			"session-1",
			expect.objectContaining({
				delivery: "steer",
			}),
			{ timeoutMs: null },
		);
		// Handing the follow-up to the running session is silent: no acknowledgement
		// line is added to the thread.
		expect(
			posts.some((message) => messageText(message).includes("Steering")),
		).toBe(false);
	});

	it("steers when the same session is active under a different turn key", async () => {
		const dir = mkdtempSync(join(tmpdir(), "connector-host-test-"));
		tempDirs.push(dir);
		const bindingsPath = join(dir, "threads.json");
		const { thread, posts } = createThread({
			sessionId: "session-1",
			enableTools: true,
			autoApproveTools: true,
			cwd: "/tmp/work",
			workspaceRoot: "/tmp/work",
			welcomeSentAt: new Date().toISOString(),
		});
		const runtime = createRuntimeClient("unused");
		const activeTurns = new Map([
			["other-turn-key", { sessionId: "session-1", threadId: "thread-1" }],
		]);

		await handleConnectorUserTurn({
			thread: thread as never,
			text: "reply while another participant key is active",
			client: runtime.client as never,
			pendingApprovals: new Map(),
			baseStartRequest: baseStartRequest() as never,
			explicitSystemPrompt: undefined,
			clientId: "client-1",
			logger: {
				core: { debug: vi.fn(), log: vi.fn(), error: vi.fn() },
			} as never,
			transport: "telegram",
			botUserName: "ClineAdapterBot",
			requestStop: vi.fn(),
			bindingsPath,
			systemRules: "rules",
			errorLabel: "Telegram",
			getSessionMetadata: () => ({}),
			reusedLogMessage: "reused",
			activeTurns,
			enqueueTurn: runTurnImmediately,
			turnKey: "thread-1",
		});

		expect(runtime.startRuntimeSession).not.toHaveBeenCalled();
		expect(runtime.sendRuntimeSession).toHaveBeenCalledWith(
			"session-1",
			expect.objectContaining({
				delivery: "steer",
			}),
			{ timeoutMs: null },
		);
		// Handing the follow-up to the running session is silent: no acknowledgement
		// line is added to the thread.
		expect(
			posts.some((message) => messageText(message).includes("Steering")),
		).toBe(false);
	});

	it("starts a normal turn when the active session is in a different thread", async () => {
		const dir = mkdtempSync(join(tmpdir(), "connector-host-test-"));
		tempDirs.push(dir);
		const bindingsPath = join(dir, "threads.json");
		const { thread, posts } = createThread({
			enableTools: true,
			autoApproveTools: true,
			cwd: "/tmp/work",
			workspaceRoot: "/tmp/work",
			welcomeSentAt: new Date().toISOString(),
		});
		const runtime = createRuntimeClient("normal reply");
		const activeTurns = new Map([
			["other-thread", { sessionId: "session-1", threadId: "other-thread" }],
		]);

		await handleConnectorUserTurn({
			thread: thread as never,
			text: "start work in this thread",
			client: runtime.client as never,
			pendingApprovals: new Map(),
			baseStartRequest: baseStartRequest() as never,
			explicitSystemPrompt: undefined,
			clientId: "client-1",
			logger: {
				core: { debug: vi.fn(), log: vi.fn(), error: vi.fn() },
			} as never,
			transport: "telegram",
			botUserName: "ClineAdapterBot",
			requestStop: vi.fn(),
			bindingsPath,
			systemRules: "rules",
			errorLabel: "Telegram",
			getSessionMetadata: () => ({}),
			reusedLogMessage: "reused",
			activeTurns,
			enqueueTurn: runTurnImmediately,
			turnKey: "thread-1",
		});

		expect(runtime.startRuntimeSession).toHaveBeenCalled();
		expect(runtime.sendRuntimeSession).toHaveBeenCalledWith(
			"session-1",
			expect.not.objectContaining({
				delivery: "steer",
			}),
			{ timeoutMs: null },
		);
		expect(posts.at(-1)).toEqual({ raw: "normal reply" });
	});

	it("starts a fresh session when persisted thread session is missing from the hub", async () => {
		const dir = mkdtempSync(join(tmpdir(), "connector-host-test-"));
		tempDirs.push(dir);
		const bindingsPath = join(dir, "threads.json");
		const { thread, posts, getState } = createThread({
			sessionId: "stale-session",
			enableTools: true,
			autoApproveTools: true,
			cwd: "/tmp/work",
			workspaceRoot: "/tmp/work",
			welcomeSentAt: new Date().toISOString(),
		});
		const runtime = createRuntimeClient("fresh reply");
		runtime.getSession.mockResolvedValueOnce(undefined);

		await handleConnectorUserTurn({
			thread: thread as never,
			text: "continue after hub restart",
			client: runtime.client as never,
			pendingApprovals: new Map(),
			baseStartRequest: baseStartRequest() as never,
			explicitSystemPrompt: undefined,
			clientId: "client-1",
			logger: {
				core: { debug: vi.fn(), log: vi.fn(), error: vi.fn() },
			} as never,
			transport: "telegram",
			botUserName: "ClineAdapterBot",
			requestStop: vi.fn(),
			bindingsPath,
			systemRules: "rules",
			errorLabel: "Telegram",
			getSessionMetadata: () => ({}),
			reusedLogMessage: "reused",
			startedLogMessage: "started",
			turnKey: "thread-1",
		});

		expect(runtime.getSession).toHaveBeenCalledWith("stale-session");
		expect(runtime.startRuntimeSession).toHaveBeenCalled();
		expect(runtime.sendRuntimeSession).toHaveBeenCalledWith(
			"session-1",
			expect.not.objectContaining({
				delivery: "steer",
			}),
			{ timeoutMs: null },
		);
		expect(getState().sessionId).toBe("session-1");
		expect(posts.at(-1)).toEqual({ raw: "fresh reply" });
	});
});

describe("approval buttons", () => {
	const approval = {
		approvalId: "approval-0123456789abcdef-XYZ",
		sessionId: "session-1",
		toolCallId: "call-1",
		toolName: "editor",
	};
	function setup() {
		const posts: unknown[] = [];
		const thread = {
			id: "thread-1",
			post: async (message: unknown) => {
				posts.push(message);
				return {} as never;
			},
		};
		const respondToolApproval = vi.fn(async () => undefined);
		const pendingApprovals = new Map([["thread-1", { ...approval }]]);
		const press = (
			actionId: string,
			value: string | undefined,
			authorized = true,
		) =>
			handleConnectorApprovalAction({
				thread: thread as never,
				actionId,
				value,
				authorized,
				client: { respondToolApproval } as never,
				clientId: "client-1",
				pendingApprovals,
				transport: "telegram",
			});
		return { posts, respondToolApproval, pendingApprovals, press };
	}

	it("answers the pending approval its button belongs to", async () => {
		const { posts, respondToolApproval, pendingApprovals, press } = setup();
		const tag = connectorApprovalTag(approval.approvalId);
		expect(
			new TextEncoder().encode(`chat:${CONNECTOR_APPROVE_ACTION}:${tag}`)
				.length,
		).toBeLessThanOrEqual(64);
		await press(CONNECTOR_APPROVE_ACTION, tag);
		expect(respondToolApproval).toHaveBeenCalledWith(
			expect.objectContaining({
				approvalId: approval.approvalId,
				approved: true,
			}),
		);
		expect(pendingApprovals.size).toBe(0);
		expect(posts).toEqual([{ raw: '✅ Approved "editor"' }]);
		// Pressed again (a double click, or before the card's edit arrived):
		// already answered, so nothing is sent and nothing is said.
		await press(CONNECTOR_DENY_ACTION, tag);
		expect(respondToolApproval).toHaveBeenCalledTimes(1);
		expect(posts).toHaveLength(1);
	});

	it("ignores a stale button and refuses someone the connector does not serve", async () => {
		const { respondToolApproval, pendingApprovals, posts, press } = setup();
		await press(CONNECTOR_APPROVE_ACTION, "an-older-prompt");
		await press(
			CONNECTOR_DENY_ACTION,
			connectorApprovalTag(approval.approvalId),
			false,
		);
		expect(respondToolApproval).not.toHaveBeenCalled();
		expect(pendingApprovals.size).toBe(1);
		expect(posts).toEqual([
			{ raw: "That approval is no longer pending." },
			{ raw: "You are not authorized to answer this approval." },
		]);
	});
});

describe("questions (ask_question)", () => {
	const question = {
		requestId: "capreq_0123456789abcdef-QQQ",
		sessionId: "session-1",
		question: "Which file?",
		options: ["hello.txt", "world.txt"],
	};
	function setup() {
		const posts: unknown[] = [];
		const thread = {
			id: "thread-1",
			post: async (message: unknown) => {
				posts.push(message);
				return {} as never;
			},
		};
		const respondCapability = vi.fn(async () => undefined);
		const respondToolApproval = vi.fn(async () => undefined);
		const client = { respondCapability, respondToolApproval } as never;
		const pendingQuestions = new Map([["thread-1", { ...question }]]);
		return {
			posts,
			thread,
			client,
			respondCapability,
			respondToolApproval,
			pendingQuestions,
		};
	}

	it("answers with the option its button names", async () => {
		const { posts, thread, client, respondCapability, pendingQuestions } =
			setup();
		const value = connectorAnswerValue(question.requestId, 1);
		expect(
			new TextEncoder().encode(`chat:${CONNECTOR_ANSWER_ACTION}:${value}`)
				.length,
		).toBeLessThanOrEqual(64);
		await handleConnectorAnswerAction({
			thread: thread as never,
			value,
			authorized: true,
			client,
			pendingQuestions,
			transport: "telegram",
		});
		expect(respondCapability).toHaveBeenCalledWith({
			sessionId: "session-1",
			requestId: question.requestId,
			ok: true,
			payload: { result: "world.txt" },
		});
		expect(pendingQuestions.size).toBe(0);
		expect(posts).toEqual([{ raw: "✅ Answered: world.txt" }]);
	});

	it("edits the question card into its answer, dropping the buttons", async () => {
		const { posts, client, pendingQuestions } = setup();
		const edit = vi.fn(async () => ({}) as never);
		const thread = {
			id: "thread-1",
			post: async (message: unknown) => {
				posts.push(message);
				return { edit } as never;
			},
		};
		const pending = { ...question };
		pendingQuestions.set("thread-1", pending);
		await postConnectorQuestion(thread as never, "telegram", pending);
		await handleConnectorAnswerAction({
			thread: thread as never,
			value: connectorAnswerValue(question.requestId, 0),
			authorized: true,
			client,
			pendingQuestions,
			transport: "telegram",
		});
		expect(posts).toHaveLength(1);
		expect(edit).toHaveBeenCalledWith({
			raw: "❓ Which file?\n\n1. hello.txt\n2. world.txt\n\n✅ Answered: hello.txt",
		});
	});

	it("escapes a card's text, which goes through markdown", () => {
		expect(escapeCardText("1. # Large Header\nfile_path *x*")).toBe(
			"1. \\# Large Header\nfile\\_path \\*x\\*",
		);
	});

	it("edits the approval card into its outcome", async () => {
		const posts: unknown[] = [];
		const edit = vi.fn(async () => ({}) as never);
		const thread = {
			id: "thread-1",
			post: async (message: unknown) => {
				posts.push(message);
				return { edit } as never;
			},
		};
		const approval = {
			approvalId: "approval-0123456789abcdef",
			sessionId: "session-1",
			toolCallId: "call-1",
			toolName: "editor",
		};
		const pendingApprovals = new Map([["thread-1", approval]]);
		await postConnectorApprovalPrompt(
			thread as never,
			"telegram",
			approval as never,
		);
		await handleConnectorApprovalAction({
			thread: thread as never,
			actionId: CONNECTOR_DENY_ACTION,
			value: connectorApprovalTag(approval.approvalId),
			authorized: true,
			client: { respondToolApproval: vi.fn(async () => undefined) } as never,
			clientId: "client-1",
			pendingApprovals: pendingApprovals as never,
			transport: "telegram",
		});
		expect(posts).toHaveLength(1);
		expect(edit).toHaveBeenCalledWith({
			raw: 'Approval required for "editor"\nRequest: editor\n\n⛔ Denied "editor"',
		});
	});

	it("settles a card through the transport's own settler when it has one", async () => {
		const edit = vi.fn(async () => ({}) as never);
		const settled: Array<[unknown, string]> = [];
		setConnectorCardSettler("discord", async (message, text) => {
			settled.push([message, text]);
		});
		try {
			const sent = { id: "m-1", threadId: "discord:g:c:t", edit };
			const thread = {
				id: "thread-d",
				post: async () => sent as never,
			};
			const approval = {
				approvalId: "approval-discord-0123456789",
				sessionId: "session-1",
				toolCallId: "call-1",
				toolName: "run_commands",
			};
			await postConnectorApprovalPrompt(
				thread as never,
				"discord",
				approval as never,
			);
			await handleConnectorApprovalAction({
				thread: thread as never,
				actionId: CONNECTOR_APPROVE_ACTION,
				value: connectorApprovalTag(approval.approvalId),
				authorized: true,
				client: { respondToolApproval: vi.fn(async () => undefined) } as never,
				clientId: "client-1",
				pendingApprovals: new Map([["thread-d", approval]]) as never,
				transport: "discord",
			});
			expect(edit).not.toHaveBeenCalled();
			expect(settled).toEqual([
				[
					sent,
					'Approval required for "run_commands"\nRequest: run_commands\n\n✅ Approved "run_commands"',
				],
			]);
		} finally {
			setConnectorCardSettler("discord", undefined);
		}
	});

	it("refuses a stale button and an unauthorized press", async () => {
		const { posts, thread, client, respondCapability, pendingQuestions } =
			setup();
		for (const [value, authorized] of [
			["older-question:0", true],
			[connectorAnswerValue(question.requestId, 0), false],
		] as const) {
			await handleConnectorAnswerAction({
				thread: thread as never,
				value,
				authorized,
				client,
				pendingQuestions,
				transport: "telegram",
			});
		}
		expect(respondCapability).not.toHaveBeenCalled();
		expect(posts).toEqual([
			{ raw: "That question is no longer waiting for an answer." },
			{ raw: "You are not authorized to answer this question." },
		]);
	});

	it("takes a typed number or the user's own words", async () => {
		const { thread, client, respondCapability, pendingQuestions } = setup();
		const reply = (text: string) =>
			maybeHandleConnectorQuestionReply({
				thread: thread as never,
				text,
				authorized: true,
				client,
				pendingQuestions,
				transport: "telegram",
			});
		expect(await reply("1")).toBe(true);
		expect(respondCapability).toHaveBeenLastCalledWith(
			expect.objectContaining({ payload: { result: "hello.txt" } }),
		);
		// Nothing waits any more: the next message is a normal turn.
		expect(await reply("anything")).toBe(false);
		pendingQuestions.set("thread-1", { ...question });
		expect(await reply("neither, use notes.md")).toBe(true);
		expect(respondCapability).toHaveBeenLastCalledWith(
			expect.objectContaining({ payload: { result: "neither, use notes.md" } }),
		);
	});

	it("does not let a group member approve a tool by typing Y", async () => {
		const { posts, thread, client, respondToolApproval } = setup();
		const pendingApprovals = new Map([
			[
				"thread-1",
				{
					approvalId: "a1",
					sessionId: "s1",
					toolCallId: "c1",
					toolName: "editor",
				},
			],
		]);
		expect(
			await maybeHandleConnectorApprovalReply({
				thread: thread as never,
				text: "Y",
				client,
				clientId: "client-1",
				pendingApprovals,
				deniedReason: "Denied",
				transport: "telegram",
				authorized: false,
			}),
		).toBe(true);
		expect(respondToolApproval).not.toHaveBeenCalled();
		expect(pendingApprovals.size).toBe(1);
		expect(posts).toEqual([
			{ raw: "You are not authorized to answer this approval." },
		]);
	});
});

describe("the /new card", () => {
	const tempDirs: string[] = [];
	afterEach(() => {
		for (const dir of tempDirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	function setup(extraClient: Record<string, unknown> = {}) {
		const dir = mkdtempSync(join(tmpdir(), "connector-new-card-"));
		tempDirs.push(dir);
		const bindingsPath = join(dir, "threads.json");
		const { thread, posts, getState } = createThread(
			{
				sessionId: "session-1",
				enableTools: false,
				autoApproveTools: false,
				cwd: dir,
				workspaceRoot: dir,
				participantKey: "discord:user:owner",
				participantLabel: "owner",
			},
			true,
		);
		const runtime = createRuntimeClient("the reply");
		const client = {
			...runtime.client,
			listClients: vi.fn(async () => []),
			...extraClient,
		};
		const turn = (text: string) =>
			handleConnectorUserTurn({
				thread: thread as never,
				text,
				addressedToBot: true,
				client: client as never,
				pendingApprovals: new Map(),
				baseStartRequest: baseStartRequest({
					cwd: dir,
					workspaceRoot: dir,
				}) as never,
				explicitSystemPrompt: undefined,
				clientId: "client-1",
				logger: {
					core: { debug: vi.fn(), log: vi.fn(), error: vi.fn() },
				} as never,
				transport: "discord",
				botUserName: "ClineAdapterBot",
				ownerParticipantKeys: ["discord:user:owner"],
				requestStop: vi.fn(),
				bindingsPath,
				systemRules: "rules",
				errorLabel: "Discord",
				getSessionMetadata: () => ({}),
				reusedLogMessage: "reused",
				listProfiles: () => ["fast", "deep"],
				startRequestForProfile: async () => baseStartRequest() as never,
			});
		const press = (value: string) =>
			handleConnectorNewCardAction({
				thread: thread as never,
				value,
				authorized: true,
				transport: "discord",
				start: () => turn(`/new ${NEW_CARD_START_TOKEN}`),
			});
		const cardId = () => {
			const card = posts.find(
				(post) =>
					post &&
					typeof post === "object" &&
					(post as { type?: string }).type === "card",
			);
			const match = /"value":"([0-9a-z]+):/.exec(JSON.stringify(card));
			return match?.[1] ?? "";
		};
		return { thread, posts, getState, runtime, client, turn, press, cardId };
	}

	it("starts at once with the remembered choices when /new carries a message", async () => {
		const h = setup();
		await h.turn("/new hello there");
		expect(h.runtime.sendRuntimeSession).toHaveBeenCalled();
		const sent = JSON.stringify(h.runtime.sendRuntimeSession.mock.calls.at(-1));
		expect(sent).toContain("hello there");
		expect(h.posts.map(messageText).join("\n")).toContain("Started:");
		expect((h.getState() as Record<string, unknown>).newDefaults).toEqual({
			where: { kind: "hub" },
			tools: "off",
		});
	});

	it("opens a card, takes the choices pressed, and sets the chat up on Start", async () => {
		const h = setup();
		await h.turn("/new");
		const id = h.cardId();
		expect(id).not.toBe("");
		await h.press(`${id}:v:tools`);
		await h.press(`${id}:t:auto`);
		await h.press(`${id}:v:profile`);
		await h.press(`${id}:p:2`);
		await h.press(`${id}:start`);
		const state = h.getState();
		expect(state).toEqual(
			expect.objectContaining({
				enableTools: true,
				autoApproveTools: true,
				profile: "deep",
				newDefaults: { where: { kind: "hub" }, profile: "deep", tools: "auto" },
			}),
		);
		expect(state.sessionId).toBeUndefined();
		expect(messageText(h.posts.at(-1))).toContain("New conversation ready");
		// The card is spent: a later press on it is refused.
		await h.press(`${id}:start`);
		expect(messageText(h.posts.at(-1))).toContain(
			"That card is no longer open",
		);
	});

	it("joins the conversation open in a VS Code window, as /use does", async () => {
		const requestCapability = vi.fn(
			async () => await new Promise<Record<string, unknown>>(() => {}),
		);
		const h = setup({
			listClients: vi.fn(async () => [
				{
					clientId: "w1",
					clientType: "cerebriline-vscode",
					displayName: "VS Code · test",
					capabilities: [{ name: "session.host" }],
					metadata: {
						hostedSessions: [
							{
								sessionId: "s1",
								title: "read instructions.txt",
								status: "running",
							},
						],
					},
				},
			]),
			requestCapability,
		});
		await h.turn("/new");
		const id = h.cardId();
		await h.press(`${id}:v:where`);
		expect(JSON.stringify(h.posts.at(-1))).toContain(
			"Join: read instructions.txt",
		);
		await h.press(`${id}:j:0`);
		await h.press(`${id}:start`);
		expect(h.getState()).toEqual(
			expect.objectContaining({ sessionId: "s1", hostedBy: "vscode" }),
		);
		expect(messageText(h.posts.at(-1))).toContain(
			'Now in "read instructions.txt"',
		);
		// It follows the window from now on.
		await vi.waitFor(() =>
			expect(requestCapability).toHaveBeenCalledWith(
				expect.objectContaining({
					payload: expect.objectContaining({ action: "watch" }),
				}),
			),
		);
	});

	it("puts the next message in a new conversation in the chosen VS Code window", async () => {
		const requestCapability = vi.fn(
			async (request: { payload?: Record<string, unknown> }) => {
				switch (request.payload?.action) {
					case "start":
						return { sessionId: "s9", turnId: "turn-1" };
					case "attach":
						return { result: { text: "Hello from the window" } };
					default:
						return await new Promise<Record<string, unknown>>(() => {});
				}
			},
		);
		const h = setup({
			listClients: vi.fn(async () => [
				{
					clientId: "w1",
					clientType: "cerebriline-vscode",
					displayName: "VSCodium · repo",
					capabilities: [{ name: "session.host" }],
					metadata: { hostedSessions: [] },
				},
			]),
			requestCapability,
		});
		await h.turn("/new");
		const id = h.cardId();
		await h.press(`${id}:v:where`);
		await h.press(`${id}:w:1`);
		await h.press(`${id}:start`);
		expect((h.getState() as Record<string, unknown>).pendingWindow).toBe(
			"VSCodium · repo",
		);
		await h.turn("build it");
		expect(requestCapability.mock.calls[0]?.[0]).toEqual(
			expect.objectContaining({
				targetClientId: "w1",
				payload: expect.objectContaining({
					action: "start",
					fresh: true,
					prompt: "build it",
				}),
			}),
		);
		expect(h.getState()).toEqual(
			expect.objectContaining({
				sessionId: "s9",
				hostedBy: "vscode",
				pendingWindow: undefined,
			}),
		);
		expect(
			requestCapability.mock.calls.map((call) => call[0].payload?.action),
		).toContain("attach");
	});
});

describe("auto-approve on an approval card", () => {
	const tempDirs: string[] = [];
	afterEach(() => {
		for (const dir of tempDirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("offers delays, approves the call and remembers the tool, and stops on request", async () => {
		const dir = mkdtempSync(join(tmpdir(), "connector-auto-"));
		tempDirs.push(dir);
		const bindingsPath = join(dir, "threads.json");
		const { thread, posts, getState } = createThread(
			{ cwd: dir, workspaceRoot: dir },
			true,
		);
		const approval = {
			approvalId: "approval-0123456789abcdef-AUTO",
			sessionId: "session-1",
			toolCallId: "call-1",
			toolName: "run_commands",
		};
		const pendingApprovals = new Map([["thread-1", { ...approval }]]);
		const respondToolApproval = vi.fn(async () => undefined);
		const tag = connectorApprovalTag(approval.approvalId);
		await postConnectorApprovalPrompt(
			thread as never,
			"discord",
			pendingApprovals.get("thread-1") as never,
		);
		const press = (value: string) =>
			handleConnectorAutoApproveAction({
				thread: thread as never,
				value,
				authorized: true,
				client: { respondToolApproval } as never,
				clientId: "client-1",
				pendingApprovals: pendingApprovals as never,
				transport: "telegram",
				bindingsPath,
				baseStartRequest: baseStartRequest({
					cwd: dir,
					workspaceRoot: dir,
				}) as never,
				errorLabel: "Discord",
			});
		expect(JSON.stringify(posts[0])).toContain("Auto-approve…");
		await press(tag);
		expect(JSON.stringify(posts.at(-1))).toContain(`${tag}:d:300`);
		await press(`${tag}:back`);
		expect(JSON.stringify(posts.at(-1))).toContain("Auto-approve…");
		await press(`${tag}:d:30`);
		expect(respondToolApproval).toHaveBeenCalledWith(
			expect.objectContaining({
				approvalId: approval.approvalId,
				approved: true,
			}),
		);
		expect((getState() as Record<string, unknown>).autoApprove).toEqual({
			run_commands: 30,
		});
		expect(messageText(posts.at(-1))).toContain(
			"later calls are approved after 30 s",
		);
		expect(pendingApprovals.size).toBe(0);
		// A later press on the same card does nothing.
		await press(`${tag}:d:0`);
		expect(respondToolApproval).toHaveBeenCalledTimes(1);
	});

	it("reads delays as people write them", () => {
		expect(parseAutoDelay("0")).toBe(0);
		expect(parseAutoDelay("now")).toBe(0);
		expect(parseAutoDelay("30s")).toBe(30);
		expect(parseAutoDelay("5m")).toBe(300);
		expect(parseAutoDelay("1h")).toBe(3600);
		expect(parseAutoDelay("2h")).toBeUndefined();
		expect(parseAutoDelay("soon")).toBeUndefined();
		expect(describeAutoDelay(90)).toBe("90 s");
		expect(describeAutoDelay(900)).toBe("15 min");
	});
});

describe("an approval from another hub", () => {
	it("is answered on that hub, and stays pending when the answer does not get through", async () => {
		const posts: unknown[] = [];
		const edit = vi.fn(async () => ({}) as never);
		const thread = {
			id: "thread-p",
			post: async (message: unknown) => {
				posts.push(message);
				return { edit } as never;
			},
		};
		const local = { respondToolApproval: vi.fn(async () => undefined) };
		let fail = true;
		const peer = {
			respondToolApproval: vi.fn(async () => {
				if (fail) throw new Error("connection reset");
			}),
		};
		const approval = {
			approvalId: "approval-peer-0123456789abcdef",
			sessionId: "s-peer",
			toolCallId: "call-1",
			toolName: "run_commands",
			via: peer as never,
		};
		const pendingApprovals = new Map([["thread-p", approval]]);
		const press = () =>
			handleConnectorApprovalAction({
				thread: thread as never,
				actionId: CONNECTOR_APPROVE_ACTION,
				value: connectorApprovalTag(approval.approvalId),
				authorized: true,
				client: local as never,
				clientId: "client-1",
				pendingApprovals: pendingApprovals as never,
				transport: "discord",
			});
		await press();
		expect(local.respondToolApproval).not.toHaveBeenCalled();
		expect(pendingApprovals.has("thread-p")).toBe(true);
		expect(JSON.stringify(posts.at(-1))).toContain("did not get through");
		fail = false;
		await press();
		expect(peer.respondToolApproval).toHaveBeenCalledTimes(2);
		expect(pendingApprovals.has("thread-p")).toBe(false);
	});
});
