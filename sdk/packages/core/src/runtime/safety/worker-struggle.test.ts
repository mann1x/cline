import type { AgentTool } from "@cline/shared";
import { describe, expect, it } from "vitest";
import {
	createWorkerStruggleSupervisor,
	describeWorkerNudge,
	isWorkerStruggleStop,
} from "./worker-struggle";

const BUDGET_MESSAGE =
	"I have used my thinking budget. I must stop analysing now and act on what I have: make the tool call, or give a short final answer if no call is needed.";

type Supervisor = ReturnType<typeof createWorkerStruggleSupervisor>;

/**
 * One tool-calling turn. `spent` ends its reasoning the way the engine ends
 * reasoning it cut at the budget -- which is what the replayed `k76ar4` did on
 * 9 of its 18 turns.
 */
function turn(
	supervisor: Supervisor,
	iteration: number,
	options: { spent?: boolean; reasoning?: string; refusedEdit?: boolean } = {},
): void {
	supervisor.observe({ type: "iteration_start", iteration });
	const reasoning =
		options.reasoning ??
		(options.spent
			? `Line 90 ends with }}});} so one brace is extra. Actually, I have enough evidence to write the report. Let me try awk once more.\n\n${BUDGET_MESSAGE}`
			: "Reading the next section.");
	supervisor.observe({
		type: "content_end",
		contentType: "reasoning",
		reasoning,
	});
	supervisor.observe({
		type: "content_end",
		contentType: "tool",
		toolName: options.refusedEdit ? "editor" : "grep",
		...(options.refusedEdit
			? { error: "refused: the range no longer matches" }
			: {}),
		output: "ok",
	});
	supervisor.observe({
		type: "iteration_end",
		iteration,
		hadToolCalls: true,
		toolCallCount: 1,
	});
}

function textTool(name: string, result: string): AgentTool<unknown, unknown> {
	return {
		name,
		description: "",
		inputSchema: { type: "object" },
		execute: async () => result,
	} as unknown as AgentTool<unknown, unknown>;
}

// Its stop suspends the worker for the lead (the loop guard's ruling), so the
// stop must be recognizable as the supervisor's, say why in words the lead can
// read, and leave a worker the lead resumes watched from zero again.
describe("a supervisor stop the lead can act on", () => {
	function driveToStop(supervisor: Supervisor): void {
		for (const [iteration, spent] of [
			[1, false],
			[2, false],
			[3, true],
			[4, false],
			[5, true],
			[6, true],
			[7, true],
			[8, true],
			[9, true],
			[10, true],
		] as const) {
			turn(supervisor, iteration, { spent });
		}
	}

	it("aborts with its own words, and tells its listeners the same", () => {
		const supervisor = createWorkerStruggleSupervisor();
		const heard: string[] = [];
		supervisor.onStop((reason) => heard.push(reason.message));
		driveToStop(supervisor);
		expect(supervisor.phase).toBe("stopped");
		const reason = supervisor.stopSignal.reason as Error;
		expect(isWorkerStruggleStop(reason.message)).toBe(true);
		expect(reason.message).toContain("thinking");
		expect(reason.message).toContain("SUMMARY");
		expect(heard).toEqual([reason.message]);
		expect(isWorkerStruggleStop("This operation was aborted")).toBe(false);
		expect(
			isWorkerStruggleStop(
				"repeated-call loop guard stopped the run at iteration 12",
			),
		).toBe(false);
	});

	it("watches a resumed worker from zero, and can stop it again", () => {
		const supervisor = createWorkerStruggleSupervisor();
		const heard: string[] = [];
		supervisor.onStop((reason) => heard.push(reason.message));
		driveToStop(supervisor);
		supervisor.rearm();
		expect(supervisor.phase).toBe("watching");
		expect(supervisor.stopSignal.aborted).toBe(false);
		// The resumed run's turns: two spent turns are not a loop yet.
		turn(supervisor, 11, { spent: true });
		turn(supervisor, 12, { spent: true });
		expect(supervisor.phase).toBe("watching");
		turn(supervisor, 13, { spent: true });
		expect(supervisor.phase).toBe("nudged");
		for (let iteration = 14; iteration <= 18; iteration += 1) {
			turn(supervisor, iteration, { spent: true });
		}
		expect(supervisor.phase).toBe("stopped");
		expect(heard).toHaveLength(2);
	});
});

describe("createWorkerStruggleSupervisor", () => {
	it("starts watching, with the stop signal unset", () => {
		const supervisor = createWorkerStruggleSupervisor();
		expect(supervisor.phase).toBe("watching");
		expect(supervisor.stopSignal.aborted).toBe(false);
	});

	// The loop the replay found: thinking that runs out its budget turn after
	// turn, each time followed by one more probe instead of an answer.
	it("nudges on thinking that keeps exhausting its budget, then stops if it carries on", () => {
		const transitions: string[] = [];
		const supervisor = createWorkerStruggleSupervisor({
			onTransition: (phase, reason) => transitions.push(`${phase}:${reason}`),
		});
		// k76ar4's first six turns: 1 2 [spent] 2 [spent] [spent].
		turn(supervisor, 1);
		turn(supervisor, 2);
		turn(supervisor, 3, { spent: true });
		turn(supervisor, 4);
		turn(supervisor, 5, { spent: true });
		expect(supervisor.phase).toBe("watching");
		turn(supervisor, 6, { spent: true });
		expect(supervisor.phase).toBe("nudged");

		// Inside the grace window nothing counts toward the stop.
		turn(supervisor, 7, { spent: true });
		turn(supervisor, 8, { spent: true });
		expect(supervisor.phase).toBe("nudged");

		turn(supervisor, 9, { spent: true });
		expect(supervisor.phase).toBe("nudged");
		turn(supervisor, 10, { spent: true });
		expect(supervisor.phase).toBe("stopped");
		expect(supervisor.stopSignal.aborted).toBe(true);
		expect(transitions).toEqual([
			"nudged:thinking-budget",
			"stopped:thinking-budget",
		]);
	});

	// The workers that took longest on the replayed swarms -- 29, 36 and 43
	// turns -- all answered. The turn count earns a nudge and nothing more.
	it("nudges a long run but never stops it for its length alone", () => {
		const supervisor = createWorkerStruggleSupervisor({
			nudgeAfterIterations: 6,
		});
		for (let i = 1; i <= 60; i += 1) {
			turn(supervisor, i);
		}
		expect(supervisor.phase).toBe("nudged");
		expect(supervisor.stopSignal.aborted).toBe(false);
	});

	// Detection parity with the lead: the reused detector catches an unbroken
	// run of refused edits. Nudge only -- the replayed workers it fired on went
	// on to answer.
	it("nudges on a refused-edit streak and does not stop for it", () => {
		const transitions: string[] = [];
		const supervisor = createWorkerStruggleSupervisor({
			nudgeAfterIterations: 1_000,
			onTransition: (phase, reason) => transitions.push(`${phase}:${reason}`),
		});
		for (let i = 1; i <= 30; i += 1) {
			turn(supervisor, i, { refusedEdit: true });
		}
		expect(transitions).toEqual(["nudged:struggle"]);
		expect(supervisor.stopSignal.aborted).toBe(false);
	});

	// Budget turns spread thinly are a model using its thinking, not a loop.
	it("does not nudge on budget turns spread outside its window", () => {
		const supervisor = createWorkerStruggleSupervisor({
			nudgeAfterIterations: 1_000,
		});
		for (let i = 1; i <= 30; i += 1) {
			turn(supervisor, i, { spent: i % 4 === 0 });
		}
		expect(supervisor.phase).toBe("watching");
	});

	it("matches the session's own budget message when it knows it", () => {
		const supervisor = createWorkerStruggleSupervisor({
			thinkingBudgetMessage: "\n\nBUDGET GONE -- act now.\n",
			nudgeAfterIterations: 1_000,
		});
		for (let i = 1; i <= 3; i += 1) {
			turn(supervisor, i, {
				reasoning: "long thought...\nBUDGET GONE -- act now.",
			});
		}
		expect(supervisor.phase).toBe("nudged");
	});

	// Tail-anchored: reasoning that talks about a budget mid-thought has not
	// run out of it.
	it("does not count reasoning that only mentions its budget mid-thought", () => {
		const supervisor = createWorkerStruggleSupervisor({
			nudgeAfterIterations: 1_000,
		});
		const mention = `I have used my thinking budget wisely so far. ${"More careful analysis of the braces. ".repeat(40)}`;
		for (let i = 1; i <= 6; i += 1) {
			turn(supervisor, i, { reasoning: mention });
		}
		expect(supervisor.phase).toBe("watching");
	});

	// Delivered on the next tool result, never appended to the conversation --
	// a delegated run's message store is snapshotted at start and overwritten
	// at end.
	it("attaches the held nudge to the next tool result, once", async () => {
		const supervisor = createWorkerStruggleSupervisor({
			nudgeAfterIterations: 2,
			nudgeMessage: "COMMIT NOW",
		});
		turn(supervisor, 1);
		turn(supervisor, 2);
		expect(supervisor.phase).toBe("nudged");

		const [grep] = supervisor.wrapTools([textTool("grep", "found 3 matches")]);
		const first = await grep.execute({}, {} as never);
		expect(first).toContain("found 3 matches");
		expect(first).toContain("COMMIT NOW");

		const second = await grep.execute({}, {} as never);
		expect(second).toBe("found 3 matches");
	});

	it("words the nudge for what fired it", async () => {
		const supervisor = createWorkerStruggleSupervisor({
			nudgeAfterIterations: 1_000,
		});
		for (let i = 1; i <= 3; i += 1) {
			turn(supervisor, i, { spent: true });
		}
		const [grep] = supervisor.wrapTools([textTool("grep", "ok")]);
		expect(await grep.execute({}, {} as never)).toContain(
			"run out its whole budget",
		);
	});

	it("stops through a caller-provided abort controller", () => {
		const controller = new AbortController();
		const supervisor = createWorkerStruggleSupervisor({
			abortController: controller,
			graceIterations: 0,
			budgetTurnsToStop: 1,
		});
		for (let i = 1; i <= 4; i += 1) {
			turn(supervisor, i, { spent: true });
		}
		expect(controller.signal.aborted).toBe(true);
		expect(supervisor.stopSignal).toBe(controller.signal);
	});
});

describe("describeWorkerNudge", () => {
	it("tells the worker to commit a SUMMARY and names no tool it cannot reach", () => {
		for (const reason of [
			"thinking-budget",
			"struggle",
			"non-progress",
			undefined,
		] as const) {
			const message = describeWorkerNudge(reason);
			expect(message).toMatch(/SUMMARY/);
			expect(message).toMatch(/cannot hand this to an expert/i);
			expect(message).not.toMatch(/`escalate`|`spawn_agent`/);
		}
	});
});

/** A finished automatic compaction in the turn, as the pipeline reports it. */
function compaction(
	supervisor: Supervisor,
	iteration: number,
	options: { cause?: string; maxInputTokens?: number } = {},
): void {
	supervisor.observe({ type: "iteration_start", iteration });
	supervisor.observe({
		type: "notice",
		noticeType: "status",
		message: "Context compacted",
		reason: "auto_compaction",
		metadata: {
			kind: "auto_compaction",
			phase: "completed",
			cause: options.cause ?? "threshold",
			maxInputTokens: options.maxInputTokens ?? 29_491,
		},
	} as never);
	supervisor.observe({
		type: "iteration_end",
		iteration,
		hadToolCalls: true,
		toolCallCount: 1,
	});
}

// mann1x/cline#118 follow-up (2026-11-30): 47 compactions in 102 tool calls
// at a 32,768 window, the same files read again after each, no report.
describe("compaction churn", () => {
	it("nudges after three compactions each within a few turns of the last, then stops with the window named", () => {
		const supervisor = createWorkerStruggleSupervisor();
		let stopped = "";
		supervisor.onStop((reason) => {
			stopped = reason.message;
		});
		for (const at of [2, 4, 6]) compaction(supervisor, at);
		expect(supervisor.phase).toBe("watching");
		compaction(supervisor, 8);
		expect(supervisor.phase).toBe("nudged");
		// The grace turns do not count.
		compaction(supervisor, 10);
		expect(supervisor.phase).toBe("nudged");
		compaction(supervisor, 12);
		compaction(supervisor, 14);
		expect(supervisor.phase).toBe("stopped");
		expect(isWorkerStruggleStop(stopped)).toBe(true);
		expect(stopped).toContain("compaction-churn");
		expect(stopped).toContain("29,491 tokens");
		expect(supervisor.stopSignal.aborted).toBe(true);
	});

	it("never calls compactions far apart churn", () => {
		const reasons: string[] = [];
		const supervisor = createWorkerStruggleSupervisor({
			onTransition: (_phase, reason) => reasons.push(reason),
		});
		for (const at of [60, 90, 120, 150, 180]) compaction(supervisor, at);
		// The long run earns the ordinary non-progress nudge, not a churn one.
		expect(reasons).not.toContain("compaction-churn");
		expect(supervisor.phase).not.toBe("stopped");
	});

	it("does not count compactions the server's memory pressure caused", () => {
		const supervisor = createWorkerStruggleSupervisor();
		for (const at of [2, 3, 4, 5, 6, 7])
			compaction(supervisor, at, { cause: "pressure" });
		expect(supervisor.phase).toBe("watching");
	});

	it("says what was measured in the nudge", () => {
		expect(describeWorkerNudge("compaction-churn")).toContain(
			"Your context keeps filling up",
		);
	});
});
