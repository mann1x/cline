import { describe, expect, it } from "vitest"
import { mentionRegexGlobal } from "./context-mentions"

function mentions(text: string): string[] {
	return [...text.matchAll(mentionRegexGlobal)].map((match) => match[1])
}

describe("mentionRegex", () => {
	it("matches @debug as a whole word, beside the other word mentions", () => {
		expect(mentions("why does this crash? @debug")).toEqual(["debug"])
		expect(mentions("@debug, @terminal and @problems.")).toEqual(["debug", "terminal", "problems"])
	})

	it("does not match words that only start with debug", () => {
		expect(mentions("see @debugger and @debug_log")).toEqual([])
	})
})
