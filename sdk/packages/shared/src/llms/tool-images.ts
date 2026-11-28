/**
 * Which tool-result images a request still carries.
 *
 * Every screenshot a tool returns stays in the transcript, and every request
 * used to send all of them again: GLM's remote-desktop check (session
 * 1795892410937_l8m1l) held about forty 1-2 MB screenshots, so each turn
 * uploaded tens of megabytes for pictures of screens long gone. A screenshot
 * costs the model about 1,336 tokens (glm-5.3-flash:cloud, 1280×800, measured
 * against a no-image control 2026-11-28), so forty of them were also ~53k
 * tokens of every prompt.
 *
 * The request keeps the most recent ones and replaces the older ones with a
 * line saying so; the transcript and the chat keep every image. The window is
 * cut in steps -- 4 to 7 images attached, dropping four at a time -- because
 * every change to an older message makes the server read the request again
 * from that point, and a window that slid by one would do that every turn.
 *
 * Only images inside tool results are counted and dropped. An image the user
 * attached is theirs, and stays.
 */

/** The fewest recent tool-result images a request carries once it has more. */
export const TOOL_IMAGE_WINDOW = 4;

export const DROPPED_TOOL_IMAGE_TEXT = `[An earlier screenshot, no longer attached: requests carry only the latest ${TOOL_IMAGE_WINDOW} to ${TOOL_IMAGE_WINDOW * 2 - 1}. Take a new one to look again.]`;

type Part = Record<string, unknown>;

function isImagePart(value: unknown): value is Part {
	if (typeof value !== "object" || value === null) return false;
	const part = value as Part;
	return (
		part.type === "image" &&
		(typeof part.data === "string" ||
			typeof part.image === "string" ||
			part.image instanceof Uint8Array ||
			part.image instanceof ArrayBuffer)
	);
}

/** The array of a tool result's output parts, in either message shape. */
function toolResultParts(
	part: Part,
): { key: "output" | "content"; parts: unknown[] } | undefined {
	if (part.type === "tool-result" && Array.isArray(part.output)) {
		return { key: "output", parts: part.output };
	}
	if (part.type === "tool_result" && Array.isArray(part.content)) {
		return { key: "content", parts: part.content };
	}
	return undefined;
}

/** How many leading tool-result images a request drops, of `total`. */
export function droppedToolImageCount(total: number): number {
	const window = TOOL_IMAGE_WINDOW;
	if (total < window * 2) return 0;
	return Math.floor((total - window) / window) * window;
}

/**
 * The messages as a request sends them: older tool-result images replaced by
 * a line. Messages and parts that do not change are the same objects, so a
 * cache keyed on them still holds.
 */
export function withRecentToolImages<T>(messages: readonly T[]): T[] {
	let total = 0;
	for (const message of messages) {
		const content = (message as { content?: unknown }).content;
		if (!Array.isArray(content)) continue;
		for (const part of content) {
			const found =
				typeof part === "object" && part !== null
					? toolResultParts(part as Part)
					: undefined;
			if (found) total += found.parts.filter(isImagePart).length;
		}
	}
	let drop = droppedToolImageCount(total);
	if (drop === 0) return messages as T[];
	return messages.map((message) => {
		if (drop === 0) return message;
		const content = (message as { content?: unknown }).content;
		if (!Array.isArray(content)) return message;
		let changed = false;
		const nextContent = content.map((part) => {
			if (drop === 0 || typeof part !== "object" || part === null) return part;
			const found = toolResultParts(part as Part);
			if (!found || !found.parts.some(isImagePart)) return part;
			const nextParts = found.parts.map((item) => {
				if (drop === 0 || !isImagePart(item)) return item;
				drop -= 1;
				return { type: "text", text: DROPPED_TOOL_IMAGE_TEXT };
			});
			changed = true;
			return { ...(part as Part), [found.key]: nextParts };
		});
		return changed ? ({ ...message, content: nextContent } as T) : message;
	});
}
