/**
 * Chats set to `/quiet`: the bot goes on posting and streaming, and the
 * platform delivers its messages without a notification (Telegram's
 * `disable_notification`, Discord's SUPPRESS_NOTIFICATIONS flag), for
 * watching a running session without the phone buzzing at every step.
 * Approvals and questions still notify: they wait for the person.
 *
 * Keyed by the platform's own chat: Telegram's chat id, Discord's channel
 * (a thread is a channel). Kept in memory, set from the thread's state each
 * time it is loaded and when `/quiet` changes it.
 */

const quiet = new Set<string>();
/** Chats with a notifying post under way (an approval, a question). */
const loud = new Map<string, number>();

/** The platform chat a connector thread id posts to. */
export function quietKey(threadId: string): string | undefined {
	const parts = threadId.split(":");
	if (parts[0] === "telegram" && parts[1]) return `telegram:${parts[1]}`;
	if (parts[0] === "discord") {
		const channel = parts[3] || parts[2];
		return channel ? `discord:${channel}` : undefined;
	}
	return undefined;
}

export function setChatQuiet(threadId: string, on: boolean): void {
	const key = quietKey(threadId);
	if (!key) return;
	if (on) quiet.add(key);
	else quiet.delete(key);
}

/** Whether a post to this platform chat goes without a notification. */
export function isChatQuiet(key: string): boolean {
	return quiet.has(key) && !loud.get(key);
}

/** Runs a post that must notify even in a quiet chat. */
export async function withNotification<T>(
	threadId: string,
	post: () => Promise<T>,
): Promise<T> {
	const key = quietKey(threadId);
	if (!key) return await post();
	loud.set(key, (loud.get(key) ?? 0) + 1);
	try {
		return await post();
	} finally {
		const left = (loud.get(key) ?? 1) - 1;
		if (left > 0) loud.set(key, left);
		else loud.delete(key);
	}
}

const SUPPRESS_NOTIFICATIONS = 1 << 12;
const TELEGRAM_SENDS =
	/^send(Message|Photo|Document|Audio|Video|Voice|Animation|MediaGroup|Sticker)$/;

/** Wraps a Telegram chat adapter's API calls: sends to a quiet chat are silent. */
export function quietTelegramAdapter(adapter: unknown): void {
	const target = adapter as {
		telegramFetch?: (
			method: string,
			payload?: unknown,
			request?: unknown,
		) => Promise<unknown>;
	};
	const original = target.telegramFetch?.bind(adapter);
	if (!original) return;
	target.telegramFetch = (method, payload, request) => {
		if (TELEGRAM_SENDS.test(method) && payload) {
			if (payload instanceof FormData) {
				const chat = payload.get("chat_id");
				if (chat !== null && isChatQuiet(`telegram:${chat}`))
					payload.set("disable_notification", "true");
			} else if (typeof payload === "object") {
				const chat = (payload as { chat_id?: unknown }).chat_id;
				if (chat !== undefined && isChatQuiet(`telegram:${chat}`)) {
					payload = { ...(payload as object), disable_notification: true };
				}
			}
		}
		return original(method, payload, request);
	};
}

/** Wraps a Discord chat adapter's API calls: new messages in a quiet channel are silent. */
export function quietDiscordAdapter(adapter: unknown): void {
	const target = adapter as {
		discordFetch?: (
			path: string,
			method: string,
			body?: unknown,
		) => Promise<unknown>;
	};
	const original = target.discordFetch?.bind(adapter);
	if (!original) return;
	target.discordFetch = (path, method, body) => {
		const channel =
			method === "POST"
				? /^\/channels\/(\d+)\/messages$/.exec(path)?.[1]
				: undefined;
		if (
			channel &&
			body &&
			typeof body === "object" &&
			isChatQuiet(`discord:${channel}`)
		) {
			const flags = (body as { flags?: number }).flags ?? 0;
			body = { ...(body as object), flags: flags | SUPPRESS_NOTIFICATIONS };
		}
		return original(path, method, body);
	};
}
