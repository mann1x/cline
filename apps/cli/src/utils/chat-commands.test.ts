import { describe, expect, it, vi } from "vitest";
import {
	createChatCommandHost,
	isCommandAddressedToBot,
	maybeHandleChatCommand,
	normalizeCommandName,
	pickProfile,
} from "./chat-commands";

describe("chat commands", () => {
	it("shows connector help for /help and /start", async () => {
		for (const { command, botUserName } of [
			{ command: "/help" },
			{ command: "/start" },
			{ command: "/help@clinebot", botUserName: "clinebot" },
			{ command: "/start@cline_bot", botUserName: "@cline_bot" },
		]) {
			const reply = vi.fn(async () => undefined);

			const handled = await maybeHandleChatCommand(command, {
				enabled: true,
				botUserName,
				getState: async () => ({
					enableTools: true,
					autoApproveTools: false,
					cwd: "/tmp",
					workspaceRoot: "/tmp",
				}),
				setState: async () => undefined,
				reply,
			});

			expect(handled).toBe(true);
			expect(reply).toHaveBeenCalledWith(
				expect.stringContaining("Commands:\n/sessions"),
			);
			expect(reply).toHaveBeenCalledWith(
				expect.stringContaining("This chat: tools=on, yolo=off"),
			);
			expect(reply).toHaveBeenCalledWith(
				expect.stringContaining(
					"/use <n|id> - Continue a listed conversation here",
				),
			);
			expect(reply).toHaveBeenCalledWith(
				expect.stringContaining(
					"/schedule create/list/trigger/delete - Scheduled runs",
				),
			);
		}
	});

	it("lists conversations, binds one, and reports the chat's status", async () => {
		const reply = vi.fn(async () => undefined);
		const useSession = vi.fn(async (ref: string) => `bound ${ref}`);
		const context = {
			enabled: true,
			getState: async () => ({
				enableTools: true,
				autoApproveTools: false,
				cwd: "/tmp",
				workspaceRoot: "/tmp",
			}),
			setState: async () => undefined,
			reply,
			listSessions: async () => "Conversations:\n1. idle",
			useSession,
			status: async () => "model: xollama / v6",
		};
		expect(await maybeHandleChatCommand("/sessions", context)).toBe(true);
		expect(reply).toHaveBeenLastCalledWith("Conversations:\n1. idle");
		expect(await maybeHandleChatCommand("/use 2", context)).toBe(true);
		expect(useSession).toHaveBeenCalledWith("2");
		expect(reply).toHaveBeenLastCalledWith("bound 2");
		expect(await maybeHandleChatCommand("/use", context)).toBe(true);
		expect(useSession).toHaveBeenCalledTimes(1);
		expect(reply).toHaveBeenLastCalledWith(
			expect.stringMatching(/\/use <n\|id>/),
		);
		expect(await maybeHandleChatCommand("/status", context)).toBe(true);
		expect(reply).toHaveBeenLastCalledWith("model: xollama / v6");
	});

	it("/new <folder> moves the chat to that folder and starts afresh", async () => {
		const reply = vi.fn(async () => undefined);
		const setState = vi.fn(async () => undefined);
		const reset = vi.fn(async () => undefined);
		const { mkdtemp } = await import("node:fs/promises");
		const { tmpdir } = await import("node:os");
		const { join } = await import("node:path");
		const folder = await mkdtemp(join(tmpdir(), "chat-new-"));
		const context = {
			enabled: true,
			getState: async () => ({
				enableTools: true,
				autoApproveTools: false,
				cwd: "/",
				workspaceRoot: "/",
			}),
			setState,
			reset,
			reply,
		};
		expect(await maybeHandleChatCommand(`/new ${folder}`, context)).toBe(true);
		expect(setState).toHaveBeenCalledWith(
			expect.objectContaining({ cwd: folder }),
		);
		expect(reset).toHaveBeenCalledTimes(1);
		expect(reply).toHaveBeenLastCalledWith(
			`Started a fresh conversation in ${folder}. Your next message begins it.`,
		);
		await maybeHandleChatCommand(`/new ${folder}/missing`, context);
		expect(reply).toHaveBeenLastCalledWith(`Not a folder: ${folder}/missing`);
		expect(reset).toHaveBeenCalledTimes(1);
		await maybeHandleChatCommand("/new", context);
		expect(reset).toHaveBeenCalledTimes(2);
		expect(setState).toHaveBeenCalledTimes(1);
	});

	it("does not handle bot-suffixed commands addressed to another bot", async () => {
		const reply = vi.fn(async () => undefined);

		const handled = await maybeHandleChatCommand("/help@otherbot", {
			enabled: true,
			botUserName: "clinebot",
			getState: async () => ({
				enableTools: true,
				autoApproveTools: false,
				cwd: "/tmp",
				workspaceRoot: "/tmp",
			}),
			setState: async () => undefined,
			reply,
		});

		expect(handled).toBe(false);
		expect(reply).not.toHaveBeenCalled();
	});

	it("requires a bot suffix when requested", async () => {
		const reply = vi.fn(async () => undefined);
		const context = {
			enabled: true,
			botUserName: "clinebot",
			requireBotMention: true,
			getState: async () => ({
				enableTools: true,
				autoApproveTools: false,
				cwd: "/tmp",
				workspaceRoot: "/tmp",
			}),
			setState: async () => undefined,
			reply,
		};

		expect(await maybeHandleChatCommand("/help", context)).toBe(false);
		expect(reply).not.toHaveBeenCalled();

		expect(await maybeHandleChatCommand("/help@clinebot", context)).toBe(true);
		expect(reply).toHaveBeenCalledWith(
			expect.stringContaining("Commands:\n/sessions"),
		);
	});

	it("detects commands addressed to the configured bot", () => {
		expect(isCommandAddressedToBot("/new@clinebot", "clinebot")).toBe(true);
		expect(isCommandAddressedToBot("/new@cline_bot", "@cline_bot")).toBe(true);
		expect(isCommandAddressedToBot("/new@cline.bot", "cline.bot")).toBe(true);
		expect(isCommandAddressedToBot("/new@cline-bot", "cline-bot")).toBe(true);
		expect(isCommandAddressedToBot("/new", "clinebot")).toBe(false);
		expect(isCommandAddressedToBot("/new@otherbot", "clinebot")).toBe(false);
		expect(isCommandAddressedToBot("/new@clinebot", undefined)).toBe(false);
	});

	it("normalizes commands addressed to dotted and hyphenated bot names", () => {
		expect(normalizeCommandName("/new@cline.bot", "cline.bot")).toBe("/new");
		expect(normalizeCommandName("/new@cline-bot", "cline-bot")).toBe("/new");
	});

	it("leaves bot-suffixed commands unmatched without a known bot username", async () => {
		const reply = vi.fn(async () => undefined);

		const handled = await maybeHandleChatCommand("/help@clinebot", {
			enabled: true,
			getState: async () => ({
				enableTools: true,
				autoApproveTools: false,
				cwd: "/tmp",
				workspaceRoot: "/tmp",
			}),
			setState: async () => undefined,
			reply,
		});

		expect(handled).toBe(false);
		expect(reply).not.toHaveBeenCalled();
	});

	it("explains when tool controls are locked by startup", async () => {
		const reply = vi.fn(async () => undefined);

		const handled = await maybeHandleChatCommand("/help", {
			enabled: true,
			getState: async () => ({
				enableTools: false,
				autoApproveTools: false,
				cwd: "/tmp",
				workspaceRoot: "/tmp",
				toolsLocked: true,
			}),
			setState: async () => undefined,
			reply,
		});

		expect(handled).toBe(true);
		expect(reply).toHaveBeenCalledWith(
			expect.stringContaining(
				"Tool controls are locked because this connector was started with --no-tools.",
			),
		);
	});

	it("treats /new as a reset alias", async () => {
		const reset = vi.fn(async () => undefined);
		const reply = vi.fn(async () => undefined);

		const handled = await maybeHandleChatCommand("/new", {
			enabled: true,
			getState: async () => ({
				enableTools: false,
				autoApproveTools: false,
				cwd: "/tmp",
				workspaceRoot: "/tmp",
			}),
			setState: async () => undefined,
			reply,
			reset,
		});

		expect(handled).toBe(true);
		expect(reset).toHaveBeenCalledTimes(1);
		expect(reply).toHaveBeenCalledWith("Started a fresh session.");
	});

	it("supports registering reusable commands on a host", async () => {
		const reply = vi.fn(async () => undefined);
		const host = createChatCommandHost().register("command", {
			names: ["/echo"],
			run: async ({ args }, context) => {
				await context.reply(args.join(" "));
			},
		});

		const handled = await host.handle("/echo hello world", {
			enabled: true,
			getState: async () => ({
				enableTools: false,
				autoApproveTools: false,
				cwd: "/tmp",
				workspaceRoot: "/tmp",
			}),
			setState: async () => undefined,
			reply,
		});

		expect(handled).toBe(true);
		expect(reply).toHaveBeenCalledWith("hello world");
	});

	it("shows usage for /team with no arguments", async () => {
		const reply = vi.fn(async () => undefined);

		const handled = await maybeHandleChatCommand("/team", {
			enabled: true,
			getState: async () => ({
				enableTools: false,
				autoApproveTools: false,
				cwd: "/tmp",
				workspaceRoot: "/tmp",
			}),
			setState: async () => undefined,
			reply,
		});

		expect(handled).toBe(true);
		expect(reply).toHaveBeenCalledWith(
			"Usage: /team <task description>\nStarts a team of agents for the given task.",
		);
	});

	it("replies with unsupported message for /team with arguments in default host", async () => {
		const reply = vi.fn(async () => undefined);

		const handled = await maybeHandleChatCommand("/team build a web app", {
			enabled: true,
			getState: async () => ({
				enableTools: false,
				autoApproveTools: false,
				cwd: "/tmp",
				workspaceRoot: "/tmp",
			}),
			setState: async () => undefined,
			reply,
		});

		expect(handled).toBe(true);
		expect(reply).toHaveBeenCalledWith(
			"The /team command must be entered directly as a prompt, not via a chat command.",
		);
	});

	it("runs /fork and replies with forked session ids", async () => {
		const reply = vi.fn(async () => undefined);
		const fork = vi.fn(async () => ({
			forkedFromSessionId: "sess_original",
			newSessionId: "sess_fork",
		}));

		const handled = await maybeHandleChatCommand("/fork", {
			enabled: true,
			getState: async () => ({
				enableTools: false,
				autoApproveTools: false,
				cwd: "/tmp",
				workspaceRoot: "/tmp",
			}),
			setState: async () => undefined,
			reply,
			fork,
		});

		expect(handled).toBe(true);
		expect(fork).toHaveBeenCalledTimes(1);
		expect(reply).toHaveBeenCalledWith(
			"Forked session sess_original into new session sess_fork. This is now the active session. Use /history to switch sessions.",
		);
	});

	it("replies with failure message when fork returns undefined", async () => {
		const reply = vi.fn(async () => undefined);
		const fork = vi.fn(async () => undefined);

		const handled = await maybeHandleChatCommand("/fork", {
			enabled: true,
			getState: async () => ({
				enableTools: false,
				autoApproveTools: false,
				cwd: "/tmp",
				workspaceRoot: "/tmp",
			}),
			setState: async () => undefined,
			reply,
			fork,
		});

		expect(handled).toBe(true);
		expect(fork).toHaveBeenCalledTimes(1);
		expect(reply).toHaveBeenCalledWith(
			"Fork failed: could not read messages from the current session.",
		);
	});

	it("surfaces thrown error message when fork throws", async () => {
		const reply = vi.fn(async () => undefined);
		const fork = vi.fn(async () => {
			throw new Error("Cannot fork an empty session.");
		});

		const handled = await maybeHandleChatCommand("/fork", {
			enabled: true,
			getState: async () => ({
				enableTools: false,
				autoApproveTools: false,
				cwd: "/tmp",
				workspaceRoot: "/tmp",
			}),
			setState: async () => undefined,
			reply,
			fork,
		});

		expect(handled).toBe(true);
		expect(fork).toHaveBeenCalledTimes(1);
		expect(reply).toHaveBeenCalledWith("Cannot fork an empty session.");
	});

	it("ignores /fork when fork callback is not provided", async () => {
		const reply = vi.fn(async () => undefined);

		const handled = await maybeHandleChatCommand("/fork", {
			enabled: true,
			getState: async () => ({
				enableTools: false,
				autoApproveTools: false,
				cwd: "/tmp",
				workspaceRoot: "/tmp",
			}),
			setState: async () => undefined,
			reply,
			// No fork callback, so the command should not be available.
		});

		// isAvailable returns false when fork is not defined, so the command
		// is not matched and the handler returns false.
		expect(handled).toBe(false);
		expect(reply).not.toHaveBeenCalled();
	});

	it("runs /abort without disconnecting", async () => {
		const abort = vi.fn(async () => undefined);
		const reply = vi.fn(async () => undefined);

		const handled = await maybeHandleChatCommand("/abort", {
			enabled: true,
			getState: async () => ({
				enableTools: false,
				autoApproveTools: false,
				cwd: "/tmp",
				workspaceRoot: "/tmp",
			}),
			setState: async () => undefined,
			reply,
			abort,
		});

		expect(handled).toBe(true);
		expect(abort).toHaveBeenCalledTimes(1);
		expect(reply).not.toHaveBeenCalled();
	});

	it("passes /resume its message (or nothing) to the chat", async () => {
		const resume = vi.fn(async (_args: string) => undefined);
		const context = {
			enabled: true,
			getState: async () => ({
				enableTools: false,
				autoApproveTools: false,
				cwd: "/tmp",
				workspaceRoot: "/tmp",
			}),
			setState: async () => undefined,
			reply: vi.fn(async () => undefined),
			resume,
		};
		expect(await maybeHandleChatCommand("/resume", context)).toBe(true);
		expect(
			await maybeHandleChatCommand("/resume fix the test too", context),
		).toBe(true);
		expect(resume.mock.calls).toEqual([[""], ["fix the test too"]]);
	});
});

describe("/profile", () => {
	const PROFILES = [
		"lappy xollama / mannix/omnimerge-v6:IQ2_XS",
		"pandorum - glm-5.3-flash:cloud",
		"pandorumx - Omnimege v6 iq2_xxs",
	];
	const make = (profile?: string) => {
		let state = {
			enableTools: true,
			autoApproveTools: false,
			cwd: "/w",
			workspaceRoot: "/w",
			...(profile ? { profile } : {}),
		};
		const replies: string[] = [];
		const reset = vi.fn(async () => undefined);
		const context = {
			enabled: true,
			getState: async () => state,
			setState: async (next: typeof state) => {
				state = next;
			},
			reply: async (text: string) => {
				replies.push(text);
			},
			reset,
			listProfiles: () => PROFILES,
		};
		return { context, replies, reset, state: () => state };
	};

	it("picks by number, exact name, or the words of one name", () => {
		expect(pickProfile(PROFILES, "2")).toBe(PROFILES[1]);
		expect(pickProfile(PROFILES, "PANDORUM - GLM-5.3-FLASH:CLOUD")).toBe(
			PROFILES[1],
		);
		expect(pickProfile(PROFILES, "lappy omnimerge")).toBe(PROFILES[0]);
		expect(pickProfile(PROFILES, "default")).toBe("default");
		expect(pickProfile(PROFILES, "9")).toEqual({
			message: "There is no profile 9: /profile lists 1 to 3.",
		});
		expect(pickProfile(PROFILES, "pandorum")).toMatchObject({
			message: expect.stringContaining("matches 2 profiles"),
		});
	});

	it("lists the profiles with this chat's marked", async () => {
		const chat = make(PROFILES[1]);
		await maybeHandleChatCommand("/profile", chat.context);
		expect(chat.replies[0]).toContain(
			`This chat runs on "${PROFILES[1]}". Profiles:`,
		);
		expect(chat.replies[0]).toContain(`2. ${PROFILES[1]}  (this chat)`);
	});

	it("switches the chat's profile and starts a fresh session", async () => {
		const chat = make();
		await maybeHandleChatCommand("/profile lappy", chat.context);
		expect(chat.state().profile).toBe(PROFILES[0]);
		expect(chat.reset).toHaveBeenCalledTimes(1);
		await maybeHandleChatCommand("/profile default", chat.context);
		expect(chat.state().profile).toBeUndefined();
	});

	it("is not offered by a connector that cannot run another profile", async () => {
		const chat = make();
		const { listProfiles: _omit, ...without } = chat.context;
		expect(await maybeHandleChatCommand("/profile", without)).toBe(false);
	});
});
