import { describe, expect, it } from "vitest";
import {
	HOSTED_SESSIONS_METADATA_KEY,
	readHostedSessions,
	SESSION_HOST_PROGRESS_EVENTS,
	sessionHostProgressFor,
} from "./session-bridge";

describe("readHostedSessions", () => {
	it("reads the listed conversations and drops malformed entries", () => {
		expect(
			readHostedSessions({
				[HOSTED_SESSIONS_METADATA_KEY]: [
					{ sessionId: " s1 ", title: "Fix tests", status: "running" },
					{ sessionId: "s2", status: "bogus", updatedAt: 5 },
					{ title: "no id" },
					"junk",
					{ sessionId: "  " },
				],
			}),
		).toEqual([
			{ sessionId: "s1", title: "Fix tests", status: "running" },
			{ sessionId: "s2", status: "idle", updatedAt: 5 },
		]);
		expect(readHostedSessions(undefined)).toEqual([]);
		expect(readHostedSessions({ [HOSTED_SESSIONS_METADATA_KEY]: "x" })).toEqual(
			[],
		);
	});
});

describe("sessionHostProgressFor", () => {
	it("maps the lead's text, tools, iterations and media to hub event names", () => {
		const progress = [
			sessionHostProgressFor({ type: "iteration_start", iteration: 2 }),
			sessionHostProgressFor({
				type: "content_start",
				contentType: "text",
				text: "Hello",
			}),
			sessionHostProgressFor({
				type: "content_start",
				contentType: "tool",
				toolCallId: "c1",
				toolName: "run_commands",
				input: { commands: ["ls"] },
			}),
			sessionHostProgressFor({
				type: "content_end",
				contentType: "tool",
				toolCallId: "c1",
				toolName: "run_commands",
				error: "exit 1",
			}),
		].flat();
		expect(progress).toEqual([
			{ event: "iteration.started", payload: { iteration: 2 } },
			{ event: "assistant.delta", payload: { text: "Hello" } },
			{
				event: "tool.started",
				payload: {
					toolCallId: "c1",
					toolName: "run_commands",
					input: { commands: ["ls"] },
				},
			},
			{
				event: "tool.finished",
				payload: {
					toolCallId: "c1",
					toolName: "run_commands",
					error: "exit 1",
				},
			},
		]);
		for (const entry of progress) {
			expect(SESSION_HOST_PROGRESS_EVENTS.has(entry.event)).toBe(true);
		}
	});

	it("keeps teammates, subagents, reasoning and empty text in the window", () => {
		const text = {
			type: "content_start",
			contentType: "text",
			text: "x",
		} as const;
		expect(sessionHostProgressFor(text, "teammate")).toEqual([]);
		expect(sessionHostProgressFor({ ...text, parentAgentId: "lead" })).toEqual(
			[],
		);
		expect(
			sessionHostProgressFor({
				type: "content_start",
				contentType: "reasoning",
				reasoning: "hmm",
			}),
		).toEqual([]);
		expect(sessionHostProgressFor({ ...text, text: "" })).toEqual([]);
	});
});
