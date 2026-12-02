import { describe, expect, it } from "vitest"
import { summarizeEmbedRequests } from "./retrieval-status"

const request = (at: number, tookMs: number, extra: Record<string, unknown> = {}) => ({
	at,
	service: "library" as const,
	texts: 64,
	chars: 64_000,
	waitedMs: 0,
	tookMs,
	ok: true,
	...extra,
})

describe("the embedder's recent requests, summed up", () => {
	it("gives the usual and the slowest times, the speed and the throughput", () => {
		const now = 100_000
		const requests = [
			request(now - 9000, 1000, { tokens: 16_000 }),
			request(now - 6000, 1000, { tokens: 16_000 }),
			request(now - 3000, 2000, { waitedMs: 500, tokens: 16_000 }),
			request(now, 4000, { ok: false, error: "fetch failed" }),
		]
		const summary = summarizeEmbedRequests(requests, now)
		expect(summary).toMatchObject({ count: 4, failed: 1, medianMs: 1000, p90Ms: 2000 })
		// 192,000 characters in 4 s of requests.
		expect(summary?.charsPerSecond).toBe(48_000)
		expect(summary?.tokensPerSecond).toBe(12_000)
		// 192 texts over the 10 s since the first request was sent.
		expect(summary?.textsPerSecond).toBe(19.2)
		expect(summary?.meanWaitMs).toBe(125)
	})

	it("leaves out what is older than five minutes", () => {
		expect(summarizeEmbedRequests([request(0, 1000)], 6 * 60_000)).toBeUndefined()
	})
})
