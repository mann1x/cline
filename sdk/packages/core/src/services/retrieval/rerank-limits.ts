/**
 * How much of a question and a passage a reranking model reads, learned from
 * the server that serves it, so what is sent fits.
 *
 * A cross-encoder reads the question and one passage together, and every pair
 * has to fit the model's window. jina-reranker-v2 reads 1024 tokens: on
 * solidpc (2026-12-05) one 247-character question with a 2,000-character
 * passage came to 1051 tokens, and that one pair failed the whole request
 * (HTTP 400 exceed_context_size, or 500 "input (1204 tokens) is too large to
 * process ... current batch size: 1024"). Qwen3 rerankers read far more. A
 * fixed character cap would be wrong for every model but one, so the window
 * comes from the server:
 *
 * - llama.cpp and opencoti: `/props` gives each slot's window
 *   (`default_generation_settings.n_ctx`); `/v1/models` the model's trained one.
 * - text-embeddings-inference: `/info` gives `max_input_length`.
 * - Hosted rerankers (Jina, Cohere) say nothing and cut long input
 *   themselves; nothing is cut here until a refusal names a size.
 *
 * Characters per token come from the server too: `/tokenize` where there is
 * one, then every answer's `usage.prompt_tokens`. A refusal that names a size
 * lowers the window to it, and the request is sent again once.
 */

import { withoutPastedRoute } from "../../extensions/tools/media-endpoint";

export interface RerankLimits {
	/** Tokens of question and passage together; undefined while unknown. */
	windowTokens?: number;
	/** Where the window came from, to say in the panel. */
	windowFrom?: string;
	/** The window is a guess: a refusal that named no size. */
	guessed?: boolean;
	/** Characters per token for this model, as measured. */
	charsPerToken: number;
	/** Whether the ratio was measured or is the starting guess. */
	measured: boolean;
	/**
	 * The server's pooling (`/props` pooling_type, opencoti r26+): "rank" for a
	 * reranker; anything else means the endpoint serves no reranking model.
	 */
	pooling?: string;
}

/** Before anything is measured: low, so a guess cuts a little early rather than overflowing. */
const STARTING_CHARS_PER_TOKEN = 2.5;
/** The special tokens around a pair ([CLS] q [SEP] d [SEP], a template's), and some slack. */
const PAIR_OVERHEAD_TOKENS = 16;
/** Text is uneven: code and numbers run denser than the average. */
const SAFETY = 0.9;
/** The question's share of a pair at most; a short one leaves the rest to the passage. */
const QUESTION_SHARE = 0.25;
/** Text shorter than this is never cut: a window that small is a misreading. */
const MIN_CHARS = 64;
const DISCOVERY_TIMEOUT_MS = 4000;

const known = new Map<string, RerankLimits>();
const discovering = new Map<string, Promise<RerankLimits>>();

function keyOf(baseUrl: string, model: string): string {
	return `${originOf(baseUrl)}\u0000${model}`;
}

function originOf(baseUrl: string): string {
	try {
		const url = new URL(withoutPastedRoute(baseUrl));
		return url.origin;
	} catch {
		return baseUrl.replace(/\/+$/, "");
	}
}

async function getJson(
	url: string,
	headers: Record<string, string>,
	send: typeof fetch,
	init?: { body: unknown },
): Promise<unknown> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), DISCOVERY_TIMEOUT_MS);
	try {
		const response = await send(url, {
			method: init ? "POST" : "GET",
			headers: { "content-type": "application/json", ...headers },
			...(init ? { body: JSON.stringify(init.body) } : {}),
			signal: controller.signal,
		});
		return response.ok ? await response.json() : undefined;
	} catch {
		return undefined;
	} finally {
		clearTimeout(timer);
	}
}

const positive = (value: unknown): number | undefined =>
	typeof value === "number" && Number.isFinite(value) && value > 0
		? value
		: undefined;

/** The model's own entry in an OpenAI model list: by id, by alias, or the only one. */
function modelEntry(
	list: unknown,
	model: string,
): Record<string, unknown> | undefined {
	const data = (list as { data?: unknown })?.data;
	if (!Array.isArray(data)) return undefined;
	const entries = data as Array<Record<string, unknown>>;
	return (
		entries.find(
			(entry) =>
				entry.id === model ||
				(Array.isArray(entry.aliases) && entry.aliases.includes(model)),
		) ?? (entries.length === 1 ? entries[0] : undefined)
	);
}

/**
 * Ask the server what the model reads. Each answer is optional; the smallest
 * window any of them gives is the one a pair has to fit.
 */
async function discover(
	baseUrl: string,
	model: string,
	headers: Record<string, string>,
	send: typeof fetch,
	v1: string,
): Promise<RerankLimits> {
	const origin = originOf(baseUrl);
	const [props, models, info, tokenized] = await Promise.all([
		getJson(`${origin}/props`, headers, send),
		getJson(`${v1}/models`, headers, send),
		getJson(`${origin}/info`, headers, send),
		getJson(`${origin}/tokenize`, headers, send, {
			body: { content: TOKENIZE_SAMPLE },
		}),
	]);
	const windows: Array<[number, string]> = [];
	const reported = props as
		| {
				default_generation_settings?: { n_ctx?: unknown };
				n_batch?: unknown;
				n_ubatch?: unknown;
				pooling_type?: unknown;
		  }
		| undefined;
	const slot = positive(reported?.default_generation_settings?.n_ctx);
	if (slot) windows.push([slot, "the server's slot size (/props)"]);
	// opencoti c14 r26 (props_batch_v1): the batch sizes in effect after the
	// server's own clamping. A whole pair has to fit one physical batch, so
	// a server started with -ub below its slot size refuses at -ub.
	const ubatch = positive(reported?.n_ubatch);
	if (ubatch) windows.push([ubatch, "the server's batch size (/props)"]);
	const batch = positive(reported?.n_batch);
	if (batch && batch !== ubatch)
		windows.push([batch, "the server's batch size (/props)"]);
	const pooling =
		typeof reported?.pooling_type === "string"
			? reported.pooling_type
			: undefined;
	const meta = modelEntry(models, model)?.meta as
		| { n_ctx_train?: unknown; n_ctx?: unknown }
		| undefined;
	const trained = positive(meta?.n_ctx_train);
	if (trained)
		windows.push([trained, "the model's trained window (/v1/models)"]);
	const served = positive(meta?.n_ctx);
	if (served && !slot)
		windows.push([served, "the model's window (/v1/models)"]);
	const tei = positive(
		(info as { max_input_length?: unknown })?.max_input_length,
	);
	if (tei) windows.push([tei, "the server's input limit (/info)"]);
	windows.sort((left, right) => left[0] - right[0]);

	const tokens = (tokenized as { tokens?: unknown })?.tokens;
	const ratio =
		Array.isArray(tokens) && tokens.length > 0
			? TOKENIZE_SAMPLE.length / tokens.length
			: undefined;
	return {
		...(windows[0]
			? { windowTokens: windows[0][0], windowFrom: windows[0][1] }
			: {}),
		charsPerToken: ratio ?? STARTING_CHARS_PER_TOKEN,
		measured: ratio !== undefined,
		...(pooling ? { pooling } : {}),
	};
}

/** Prose and code mixed, as the Library holds: what the ratio is measured on. */
const TOKENIZE_SAMPLE =
	"To remove the coolant pump, undo the four bolts and pull it off its shaft. " +
	"In Godot 4, `var file = FileAccess.open(path, FileAccess.READ)` replaced File.new(); " +
	"call file.get_as_text() and close it when done.";

/** What is known of this endpoint's model, asking its server the first time. */
export async function rerankLimits(
	endpoint: { baseUrl: string; model: string },
	options: {
		headers?: Record<string, string>;
		fetch?: typeof fetch;
		v1: string;
	},
): Promise<RerankLimits> {
	const key = keyOf(endpoint.baseUrl, endpoint.model);
	const held = known.get(key);
	if (held) return held;
	let pending = discovering.get(key);
	if (!pending) {
		pending = discover(
			endpoint.baseUrl,
			endpoint.model,
			options.headers ?? {},
			options.fetch ?? fetch,
			options.v1,
		).then((limits) => {
			known.set(key, limits);
			discovering.delete(key);
			return limits;
		});
		discovering.set(key, pending);
	}
	return pending;
}

/** What is known so far, without asking: for the panel. */
export function knownRerankLimits(endpoint: {
	baseUrl: string;
	model: string;
}): RerankLimits | undefined {
	return known.get(keyOf(endpoint.baseUrl, endpoint.model));
}

/**
 * A size named in a refusal: llama.cpp's `n_ctx` in the error body, its
 * "current batch size: N", or "context size (N tokens)".
 */
export function windowFromRefusal(text: string): number | undefined {
	const patterns = [
		/"n_ctx"\s*:\s*(\d+)/,
		/current batch size:\s*(\d+)/i,
		/context (?:size|length)[^\d]{0,20}(\d+)\s*tokens/i,
		/maximum (?:context|sequence) length (?:is|of)\s*(\d+)/i,
	];
	const sizes = patterns
		.map((pattern) => pattern.exec(text)?.[1])
		.map((value) => (value ? Number.parseInt(value, 10) : Number.NaN))
		.filter((value) => Number.isFinite(value) && value > 0);
	return sizes.length > 0 ? Math.min(...sizes) : undefined;
}

/**
 * After a refusal for size: lower the window to what the refusal names, or,
 * when it names nothing, to half of the longest pair that was sent.
 */
export function noteRefusal(
	endpoint: { baseUrl: string; model: string },
	text: string,
	longestPairChars: number,
): RerankLimits {
	const key = keyOf(endpoint.baseUrl, endpoint.model);
	const held = known.get(key) ?? {
		charsPerToken: STARTING_CHARS_PER_TOKEN,
		measured: false,
	};
	const named = windowFromRefusal(text);
	const guessed = Math.floor(longestPairChars / held.charsPerToken / 2);
	const window = named ?? guessed;
	// llama.cpp says what the longest pair came to ("input (1204 tokens)",
	// "n_prompt_tokens"): the exact ratio for text like it.
	const counted = /input \((\d+) tokens\)|"n_prompt_tokens"\s*:\s*(\d+)/.exec(
		text,
	);
	const countedTokens = counted
		? Number.parseInt(counted[1] ?? counted[2], 10)
		: undefined;
	let charsPerToken = held.charsPerToken;
	if (countedTokens && countedTokens > 0) {
		charsPerToken = Math.min(charsPerToken, longestPairChars / countedTokens);
	} else if (
		named !== undefined &&
		held.windowTokens !== undefined &&
		named >= held.windowTokens
	) {
		// Refused at the size already used: the ratio ran ahead of the text.
		charsPerToken *= 0.75;
	}
	const next: RerankLimits = {
		...held,
		charsPerToken,
		measured: held.measured || countedTokens !== undefined,
		windowTokens: Math.min(held.windowTokens ?? window, window),
		windowFrom: named ? "the server's refusal" : "half of a refused request",
		guessed: named === undefined,
	};
	known.set(key, next);
	return next;
}

/** After an answer that says what it cost: the ratio, the lower of old and new. */
export function noteUsage(
	endpoint: { baseUrl: string; model: string },
	chars: number,
	promptTokens: number | undefined,
): void {
	if (!promptTokens || promptTokens <= 0 || chars <= 0) return;
	const key = keyOf(endpoint.baseUrl, endpoint.model);
	const held = known.get(key);
	if (!held) return;
	const ratio = chars / promptTokens;
	known.set(key, {
		...held,
		// The densest text seen sets the pace: a cut that fits it fits the rest.
		charsPerToken: held.measured ? Math.min(held.charsPerToken, ratio) : ratio,
		measured: true,
	});
}

/** The characters of question and of each passage that fit, or undefined when anything fits. */
export function pairBudget(
	limits: RerankLimits,
	queryChars: number,
): { queryChars: number; passageChars: number } | undefined {
	if (!limits.windowTokens) return undefined;
	const usable =
		Math.max(0, limits.windowTokens - PAIR_OVERHEAD_TOKENS) *
		limits.charsPerToken *
		SAFETY;
	const query = Math.max(
		MIN_CHARS,
		Math.min(queryChars, Math.floor(usable * QUESTION_SHARE)),
	);
	return {
		queryChars: Math.floor(query),
		passageChars: Math.max(MIN_CHARS, Math.floor(usable - query)),
	};
}

/** Text cut to a length at a word boundary near it, when there is one. */
export function cutTo(text: string, chars: number): string {
	if (text.length <= chars) return text;
	const cut = text.slice(0, chars);
	const space = cut.lastIndexOf(" ");
	return space > chars * 0.8 ? cut.slice(0, space) : cut;
}

/** For tests: forget what was learned. */
export function resetRerankLimits(): void {
	known.clear();
	discovering.clear();
}
