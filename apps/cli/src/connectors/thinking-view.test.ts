import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __test__, createThinkingView, pressThinking } from "./thinking-view";

function harness() {
	let clock = 0;
	const edits: string[] = [];
	const posts: string[] = [];
	const message = {
		edit: vi.fn(async (card: unknown) => {
			edits.push(JSON.stringify(card));
		}),
	};
	const view = createThinkingView({
		post: async (card) => {
			posts.push(JSON.stringify(card));
			return message;
		},
		escape: (text) => text,
		minEditMs: 1000,
		now: () => clock,
	});
	const value = () => {
		const match = /"value":"([^"]+)"/.exec(edits.at(-1) ?? posts.at(-1) ?? "");
		return match?.[1];
	};
	return {
		view,
		edits,
		posts,
		value,
		tick: async (ms: number) => {
			clock += ms;
			await vi.advanceTimersByTimeAsync(ms);
		},
	};
}

describe("the thinking view", () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => {
		vi.useRealTimers();
		__test__.views.clear();
	});

	it("posts one message and streams nothing until someone opens it", async () => {
		const h = harness();
		h.view.reasoning("Let me look at ");
		await h.tick(10);
		h.view.reasoning("the config first.");
		await h.tick(5000);
		expect(h.posts).toHaveLength(1);
		expect(h.posts[0]).toContain("Thinking…");
		expect(h.posts[0]).toContain("Show thinking");
		expect(h.posts[0]).not.toContain("config");
		expect(h.edits).toHaveLength(0);
	});

	it("streams the reasoning once opened, at most one edit per interval", async () => {
		const h = harness();
		h.view.reasoning("First idea. ");
		await h.tick(10);
		expect(await pressThinking(h.value())).toBe(true);
		expect(h.edits.at(-1)).toContain("First idea.");
		expect(h.edits.at(-1)).toContain("Hide thinking");
		for (let i = 0; i < 10; i++) {
			h.view.reasoning(`step ${i}. `);
			await h.tick(100);
		}
		// One second of deltas: one scheduled edit, not ten.
		expect(h.edits.length).toBeLessThanOrEqual(3);
		await h.tick(1000);
		expect(h.edits.at(-1)).toContain("step 9.");
	});

	it("says how long it thought when the answer starts, and keeps the button", async () => {
		const h = harness();
		h.view.reasoning("hmm");
		await h.tick(4000);
		await h.view.pause();
		expect(h.edits.at(-1)).toContain("Thought for 4 s");
		expect(h.edits.at(-1)).toContain("Show thinking");
		await h.view.end();
		expect(await pressThinking(h.value())).toBe(true);
		expect(h.edits.at(-1)).toContain("hmm");
	});

	it("starts each spell of thinking on its own paragraph", async () => {
		const h = harness();
		h.view.reasoning("Plan: two calls.");
		await h.tick(1000);
		await h.view.pause();
		h.view.reasoning("First call done.");
		await h.tick(1000);
		await h.view.end();
		expect(await pressThinking(h.value())).toBe(true);
		const shown = h.edits.at(-1) ?? "";
		expect(shown).toContain("Plan: two calls.\\n\\nFirst call done.");
		expect(shown).not.toContain("calls.First");
	});

	it("refuses a press for a view it no longer keeps", async () => {
		expect(await pressThinking("zz:show")).toBe(false);
	});
});
