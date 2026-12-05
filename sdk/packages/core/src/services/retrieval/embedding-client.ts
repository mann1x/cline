/**
 * Embedding and reranking over HTTP, for the Library and the memory store.
 *
 * One wire format each, the ones every server in use speaks:
 *
 * - embeddings: OpenAI's `POST <base>/embeddings` with `{model, input: []}`,
 *   answered by `{data: [{index, embedding}]}`. Ollama, llama.cpp, opencoti,
 *   LM Studio, vLLM, TEI and OpenAI itself all serve it.
 * - reranking: `POST <base>/rerank` with `{model, query, documents, top_n}`,
 *   answered by `{results: [{index, relevance_score}]}` (Jina's and Cohere's
 *   shape; llama.cpp with `--reranking`, vLLM and Infinity serve it). TEI's
 *   bare array of `{index, score}` is read too.
 *
 * A server that is busy is not a failure: 429 and 5xx are retried with a
 * growing wait before the error is passed on.
 */

import { withoutPastedRoute } from "../../extensions/tools/media-endpoint";
import {
	acquireEmbedSlot,
	type ConnectionLimits,
	type EmbedPacer,
	type EmbedService,
	noteEmbedRequest,
} from "./embedding-gate";
import {
	cutTo,
	knownRerankLimits,
	noteRefusal,
	noteUsage,
	pairBudget,
	type RerankLimits,
	rerankLimits,
} from "./rerank-limits";

export interface RetrievalEndpoint {
	/** With or without a trailing `/v1`; `/v1` is added when the path has none. */
	baseUrl: string;
	model: string;
	apiKey?: string;
	headers?: Record<string, string>;
	/**
	 * Requests in flight to this server, per service and in all (the
	 * Embedding tab's connections). Unset: only `concurrency` limits them.
	 */
	connections?: ConnectionLimits;
}

export interface EmbedOptions {
	/** Texts per request. Default 64. */
	batchSize?: number;
	/** Requests in flight at once. 0 means no limit of ours. Default 4. */
	concurrency?: number;
	/**
	 * Text put in front of every input. Instruction-tuned embedders want one
	 * for queries and usually none for documents.
	 */
	prefix?: string;
	signal?: AbortSignal;
	fetch?: typeof fetch;
	/** Attempts per request before a busy or failing server is reported. Default 4. */
	maxAttempts?: number;
	/** First wait between attempts, doubled each time. Default 500. */
	retryDelayMs?: number;
	/** Who asks, for the endpoint's connection limits. Default "query". */
	service?: EmbedService;
	/** Paces a long run: a wait after each request (embedding-gate.ts). */
	pacer?: EmbedPacer;
	/** After each request: texts embedded so far, of all. */
	onBatch?: (done: number, total: number) => void;
}

export interface EmbedResult {
	vectors: Float32Array[];
	dimension: number;
	/** The model as the server named it, when it did. */
	model?: string;
	promptTokens?: number;
}

export interface RerankOptions {
	/** Documents per request. Default 32. */
	batchSize?: number;
	signal?: AbortSignal;
	fetch?: typeof fetch;
	maxAttempts?: number;
	retryDelayMs?: number;
}

export class RetrievalEndpointError extends Error {
	constructor(
		message: string,
		readonly status?: number,
		readonly body?: string,
	) {
		super(message);
		this.name = "RetrievalEndpointError";
	}
}

/**
 * `http://host:1234`, `http://host:1234/v1/` and a pasted
 * `http://host:1234/v1/embeddings` all become `http://host:1234/v1`.
 */
export function resolveRetrievalBaseUrl(baseUrl: string): string {
	const trimmed = withoutPastedRoute(baseUrl);
	if (!trimmed) {
		throw new RetrievalEndpointError("No endpoint URL is set.");
	}
	let path: string;
	try {
		path = new URL(trimmed).pathname.replace(/\/+$/, "");
	} catch {
		throw new RetrievalEndpointError(`Not a URL: ${baseUrl}`);
	}
	return path === "" ? `${trimmed}/v1` : trimmed;
}

function requestHeaders(endpoint: RetrievalEndpoint): Record<string, string> {
	return {
		"content-type": "application/json",
		...(endpoint.apiKey ? { authorization: `Bearer ${endpoint.apiKey}` } : {}),
		...endpoint.headers,
	};
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(signal.reason);
			return;
		}
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal?.reason);
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

/**
 * Whether the server refused an input for its size. llama.cpp reports that
 * as a 500, which would otherwise read as a server worth asking again.
 */
export function isInputTooLarge(error: unknown): boolean {
	return (
		error instanceof RetrievalEndpointError &&
		/too (?:large|long)|exceeds?\b|exceed_context_size|maximum (?:context|sequence)/i.test(
			error.message,
		)
	);
}

function isWorthRetrying(error: RetrievalEndpointError): boolean {
	if (isInputTooLarge(error)) return false;
	return error.status === 429 || (error.status ?? 500) >= 500;
}

async function postJson(
	url: string,
	endpoint: RetrievalEndpoint,
	body: unknown,
	options: {
		signal?: AbortSignal;
		fetch?: typeof fetch;
		maxAttempts?: number;
		retryDelayMs?: number;
	},
): Promise<unknown> {
	const send = options.fetch ?? fetch;
	const maxAttempts = Math.max(1, options.maxAttempts ?? 4);
	let delay = options.retryDelayMs ?? 500;
	for (let attempt = 1; ; attempt++) {
		let failure: RetrievalEndpointError;
		try {
			const response = await send(url, {
				method: "POST",
				headers: requestHeaders(endpoint),
				body: JSON.stringify(body),
				signal: options.signal,
			});
			if (response.ok) {
				return await response.json();
			}
			const text = await response.text().catch(() => "");
			failure = new RetrievalEndpointError(
				`${url} answered ${response.status}${text ? `: ${text.slice(0, 300)}` : ""}`,
				response.status,
				text,
			);
			// The request itself is wrong: asking again changes nothing.
			if (!isWorthRetrying(failure)) {
				throw failure;
			}
		} catch (error) {
			if (options.signal?.aborted) throw error;
			if (error instanceof RetrievalEndpointError && error.status) {
				if (!isWorthRetrying(error)) throw error;
				failure = error;
			} else {
				failure = new RetrievalEndpointError(
					`${url} could not be reached: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
		if (attempt >= maxAttempts) {
			throw failure;
		}
		await wait(delay, options.signal);
		delay *= 2;
	}
}

async function inBatches<T>(
	count: number,
	concurrency: number,
	run: (index: number) => Promise<T>,
): Promise<T[]> {
	const results = new Array<T>(count);
	let next = 0;
	const workers = Array.from(
		{ length: concurrency <= 0 ? count : Math.min(concurrency, count) },
		async () => {
			while (next < count) {
				const index = next++;
				results[index] = await run(index);
			}
		},
	);
	await Promise.all(workers);
	return results;
}

/**
 * Embed texts, in the order given. Every vector has the same length, and
 * there is exactly one per text, or this throws: a short or ragged answer
 * written to an index is worse than no answer.
 */
export async function embedTexts(
	endpoint: RetrievalEndpoint,
	texts: readonly string[],
	options: EmbedOptions = {},
): Promise<EmbedResult> {
	if (texts.length === 0) {
		return { vectors: [], dimension: 0 };
	}
	const url = `${resolveRetrievalBaseUrl(endpoint.baseUrl)}/embeddings`;
	const batchSize = Math.max(1, options.batchSize ?? 64);
	const prefix = options.prefix ?? "";
	const batches: string[][] = [];
	for (let start = 0; start < texts.length; start += batchSize) {
		batches.push(
			texts.slice(start, start + batchSize).map((text) => prefix + text),
		);
	}

	let model: string | undefined;
	let promptTokens = 0;
	let sawTokens = false;
	let embeddedSoFar = 0;
	const perBatch = await inBatches(
		batches.length,
		options.concurrency ?? 4,
		async (index) => {
			const input = batches[index];
			const server = resolveRetrievalBaseUrl(endpoint.baseUrl).replace(
				/\/v1$/,
				"",
			);
			const chars = input.reduce((sum, text) => sum + text.length, 0);
			const askedAt = Date.now();
			// The run's turn first, then a connection: a paced run waits
			// without holding one.
			const endTurn = await options.pacer?.turn(options.signal);
			let raw: unknown;
			try {
				const release = endpoint.connections
					? await acquireEmbedSlot(
							server,
							options.service ?? "query",
							endpoint.connections,
							options.signal,
							input.length,
						)
					: undefined;
				const startedAt = Date.now();
				try {
					raw = await postJson(
						url,
						endpoint,
						{ model: endpoint.model, input },
						options,
					);
					const tokens = (
						raw as { usage?: { prompt_tokens?: number } } | undefined
					)?.usage?.prompt_tokens;
					noteEmbedRequest(server, {
						at: Date.now(),
						service: options.service ?? "query",
						texts: input.length,
						chars,
						waitedMs: startedAt - askedAt,
						tookMs: Date.now() - startedAt,
						ok: true,
						...(typeof tokens === "number" ? { tokens } : {}),
					});
				} catch (error) {
					if (!options.signal?.aborted) {
						noteEmbedRequest(server, {
							at: Date.now(),
							service: options.service ?? "query",
							texts: input.length,
							chars,
							waitedMs: startedAt - askedAt,
							tookMs: Date.now() - startedAt,
							ok: false,
							error: error instanceof Error ? error.message : String(error),
						});
					}
					throw error;
				} finally {
					release?.();
				}
				options.pacer?.after(Date.now() - startedAt, chars);
			} finally {
				endTurn?.();
			}
			const answer = raw as {
				model?: string;
				data?: { index?: number; embedding?: number[] }[];
				usage?: { prompt_tokens?: number };
			};
			const data = answer?.data;
			if (!Array.isArray(data) || data.length !== input.length) {
				throw new RetrievalEndpointError(
					`${url} returned ${Array.isArray(data) ? data.length : "no"} embeddings for ${input.length} texts.`,
				);
			}
			model ??= answer.model;
			if (typeof answer.usage?.prompt_tokens === "number") {
				promptTokens += answer.usage.prompt_tokens;
				sawTokens = true;
			}
			const ordered = new Array<Float32Array>(input.length);
			data.forEach((item, position) => {
				const at = typeof item.index === "number" ? item.index : position;
				if (!Array.isArray(item.embedding) || at < 0 || at >= input.length) {
					throw new RetrievalEndpointError(
						`${url} returned a malformed embedding.`,
					);
				}
				ordered[at] = Float32Array.from(item.embedding);
			});
			embeddedSoFar += input.length;
			options.onBatch?.(embeddedSoFar, texts.length);
			return ordered;
		},
	);

	const vectors = perBatch.flat();
	const dimension = vectors[0]?.length ?? 0;
	if (
		dimension === 0 ||
		vectors.some((vector) => !vector || vector.length !== dimension)
	) {
		throw new RetrievalEndpointError(
			`${url} returned embeddings of differing or zero length.`,
		);
	}
	return {
		vectors,
		dimension,
		model,
		promptTokens: sawTokens ? promptTokens : undefined,
	};
}

/** Size refusals a rerank request is cut again after, each lowering the learned window. */
const RERANK_REFUSALS = 3;

/**
 * Score each document against the query. One score per document, in the
 * order the documents were given; higher is more relevant.
 */
export async function rerankDocuments(
	endpoint: RetrievalEndpoint,
	query: string,
	documents: readonly string[],
	options: RerankOptions = {},
): Promise<number[]> {
	if (documents.length === 0) {
		return [];
	}
	const v1 = resolveRetrievalBaseUrl(endpoint.baseUrl);
	const url = `${v1}/rerank`;
	const batchSize = Math.max(1, options.batchSize ?? 32);
	const scores = new Array<number>(documents.length);
	// What the model reads, from its server (rerank-limits.ts): each pair is
	// cut to fit, so one long passage does not fail the whole request.
	const { authorization } = requestHeaders(endpoint);
	let limits: RerankLimits = await rerankLimits(endpoint, {
		headers: {
			...(authorization ? { authorization } : {}),
			...endpoint.headers,
		},
		fetch: options.fetch,
		v1,
	});
	const fit = (batch: readonly string[]) => {
		const budget = pairBudget(limits, query.length);
		return budget
			? {
					query: cutTo(query, budget.queryChars),
					documents: batch.map((text) => cutTo(text, budget.passageChars)),
				}
			: { query, documents: [...batch] };
	};
	type RerankAnswer =
		| { results?: unknown; data?: unknown; usage?: { prompt_tokens?: number } }
		| { index?: number; score?: number }[];
	for (let start = 0; start < documents.length; start += batchSize) {
		const batch = documents.slice(start, start + batchSize);
		let sent = fit(batch);
		const send = () =>
			postJson(
				url,
				endpoint,
				{
					model: endpoint.model,
					query: sent.query,
					documents: sent.documents,
					top_n: batch.length,
				},
				options,
			) as Promise<RerankAnswer>;
		let answer: RerankAnswer | undefined;
		for (let refusals = 0; answer === undefined; refusals++) {
			try {
				answer = await send();
			} catch (error) {
				if (!isInputTooLarge(error) || refusals >= RERANK_REFUSALS) throw error;
				// The refusal names the size, or the longest pair sent is
				// halved; sent again, cut to that.
				const longest = Math.max(
					...sent.documents.map((text) => sent.query.length + text.length),
				);
				limits = noteRefusal(
					endpoint,
					(error as RetrievalEndpointError).body ?? (error as Error).message,
					longest,
				);
				sent = fit(batch);
			}
		}
		if (!Array.isArray(answer)) {
			noteUsage(
				endpoint,
				sent.documents.reduce(
					(sum, text) => sum + sent.query.length + text.length,
					0,
				),
				answer?.usage?.prompt_tokens,
			);
			limits = knownRerankLimits(endpoint) ?? limits;
		}
		const rows = Array.isArray(answer)
			? answer
			: Array.isArray(answer?.results)
				? answer.results
				: Array.isArray(answer?.data)
					? answer.data
					: undefined;
		if (!rows || rows.length !== batch.length) {
			throw new RetrievalEndpointError(
				`${url} returned ${rows ? rows.length : "no"} scores for ${batch.length} documents.`,
			);
		}
		const seen = new Set<number>();
		for (const row of rows as {
			index?: number;
			relevance_score?: number;
			score?: number;
		}[]) {
			const score = row.relevance_score ?? row.score;
			if (
				typeof row.index !== "number" ||
				typeof score !== "number" ||
				row.index < 0 ||
				row.index >= batch.length ||
				seen.has(row.index)
			) {
				throw new RetrievalEndpointError(`${url} returned a malformed score.`);
			}
			seen.add(row.index);
			scores[start + row.index] = score;
		}
	}
	return scores;
}
