import { afterEach, describe, expect, it } from "vitest";
import { embedTexts } from "./embedding-client";
import {
	__test__,
	acquireEmbedSlot,
	createEmbedPacer,
	dutyFor,
	embedGateState,
	pacedWait,
	readServerLoad,
	roomFromLoad,
} from "./embedding-gate";

afterEach(() => {
	__test__.gates.clear();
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
			processing: 2,
			deferred: 0,
			slots: 3,
		});
	});

	it("is not known from a server without metrics", async () => {
		const fetch = (async () =>
			new Response("nope", {
				status: 404,
			})) as unknown as typeof globalThis.fetch;
		expect(await readServerLoad("http://e", { fetch })).toBeUndefined();
	});

	it("counts only the others' requests against the room", () => {
		expect(roomFromLoad({ processing: 1, deferred: 0, slots: 3 }, 1)).toBe(1);
		expect(
			roomFromLoad({ processing: 3, deferred: 0, slots: 3 }, 1),
		).toBeCloseTo(1 / 3);
		expect(roomFromLoad({ processing: 3, deferred: 2, slots: 3 }, 1)).toBe(0);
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

	it("reads a priority that follows a setting at each wait", async () => {
		let priority: "high" | "normal" = "high";
		const waits: number[] = [];
		const pacer = createEmbedPacer("http://e", () => priority, {
			monitor: false,
			sleep: async (ms) => {
				waits.push(ms);
			},
		});
		await pacer.after(400);
		priority = "normal";
		await pacer.after(400);
		expect(waits).toEqual([400]);
		expect(pacer.describe()).toMatch(/^Normal: sending 50%/);
		pacer.dispose();
	});
});
