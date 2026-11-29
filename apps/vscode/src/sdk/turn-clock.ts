import type { TurnPhase } from "@shared/ExtensionMessage"
import type { TurnClockSnapshot } from "@shared/turn-clock"

/** What is saved with a conversation, and read back when it is opened again. */
export interface SavedTurnTimes {
	workMs: number
	waitMs: number
	lastTurnMs: number
}

/**
 * The time line's sums for the conversation on screen (see shared/turn-clock.ts).
 *
 * Fed by the turn phase: "streaming" is working, every other phase is waiting
 * on the person. Work after a wait that was not an approval starts a new
 * turn; work after an approval goes on with the same one, so the approval's
 * time is waiting, not the turn's. Each change between working and waiting,
 * and leaving the conversation, saves the sums.
 */
export class TurnClock {
	private taskId: string | undefined
	private times: SavedTurnTimes = { workMs: 0, waitMs: 0, lastTurnMs: 0 }
	private mode: "work" | "wait" = "wait"
	private since = 0
	private lastPhase: TurnPhase = "idle"

	constructor(
		private readonly save: (taskId: string, times: SavedTurnTimes) => void,
		private readonly now: () => number = Date.now,
	) {}

	/**
	 * The conversation on screen, with what was saved for it. Opening another
	 * one saves the one left; the same one goes on counting.
	 */
	sync(taskId: string | undefined, saved: Partial<SavedTurnTimes> | undefined, phase: TurnPhase): void {
		if (taskId === this.taskId) return
		this.leave()
		if (!taskId) return
		this.taskId = taskId
		this.times = {
			workMs: saved?.workMs ?? 0,
			waitMs: saved?.waitMs ?? 0,
			lastTurnMs: saved?.lastTurnMs ?? 0,
		}
		this.lastPhase = phase
		this.mode = phase === "streaming" ? "work" : "wait"
		// Opened already working (a resume that starts at once): a new turn.
		if (this.mode === "work") this.times.lastTurnMs = 0
		this.since = this.now()
	}

	/**
	 * The turn phase changed, in `taskId`. A phase for another conversation
	 * (a new one starting before the clock has followed it) changes nothing
	 * here: the next sync opens that one in its phase.
	 */
	phase(phase: TurnPhase, taskId: string | undefined): void {
		if (!this.taskId || taskId !== this.taskId) return
		const previous = this.lastPhase
		this.lastPhase = phase
		const mode = phase === "streaming" ? "work" : "wait"
		if (mode === this.mode) return
		this.accrue()
		// A new turn, unless the work goes on after an approval.
		if (mode === "work" && previous !== "awaiting_approval") this.times.lastTurnMs = 0
		this.mode = mode
		this.save(this.taskId, { ...this.times })
	}

	/** Saves the sums as they stand, the running stretch included, and goes on. */
	checkpoint(): void {
		if (!this.taskId) return
		this.accrue()
		this.save(this.taskId, { ...this.times })
	}

	/** Leaving the conversation: its sums are saved and stop. */
	leave(): void {
		if (!this.taskId) return
		this.accrue()
		this.save(this.taskId, { ...this.times })
		this.taskId = undefined
	}

	snapshot(): TurnClockSnapshot | undefined {
		if (!this.taskId) return undefined
		return { ...this.times, mode: this.mode, since: this.since }
	}

	private accrue(): void {
		const now = this.now()
		const elapsed = Math.max(0, now - this.since)
		if (this.mode === "work") {
			this.times.workMs += elapsed
			this.times.lastTurnMs += elapsed
		} else {
			this.times.waitMs += elapsed
		}
		this.since = now
	}
}
