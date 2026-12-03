import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConnectDiscordOptions } from "@cline/shared";
import { withConnectorStore } from "@cline/shared/db";
import {
	connectorSecretKey,
	writeConnectorSecret,
} from "@cline/shared/storage";
import type { Thread } from "chat";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readBindings, writeBindings } from "../thread-bindings";
import { __test__, discordConnector, settleDiscordCard } from "./discord";

const parseDiscordArgsExactly = (rawArgs: string[]): ConnectDiscordOptions =>
	(
		discordConnector as unknown as {
			parseArgs(rawArgs: string[]): ConnectDiscordOptions;
		}
	).parseArgs(rawArgs);
/** With an allowlist when the test gives none: Discord refuses to serve everyone. */
const parseDiscordArgs = (rawArgs: string[]): ConnectDiscordOptions =>
	parseDiscordArgsExactly(
		rawArgs.includes("--allowed-user-id") ||
			rawArgs.includes("--hook-command") ||
			rawArgs.includes("--owner-user-id")
			? rawArgs
			: [...rawArgs, "--allowed-user-id", "1"],
	);

const originalClineDataDir = process.env.CLINE_DATA_DIR;
const tempDataDirs: string[] = [];

function useTempClineDataDir(): string {
	const dataDir = mkdtempSync(join(tmpdir(), "cline-discord-test-"));
	tempDataDirs.push(dataDir);
	process.env.CLINE_DATA_DIR = dataDir;
	return dataDir;
}

afterEach(() => {
	if (originalClineDataDir === undefined) {
		delete process.env.CLINE_DATA_DIR;
	} else {
		process.env.CLINE_DATA_DIR = originalClineDataDir;
	}
	for (const dir of tempDataDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

type TestDiscordState = {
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

function createThread(
	initialState: TestDiscordState,
): Thread<TestDiscordState> {
	let state = { ...initialState };
	return {
		id: "discord:guild:channel:thread",
		channelId: "discord:guild:channel",
		isDM: false,
		get state() {
			return Promise.resolve(state);
		},
		async setState(nextState: TestDiscordState) {
			state = { ...nextState };
		},
		toJSON() {
			return {
				id: "discord:guild:channel:thread",
				channelId: "discord:guild:channel",
				isDM: false,
				state,
			};
		},
	} as unknown as Thread<TestDiscordState>;
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("discord's token without --bot-token", () => {
	const saveBot = (applicationId: string, token: string) => {
		withConnectorStore((store) =>
			store.recordConnected("discord", applicationId, [
				"--application-id",
				applicationId,
				"--allowed-user-id",
				"1",
			]),
		);
		writeConnectorSecret(
			"discord",
			connectorSecretKey.instance(applicationId),
			token,
		);
	};

	beforeEach(() => {
		delete process.env.DISCORD_BOT_TOKEN;
		delete process.env.DISCORD_APPLICATION_ID;
	});

	it("takes the only saved bot and its token", () => {
		useTempClineDataDir();
		saveBot("900", "tok-solo");
		const options = parseDiscordArgs([]);
		expect(options.applicationId).toBe("900");
		expect(options.botToken).toBe("tok-solo");
	});

	it("reads a named application's token, or the one the settings stored", () => {
		useTempClineDataDir();
		saveBot("901", "tok-a");
		saveBot("902", "tok-b");
		expect(() => parseDiscordArgs([])).toThrow(
			/2 bots are saved \(901, 902\); name one with --application-id/,
		);
		expect(parseDiscordArgs(["--application-id", "902"]).botToken).toBe(
			"tok-b",
		);
		writeConnectorSecret(
			"discord",
			connectorSecretKey.field("--bot-token"),
			"tok-settings",
		);
		expect(parseDiscordArgs(["--application-id", "903"]).botToken).toBe(
			"tok-settings",
		);
	});

	it("keeps the token off the saved arguments", () => {
		const split = (
			discordConnector as unknown as {
				splitSecretArgs(args: string[]): { args: string[]; secret?: string };
			}
		).splitSecretArgs(["--application-id", "9", "--token", "s3cret"]);
		expect(split).toEqual({
			args: ["--application-id", "9"],
			secret: "s3cret",
		});
	});
});

describe("verifyDiscordBot", () => {
	const answer = (status: number, body: unknown) => async () =>
		new Response(JSON.stringify(body), { status });

	it("returns the bot's name for its own application", async () => {
		await expect(
			__test__.verifyDiscordBot(
				"t",
				"42",
				answer(200, { id: "42", name: "App", bot: { username: "cerebot" } }),
			),
		).resolves.toEqual({ botName: "cerebot" });
	});

	it("refuses a rejected token and another application's token", async () => {
		await expect(
			__test__.verifyDiscordBot("t", "42", answer(401, {})),
		).rejects.toThrow(/rejected the bot token/);
		await expect(
			__test__.verifyDiscordBot(
				"t",
				"42",
				answer(200, { id: "7", name: "Other" }),
			),
		).rejects.toThrow(/belongs to application 7 \(Other\), not 42/);
	});

	it("starts anyway when Discord cannot be reached", async () => {
		await expect(
			__test__.verifyDiscordBot("t", "42", async () => {
				throw new Error("offline");
			}),
		).resolves.toEqual({ unreachable: "offline" });
	});
});

describe("discordConnector", () => {
	it("accepts the documented app id and token aliases", () => {
		const options = parseDiscordArgs([
			"--app-id",
			"app-123",
			"--token",
			"bot-token",
		]);

		expect(options.applicationId).toBe("app-123");
		expect(options.botToken).toBe("bot-token");
	});

	it("keeps accepting the explicit application id and bot token options", () => {
		const options = parseDiscordArgs([
			"--application-id",
			"app-456",
			"--bot-token",
			"other-token",
			"--owner-user-id",
			"123",
		]);

		expect(options.applicationId).toBe("app-456");
		expect(options.botToken).toBe("other-token");
		expect(options.ownerUserId).toBe("123");
		// The owner alone is an allowlist of one.
		expect(options.allowedParticipantKeys).toEqual(["discord:user:123"]);
	});

	it("still parses saved arguments from the removed webhook mode, and ignores them", () => {
		const options = parseDiscordArgs([
			"--application-id",
			"app-1",
			"--bot-token",
			"tok",
			"--base-url",
			"http://example.com",
			"--public-key",
			"abc",
			"--host",
			"0.0.0.0",
			"--port",
			"8787",
			"--ignore-bot-authors",
		]);
		expect(options.applicationId).toBe("app-1");
		expect(Object.keys(options)).not.toEqual(
			expect.arrayContaining(["baseUrl", "publicKey", "port", "host"]),
		);
	});

	it("refuses to serve everyone", () => {
		useTempClineDataDir();
		expect(() =>
			parseDiscordArgsExactly([
				"--application-id",
				"app-1",
				"--bot-token",
				"t",
			]),
		).toThrow(/needs --allowed-user-id/);
		expect(() =>
			parseDiscordArgsExactly([
				"--application-id",
				"app-1",
				"--bot-token",
				"t",
				"--allowed-user-id",
				"1",
				"--hook-command",
				"true",
			]),
		).toThrow(/either --allowed-user-id or --hook-command/);
	});

	it("serves the --allowed-user-id accounts and the owner", () => {
		const options = parseDiscordArgs([
			"--application-id",
			"app-1",
			"--bot-token",
			"t",
			"--allowed-user-id",
			"111, 222",
			"--owner-user-id",
			"333",
		]);
		expect(options.allowedParticipantKeys).toEqual([
			"discord:user:111",
			"discord:user:222",
			"discord:user:333",
		]);
		expect(() =>
			parseDiscordArgs([
				"--application-id",
				"app-1",
				"--bot-token",
				"t",
				"--allowed-user-id",
				"@me",
			]),
		).toThrow(/not a Discord user ID/);
	});

	it("takes --profile and --approvals", () => {
		const options = parseDiscordArgs([
			"--application-id",
			"app-1",
			"--bot-token",
			"t",
			"--profile",
			"glm",
			"--approvals",
			"read-only",
		]);
		expect(options.profile).toBe("glm");
		expect(options.approvals).toBe("read-only");
	});

	it("builds empty-runtime fallback replies from the current Discord turn", async () => {
		const priorMessages = [
			{
				role: "user",
				content: [{ type: "text", text: "previous question" }],
			},
			{
				role: "assistant",
				content: [{ type: "text", text: "Previous reply." }],
			},
		];
		const currentMessages = [
			...priorMessages,
			{
				role: "user",
				content: [{ type: "text", text: "read README.md" }],
			},
			{
				role: "assistant",
				content: [{ type: "text", text: "Summary from saved session." }],
			},
		];
		const client = {
			readMessages: vi
				.fn()
				.mockResolvedValueOnce(priorMessages)
				.mockResolvedValueOnce(currentMessages),
		};

		const resolveFallbackText =
			await __test__.createDiscordEmptyRuntimeReplyResolver({
				client: client as never,
				sessionId: "session-1",
			});

		await expect(resolveFallbackText?.()).resolves.toBe(
			"Summary from saved session.",
		);
		expect(client.readMessages).toHaveBeenCalledTimes(2);
	});

	it("does not reuse prior Discord replies as empty-runtime fallback text", async () => {
		const priorMessages = [
			{
				role: "user",
				content: [{ type: "text", text: "previous question" }],
			},
			{
				role: "assistant",
				content: [{ type: "text", text: "Previous reply." }],
			},
		];
		const currentMessages = [
			...priorMessages,
			{
				role: "user",
				content: [{ type: "text", text: "run ls /tmp" }],
			},
			{
				role: "tool",
				content: [{ type: "text", text: "tool output" }],
			},
		];
		const client = {
			readMessages: vi
				.fn()
				.mockResolvedValueOnce(priorMessages)
				.mockResolvedValueOnce(currentMessages),
		};

		const resolveFallbackText =
			await __test__.createDiscordEmptyRuntimeReplyResolver({
				client: client as never,
				sessionId: "session-1",
			});

		await expect(resolveFallbackText?.()).resolves.toBeUndefined();
		expect(client.readMessages).toHaveBeenCalledTimes(2);
	});

	it("resolves Discord participants from normalized gateway message authors", () => {
		expect(
			__test__.resolveDiscordParticipant(
				{
					content: "<@1509620637721821224> Heyo",
					author: {
						id: "bot-message-author-should-not-win",
						username: "beebot",
					},
				},
				{
					userId: "850213762576810065",
					userName: "alice",
					fullName: "Alice Example",
				},
			),
		).toEqual({
			key: "discord:user:850213762576810065",
			label: "Alice Example",
		});
	});

	it("resolves Discord interaction users even when raw.data is command data", () => {
		expect(
			__test__.resolveDiscordParticipant({
				id: "interaction-1",
				data: { name: "ask" },
				member: {
					user: {
						id: "488220547356950529",
						username: "bob",
						global_name: "Bob Example",
					},
				},
			}),
		).toEqual({
			key: "discord:user:488220547356950529",
			label: "Bob Example",
		});
	});

	it("updates Discord participant metadata without changing the thread session", async () => {
		const dir = await mkdtemp(join(tmpdir(), "discord-participants-"));
		const bindingsPath = join(dir, "threads.json");
		const thread = createThread({
			sessionId: "session-alice",
			participantKey: "discord:user:alice",
			participantLabel: "Alice",
		});
		writeBindings<TestDiscordState>(bindingsPath, {
			"discord:user:alice": {
				channelId: thread.channelId,
				isDM: thread.isDM,
				participantKey: "discord:user:alice",
				participantLabel: "Alice",
				serializedThread: JSON.stringify(thread.toJSON()),
				sessionId: "session-alice",
				state: {
					sessionId: "session-alice",
					participantKey: "discord:user:alice",
					participantLabel: "Alice",
				},
				updatedAt: "2026-05-26T00:00:00.000Z",
			},
		});

		await __test__.persistDiscordThreadContext({
			thread,
			bindingsPath,
			baseStartRequest: {
				enableTools: false,
				autoApproveTools: false,
				cwd: "/tmp/work",
				workspaceRoot: "/tmp/work",
				systemPrompt: "system",
				provider: "cline",
				model: "test-model",
				mode: "act",
			},
			message: {
				raw: {
					author: {
						id: "bob",
						username: "bob",
						global_name: "Bob",
					},
				},
			},
			errorLabel: "Discord",
		});

		const binding =
			readBindings<TestDiscordState>(bindingsPath)[
				"discord:guild:channel:thread"
			];
		expect(binding?.state?.participantKey).toBe("discord:user:bob");
		expect(binding?.state?.participantLabel).toBe("Bob");
		expect(binding?.state?.sessionId).toBe("session-alice");
		expect(
			readBindings<TestDiscordState>(bindingsPath)["discord:user:alice"]?.state
				?.sessionId,
		).toBe("session-alice");
	});

	it("adds Discord author context to runtime turns", () => {
		expect(
			__test__.formatDiscordRuntimeText(
				"Heyo",
				{
					key: "discord:user:850213762576810065",
					label: "Alice Example",
				},
				{
					ownerUserId: "850213762576810065",
					isDirectMention: false,
					isSubscribedThreadMessage: true,
				},
			),
		).toContain("authorId: 850213762576810065");
		expect(
			__test__.formatDiscordRuntimeText(
				"Heyo",
				{
					key: "discord:user:850213762576810065",
					label: "Alice Example",
				},
				{ ownerUserId: "850213762576810065" },
			),
		).toContain("isOwner: true");
		expect(
			__test__.formatDiscordRuntimeText(
				"Heyo",
				{
					key: "discord:user:850213762576810065",
					label: "Alice Example",
				},
				{
					isDirectMention: false,
					isSubscribedThreadMessage: true,
				},
			),
		).toContain("isDirectMention: false");
		expect(
			__test__.formatDiscordRuntimeText(
				"Heyo",
				{
					key: "discord:user:850213762576810065",
					label: "Alice Example",
				},
				{
					isDirectMention: false,
					isSubscribedThreadMessage: true,
				},
			),
		).toContain("isSubscribedThreadMessage: true");
	});

	it("instructs Discord agents to use /idle for unrelated subscribed thread messages", () => {
		expect(__test__.DISCORD_SYSTEM_RULES).toContain("reply exactly /idle");
		expect(__test__.DISCORD_SYSTEM_RULES).toContain("isDirectMention is false");
		expect(__test__.DISCORD_SYSTEM_RULES).toContain("send /mute@BotName");
		expect(__test__.DISCORD_SYSTEM_RULES).toContain("send /unmute@BotName");
		expect(__test__.DISCORD_SYSTEM_RULES).toContain(
			"/mute@BotName @user-or-bot",
		);
		expect(__test__.DISCORD_SYSTEM_RULES).toContain(
			"/unmute@BotName @user-or-bot",
		);
	});

	it("resolves Discord mute targets from user mentions and ids", () => {
		expect(__test__.resolveDiscordMuteTarget("<@123456789012345678>")).toEqual({
			participantKey: "discord:user:123456789012345678",
			participantLabel: "<@123456789012345678>",
		});
		expect(__test__.resolveDiscordMuteTarget("<@!123456789012345678>")).toEqual(
			{
				participantKey: "discord:user:123456789012345678",
				participantLabel: "<@123456789012345678>",
			},
		);
		expect(__test__.resolveDiscordMuteTarget("@123456789012345678")).toEqual({
			participantKey: "discord:user:123456789012345678",
			participantLabel: "<@123456789012345678>",
		});
		expect(__test__.resolveDiscordMuteTarget("@not-a-user-id")).toBeUndefined();
	});

	it("resolves outbound Discord mention names to user mention ids", async () => {
		const fetchMock = vi.fn(async (url: string | URL) => {
			expect(String(url)).toContain(
				"/guilds/guild-123/members/search?query=cline-test-bot&limit=10",
			);
			return new Response(
				JSON.stringify([
					{
						nick: "cline-test-bot",
						user: {
							id: "1509620637721821224",
							username: "clinetestbot",
							bot: true,
						},
					},
				]),
				{ status: 200 },
			);
		});
		vi.stubGlobal("fetch", fetchMock);

		await expect(
			__test__.resolveDiscordOutboundMentions({
				botToken: "token",
				threadId: "discord:guild-123:channel-123:thread-123",
				text: "@cline-test-bot how is your day?",
			}),
		).resolves.toBe("<@1509620637721821224> how is your day?");
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("repairs adapter-split hyphenated Discord mention names before resolving", async () => {
		const fetchMock = vi.fn(async (url: string | URL) => {
			expect(String(url)).toContain("query=cline-test-bot");
			return new Response(
				JSON.stringify([
					{
						nick: "cline-test-bot",
						user: {
							id: "1509620637721821224",
							username: "clinetestbot",
							bot: true,
						},
					},
				]),
				{ status: 200 },
			);
		});
		vi.stubGlobal("fetch", fetchMock);

		await expect(
			__test__.resolveDiscordOutboundMentions({
				botToken: "token",
				threadId: "discord:guild-123:channel-123:thread-123",
				text: "<@cline>-test-bot how is your day?",
			}),
		).resolves.toBe("<@1509620637721821224> how is your day?");
	});

	it("does not resolve outbound mentions from non-exact Discord member search results", async () => {
		const fetchMock = vi.fn(async () => {
			return new Response(
				JSON.stringify([
					{
						nick: "team-alice-bot",
						user: {
							id: "wrong-user",
							username: "team-alice-bot",
							bot: true,
						},
					},
				]),
				{ status: 200 },
			);
		});
		vi.stubGlobal("fetch", fetchMock);

		await expect(
			__test__.resolveDiscordOutboundMentions({
				botToken: "token",
				threadId: "discord:guild-123:channel-123:thread-123",
				text: "@alice can you check this?",
			}),
		).resolves.toBe("@alice can you check this?");
	});

	it("collects the bot's roles across its servers, skipping a failed one", async () => {
		const fetchMock = vi.fn(async (url: string | URL) => {
			const path = String(url);
			if (path.endsWith("/users/@me/guilds")) {
				return new Response(
					JSON.stringify([{ id: "g1" }, { id: "g2" }, { id: "g3" }]),
				);
			}
			if (path.includes("/guilds/g1/")) {
				return new Response(JSON.stringify({ roles: ["r1", "r2"] }));
			}
			if (path.includes("/guilds/g2/")) {
				return new Response(JSON.stringify({ roles: ["r2", "r3"] }));
			}
			return new Response("nope", { status: 500 });
		});
		vi.stubGlobal("fetch", fetchMock);
		await expect(
			__test__.readDiscordBotRoleIds({
				botToken: "t",
				applicationId: "app-roles",
			}),
		).resolves.toEqual(["r1", "r2", "r3"]);
	});

	it("restores persisted thread subscriptions once on startup", async () => {
		const dir = await mkdtemp(join(tmpdir(), "discord-bindings-"));
		const bindingsPath = join(dir, "threads.json");
		const subscribe = vi.fn(async () => undefined);
		const threads = new Map([
			[
				"thread-1",
				{
					id: "thread-1",
					subscribe,
				},
			],
		]);
		const bot = {
			reviver: () => (_key: string, value: unknown) => {
				if (
					value &&
					typeof value === "object" &&
					(value as { _type?: string })._type === "chat:Thread"
				) {
					return threads.get((value as { id: string }).id) ?? value;
				}
				return value;
			},
		};
		const logger = {
			core: { log: vi.fn() },
		} as unknown as Parameters<
			typeof __test__.restoreDiscordThreadSubscriptions
		>[0]["logger"];

		writeFileSync(
			bindingsPath,
			JSON.stringify({
				"discord:user:1": {
					channelId: "discord:g:c",
					isDM: false,
					participantKey: "discord:user:1",
					serializedThread: JSON.stringify({
						_type: "chat:Thread",
						id: "thread-1",
					}),
					updatedAt: "2026-05-26T00:00:00.000Z",
				},
				duplicate: {
					channelId: "discord:g:c",
					isDM: false,
					serializedThread: JSON.stringify({
						_type: "chat:Thread",
						id: "thread-1",
					}),
					updatedAt: "2026-05-26T00:00:00.000Z",
				},
			}),
		);

		const restored = await __test__.restoreDiscordThreadSubscriptions({
			bot,
			bindingsPath,
			logger,
		});

		expect(restored).toBe(1);
		expect(subscribe).toHaveBeenCalledTimes(1);
		expect(logger.core.log).not.toHaveBeenCalled();
	});
});

describe("Discord slash commands", () => {
	it("offers every connector command, with one text option where it takes arguments", async () => {
		const { discordSlashCommands } = await import("./discord");
		const commands = discordSlashCommands([
			{
				command: "sessions",
				description: "List the conversations on this machine",
			},
			{
				command: "use",
				usage: "<n|id>",
				description: "Continue a listed conversation here",
			},
			{ command: "Bad Name", description: "dropped" },
		]);
		expect(commands).toEqual([
			{
				name: "sessions",
				type: 1,
				description: "List the conversations on this machine",
			},
			{
				name: "use",
				type: 1,
				description: "Continue a listed conversation here",
				options: [
					{ type: 3, name: "args", description: "<n|id>", required: false },
				],
			},
		]);
	});

	it("overwrites the application's global commands with the menu", async () => {
		const { registerDiscordSlashCommands } = await import("./discord");
		const { CONNECTOR_MENU_COMMANDS } = await import(
			"../../utils/chat-commands"
		);
		const calls: Array<{ url: string; init?: RequestInit }> = [];
		const count = await registerDiscordSlashCommands(
			"tok",
			"123",
			async (url, init) => {
				calls.push({ url, init });
				return new Response("[]", { status: 200 });
			},
		);
		expect(count).toBe(CONNECTOR_MENU_COMMANDS.length);
		expect(calls[0]?.url).toBe(
			"https://discord.com/api/v10/applications/123/commands",
		);
		expect(calls[0]?.init?.method).toBe("PUT");
		const sent = JSON.parse(String(calls[0]?.init?.body)) as Array<{
			name: string;
		}>;
		expect(sent.map((entry) => entry.name)).toContain("new");
		await expect(
			registerDiscordSlashCommands(
				"tok",
				"123",
				async () => new Response("bad", { status: 400 }),
			),
		).rejects.toThrow("HTTP 400");
	});
});

describe("settleDiscordCard", () => {
	it("patches the message in its thread with the text, no embed and no buttons", async () => {
		const calls: Array<[string, RequestInit | undefined]> = [];
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async (url, init) => {
				calls.push([String(url), init]);
				return new Response("{}", { status: 200 });
			});
		try {
			await settleDiscordCard(
				"tok",
				{ id: "99", threadId: "discord:1:2:3" },
				'✅ Approved "run_commands"',
			);
			await settleDiscordCard(
				"tok",
				{ id: "98", threadId: "discord:1:2" },
				"x".repeat(2100),
			);
		} finally {
			fetchSpy.mockRestore();
		}
		expect(calls[0]?.[0]).toBe(
			"https://discord.com/api/v10/channels/3/messages/99",
		);
		expect(calls[0]?.[1]?.method).toBe("PATCH");
		expect(JSON.parse(String(calls[0]?.[1]?.body))).toEqual({
			content: '✅ Approved "run_commands"',
			embeds: [],
			components: [],
		});
		expect(calls[1]?.[0]).toBe(
			"https://discord.com/api/v10/channels/2/messages/98",
		);
		expect(JSON.parse(String(calls[1]?.[1]?.body)).content.length).toBe(2000);
	});
});

describe("a slash command's turn", () => {
	it("runs outside the adapter's interaction context, so later posts do not use its 15-minute token", async () => {
		const { AsyncLocalStorage } = await import("node:async_hooks");
		const { outsideSlashContext } = await import("./discord");
		const adapter = {
			requestContext: new AsyncLocalStorage<{ token: string }>(),
		};
		const seen = await adapter.requestContext.run({ token: "t" }, () =>
			outsideSlashContext(adapter, async () => {
				await new Promise((resolve) => setTimeout(resolve, 1));
				return adapter.requestContext.getStore();
			}),
		);
		expect(seen).toBeUndefined();
		// An adapter without one runs the work as it is.
		expect(outsideSlashContext({}, () => 7)).toBe(7);
	});
});
