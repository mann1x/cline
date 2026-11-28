import { describe, expect, it } from "vitest";
import {
	DROPPED_TOOL_IMAGE_TEXT,
	droppedToolImageCount,
	withRecentToolImages,
} from "./tool-images";

const shot = (n: number) => ({
	id: `m${n}`,
	role: "user",
	content: [
		{
			type: "tool-result",
			toolCallId: `c${n}`,
			toolName: "remote_desktop",
			output: [
				{ type: "text", text: `shot ${n}` },
				{ type: "image", data: `IMG${n}`, mediaType: "image/png" },
			],
		},
	],
});

const attached = (messages: Array<ReturnType<typeof shot>>) =>
	messages.flatMap((message) =>
		message.content.flatMap((part) =>
			part.output
				.filter((item) => item.type === "image")
				.map((item) => (item as { data: string }).data),
		),
	);

describe("withRecentToolImages", () => {
	it("keeps 4 to 7 images, dropping four at a time", () => {
		expect([1, 4, 7, 8, 11, 12, 15, 16, 40].map(droppedToolImageCount)).toEqual(
			[0, 0, 0, 4, 4, 8, 8, 12, 36],
		);
	});

	it("drops the oldest tool screenshots and leaves a line in their place", () => {
		const messages = Array.from({ length: 9 }, (_, i) => shot(i + 1));
		const sent = withRecentToolImages(messages);
		expect(attached(sent)).toEqual(["IMG5", "IMG6", "IMG7", "IMG8", "IMG9"]);
		expect(sent[0].content[0].output[1]).toEqual({
			type: "text",
			text: DROPPED_TOOL_IMAGE_TEXT,
		});
		// The transcript itself is untouched.
		expect(attached(messages)).toHaveLength(9);
	});

	it("keeps unchanged messages as the same objects", () => {
		const messages = Array.from({ length: 9 }, (_, i) => shot(i + 1));
		const sent = withRecentToolImages(messages);
		expect(sent[8]).toBe(messages[8]);
		expect(sent[0]).not.toBe(messages[0]);
		const few = messages.slice(0, 5);
		expect(withRecentToolImages(few)).toBe(few);
	});

	it("never drops an image the user attached", () => {
		const user = {
			id: "u",
			role: "user",
			content: [{ type: "image", image: "USERIMG", mediaType: "image/png" }],
		};
		const messages = [
			user,
			...Array.from({ length: 12 }, (_, i) => shot(i + 1)),
		] as unknown as Array<ReturnType<typeof shot>>;
		const sent = withRecentToolImages(messages);
		expect(sent[0]).toBe(user);
	});

	it("reads core's tool_result shape too", () => {
		const messages = Array.from({ length: 8 }, (_, i) => ({
			role: "user",
			content: [
				{
					type: "tool_result",
					tool_use_id: `c${i}`,
					content: [{ type: "image", data: `I${i}`, mediaType: "image/png" }],
				},
			],
		}));
		const sent = withRecentToolImages(messages);
		expect(
			sent.filter(
				(message) =>
					(message.content[0].content[0] as { type: string }).type === "image",
			),
		).toHaveLength(4);
	});
});
