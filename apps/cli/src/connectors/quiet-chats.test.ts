import { afterEach, describe, expect, it } from "vitest";
import {
	isChatQuiet,
	quietDiscordAdapter,
	quietKey,
	quietTelegramAdapter,
	setChatQuiet,
	withNotification,
} from "./quiet-chats";

describe("quiet chats", () => {
	afterEach(() => {
		setChatQuiet("telegram:42", false);
		setChatQuiet("discord:g:1:2", false);
	});

	it("knows the platform chat of a thread", () => {
		expect(quietKey("telegram:42")).toBe("telegram:42");
		expect(quietKey("telegram:42:7")).toBe("telegram:42");
		expect(quietKey("discord:g:1:2")).toBe("discord:2");
		expect(quietKey("discord:g:1")).toBe("discord:1");
		expect(quietKey("slack:x")).toBeUndefined();
	});

	it("sends Telegram messages to a quiet chat without a notification, others as before", async () => {
		const calls: Array<{ method: string; payload: unknown }> = [];
		const adapter = {
			telegramFetch: async (method: string, payload?: unknown) => {
				calls.push({ method, payload });
				return {};
			},
		};
		quietTelegramAdapter(adapter);
		setChatQuiet("telegram:42", true);
		await adapter.telegramFetch("sendMessage", { chat_id: "42", text: "a" });
		await adapter.telegramFetch("sendMessage", { chat_id: "43", text: "b" });
		await adapter.telegramFetch("editMessageText", {
			chat_id: "42",
			text: "c",
		});
		expect(
			calls.map(
				(c) =>
					(c.payload as { disable_notification?: boolean })
						.disable_notification,
			),
		).toEqual([true, undefined, undefined]);
	});

	it("flags new Discord messages in a quiet channel, keeping their other flags", async () => {
		const bodies: unknown[] = [];
		const adapter = {
			discordFetch: async (_path: string, _method: string, body?: unknown) => {
				bodies.push(body);
				return {};
			},
		};
		quietDiscordAdapter(adapter);
		setChatQuiet("discord:g:1:2", true);
		await adapter.discordFetch("/channels/2/messages", "POST", {
			content: "a",
			flags: 32768,
		});
		await adapter.discordFetch("/channels/2/messages/9", "PATCH", {
			content: "b",
		});
		await adapter.discordFetch("/channels/3/messages", "POST", {
			content: "c",
		});
		expect(bodies).toEqual([
			{ content: "a", flags: 32768 | 4096 },
			{ content: "b" },
			{ content: "c" },
		]);
	});

	it("lets approvals and questions notify in a quiet chat", async () => {
		setChatQuiet("telegram:42", true);
		expect(isChatQuiet("telegram:42")).toBe(true);
		await withNotification("telegram:42", async () => {
			expect(isChatQuiet("telegram:42")).toBe(false);
		});
		expect(isChatQuiet("telegram:42")).toBe(true);
	});
});
