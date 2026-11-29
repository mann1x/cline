import { formatTimeSpan, liveTurnTimes } from "@shared/turn-clock"
import { useEffect, useState } from "react"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useExtensionState } from "@/context/ExtensionStateContext"

/** How often the line is redrawn while it runs: often enough to follow, lazy enough to be free. */
export const TURN_CLOCK_REDRAW_MS = 10_000

/**
 * The task header's time line: last turn / working / waiting / total
 * (shared/turn-clock.ts). The extension keeps the sums and says which one is
 * running; this adds the running stretch each redraw.
 */
export function TurnClockLine() {
	const { turnClock } = useExtensionState()
	const [now, setNow] = useState(() => Date.now())
	const running = !!turnClock && turnClock.mode !== "off"
	useEffect(() => {
		setNow(Date.now())
		if (!running) return
		const timer = setInterval(() => setNow(Date.now()), TURN_CLOCK_REDRAW_MS)
		return () => clearInterval(timer)
	}, [running, turnClock])
	if (!turnClock) return null
	const times = liveTurnTimes(turnClock, now)
	return (
		<Tooltip>
			<TooltipTrigger asChild>
				<span
					aria-label="Time: last turn, working, waiting, total"
					className="mx-1 shrink-0 text-xs tabular-nums opacity-80 cursor-help whitespace-nowrap"
					data-testid="turn-clock">
					{formatTimeSpan(times.lastTurnMs)} / {formatTimeSpan(times.workMs)} / {formatTimeSpan(times.waitMs)} /{" "}
					{formatTimeSpan(times.totalMs)}
				</span>
			</TooltipTrigger>
			<TooltipContent className="max-w-72" side="bottom">
				<div className="flex flex-col gap-1 text-xs">
					<div>
						<b>Last turn {formatTimeSpan(times.lastTurnMs)}</b>: the newest turn, from your message to its end,
						without the time it waited on you (an approval or a question).
					</div>
					<div>
						<b>Working {formatTimeSpan(times.workMs)}</b>: every turn, summed the same way.
					</div>
					<div>
						<b>Waiting {formatTimeSpan(times.waitMs)}</b>: the time it waited on you (an approval, a question, your
						next message) while the conversation was open.
					</div>
					<div>
						<b>Total {formatTimeSpan(times.totalMs)}</b>: working and waiting together. Kept with the conversation, so
						a resume goes on from here; time it was closed does not count.
					</div>
				</div>
			</TooltipContent>
		</Tooltip>
	)
}
