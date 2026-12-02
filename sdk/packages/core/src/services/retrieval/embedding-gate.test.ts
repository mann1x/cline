import { afterEach, describe, expect, it, vi } from "vitest";
import { embedTexts } from "./embedding-client";
import {
	__test__,
	acquireEmbedSlot,
	createEmbedPacer,
	dutyFor,
	embedGateState,
	LatencyRoom,
	pacedWait,
	readServerLoad,
	recentEmbedRequests,
	roomFromLoad,
} from "./embedding-gate";

afterEach(() => {
	__test__.gates.clear();
	__test__.recent.clear();
});

const limits = { perService: 1, max: 2 };

describe("the connection gate", () => {
	it("gives one service its share and keeps the other slot for another", async () => {
		const first = await acquireEmbedSlot("s", "library", limits);
		let second = false;
		const waiting = acquireEmbedSlot("s", "library", limits).then((release) => {
			second = true;
			return release;
		});
		// Memory gets the free slot while the Library's second request waits.
		const memory = await acquireEmbedSlot("s", "memory", limits);
		await Promise.resolve();
		expect(second).toBe(false);
		expect(embedGateState("s")).toMatchObject({ inFlight: 2, queued: 1 });
		first();
		const release = await waiting;
		expect(second).toBe(true);
		release();
		memory();
		expect(embedGateState("s")).toMatchObject({ inFlight: 0, queued: 0 });
	});

	it("puts a search's query ahead of the queue, within the total", async () => {
		const a = await acquireEmbedSlot("s", "library", limits);
		const b = await acquireEmbedSlot("s", "memory", limits);
		const order: string[] = [];
		const memory = acquireEmbedSlot("s", "memory", limits).then((r) => {
			order.push("memory");
			return r;
		});
		const query = acquireEmbedSlot("s", "query", limits).then((r) => {
			order.push("query");
			return r;
		});
		a();
		(await query)();
		b();
		(await memory)();
		expect(order).toEqual(["query", "memory"]);
	});

	it("drops a waiter whose run is aborted", async () => {
		const held = await acquireEmbedSlot("s", "library", limits);
		const stop = new AbortController();
		const waiting = acquireEmbedSlot("s", "library", limits, stop.signal);
		stop.abort(new Error("Paused"));
		await expect(waiting).rejects.toThrow("Paused");
		expect(embedGateState("s")?.queued).toBe(0);
		held();
	});

	it("holds embedTexts to the per-service share whatever its concurrency", async () => {
		let inFlight = 0;
		let peak = 0;
		const fetch = (async (_url: string, init: RequestInit) => {
			inFlight += 1;
			peak = Math.max(peak, inFlight);
			await new Promise((r) => setTimeout(r, 5));
			inFlight -= 1;
			const input = JSON.parse(String(init.body)).input as string[];
			return new Response(
				JSON.stringify({ data: input.map(() => ({ embedding: [1, 0] })) }),
				{ status: 200 },
			);
		}) as unknown as typeof globalThis.fetch;
		const result = await embedTexts(
			{ baseUrl: "http://e/v1", model: "m", connections: limits },
			["a", "b", "c", "d"],
			{ batchSize: 1, concurrency: 4, service: "library", fetch },
		);
		expect(result.vectors).toHaveLength(4);
		expect(peak).toBe(1);
		const records = recentEmbedRequests("http://e");
		expect(records).toHaveLength(4);
		expect(records[0]).toMatchObject({
			service: "library",
			texts: 1,
			chars: 1,
			ok: true,
		});
	});
});

describe("the embedder's load", () => {
	it("reads llama.cpp's metrics and slots", async () => {
		const fetch = (async (url: string) =>
			url.endsWith("/metrics")
				? new Response(
						"# HELP x\nllamacpp:requests_processing 2\nllamacpp:requests_deferred 0\n",
					)
				: new Response(
						JSON.stringify([{ id: 0 }, { id: 1 }, { id: 2 }]),
					)) as unknown as typeof globalThis.fetch;
		expect(await readServerLoad("http://e:38092/v1", { fetch })).toEqual({
			source: "llama.cpp",
			processing: 2,
			deferred: 0,
			slots: 3,
		});
	});

	it("asks the server, not a route pasted after it", async () => {
		const asked: string[] = [];
		const fetch = (async (url: string) => {
			asked.push(url);
			return url.endsWith("/metrics")
				? new Response(
						"llamacpp:requests_processing 0\nllamacpp:requests_deferred 0\n",
					)
				: new Response("[]");
		}) as unknown as typeof globalThis.fetch;
		expect(
			await readServerLoad("http://192.168.178.2:38092/embeddings", { fetch }),
		).toMatchObject({ source: "llama.cpp" });
		expect(asked[0]).toBe("http://192.168.178.2:38092/metrics");
	});

	it("is not known from a server without metrics", async () => {
		const fetch = (async () =>
			new Response("nope", {
				status: 404,
			})) as unknown as typeof globalThis.fetch;
		expect(await readServerLoad("http://e", { fetch })).toBeUndefined();
	});

	it("reads xOllama's GPU use where the model sits", async () => {
		const fetch = (async (url: string) =>
			url.endsWith("/api/xollama/system")
				? new Response(
						JSON.stringify({
							devices: [
								{ id: "0", pci_id: "a", util_pct: 85 },
								{ id: "1", pci_id: "b", util_pct: 5 },
							],
							models: [
								{ name: "qwen3-embedding:0.6b", devices: [{ id: "1" }] },
							],
						}),
					)
				: new Response("not found", {
						status: 404,
					})) as unknown as typeof globalThis.fetch;
		expect(
			await readServerLoad("http://x:11434/v1", {
				fetch,
				model: "qwen3-embedding:0.6b",
			}),
		).toEqual({ source: "xollama", gpuUtil: 5, loaded: true });
		// Not loaded: the busiest GPU is the cautious guess.
		expect(
			await readServerLoad("http://x:11434/v1", { fetch, model: "bge-m3" }),
		).toEqual({ source: "xollama", gpuUtil: 85, loaded: false });
	});

	it("is not told by stock Ollama", async () => {
		const fetch = (async (url: string) =>
			new Response(url.endsWith("/api/ps") ? "{}" : "404 page not found", {
				status: url.endsWith("/api/ps") ? 200 : 404,
			})) as unknown as typeof globalThis.fetch;
		expect(await readServerLoad("http://o:11434", { fetch })).toBeUndefined();
	});

	it("takes our own share off a busy GPU", () => {
		const load = { source: "xollama" as const, gpuUtil: 60, loaded: true };
		// With a request of ours running, its whole use is ours.
		expect(roomFromLoad(load, 1, 0.5)).toBe(1);
		// Between requests, our duty's share: 60 - 20 = 40% others'.
		expect(roomFromLoad(load, 0, 0.2)).toBeCloseTo(50 / 80);
		expect(roomFromLoad({ ...load, gpuUtil: 99 }, 0, 0)).toBe(0);
	});

	it("reads room from our own timings when the server tells nothing", () => {
		const timings = new LatencyRoom();
		for (let i = 0; i < 3; i += 1) timings.note(100, 1000);
		expect(timings.room).toBe(1);
		for (let i = 0; i < 10; i += 1) timings.note(300, 1000);
		expect(timings.room).toBe(0);
		expect(timings.slowdown).toBeGreaterThan(2.5);
	});

	it("does not read our own parallel requests as a slower embedder", () => {
		const timings = new LatencyRoom();
		for (let i = 0; i < 3; i += 1) timings.note(100, 1000, 1);
		// Three of ours together: each takes longer, though not three times.
		for (let i = 0; i < 10; i += 1) timings.note(220, 1000, 3);
		expect(timings.room).toBeCloseTo(1);
		// Back to one alone, as fast as before: no slowdown read from the three.
		for (let i = 0; i < 3; i += 1) timings.note(100, 1000, 1);
		expect(timings.room).toBeCloseTo(1);
		expect(timings.slowdown).toBeCloseTo(1);
	});

	it("counts only the others' requests against the room", () => {
		expect(
			roomFromLoad(
				{ source: "llama.cpp", processing: 1, deferred: 0, slots: 3 },
				1,
			),
		).toBe(1);
		expect(
			roomFromLoad(
				{ source: "llama.cpp", processing: 3, deferred: 0, slots: 3 },
				1,
			),
		).toBeCloseTo(1 / 3);
		expect(
			roomFromLoad(
				{ source: "llama.cpp", processing: 3, deferred: 2, slots: 3 },
				1,
			),
		).toBe(0);
	});

	it("reads one batch of ours as ours, though llama.cpp counts each text", () => {
		// pandorum, 2026-12-02: a 64-text request showed as 3 running, 61
		// deferred, and was taken for others' queue.
		expect(
			roomFromLoad(
				{ source: "llama.cpp", processing: 3, deferred: 61, slots: 3 },
				64,
			),
		).toBe(1);
		// Another client's 2 texts on top of ours.
		expect(
			roomFromLoad(
				{ source: "llama.cpp", processing: 3, deferred: 63, slots: 3 },
				64,
			),
		).toBeCloseTo(1 / 3);
	});

	it("counts a request's texts at the gate", async () => {
		const release = await acquireEmbedSlot(
			"t",
			"library",
			limits,
			undefined,
			64,
		);
		expect(embedGateState("t")?.inFlightTexts).toBe(64);
		release();
		expect(embedGateState("t")?.inFlightTexts).toBe(0);
	});
});

describe("pacing", () => {
	it("leaves High unpaced and paces the rest by duty", () => {
		expect(dutyFor("high", 0)).toBe(1);
		expect(dutyFor("normal", undefined)).toBe(0.5);
		expect(dutyFor("low", undefined)).toBe(0.25);
		expect(dutyFor("background", undefined)).toBeLessThan(0.25);
		expect(pacedWait(1000, 1)).toBe(0);
		expect(pacedWait(1000, 0.5)).toBe(1000);
		expect(pacedWait(1000, 0.25)).toBe(3000);
	});

	it("follows the load: Background from idle to almost High, all paced ones slow on stress", () => {
		expect(dutyFor("background", 1)).toBeGreaterThan(0.85);
		expect(dutyFor("background", 0)).toBeLessThan(0.05);
		expect(dutyFor("normal", 1)).toBe(0.5);
		expect(dutyFor("normal", 0)).toBeLessThan(0.05);
		expect(dutyFor("low", 0)).toBeLessThan(0.05);
	});

	it("reads a priority that follows a setting at each turn", async () => {
		let priority: "high" | "normal" = "high";
		const waits: number[] = [];
		const pacer = createEmbedPacer("http://e", () => priority, {
			monitor: false,
			sleep: async (ms) => {
				waits.push(ms);
			},
		});
		(await pacer.turn())();
		pacer.after(400);
		(await pacer.turn())();
		priority = "normal";
		pacer.after(400);
		(await pacer.turn())();
		expect(waits).toHaveLength(1);
		expect(waits[0]).toBeGreaterThan(300);
		expect(pacer.describe()).toMatch(/^Normal: sending 50%/);
		pacer.dispose();
	});

	it("paces a run's workers together, not each for itself", async () => {
		// pandorum, 2026-12-02: four workers each waited after their own
		// request while the next one sent; Normal ran back to back.
		const events: string[] = [];
		const pacer = createEmbedPacer("http://e", "normal", {
			monitor: false,
			sleep: async (ms) => {
				events.push(`wait ${ms > 0 ? "yes" : "no"}`);
			},
		});
		const fetch = (async (_url: string, init: RequestInit) => {
			events.push("send");
			await new Promise((r) => setTimeout(r, 20));
			const input = JSON.parse(String(init.body)).input as string[];
			return new Response(
				JSON.stringify({ data: input.map(() => ({ embedding: [1, 0] })) }),
				{ status: 200 },
			);
		}) as unknown as typeof globalThis.fetch;
		await embedTexts(
			{ baseUrl: "http://e/v1", model: "m", connections: limits },
			["a", "b", "c"],
			{ batchSize: 1, concurrency: 4, service: "library", pacer, fetch },
		);
		expect(events).toEqual(["send", "wait yes", "send", "wait yes", "send"]);
		pacer.dispose();
	});

	it("uses the run's connections: two in flight at High with 2 per service", async () => {
		// pandorum, 2026-12-02: 2 per service set, always 1 in flight.
		let inFlight = 0;
		let peak = 0;
		const pacer = createEmbedPacer("http://e", "high", {
			monitor: false,
			parallel: () => 2,
			sleep: async () => {},
		});
		const fetch = (async (_url: string, init: RequestInit) => {
			inFlight += 1;
			peak = Math.max(peak, inFlight);
			await new Promise((r) => setTimeout(r, 10));
			inFlight -= 1;
			const input = JSON.parse(String(init.body)).input as string[];
			return new Response(
				JSON.stringify({ data: input.map(() => ({ embedding: [1, 0] })) }),
				{ status: 200 },
			);
		}) as unknown as typeof globalThis.fetch;
		await embedTexts(
			{
				baseUrl: "http://e/v1",
				model: "m",
				connections: { perService: 2, max: 4 },
			},
			["a", "b", "c", "d"],
			{ batchSize: 1, concurrency: 4, service: "library", pacer, fetch },
		);
		expect(peak).toBe(2);
		pacer.dispose();
	});

	it("still paces each connection at Normal", async () => {
		const waits: number[] = [];
		const pacer = createEmbedPacer("http://e", "normal", {
			monitor: false,
			parallel: () => 2,
			sleep: async (ms) => {
				waits.push(ms);
			},
		});
		const a = await pacer.turn();
		const b = await pacer.turn();
		pacer.after(400);
		a();
		const c = await pacer.turn();
		expect(waits.length).toBe(1);
		expect(waits[0]).toBeGreaterThan(300);
		b();
		c();
		pacer.dispose();
	});

	it("uses one connection at Normal once the embedder is slow, all while it has room", async () => {
		const pacer = createEmbedPacer("http://e", "normal", {
			monitor: false,
			parallel: () => 3,
			sleep: async () => {},
		});
		const first = await Promise.all([pacer.turn(), pacer.turn(), pacer.turn()]);
		for (const end of first) end();
		// Others make it slow: three times its best, request after request.
		for (let i = 0; i < 3; i += 1) pacer.after(100, 1000);
		for (let i = 0; i < 10; i += 1) pacer.after(400, 1000);
		const one = await pacer.turn();
		let second = false;
		const waiting = pacer.turn().then((end) => {
			second = true;
			return end;
		});
		await new Promise((r) => setTimeout(r, 10));
		expect(second).toBe(false);
		one();
		(await waiting)();
		pacer.dispose();
	});

	it("holds a paced Library run while others fill the GPU, and goes on once they stop", async () => {
		vi.useFakeTimers();
		try {
			let util = 99;
			const fetch = (async (url: string) =>
				url.endsWith("/api/xollama/system")
					? new Response(
							JSON.stringify({
								devices: [{ id: "0", pci_id: "a", util_pct: util }],
								models: [{ name: "m", devices: [{ id: "0" }] }],
							}),
						)
					: new Response("no", {
							status: 404,
						})) as unknown as typeof globalThis.fetch;
			const pacer = createEmbedPacer(
				"http://hold-test:11434/v1",
				"background",
				{
					fetch,
					model: "m",
				},
			);
			await vi.advanceTimersByTimeAsync(10);
			let started = false;
			const turn = pacer.turn().then((end) => {
				started = true;
				return end;
			});
			await vi.advanceTimersByTimeAsync(20_000);
			expect(started).toBe(false);
			expect(pacer.describe()).toContain("99% busy with other work");
			util = 3;
			await vi.advanceTimersByTimeAsync(12_000);
			expect(started).toBe(true);
			(await turn)();
			pacer.dispose();
		} finally {
			vi.useRealTimers();
		}
	});

	it("gives up a held turn after its hold limit, for a task that must answer", async () => {
		vi.useFakeTimers();
		try {
			const fetch = (async (url: string) =>
				url.endsWith("/api/xollama/system")
					? new Response(
							JSON.stringify({
								devices: [{ id: "0", pci_id: "a", util_pct: 100 }],
								models: [{ name: "m", devices: [{ id: "0" }] }],
							}),
						)
					: new Response("no", {
							status: 404,
						})) as unknown as typeof globalThis.fetch;
			const pacer = createEmbedPacer("http://limit-test:11434/v1", "normal", {
				fetch,
				model: "m",
				holdLimitMs: 5000,
			});
			await vi.advanceTimersByTimeAsync(10);
			const outcome = pacer.turn().then(
				() => "sent",
				(error: Error) => error.name,
			);
			await vi.advanceTimersByTimeAsync(8000);
			expect(await outcome).toBe("EmbedHeldError");
			pacer.dispose();
		} finally {
			vi.useRealTimers();
		}
	});
});
