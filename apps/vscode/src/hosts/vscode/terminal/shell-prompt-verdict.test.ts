import { describe, expect, it } from "vitest"
import { judgeEndedPrompt } from "./shell-prompt-verdict"

describe("which prompt a finished command ended at", () => {
	it("is the shell's when the shell's marker came with the end", () => {
		expect(judgeEndedPrompt({ checkable: true, shellMarkerSeen: true }, false)).toBe("shell")
		expect(judgeEndedPrompt({ checkable: false, shellMarkerSeen: true }, true)).toBe("shell")
	})

	it("is another program's when a terminal that prints the marker ended a command without it", () => {
		// pandorum, 2026-12-08: `python - 'file.html'` in a terminal that had
		// already run commands and printed the marker at each of them.
		expect(judgeEndedPrompt({ checkable: true, shellMarkerSeen: false }, true)).toBe("foreign")
	})

	it("says nothing for a terminal that has never printed the marker", () => {
		// A PowerShell without VS Code's integration, or another shell: no
		// marker ever, so its absence means nothing.
		expect(judgeEndedPrompt({ checkable: true, shellMarkerSeen: false }, false)).toBe("unknown")
	})

	it("says nothing for an end that would not carry the marker", () => {
		// Interrupted, unobserved, ended by a timing heuristic: the prompt may
		// never have been printed.
		expect(judgeEndedPrompt({ checkable: false, shellMarkerSeen: false }, true)).toBe("unknown")
		expect(judgeEndedPrompt(undefined, true)).toBe("unknown")
	})
})
