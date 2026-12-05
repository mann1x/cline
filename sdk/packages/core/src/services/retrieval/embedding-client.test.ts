import { beforeEach, describe, expect, it } from "vitest";
import {
	embedTexts,
	isInputTooLarge,
	RetrievalEndpointError,
	rerankDocuments,
	resolveRetrievalBaseUrl,
} from "./embedding-client";
import { knownRerankLimits, resetRerankLimits } from "./rerank-limits";

const endpoint = { baseUrl: "http://host:1", model: "embed" };

type Call = {
	url: string;
	body: Record<string, unknown>;
	headers: Record<string, string>;
};
function stub(
	answer: (call: Call, n: number) => { status?: number; json?: unknown },
) {
	const calls: Call[] = [];
	const fetchStub = (async (url: string, init: RequestInit) => {
		// The reranker's limits are asked for once (rerank-limits.ts); a
		// server that does not say answers 404, and it is not a call here.
		if (/\/(props|models|info|tokenize)$/.test(url)) {
			return new Response("{}", { status: 404 });
		}
		const call = {
			url,
			body: JSON.parse(String(init.body)),
			headers: init.headers as Record<string, string>,
		};
		calls.push(call);
		const { status = 200, json } = answer(call, calls.length);
		return new Response(JSON.stringify(json ?? {}), { status });
	}) as unknown as typeof fetch;
	return { calls, fetch: fetchStub };
}

/** A vector that names its text, so order can be checked. */
const vectorOf = (text: string) => [text.length, text.charCodeAt(0) || 0];
const embedAnswer = (call: Call, shuffle = false) => {
	const data = (call.body.input as string[]).map((text, index) => ({
		index,
		embedding: vectorOf(text),
	}));
	return { json: { model: "served", data: shuffle ? data.reverse() : data } };
};

describe("resolveRetrievalBaseUrl", () => {
	it("adds /v1 only when the URL has no path", () => {
		expect(resolveRetrievalBaseUrl("http://h:1")).toBe("http://h:1/v1");
		expect(resolveRetrievalBaseUrl("http://h:1/")).toBe("http://h:1/v1");
		expect(resolveRetrievalBaseUrl("http://h:1/v1/")).toBe("http://h:1/v1");
		expect(resolveRetrievalBaseUrl("http://h:1/v1/embeddings")).toBe(
			"http://h:1/v1",
		);
		expect(resolveRetrievalBaseUrl("http://h:1/v1/rerank/")).toBe(
			"http://h:1/v1",
		);
		expect(resolveRetrievalBaseUrl("http://h:1/embeddings")).toBe(
			"http://h:1/v1",
		);
		expect(resolveRetrievalBaseUrl("https://h/api/v3")).toBe(
			"https://h/api/v3",
		);
		expect(() => resolveRetrievalBaseUrl(" ")).toThrow(RetrievalEndpointError);
		expect(() => resolveRetrievalBaseUrl("nonsense")).toThrow("Not a URL");
	});
});

describe("embedTexts", () => {
	it("keeps the order of the texts across batches, whatever order the server answers in", async () => {
		const texts = ["a", "bb", "ccc", "dddd", "eeeee"];
		const { calls, fetch } = stub((call) => embedAnswer(call, true));
		const result = await embedTexts(endpoint, texts, {
			batchSize: 2,
			concurrency: 0,
			fetch,
		});
		expect(calls).toHaveLength(3);
		expect(calls[0].url).toBe("http://host:1/v1/embeddings");
		expect(result.vectors.map((v) => v[0])).toEqual([1, 2, 3, 4, 5]);
		expect(result.dimension).toBe(2);
		expect(result.model).toBe("served");
	});

	it("puts the prefix in front of every text and sends the key", async () => {
		const { calls, fetch } = stub((call) => embedAnswer(call));
		await embedTexts({ ...endpoint, apiKey: "k" }, ["x"], {
			prefix: "query: ",
			fetch,
		});
		expect(calls[0].body).toEqual({ model: "embed", input: ["query: x"] });
		expect(calls[0].headers.authorization).toBe("Bearer k");
	});

	it("asks again when the server is busy, and not when the request is wrong", async () => {
		const busy = stub((call, n) =>
			n < 3 ? { status: 503, json: { error: "loading" } } : embedAnswer(call),
		);
		const result = await embedTexts(endpoint, ["x"], {
			fetch: busy.fetch,
			retryDelayMs: 1,
		});
		expect(busy.calls).toHaveLength(3);
		expect(result.vectors).toHaveLength(1);

		const wrong = stub(() => ({
			status: 400,
			json: { error: "no such model" },
		}));
		await expect(
			embedTexts(endpoint, ["x"], { fetch: wrong.fetch, retryDelayMs: 1 }),
		).rejects.toThrow("answered 400");
		expect(wrong.calls).toHaveLength(1);
	});

	it("gives up on a server that stays busy, with its answer", async () => {
		const { calls, fetch } = stub(() => ({ status: 429 }));
		await expect(
			embedTexts(endpoint, ["x"], { fetch, retryDelayMs: 1, maxAttempts: 3 }),
		).rejects.toMatchObject({ status: 429 });
		expect(calls).toHaveLength(3);
	});

	it("refuses a short answer and vectors of differing length", async () => {
		const short = stub(() => ({
			json: { data: [{ index: 0, embedding: [1] }] },
		}));
		await expect(
			embedTexts(endpoint, ["a", "b"], { fetch: short.fetch }),
		).rejects.toThrow("1 embeddings for 2 texts");

		const ragged = stub(() => ({
			json: {
				data: [
					{ index: 0, embedding: [1, 2] },
					{ index: 1, embedding: [1] },
				],
			},
		}));
		await expect(
			embedTexts(endpoint, ["a", "b"], { fetch: ragged.fetch }),
		).rejects.toThrow("differing or zero length");
	});

	it("returns nothing for no texts without calling the server", async () => {
		const { calls, fetch } = stub(() => ({}));
		expect(await embedTexts(endpoint, [], { fetch })).toEqual({
			vectors: [],
			dimension: 0,
		});
		expect(calls).toHaveLength(0);
	});
});

describe("rerankDocuments", () => {
	beforeEach(() => resetRerankLimits());

	it("returns one score per document in the order given, across batches", async () => {
		const documents = ["a", "bb", "ccc"];
		const { calls, fetch } = stub((call) => ({
			json: {
				// Sorted by relevance, as real servers answer.
				results: (call.body.documents as string[])
					.map((text, index) => ({ index, relevance_score: text.length }))
					.reverse(),
			},
		}));
		const scores = await rerankDocuments(endpoint, "q", documents, {
			batchSize: 2,
			fetch,
		});
		expect(scores).toEqual([1, 2, 3]);
		expect(calls[0].url).toBe("http://host:1/v1/rerank");
		expect(calls[0].body).toEqual({
			model: "embed",
			query: "q",
			documents: ["a", "bb"],
			top_n: 2,
		});
	});

	it("reads a bare array of index and score", async () => {
		const { fetch } = stub(() => ({
			json: [
				{ index: 1, score: 0.9 },
				{ index: 0, score: 0.1 },
			],
		}));
		expect(await rerankDocuments(endpoint, "q", ["a", "b"], { fetch })).toEqual(
			[0.1, 0.9],
		);
	});

	it("refuses an answer that does not score every document once", async () => {
		const { fetch } = stub(() => ({
			json: {
				results: [
					{ index: 0, relevance_score: 1 },
					{ index: 0, relevance_score: 2 },
				],
			},
		}));
		await expect(
			rerankDocuments(endpoint, "q", ["a", "b"], { fetch }),
		).rejects.toThrow("malformed score");
	});

	it("does not retry a size refusal as busy, and sends it again cut to the size it names", async () => {
		// llama.cpp answers 500 for this; it is the request that is wrong.
		const sent: Array<{ query: string; documents: string[] }> = [];
		const send = (async (url: string, init: RequestInit) => {
			if (!url.endsWith("/rerank")) return new Response("{}", { status: 404 });
			sent.push(JSON.parse(String(init.body)));
			return new Response(
				'{"error":{"code":500,"message":"input (543 tokens) is too large to process. increase the physical batch size (current batch size: 512)"}}',
				{ status: 500 },
			);
		}) as typeof fetch;
		const long = "word ".repeat(1000);
		const error = await rerankDocuments(endpoint, "q", [long], {
			fetch: send,
			retryDelayMs: 1,
		}).catch((caught) => caught);
		// Sent whole, then cut to the 512 tokens named, then shorter each time
		// the same refusal comes back ("543 tokens" for ever fewer characters
		// lowers the ratio), until three refusals give up.
		expect(sent).toHaveLength(4);
		expect(sent[0].documents[0]).toBe(long);
		expect(sent[1].documents[0].length).toBeLessThan(1200);
		expect(sent[2].documents[0].length).toBeLessThan(
			sent[1].documents[0].length,
		);
		expect(sent[3].documents[0].length).toBeLessThan(
			sent[2].documents[0].length,
		);
		expect(knownRerankLimits(endpoint)?.windowTokens).toBe(512);
		expect(isInputTooLarge(error)).toBe(true);
		expect(isInputTooLarge(new Error("too large"))).toBe(false);
	});

	it("cuts each pair to the window the server reports, at the ratio its tokenizer measures", async () => {
		// solidpc's jina-reranker-v2, 2026-12-05: a 1024-token slot.
		const sent: Array<{ query: string; documents: string[] }> = [];
		const send = (async (url: string, init: RequestInit) => {
			if (url.endsWith("/props")) {
				return Response.json({ default_generation_settings: { n_ctx: 1024 } });
			}
			if (url.endsWith("/v1/models")) {
				return Response.json({
					data: [
						{
							id: "jina-reranker-v2",
							meta: { n_ctx: 1024, n_ctx_train: 1024 },
						},
					],
				});
			}
			if (url.endsWith("/tokenize")) {
				// Four characters a token.
				const content = JSON.parse(String(init.body)).content as string;
				return Response.json({
					tokens: Array(Math.ceil(content.length / 4)).fill(1),
				});
			}
			if (!url.endsWith("/rerank")) return new Response("{}", { status: 404 });
			const body = JSON.parse(String(init.body));
			sent.push(body);
			return Response.json({
				results: body.documents.map((_: string, index: number) => ({
					index,
					relevance_score: 1,
				})),
				usage: { prompt_tokens: 900 },
			});
		}) as typeof fetch;
		const jina = { baseUrl: "http://r:38093", model: "jina-reranker-v2" };
		await rerankDocuments(jina, "x".repeat(2000), ["short", "y".repeat(5000)], {
			fetch: send,
		});
		const [{ query, documents }] = sent;
		// (1024 - 16) tokens x ~4 x 0.9 = ~3,600 characters for the pair, a
		// quarter at most for the question.
		expect(query.length).toBeLessThan(950);
		expect(query.length).toBeGreaterThan(800);
		expect(documents[0]).toBe("short");
		expect(query.length + documents[1].length).toBeLessThan(3700);
		expect(documents[1].length).toBeGreaterThan(2500);
		expect(knownRerankLimits(jina)).toMatchObject({
			windowTokens: 1024,
			measured: true,
		});

		// A short question leaves the rest of the window to the passage.
		sent.length = 0;
		await rerankDocuments(jina, "q", ["y".repeat(5000)], { fetch: send });
		expect(sent[0].documents[0].length).toBeGreaterThan(documents[1].length);
	});

	it("takes the batch size from /props when it is below the slot size", async () => {
		// opencoti c14 r26 publishes n_batch / n_ubatch / pooling_type.
		const send = (async (url: string) => {
			if (url.endsWith("/props")) {
				return Response.json({
					default_generation_settings: { n_ctx: 2048 },
					n_batch: 1024,
					n_ubatch: 512,
					pooling_type: "rank",
				});
			}
			if (!url.endsWith("/rerank")) return new Response("{}", { status: 404 });
			return Response.json({ results: [{ index: 0, relevance_score: 1 }] });
		}) as typeof fetch;
		const small = { baseUrl: "http://r:38094", model: "m" };
		await rerankDocuments(small, "q", ["d"], { fetch: send });
		expect(knownRerankLimits(small)).toMatchObject({
			windowTokens: 512,
			windowFrom: "the server's batch size (/props)",
			pooling: "rank",
		});
	});

	it("cuts nothing when the server does not say what it reads", async () => {
		const { calls, fetch } = stub((call) => ({
			json: {
				results: (call.body.documents as string[]).map((_text, index) => ({
					index,
					relevance_score: 1,
				})),
			},
		}));
		const long = "z".repeat(20_000);
		await rerankDocuments(endpoint, long, [long], { fetch });
		expect(calls[0].body).toMatchObject({ query: long, documents: [long] });
	});
});
