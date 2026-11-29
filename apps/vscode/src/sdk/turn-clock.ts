import type { TurnPhase } from "@shared/ExtensionMessage"
import type { TurnClockSnapshot } from "@shared/turn-clock"

/** What is saved with a conversation, and read back when it is opened again. */
export interface SavedTurnTimes {
	workMs: number
	waitMs: number
	lastTurnMs: number
}

/** A run asking the person something: the time is theirs, not the run's. */
const WAITING_PHASES: ReadonlySet<TurnPhase> = new Set(["awaiting_approval", "awaiting_followup"])

/**
 * The time line's sums for the conversation on screen (see shared/turn-clock.ts).
 *
 * A turn is one run: from the message that starts it (the session going from
 * idle to running) until it stops. Inside it, an approval or a question is
 * waiting on the person; the rest is working, the automatic continues
 * included. No run, nothing counts: an idle conversation is not waiting on
 * anyone. Each change and leaving the conversation save the sums.
 */
export class TurnClock {
	private taskId: string | undefined
	private times: SavedTurnTimes = { workMs: 0, waitMs: 0, lastTurnMs: 0 }
	private isRunning = false
	private phaseNow: TurnPhase = "idle"
	private mode: TurnClockSnapshot["mode"] = "off"
	private since = 0

	constructor(
		private readonly save: (taskId: string, times: SavedTurnTimes) => void,
		private readonly now: () => number = Date.now,
	) {}

	/**
	 * The conversation on screen, with what was saved for it. Opening another
	 * one saves the one left; the same one goes on counting.
	 */
	sync(taskId: string | undefined, saved: Partial<SavedTurnTimes> | undefined, phase: TurnPhase, isRunning: boolean): void {
		if (taskId === this.taskId) return
		this.leave()
		if (!taskId) return
		this.taskId = taskId
		this.times = {
			workMs: saved?.workMs ?? 0,
			waitMs: saved?.waitMs ?? 0,
			lastTurnMs: saved?.lastTurnMs ?? 0,
		}
		this.phaseNow = phase
		this.isRunning = isRunning
		// Opened already running (a new conversation, a resume that starts at once): a new turn.
		if (isRunning) this.times.lastTurnMs = 0
		this.mode = this.modeNow()
		this.since = this.now()
	}

	/** The turn phase changed, in `taskId`; a phase for another conversation changes nothing here. */
	phase(phase: TurnPhase, taskId: string | undefined): void {
		if (!this.taskId || taskId !== this.taskId) return
		this.phaseNow = phase
		this.update()
	}

	/** The session started or stopped running, in `taskId`. Starting is a new turn. */
	running(isRunning: boolean, taskId: string | undefined): void {
		if (!this.taskId || taskId !== this.taskId) return
		if (isRunning === this.isRunning) return
		this.isRunning = isRunning
		if (isRunning) {
			this.accrue()
			this.times.lastTurnMs = 0
		}
		this.update(isRunning)
	}

	/** Saves the sums as they stand, the running stretch included, and goes on. */
	checkpoint(): void {
		if (!this.taskId || this.mode === "off") return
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

	private modeNow(): TurnClockSnapshot["mode"] {
		if (!this.isRunning) return "off"
		return WAITING_PHASES.has(this.phaseNow) ? "wait" : "work"
	}

	private update(force = false): void {
		const mode = this.modeNow()
		if (mode === this.mode && !force) return
		this.accrue()
		this.mode = mode
		if (this.taskId) this.save(this.taskId, { ...this.times })
	}

	private accrue(): void {
		const now = this.now()
		const elapsed = Math.max(0, now - this.since)
		if (this.mode === "work") {
			this.times.workMs += elapsed
			this.times.lastTurnMs += elapsed
		} else if (this.mode === "wait") {
			this.times.waitMs += elapsed
		}
		this.since = now
	}
}
