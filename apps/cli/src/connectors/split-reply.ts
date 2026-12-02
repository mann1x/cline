/**
 * A streamed answer in several messages, for platforms that cut a message
 * at a length: Discord keeps 2000 characters of a message and drops the rest
 * (pandorum, 2026-12-02: an end-of-turn summary stopped mid-sentence). Parts
 * break at a paragraph, else a line, else a space; a code block cut by a
 * break is closed and opened again with its language in the next part.
 */
import type { SentMessage, Thread } from "chat";

/** The length a part may reach, per transport, under its platform's cut. */
export const REPLY_PART_LIMITS: Record<string, number> = { discord: 1900 };

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/** The code fence left open at the end of `text`, as its opening line. */
export function openFence(text: string): string | undefined {
	let open: { marker: string; line: string } | undefined;
	for (const line of text.split("\n")) {
		const match = FENCE.exec(line);
		if (!match) continue;
		if (!open) open = { marker: match[1], line: line.trim() };
		else if (
			match[1][0] === open.marker[0] &&
			match[1].length >= open.marker.length &&
			!match[2].trim()
		) {
			open = undefined;
		}
	}
	return open?.line;
}

/** Where to end a part of `text` no longer than `limit`. */
export function partEnd(text: string, limit: number): number {
	if (text.length <= limit) return text.length;
	const window = text.slice(0, limit);
	for (const breaker of ["\n\n", "\n", " "]) {
		const at = window.lastIndexOf(breaker);
		if (at >= limit / 2) return at;
	}
	return limit;
}

/**
 * Splits a whole answer into parts no longer than `limit`, fences carried
 * across. The streaming poster below uses the same rules.
 */
export function splitReply(text: string, limit: number): string[] {
	const parts: string[] = [];
	let carry = "";
	let rest = text;
	while (carry.length + rest.length > limit) {
		const room = limit - carry.length - 4; // "\n```" to close a fence
		const end = partEnd(rest, room);
		const body = carry + rest.slice(0, end);
		const fence = openFence(body);
		parts.push(
			fence
				? `${body.trimEnd()}\n${fence.match(/^ {0,3}(`{3,}|~{3,})/)?.[1]}`
				: body.trimEnd(),
		);
		carry = fence ? `${fence}\n` : "";
		rest = rest.slice(end).replace(/^\s+/, "");
	}
	if (rest || !parts.length) parts.push(carry + rest);
	return parts;
}

/**
 * Posts a stream as messages of at most `limit` characters: the current part
 * is edited as text arrives (at most once per `intervalMs`, inside Discord's
 * rate limit), and a full part is finished and the next one posted.
 */
export async function postStreamInParts<TState>(
	thread: Thread<TState>,
	stream: AsyncIterable<string>,
	limit: number,
	intervalMs = 1500,
): Promise<void> {
	let text = "";
	let finished = 0; // parts already final
	let message: SentMessage | undefined;
	let shown = "";
	let lastShown = 0;
	const show = async (part: string) => {
		const body = part.trim() ? part : " ";
		if (body === shown) return;
		message = message ? await message.edit(body) : await thread.post(body);
		shown = body;
		lastShown = Date.now();
	};
	const flush = async (final: boolean) => {
		const parts = splitReply(text, limit);
		// Parts before the last are complete: finish the one on screen, post
		// the rest whole.
		while (finished < parts.length - 1) {
			await show(parts[finished]);
			finished += 1;
			message = undefined;
			shown = "";
		}
		const last = parts[parts.length - 1];
		if (final || Date.now() - lastShown >= intervalMs) await show(last);
	};
	for await (const chunk of stream) {
		text += chunk;
		await flush(false);
	}
	if (text) await flush(true);
}
