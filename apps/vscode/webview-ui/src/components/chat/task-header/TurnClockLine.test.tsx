import { act, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { TURN_CLOCK_REDRAW_MS, TurnClockLine } from "./TurnClockLine"

const mocks = vi.hoisted(() => ({ state: {} as Record<string, unknown> }))
vi.mock("@/context/ExtensionStateContext", () => ({ useExtensionState: () => mocks.state }))

const MIN = 60_000

describe("the task header's time line", () => {
	beforeEach(() => {
		vi.useFakeTimers()
		vi.setSystemTime(10 * MIN)
	})
	afterEach(() => {
		vi.useRealTimers()
	})

	it("shows last turn / working / waiting / total, and redraws the running one", () => {
		mocks.state = {
			turnClock: { workMs: 103 * MIN, waitMs: 122 * MIN, lastTurnMs: 45 * MIN - 30_000, mode: "work", since: 10 * MIN },
		}
		render(<TurnClockLine />)
		expect(screen.getByTestId("turn-clock").textContent).toBe("44m / 1h43m / 2h02m / 3h45m")
		act(() => {
			vi.advanceTimersByTime(TURN_CLOCK_REDRAW_MS * 6)
		})
		expect(screen.getByTestId("turn-clock").textContent).toBe("45m / 1h44m / 2h02m / 3h46m")
	})

	it("shows nothing without a conversation", () => {
		mocks.state = {}
		const { container } = render(<TurnClockLine />)
		expect(container.textContent).toBe("")
	})
})
