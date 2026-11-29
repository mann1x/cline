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
	}
}

describe("the task header's time line", () => {
	it("splits working from waiting; an approval inside a turn is waiting, not the turn's", () => {
		const { turnClock, advance, at } = clock()
		turnClock.sync("c1", undefined, "idle")
		advance(2 * MIN) // the person writes
		turnClock.phase("streaming", "c1")
		advance(5 * MIN)
		turnClock.phase("awaiting_approval", "c1")
		advance(3 * MIN) // the person reads the approval
		turnClock.phase("streaming", "c1")
		advance(4 * MIN)
		turnClock.phase("completed", "c1")
		expect(liveTurnTimes(turnClock.snapshot()!, at())).toEqual({
			lastTurnMs: 9 * MIN,
			workMs: 9 * MIN,
			waitMs: 5 * MIN,
			totalMs: 14 * MIN,
		})
		// The next message starts a new turn.
		advance(MIN)
		turnClock.phase("streaming", "c1")
		advance(2 * MIN)
		expect(liveTurnTimes(turnClock.snapshot()!, at())).toMatchObject({
			lastTurnMs: 2 * MIN,
			workMs: 11 * MIN,
			waitMs: 6 * MIN,
		})
	})

	it("saves on each change and on leaving, and goes on from what was saved when opened again", () => {
		const { turnClock, saved, advance, at } = clock()
		turnClock.sync("c1", { workMs: 10 * MIN, waitMs: 20 * MIN, lastTurnMs: 4 * MIN }, "completed")
		advance(MIN)
		turnClock.phase("streaming", "c1")
		expect(saved.at(-1)).toEqual({ taskId: "c1", times: { workMs: 10 * MIN, waitMs: 21 * MIN, lastTurnMs: 0 } })
		advance(MIN)
		turnClock.sync("c2", undefined, "idle")
		expect(saved.at(-1)).toEqual({ taskId: "c1", times: { workMs: 11 * MIN, waitMs: 21 * MIN, lastTurnMs: MIN } })
		expect(liveTurnTimes(turnClock.snapshot()!, at()).totalMs).toBe(0)
	})

	it("takes no phase meant for another conversation", () => {
		const { turnClock, saved, advance, at } = clock()
		turnClock.sync("c1", { workMs: 0, waitMs: 0, lastTurnMs: 7 * MIN }, "completed")
		// A new conversation starts working before the clock follows it.
		turnClock.phase("streaming", "c2")
		advance(MIN)
		expect(saved).toHaveLength(0)
		expect(liveTurnTimes(turnClock.snapshot()!, at())).toMatchObject({ lastTurnMs: 7 * MIN, workMs: 0, waitMs: MIN })
	})

	it("a conversation opened already working starts a new turn", () => {
		const { turnClock, advance, at } = clock()
		turnClock.sync("c1", { workMs: 30 * MIN, waitMs: 0, lastTurnMs: 12 * MIN }, "streaming")
		advance(MIN)
		expect(liveTurnTimes(turnClock.snapshot()!, at())).toMatchObject({ lastTurnMs: MIN, workMs: 31 * MIN })
	})

	it("a checkpoint saves the running stretch and keeps counting", () => {
		const { turnClock, saved, advance, at } = clock()
		turnClock.sync("c1", undefined, "streaming")
		advance(3 * MIN)
		turnClock.checkpoint()
		expect(saved.at(-1)?.times).toEqual({ workMs: 3 * MIN, waitMs: 0, lastTurnMs: 3 * MIN })
		advance(MIN)
		expect(liveTurnTimes(turnClock.snapshot()!, at()).workMs).toBe(4 * MIN)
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
