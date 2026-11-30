import { describe, expect, it } from "vitest"
import { agentWindowLine } from "./AgentsTab"

const profile = (providerConfig: Record<string, unknown>, apiProvider = "ollama") => ({
	name: "lappy",
	updatedAt: 1,
	snapshot: { global: {}, mode: { apiProvider }, providerConfig },
})

describe("the window an agent runs at, under Runs on", () => {
	it("is the session's when the agent runs on the session's model", () => {
		expect(agentWindowLine(undefined).text).toBe("Agents run at the session's context window.")
	})

	it("is the profile's own window, wherever the profile filed it", () => {
		expect(agentWindowLine(profile({ contextWindow: 262_144 }))).toMatchObject({
			window: 262_144,
			providerId: "ollama",
			text: "Agents run at 262,144 tokens, this profile's context window.",
		})
		expect(agentWindowLine(profile({ modelOverrides: { contextWindow: 131_072 } })).window).toBe(131_072)
	})

	it("says an Ollama profile without a window runs at the model's declared one", () => {
		const line = agentWindowLine(profile({}))
		expect(line.window).toBeUndefined()
		expect(line.text).toContain("32,768 when it declares none")
	})
})
