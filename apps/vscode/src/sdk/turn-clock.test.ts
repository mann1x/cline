import { formatTimeSpan, liveTurnTimes } from "@shared/turn-clock"
import { describe, expect, it } from "vitest"
import { type SavedTurnTimes, TurnClock } from "./turn-clock"

const MIN = 60_000

function clock(start = 0) {
	let now = start
	const saved: { taskId: string; times: SavedTurnTimes }[] = []
	const turnClock = new TurnClock(
		(taskId, times) => saved.push({ taskId, times }),
		() => now,
	)
	return {
		turnClock,
		saved,
		advance: (ms: number) => {
			now += ms
		},
		at: () => now,
		times: () => liveTurnTimes(turnClock.snapshot()!, now),
	}
}

/** What a sent message does: the session runs, the phase streams. */
function send(turnClock: TurnClock, id = "c1") {
	turnClock.running(true, id)
	turnClock.phase("streaming", id)
}

/** What a turn's end does: the end phase, then the session stops. */
function end(turnClock: TurnClock, phase: "completed" | "awaiting_followup" = "completed", id = "c1") {
	turnClock.phase(phase, id)
	turnClock.running(false, id)
}

describe("the task header's time line", () => {
	it("one turn is the whole run: a question, an approval and an automatic continue stay inside it", () => {
		const { turnClock, advance, times } = clock()
		turnClock.sync("c1", undefined, "idle", false)
		advance(2 * MIN) // idle, the person writes: not counted
		send(turnClock)
		advance(MIN)
		turnClock.phase("awaiting_followup", "c1") // the model asks a question
		advance(5 * MIN)
		turnClock.phase("streaming", "c1") // answered
		advance(MIN)
		turnClock.phase("awaiting_approval", "c1")
		advance(2 * MIN)
		turnClock.phase("streaming", "c1")
		advance(MIN)
		// The turn ended without a tool call; the extension asks the model to carry on.
		turnClock.phase("awaiting_followup", "c1")
		turnClock.phase("streaming", "c1")
		advance(4_000)
		end(turnClock)
		expect(times()).toEqual({
			lastTurnMs: 3 * MIN + 4_000,
			workMs: 3 * MIN + 4_000,
			waitMs: 7 * MIN,
			totalMs: 10 * MIN + 4_000,
		})
	})

	it("an idle conversation counts nothing; the next message starts a new turn", () => {
		const { turnClock, advance, times } = clock()
		turnClock.sync("c1", { workMs: 10 * MIN, waitMs: 3 * MIN, lastTurnMs: 4 * MIN }, "completed", false)
		advance(60 * MIN)
		expect(times()).toEqual({ lastTurnMs: 4 * MIN, workMs: 10 * MIN, waitMs: 3 * MIN, totalMs: 13 * MIN })
		send(turnClock)
		advance(2 * MIN)
		expect(times()).toMatchObject({ lastTurnMs: 2 * MIN, workMs: 12 * MIN, waitMs: 3 * MIN })
	})

	it("saves on each change and on leaving, and goes on from what was saved when opened again", () => {
		const { turnClock, saved, advance, times } = clock()
		turnClock.sync("c1", { workMs: 10 * MIN, waitMs: 20 * MIN, lastTurnMs: 4 * MIN }, "completed", false)
		send(turnClock)
		expect(saved.at(-1)).toEqual({ taskId: "c1", times: { workMs: 10 * MIN, waitMs: 20 * MIN, lastTurnMs: 0 } })
		advance(MIN)
		turnClock.sync("c2", undefined, "idle", false)
		expect(saved.at(-1)).toEqual({ taskId: "c1", times: { workMs: 11 * MIN, waitMs: 20 * MIN, lastTurnMs: MIN } })
		expect(times().totalMs).toBe(0)
	})

	it("takes nothing meant for another conversation", () => {
		const { turnClock, saved, advance, times } = clock()
		turnClock.sync("c1", { workMs: 0, waitMs: 0, lastTurnMs: 7 * MIN }, "completed", false)
		send(turnClock, "c2")
		advance(MIN)
		expect(saved).toHaveLength(0)
		expect(times()).toMatchObject({ lastTurnMs: 7 * MIN, workMs: 0, waitMs: 0 })
	})

	it("a conversation opened already running starts a new turn", () => {
		const { turnClock, advance, times } = clock()
		turnClock.sync("c1", { workMs: 30 * MIN, waitMs: 0, lastTurnMs: 12 * MIN }, "streaming", true)
		advance(MIN)
		expect(times()).toMatchObject({ lastTurnMs: MIN, workMs: 31 * MIN })
	})

	it("a checkpoint saves the running stretch and keeps counting; idle has nothing to save", () => {
		const { turnClock, saved, advance, times } = clock()
		turnClock.sync("c1", undefined, "streaming", true)
		advance(3 * MIN)
		turnClock.checkpoint()
		expect(saved.at(-1)?.times).toEqual({ workMs: 3 * MIN, waitMs: 0, lastTurnMs: 3 * MIN })
		advance(MIN)
		expect(times().workMs).toBe(4 * MIN)
		end(turnClock)
		const count = saved.length
		advance(MIN)
		turnClock.checkpoint()
		expect(saved).toHaveLength(count)
	})

	it("formats seconds under a minute, minutes, hours with padded minutes, and days", () => {
		expect(formatTimeSpan(45_000)).toBe("45s")
		expect(formatTimeSpan(45 * MIN)).toBe("45m")
		expect(formatTimeSpan(103 * MIN)).toBe("1h43m")
		expect(formatTimeSpan(122 * MIN)).toBe("2h02m")
		expect(formatTimeSpan(27 * 60 * MIN)).toBe("1d03h")
		expect(formatTimeSpan(-5)).toBe("0s")
	})
})
