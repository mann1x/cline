/**
 * The task header's time line: where a conversation's time went.
 *
 * - last turn: the newest run's working time, from the message that started
 *   it until it stopped (answers, approvals and automatic continues stay
 *   inside it), without the time it waited on the person;
 * - working: every run's working time, summed the same way;
 * - waiting: the time a run waited on the person (an approval, a question);
 *   an idle conversation counts nothing;
 * - total: working + waiting.
 *
 * The extension keeps the sums (saved with the conversation, so a resume
 * carries them on) and says which one is running since when; the webview
 * adds the running stretch as it redraws.
 */

export interface TurnClockSnapshot {
	workMs: number
	waitMs: number
	lastTurnMs: number
	/** Which sum is running now, from `since`; "off" while nothing counts. */
	mode: "work" | "wait" | "off"
	since: number
}

export interface TurnTimes {
	lastTurnMs: number
	workMs: number
	waitMs: number
	totalMs: number
}

/** The four figures at `now`, the running stretch included. */
export function liveTurnTimes(snapshot: TurnClockSnapshot, now: number): TurnTimes {
	const running = snapshot.mode === "off" ? 0 : Math.max(0, now - snapshot.since)
	const workMs = snapshot.workMs + (snapshot.mode === "work" ? running : 0)
	const waitMs = snapshot.waitMs + (snapshot.mode === "wait" ? running : 0)
	return {
		lastTurnMs: snapshot.lastTurnMs + (snapshot.mode === "work" ? running : 0),
		workMs,
		waitMs,
		totalMs: workMs + waitMs,
	}
}

/** 45s under a minute, 45m, 1h43m, 2h02m, and 1d03h past a day. */
export function formatTimeSpan(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000))
	if (seconds < 60) return `${seconds}s`
	const minutes = Math.floor(seconds / 60)
	if (minutes < 60) return `${minutes}m`
	const hours = Math.floor(minutes / 60)
	if (hours < 24) return `${hours}h${String(minutes % 60).padStart(2, "0")}m`
	const days = Math.floor(hours / 24)
	return `${days}d${String(hours % 24).padStart(2, "0")}h`
}
