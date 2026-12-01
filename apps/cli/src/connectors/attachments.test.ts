import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	attachmentMentions,
	MAX_ATTACHMENT_BYTES,
	saveAttachments,
	windowAttachments,
} from "./attachments";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "connector-attach-"));
	dirs.push(dir);
	return dir;
}

describe("chat attachments", () => {
	it("saves a picture and a file, refusing what is too large or fails", async () => {
		const dir = tempDir();
		const { saved, skipped } = await saveAttachments(
			[
				{
					type: "image",
					mimeType: "image/png",
					data: Buffer.from("png-bytes"),
				},
				{
					type: "file",
					name: "../../notes.txt",
					fetchData: async () => Buffer.from("hello"),
				},
				{ type: "file", name: "huge.bin", size: MAX_ATTACHMENT_BYTES + 1 },
				{
					type: "file",
					name: "broken.txt",
					fetchData: async () => {
						throw new Error("403");
					},
				},
			],
			dir,
			() => 1000,
		);
		expect(saved.map((file) => file.name)).toEqual([
			"image-1.png",
			"notes.txt",
		]);
		expect(saved[1]?.path.startsWith(dir)).toBe(true);
		expect(readFileSync(saved[1]?.path ?? "", "utf8")).toBe("hello");
		expect(skipped).toEqual([
			"huge.bin (larger than 25 MB)",
			"broken.txt (403)",
		]);
	});

	it("mentions files under the home folder, names the others", () => {
		const text = attachmentMentions(
			[
				{
					path: join("/home/me", ".cerebriline", "a b.png"),
					name: "a b.png",
					image: true,
				},
				{ path: "/srv/elsewhere/c.txt", name: "c.txt", image: false },
			],
			"/home/me",
		);
		expect(text).toBe(
			'@"~/.cerebriline/a b.png"\n[attached file: /srv/elsewhere/c.txt]',
		);
	});

	it("hands a window pictures as data URLs and files as paths", async () => {
		const dir = tempDir();
		const { saved } = await saveAttachments(
			[
				{
					type: "image",
					mimeType: "image/jpeg",
					name: "p.jpg",
					data: Buffer.from("jpg"),
				},
				{ type: "file", name: "f.txt", data: Buffer.from("x") },
			],
			dir,
		);
		const media = windowAttachments(saved);
		expect(media.images).toEqual([
			`data:image/jpeg;base64,${Buffer.from("jpg").toString("base64")}`,
		]);
		expect(media.files).toEqual([saved[1]?.path]);
	});
});
