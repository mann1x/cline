import type { RetrievalEmbedderMonitor } from "@shared/retrieval-status"
import { describe, expect, it } from "vitest"
import { embedderAdvice, embedderState } from "../EmbedderMonitor"

const base: RetrievalEmbedderMonitor = {
	baseUrl: "http://e:38092",
	model: "qwen3-embedding-0.6b",
	reachable: true,
	source: "llama.cpp",
	processing: 0,
	deferred: 0,
	slots: 3,
	ours: { inFlight: 0, texts: 0, queued: 0, byService: {} },
	requests: [],
}

describe("the embedder monitor", () => {
	it("reads a batch of this window's as its own work, not a queue", () => {
		const ours = {
			...base,
			processing: 3,
			deferred: 61,
			ours: { inFlight: 1, texts: 64, queued: 0, byService: { library: 1 } },
		}
		expect(embedderState(ours)).toEqual({ label: "working for this window", tone: "good" })
		expect(embedderAdvice(ours)).toBeUndefined()
	})

	it("says others queue in front when they do", () => {
		const queued = { ...base, processing: 3, deferred: 20 }
		expect(embedderState(queued).label).toBe("queued")
		expect(embedderAdvice(queued)).toMatch(/Other clients have 23 texts/)
	})

	it("says the embedder does not answer, and what that costs", () => {
		const down = { ...base, reachable: false, source: "none" as const }
		expect(embedderState(down)).toEqual({ label: "not answering", tone: "bad" })
		expect(embedderAdvice(down)).toMatch(/fall back to keywords/)
	})

	it("points at the connection limits when requests wait longer than they run", () => {
		const held = {
			...base,
			performance: {
				count: 10,
				failed: 0,
				medianMs: 400,
				p90Ms: 600,
				charsPerSecond: 50_000,
				textsPerSecond: 20,
				meanWaitMs: 1500,
				spanMs: 60_000,
			},
		}
		expect(embedderAdvice(held)).toMatch(/connection limits/)
	})
})
