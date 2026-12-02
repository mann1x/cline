import type { McpServer } from "@shared/mcp"
import { describe, expect, it } from "vitest"
import { findReaServer, reverseEngineeringMode, reverseEngineeringPlan } from "../ReverseEngineeringSettings"

const server = (name: string, config = "{}", disabled = false): McpServer =>
	({ name, config, status: "connected", disabled }) as McpServer

describe("reverse engineering: leanrea or REA", () => {
	it("finds the REA server by name or by its package", () => {
		expect(findReaServer([server("github"), server("rea")])?.name).toBe("rea")
		expect(
			findReaServer([server("re-tools", JSON.stringify({ command: "npx", args: ["-y", "rea-agents", "--mcp"] }))])?.name,
		).toBe("re-tools")
		expect(findReaServer([server("github"), server("area51")])).toBeUndefined()
	})

	it("reads the mode from the skill and the server", () => {
		expect(reverseEngineeringMode(false, undefined)).toBe("off")
		expect(reverseEngineeringMode(true, server("rea", "{}", true))).toBe("leanrea")
		expect(reverseEngineeringMode(false, server("rea"))).toBe("rea")
		expect(reverseEngineeringMode(true, server("rea"))).toBe("both")
	})

	it("switches one on and the other off", () => {
		expect(reverseEngineeringPlan("leanrea", server("rea"))).toEqual({ skillOn: true, reaDisabled: true })
		expect(reverseEngineeringPlan("rea", server("rea", "{}", true))).toEqual({ skillOn: false, reaDisabled: false })
		expect(reverseEngineeringPlan("off", server("rea"))).toEqual({ skillOn: false, reaDisabled: true })
		expect(reverseEngineeringPlan("leanrea", undefined)).toEqual({ skillOn: true })
	})
})
