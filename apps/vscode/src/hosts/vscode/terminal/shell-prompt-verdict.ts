/**
 * Whether a finished command left its terminal at the shell's own prompt.
 *
 * VS Code reports a command finished when a prompt appears, and the Python
 * extension gives Python's interactive `>>>` prompt the same markers. On
 * pandorum (2026-12-08) `python - 'file.html'` started an interactive Python
 * that was reported as a finished, successful command; the next eleven
 * commands were typed into it.
 *
 * A PowerShell terminal with the exit-code reporter (powershell-profile.ts)
 * prints its marker at every prompt of its own. Once a terminal has printed
 * one, a command that ended normally without it ended at another program's
 * prompt. Before the first one nothing can be said: a PowerShell without
 * VS Code's integration never prints it.
 */

/** What the terminal process saw at the end of one command. */
export interface PromptCheck {
	/** It ended normally, markers and all, so the marker would have come with the prompt. */
	checkable: boolean
	/** The shell's exit-code marker came with this command's end. */
	shellMarkerSeen: boolean
}

export type PromptVerdict =
	/** The shell's own prompt: the terminal knows its marker now, if it did not. */
	| "shell"
	/** Another program's prompt holds the terminal. */
	| "foreign"
	/** Nothing to go on. */
	| "unknown"

export function judgeEndedPrompt(check: PromptCheck | undefined, shellMarkerSeenBefore: boolean): PromptVerdict {
	if (!check) {
		return "unknown"
	}
	if (check.shellMarkerSeen) {
		return "shell"
	}
	return check.checkable && shellMarkerSeenBefore ? "foreign" : "unknown"
}
