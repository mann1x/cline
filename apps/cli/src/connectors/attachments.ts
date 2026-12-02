/**
 * Files and pictures sent in a chat, for the conversation they belong to.
 *
 * Each attachment is downloaded (through the platform's own authenticated
 * fetch) into a folder per chat next to the bot's thread bindings. A hub
 * conversation gets them as file mentions in its prompt, which the prompt
 * builder turns into images the model sees and files it is handed; a VS Code
 * window gets the pictures as data URLs and the files as paths, as if they
 * had been pasted into its chat.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, join, relative, sep } from "node:path";

/** What the chat SDK hands an adapter for each attachment. */
export interface IncomingAttachment {
	type: "image" | "file" | "video" | "audio";
	name?: string;
	mimeType?: string;
	size?: number;
	url?: string;
	data?: Buffer | Blob;
	fetchData?: () => Promise<Buffer>;
}

export interface SavedAttachment {
	path: string;
	name: string;
	image: boolean;
	mimeType?: string;
}

/** Larger files are refused: a chat is not a file transfer. */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

const IMAGE_EXTENSIONS: Record<string, string> = {
	"image/png": ".png",
	"image/jpeg": ".jpg",
	"image/gif": ".gif",
	"image/webp": ".webp",
};

function safeName(name: string): string {
	const cleaned = basename(name)
		.replace(/[^\w.\- ()]+/g, "_")
		.replace(/^\.+/, "")
		.slice(0, 120);
	return cleaned || "attachment";
}

async function bytesOf(attachment: IncomingAttachment): Promise<Buffer> {
	if (attachment.data) {
		return Buffer.isBuffer(attachment.data)
			? attachment.data
			: Buffer.from(await attachment.data.arrayBuffer());
	}
	if (attachment.fetchData) return await attachment.fetchData();
	if (attachment.url) {
		const response = await fetch(attachment.url);
		if (!response.ok) throw new Error(`download answered ${response.status}`);
		return Buffer.from(await response.arrayBuffer());
	}
	throw new Error("nothing to download");
}

/**
 * Downloads a message's attachments into `dir`. What could not be saved is
 * named in `skipped`, with the reason, for the reply.
 */
export async function saveAttachments(
	attachments: readonly IncomingAttachment[],
	dir: string,
	now: () => number = Date.now,
): Promise<{ saved: SavedAttachment[]; skipped: string[] }> {
	const saved: SavedAttachment[] = [];
	const skipped: string[] = [];
	for (const [index, attachment] of attachments.entries()) {
		const image =
			attachment.type === "image" ||
			Boolean(attachment.mimeType && IMAGE_EXTENSIONS[attachment.mimeType]);
		let name = safeName(attachment.name ?? `${attachment.type}-${index + 1}`);
		if (image && !extname(name) && attachment.mimeType) {
			name += IMAGE_EXTENSIONS[attachment.mimeType] ?? "";
		}
		if (attachment.size && attachment.size > MAX_ATTACHMENT_BYTES) {
			skipped.push(`${name} (larger than 25 MB)`);
			continue;
		}
		try {
			const bytes = await bytesOf(attachment);
			if (bytes.length > MAX_ATTACHMENT_BYTES) {
				skipped.push(`${name} (larger than 25 MB)`);
				continue;
			}
			mkdirSync(dir, { recursive: true });
			const path = join(dir, `${now()}-${index}-${name}`);
			writeFileSync(path, bytes);
			saved.push({
				path,
				name,
				image,
				...(attachment.mimeType ? { mimeType: attachment.mimeType } : {}),
			});
		} catch (error) {
			skipped.push(
				`${name} (${error instanceof Error ? error.message : String(error)})`,
			);
		}
	}
	return { saved, skipped };
}

/** The folder a chat's attachments go to, next to the thread bindings. */
export function attachmentDir(bindingsDir: string, threadId: string): string {
	return join(
		bindingsDir,
		"attachments",
		threadId.replace(/[^\w.-]+/g, "_").slice(0, 100),
	);
}

/**
 * The prompt text naming saved files for a hub conversation: a mention
 * (`@"~/..."`) where the file is under the home folder, which the prompt
 * builder loads, else the path in words.
 */
export function attachmentMentions(
	saved: readonly SavedAttachment[],
	home: string = homedir(),
): string {
	return saved
		.map((file) => {
			const rel = relative(home, file.path);
			if (rel && !rel.startsWith("..") && !rel.includes(":")) {
				return `@"~/${rel.split(sep).join("/")}"`;
			}
			return `[attached ${file.image ? "image" : "file"}: ${file.path}]`;
		})
		.join("\n");
}

/** Pictures as data URLs and files as paths, for a VS Code window. */
export function windowAttachments(saved: readonly SavedAttachment[]): {
	images: string[];
	files: string[];
} {
	const images: string[] = [];
	const files: string[] = [];
	for (const file of saved) {
		if (file.image) {
			const mime = file.mimeType ?? "image/png";
			images.push(
				`data:${mime};base64,${readFileSync(file.path).toString("base64")}`,
			);
		} else {
			files.push(file.path);
		}
	}
	return { images, files };
}

/** Text files up to this size travel inline to another hub. */
export const MAX_INLINE_TEXT_BYTES = 512 * 1024;

/**
 * Attachments for another hub, carried in the request itself (no path of
 * this machine means anything there): pictures as data URLs, text files as
 * name and content. Binary or larger files are named in `skipped`.
 */
export function inlineAttachments(saved: readonly SavedAttachment[]): {
	userImages: string[];
	userFiles: Array<{ name: string; content: string }>;
	skipped: string[];
} {
	const userImages: string[] = [];
	const userFiles: Array<{ name: string; content: string }> = [];
	const skipped: string[] = [];
	for (const file of saved) {
		const bytes = readFileSync(file.path);
		if (file.image) {
			userImages.push(
				`data:${file.mimeType ?? "image/png"};base64,${bytes.toString("base64")}`,
			);
			continue;
		}
		const head = bytes.subarray(0, 8192);
		if (bytes.length > MAX_INLINE_TEXT_BYTES || head.includes(0)) {
			skipped.push(file.name);
			continue;
		}
		userFiles.push({ name: file.name, content: bytes.toString("utf8") });
	}
	return { userImages, userFiles, skipped };
}
