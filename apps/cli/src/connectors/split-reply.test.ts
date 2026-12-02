import { describe, expect, it } from "vitest";
import { openFence, postStreamInParts, splitReply } from "./split-reply";

describe("a reply split for a platform's length", () => {
	it("keeps a short reply whole", () => {
		expect(splitReply("hello", 1900)).toEqual(["hello"]);
	});

	it("breaks at a paragraph, every part within the limit, nothing lost", () => {
		const paragraphs = Array.from({ length: 12 }, (_, i) =>
			`Paragraph ${i} ${"word ".repeat(40)}`.trim(),
		);
		const text = paragraphs.join("\n\n");
		const parts = splitReply(text, 600);
		expect(parts.length).toBeGreaterThan(1);
		for (const part of parts) expect(part.length).toBeLessThanOrEqual(600);
		expect(parts.join("\n\n")).toBe(text);
	});

	it("closes a code block cut by a break and opens it again with its language", () => {
		const code = Array.from(
			{ length: 60 },
			(_, i) => `line ${i} = compute(${i})`,
		).join("\n");
		const parts = splitReply(
			`Before\n\n\`\`\`python\n${code}\n\`\`\`\nAfter`,
			500,
		);
		expect(parts.length).toBeGreaterThan(1);
		for (const part of parts) {
			expect(part.length).toBeLessThanOrEqual(500);
			expect(openFence(part)).toBeUndefined();
		}
		expect(parts[1].startsWith("```python\n")).toBe(true);
		expect(parts.at(-1)?.endsWith("After")).toBe(true);
	});

	it("streams into several messages, editing the current one", async () => {
		const posts: string[] = [];
		const edits: string[] = [];
		const thread = {
			post: async (body: string) => {
				posts.push(body);
				const message = {
					edit: async (next: string) => {
						edits.push(next);
						return message;
					},
				};
				return message;
			},
		};
		async function* stream() {
			for (let i = 0; i < 30; i += 1)
				yield `Sentence number ${i} of the answer.\n\n`;
		}
		await postStreamInParts(thread as never, stream(), 300, 0);
		expect(posts.length).toBeGreaterThan(1);
		expect(posts.at(-1)).toBeDefined();
		const final = [...posts, ...edits].join("");
		expect(final).toContain("Sentence number 29");
	});
});
