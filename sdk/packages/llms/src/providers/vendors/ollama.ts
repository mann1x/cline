// Ollama vendor backed by the native Ollama API (`/api/chat`) via the
// `ollama-ai-provider-v2` AI SDK provider.
//
// The package is vendored with a patch. Two of its contracts are wrong for a
// server that resolves thinking budgets: `think` is typed as a boolean and any
// effort level is collapsed to `true`, which on Ollama means *unbounded*; and
// the request options are a closed allowlist that silently drops anything it
// does not name, `think_budget` included. The patch widens `think` to accept a
// level and gives the options schema a catchall.
//
// Ollama cannot be driven through the generic OpenAI-compatible path
// (`/v1/chat/completions`): that endpoint ignores Ollama's proprietary
// `options.num_ctx` field, so every model loads with the server default
// context window (4096) regardless of the model's actual capacity or the
// user's configured context size. The native API accepts
// `options.num_ctx` per request; this boundary maps the provider-neutral
// model `contextWindow` onto it.

import type { LanguageModelV4 } from "@ai-sdk/provider";
import type {
	BasicLogger,
	GatewayProviderContext,
	GatewayResolvedProviderConfig,
	GatewayStreamRequest,
} from "@cline/shared";
import { type CallSettings, wrapLanguageModel } from "ai";
import { createOllama } from "ollama-ai-provider-v2";
import { buildAiSdkStreamConfig, toAiSdkReasoning } from "../ai-sdk";
import { OLLAMA_DEFAULT_CONTEXT_WINDOW } from "../builtins";
import type { ProviderSamplingOptions } from "../config";
import { ensureFetch, resolveApiKey, untilAborted } from "../http";
import { keepToolImagesMiddleware } from "../middleware/split-tool-images";
import { primeOllamaReinjection } from "../reasoning-history";
import { withModelRequestCapture } from "../request-capture";
import { installAiSdkWarningLogger } from "../sdk-warnings";
import {
	openStreamSideParts,
	STREAM_SIDE_PARTS_HEADER,
} from "../stream-side-parts";
import {
	readGenerationNoticeSettings,
	withGenerationNotices,
} from "./generation-notices";
import {
	OLLAMA_METADATA_TIMEOUT_MS,
	primeOllamaAccountStatus,
	readOllamaCloudFlag,
	readOllamaRecommendation,
	resetOllamaAccountStatus,
} from "./ollama-account";
import { withOllamaAccountSlots } from "./ollama-account-slots";
import { resolveOllamaOrigin } from "./ollama-reachability";
import {
	createOllamaHealthProbe,
	watchForStall,
	withStallWatchdog,
} from "./ollama-stall-watchdog";
import { rewriteOllamaChatBody } from "./ollama-tool-images";
import {
	createPolykvWorkerFetch,
	OLLAMA_WIRE_DIALECT,
	readOpencotiRequestOptions,
} from "./opencoti";
import { getPolykvSession } from "./polykv";
import type { ProviderFactoryResult } from "./types";
import {
	probeXollama,
	readXollamaModel,
	readXollamaWindowOptions,
	withXollamaAuth,
	withXollamaRequestFields,
	XOLLAMA_CONTEXT_WINDOW_FEATURE,
	XOLLAMA_DEFAULT_BASE_URL,
	type XollamaEngineRequest,
	xollamaLoadPlacement,
	xollamaOrigin,
	xollamaReadOnlyHeaders,
	xollamaSessionHeaders,
} from "./xollama";
import { xollamaEngineFetch, xollamaEngineRoot } from "./xollama-engine";
import { withXollamaToolCallProgress } from "./xollama-tool-progress";

/** See {@link OLLAMA_DEFAULT_CONTEXT_WINDOW} — re-exported under the wire-format name. */
export const OLLAMA_DEFAULT_NUM_CTX = OLLAMA_DEFAULT_CONTEXT_WINDOW;

/**
 * Normalize a configured base URL to the `baseURL` this provider expects.
 *
 * The API prefix belongs *in* the base URL here: the package appends bare
 * paths (`/chat`, `/show`) and its own default is
 * `http://127.0.0.1:11434/api`. This is the opposite of the `ollama` client
 * the previous provider used, which took a bare origin as its `host` and
 * appended `/api/...` itself — so returning an origin sends every request to
 * `/chat`, which Ollama answers with a plain `404 page not found`.
 *
 * Users configure hosts like `http://localhost:11434` or `https://ollama.com`;
 * configs saved by the 4.0.0 OpenAI-compatible routing may carry a `/v1`
 * suffix, and native-API configs an `/api` one. All three normalize to the
 * same origin, and `/api` is then appended exactly once.
 */
export function normalizeOllamaBaseUrl(
	baseUrl: string | undefined,
): string | undefined {
	const trimmed = baseUrl?.trim().replace(/\/+$/, "");
	if (!trimmed) {
		return undefined;
	}
	return `${trimmed.replace(/\/(?:v1|api)$/, "")}/api`;
}

/**
 * Resolve the `num_ctx` to request from the resolved model's context window.
 * `num_ctx` stays an Ollama wire-format detail: callers express intent through
 * the provider-neutral model `contextWindow` (from the model catalog or the
 * user's configured context window), and this boundary maps it onto the wire.
 */
export function readOllamaNumCtx(context: GatewayProviderContext): number {
	const value = context.model?.contextWindow ?? context.model?.maxInputTokens;
	if (typeof value === "number" && Number.isFinite(value) && value > 0) {
		return Math.floor(value);
	}
	const declared = readResolvedOllamaWindow(
		context.config?.baseUrl,
		context.model?.id,
	);
	if (declared !== undefined) {
		return declared;
	}
	return OLLAMA_DEFAULT_NUM_CTX;
}

/**
 * The `num_ctx` each model declares for itself, keyed by server and model.
 *
 * Local models are discovered from `/api/tags`, which reports names and
 * nothing else, so `model.contextWindow` is undefined for every one of them
 * and the default above used to be what they all got. Measured: a model whose
 * Modelfile says `num_ctx 128000` loaded at `runner.num_ctx=32768`, because
 * sending a default *overrides* the model's own value — Ollama cannot tell a
 * considered 32768 from a placeholder one.
 *
 * That is the same mistake as writing a temperature from client code. The
 * window a model was built with belongs to the model, so it is read from the
 * server rather than guessed, and the constant survives only as the answer for
 * a model that declares nothing.
 */
const declaredNumCtx = new Map<string, number | null>();

function declaredKey(baseUrl: string | undefined, modelId: string): string {
	return `${normalizeOllamaBaseUrl(baseUrl) ?? "default"}::${modelId}`;
}

/** The model's own `num_ctx`, if it has been looked up and it has one. */
export function readDeclaredNumCtx(
	baseUrl: string | undefined,
	modelId: string | undefined,
): number | undefined {
	if (!modelId) {
		return undefined;
	}
	return declaredNumCtx.get(declaredKey(baseUrl, modelId)) ?? undefined;
}

/**
 * The architecture each model declares, keyed the same way as its window.
 *
 * A prompt template matches on family, and for a local model the name is not
 * evidence of one: `v7-coder_tb:Q4_K_M` is a Gemma 4 and `ornith:latest` is a
 * Qwen 3.5, and neither string says so. `/api/show` reports it in
 * `details.family`, taken from the GGUF's `general.architecture`, which is the
 * same string across every quant and every rename.
 *
 * It rides on the window lookup rather than getting its own call: both facts
 * arrive in the same response, and a second request would put a second wait on
 * the session-start path to learn something the first answer already carried.
 */
const declaredFamily = new Map<string, string | null>();

/** The architecture the model declares, if it has been looked up. */
export function readDeclaredFamily(
	baseUrl: string | undefined,
	modelId: string | undefined,
): string | undefined {
	if (!modelId) {
		return undefined;
	}
	return declaredFamily.get(declaredKey(baseUrl, modelId)) ?? undefined;
}

/**
 * The window the model was *trained* with, keyed the same way as its `num_ctx`.
 *
 * `/api/show` reports it under the architecture's own prefix --
 * `model_info["kimi-k2.context_length"] = 262144` -- and for a cloud model it
 * is the only window on the response at all: a cloud tag has no `parameters`
 * block, so `num_ctx` is absent and every cloud model was being loaded, and
 * more importantly *budgeted*, at the local default.
 *
 * It is deliberately **not** used for a local model. There `num_ctx` is what
 * the runner will honour, and the trained window is a ceiling the card may not
 * have the memory for -- offering it would size compaction against a window the
 * server is never going to give.
 */
const declaredTrainedCtx = new Map<string, number | null>();

/** The trained window, if it has been looked up and the model declares one. */
export function readDeclaredTrainedCtx(
	baseUrl: string | undefined,
	modelId: string | undefined,
): number | undefined {
	if (!modelId) {
		return undefined;
	}
	return declaredTrainedCtx.get(declaredKey(baseUrl, modelId)) ?? undefined;
}

/** Parse the architecture's `*.context_length` out of `/api/show`. */
export function parseDeclaredTrainedCtx(payload: unknown): number | undefined {
	if (!payload || typeof payload !== "object") {
		return undefined;
	}
	const info = (payload as { model_info?: unknown }).model_info;
	if (!info || typeof info !== "object") {
		return undefined;
	}
	for (const [key, value] of Object.entries(info as Record<string, unknown>)) {
		if (!key.endsWith(".context_length")) {
			continue;
		}
		if (typeof value === "number" && Number.isFinite(value) && value > 0) {
			return Math.floor(value);
		}
	}
	return undefined;
}

/**
 * The window to load a model with, from every source the server offers.
 *
 * In order, and the order is the point:
 *
 * 1. `parameters.num_ctx` -- the Modelfile's own value. It is what the runner
 *    will use, so nothing may overrule it.
 * 2. For a **cloud** model only, the `context_length` the recommendations list
 *    publishes, then the trained window from `/api/show`. A cloud model has no
 *    `num_ctx` to read and no local memory to run out of; the 32k default was
 *    costing a 262k model seven eighths of its context and compacting against a
 *    window eight times too small.
 * 3. Nothing, and the caller falls back to {@link OLLAMA_DEFAULT_NUM_CTX}
 *    exactly as it did before.
 *
 * Both host applications must read this rather than `readDeclaredNumCtx`: the
 * wire's `num_ctx` and the compaction budget are derived from one value in this
 * fork, and they have drifted apart once per host every time they were not.
 */
export function readResolvedOllamaWindow(
	baseUrl: string | undefined,
	modelId: string | undefined,
): number | undefined {
	const declared = readDeclaredNumCtx(baseUrl, modelId);
	if (declared !== undefined) {
		return declared;
	}
	if (readOllamaCloudFlag(baseUrl, modelId) !== true) {
		return undefined;
	}
	return (
		readOllamaRecommendation(baseUrl, modelId)?.contextLength ??
		readDeclaredTrainedCtx(baseUrl, modelId)
	);
}

/** Parse `details.family` out of what `/api/show` returns. */
export function parseDeclaredFamily(payload: unknown): string | undefined {
	if (!payload || typeof payload !== "object") {
		return undefined;
	}
	const details = (payload as { details?: unknown }).details;
	if (!details || typeof details !== "object") {
		return undefined;
	}
	const family = (details as { family?: unknown }).family;
	if (typeof family !== "string") {
		return undefined;
	}
	const trimmed = family.trim();
	return trimmed === "" ? undefined : trimmed;
}

/**
 * The temperature the model's Modelfile declares, keyed the same way as its
 * window, and read from the same `/api/show` answer.
 *
 * Read, never written: it is what a spawn that asked for a *random*
 * temperature randomizes around (`spawn-sampling.ts` in core), so a lead that
 * says "random" gets the model's own sampler jittered rather than one this
 * side invented.
 */
const declaredTemperature = new Map<string, number | null>();

/** The model's own `temperature` parameter, if it has been looked up and it has one. */
export function readDeclaredTemperature(
	baseUrl: string | undefined,
	modelId: string | undefined,
): number | undefined {
	if (!modelId) {
		return undefined;
	}
	return declaredTemperature.get(declaredKey(baseUrl, modelId)) ?? undefined;
}

/** Parse `temperature` out of the `parameters` block `/api/show` returns. */
export function parseDeclaredTemperature(payload: unknown): number | undefined {
	if (!payload || typeof payload !== "object") {
		return undefined;
	}
	const parameters = (payload as { parameters?: unknown }).parameters;
	if (typeof parameters !== "string") {
		return undefined;
	}
	const found = parameters.match(
		/^[ \t]*temperature[ \t]+"?([0-9]*\.?[0-9]+(?:[eE][-+]?[0-9]+)?)"?[ \t]*$/m,
	);
	if (!found) {
		return undefined;
	}
	const value = Number(found[1]);
	return Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * What the model says it can do, from `/api/show`'s `capabilities`: whether
 * it reads images (`vision`) and whether it calls tools.
 *
 * The plugin asked for these and no other host did, so a local text model on
 * the SDK was offered screenshots its catalog entry optimistically allowed.
 * Read from the response the window lookup already makes. A field the server
 * did not send is `undefined`, never `false`: older servers answer without
 * `capabilities` at all, and a guess stays a guess.
 */
export interface DeclaredOllamaCapabilities {
	images?: boolean;
	tools?: boolean;
}

const declaredCapabilities = new Map<
	string,
	DeclaredOllamaCapabilities | null
>();

export function readDeclaredOllamaCapabilities(
	baseUrl: string | undefined,
	modelId: string | undefined,
): DeclaredOllamaCapabilities | undefined {
	if (!modelId) {
		return undefined;
	}
	return declaredCapabilities.get(declaredKey(baseUrl, modelId)) ?? undefined;
}

export function parseDeclaredCapabilities(
	payload: unknown,
): DeclaredOllamaCapabilities | undefined {
	if (!payload || typeof payload !== "object") {
		return undefined;
	}
	const listed = (payload as { capabilities?: unknown }).capabilities;
	if (!Array.isArray(listed)) {
		return undefined;
	}
	const named = listed.filter(
		(entry): entry is string => typeof entry === "string",
	);
	if (named.length === 0) {
		return undefined;
	}
	return {
		images: named.some((entry) => entry === "vision" || entry === "image"),
		tools: named.includes("tools"),
	};
}

const declaredThinkBudgetMessage = new Map<string, string | null>();

/**
 * The model's own `think_budget_message`, if it has been looked up and it has
 * one: what the server appends to reasoning it cuts at the budget. The
 * capped-thinking detector matches it at the end of a think to tell a turn the
 * server cut from one that simply thought for a long time.
 */
export function readDeclaredThinkBudgetMessage(
	baseUrl: string | undefined,
	modelId: string | undefined,
): string | undefined {
	if (!modelId) {
		return undefined;
	}
	return (
		declaredThinkBudgetMessage.get(declaredKey(baseUrl, modelId)) ?? undefined
	);
}

/**
 * Parse `think_budget_message` out of the `parameters` block. The value is
 * prose, so it is quoted, with the Modelfile's backslash escapes.
 */
export function parseDeclaredThinkBudgetMessage(
	payload: unknown,
): string | undefined {
	if (!payload || typeof payload !== "object") {
		return undefined;
	}
	const parameters = (payload as { parameters?: unknown }).parameters;
	if (typeof parameters !== "string") {
		return undefined;
	}
	const found = parameters.match(
		/^[ \t]*think_budget_message[ \t]+(.*\S)[ \t]*$/m,
	);
	if (!found?.[1]) {
		return undefined;
	}
	const quoted = /^"(.*)"$/.exec(found[1]);
	const value = (quoted?.[1] ?? found[1]).replace(/\\(.)/g, (_m, c: string) =>
		c === "n" ? "\n" : c === "t" ? "\t" : c === "r" ? "\r" : c,
	);
	return value.trim() || undefined;
}

/** The think budget the server resolves for a request, from `/api/show`. */
export interface OllamaThinkBudget {
	/** The level or count the server reported it from. */
	level: string;
	budgetTokens: number;
}

/**
 * Ask the server what think budget it will hold a request to.
 *
 * `/api/show` given the request's `think` and options answers with
 * `think_budget_tokens` on the think-budget builds, which is the number the
 * server enforces -- the request's `think_budget`, else the model's own, as a
 * share of `min(num_predict, num_ctx)` or a count. (A build from before the
 * separation also lets a level in `think` outrank both.) Asked rather than
 * computed so every host states the number the server enforces. An older
 * build answers without the field: nothing to report, which is `undefined`
 * rather than a guess.
 */
export async function probeOllamaThinkBudget(
	baseUrl: string | undefined,
	modelId: string,
	query: {
		think?: string;
		thinkBudget?: string;
		numPredict?: number;
		numCtx?: number;
	},
	fetchImpl: typeof fetch,
	attempts = 3,
): Promise<OllamaThinkBudget | undefined> {
	const model = modelId.trim();
	if (!model) {
		return undefined;
	}
	const root = normalizeOllamaBaseUrl(baseUrl) ?? "http://localhost:11434/api";
	const options: Record<string, number | string> = {};
	const thinkBudget = query.thinkBudget?.trim();
	if (thinkBudget) {
		// A count is sent as a number, the form every think-budget build reads.
		options.think_budget = /^\d+$/.test(thinkBudget)
			? Number(thinkBudget)
			: thinkBudget;
	}
	if (
		query.numPredict &&
		Number.isFinite(query.numPredict) &&
		query.numPredict > 0
	) {
		options.num_predict = Math.floor(query.numPredict);
	}
	if (query.numCtx && Number.isFinite(query.numCtx) && query.numCtx > 0) {
		options.num_ctx = Math.floor(query.numCtx);
	}
	const body = JSON.stringify({
		model,
		...(query.think ? { think: query.think } : {}),
		...(Object.keys(options).length > 0 ? { options } : {}),
	});
	for (let attempt = 1; attempt <= attempts; attempt++) {
		try {
			const response = await fetchImpl(`${root}/show`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body,
				signal: AbortSignal.timeout(2_000 * attempt),
			});
			if (!response.ok) {
				throw new Error(`/api/show returned ${response.status}`);
			}
			const payload = (await response.json()) as {
				think_budget?: unknown;
				think_budget_tokens?: unknown;
			};
			const tokens = payload?.think_budget_tokens;
			if (
				typeof tokens !== "number" ||
				!Number.isFinite(tokens) ||
				tokens <= 0
			) {
				return undefined;
			}
			const raw = payload.think_budget;
			const level =
				typeof raw === "string"
					? raw.trim()
					: typeof raw === "number"
						? String(raw)
						: "";
			return {
				level: level || "unspecified",
				budgetTokens: Math.floor(tokens),
			};
		} catch {
			if (attempt < attempts) {
				await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
			}
		}
	}
	return undefined;
}

/** Parse `num_ctx` out of the `parameters` block `/api/show` returns. */
export function parseDeclaredNumCtx(payload: unknown): number | undefined {
	if (!payload || typeof payload !== "object") {
		return undefined;
	}
	const parameters = (payload as { parameters?: unknown }).parameters;
	if (typeof parameters !== "string") {
		return undefined;
	}
	// One `name value` pair per line; values are sometimes quoted.
	const found = parameters.match(/^[ \t]*num_ctx[ \t]+"?(\d+)"?[ \t]*$/m);
	if (!found) {
		return undefined;
	}
	const value = Number(found[1]);
	return Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * Ask the server what the model's own context window is, once per model.
 *
 * Awaited by the factory rather than left to the first request: resolving it
 * late would send turn one at the default and every later turn at the real
 * value, and a changed `num_ctx` makes Ollama reload the model mid-task.
 *
 * Failure is not an error. A server that does not answer, or answers something
 * this cannot read, leaves the entry null and the caller falls back exactly as
 * it did before.
 */
export async function primeDeclaredNumCtx(
	baseUrl: string | undefined,
	modelId: string | undefined,
	fetchImpl: typeof fetch,
	logger?: BasicLogger,
	/**
	 * The request's stop. An abort ends the read and records nothing: the
	 * server was not asked to the end, so its silence is not an answer.
	 */
	signal?: AbortSignal,
): Promise<void> {
	if (!modelId) {
		return;
	}
	const key = declaredKey(baseUrl, modelId);
	if (declaredNumCtx.has(key)) {
		return;
	}
	const root = normalizeOllamaBaseUrl(baseUrl) ?? "http://localhost:11434/api";
	// The catalog and the recommendations describe the *server*, so they are
	// primed once per root beside the per-model read rather than with it. A
	// failure here leaves the model's own `num_ctx` doing exactly what it did
	// before, which is why it is not awaited as a precondition.
	const account = primeOllamaAccountStatus(baseUrl, fetchImpl, logger);
	try {
		const bound = AbortSignal.timeout(OLLAMA_METADATA_TIMEOUT_MS);
		const response = await fetchImpl(`${root}/show`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ model: modelId }),
			signal: signal ? AbortSignal.any([signal, bound]) : bound,
		});
		if (!response.ok) {
			declaredNumCtx.set(key, null);
			declaredFamily.set(key, null);
			declaredTrainedCtx.set(key, null);
			declaredTemperature.set(key, null);
			declaredThinkBudgetMessage.set(key, null);
			declaredCapabilities.set(key, null);
			await untilAborted(account, signal);
			return;
		}
		const payload = await response.json();
		const value = parseDeclaredNumCtx(payload);
		declaredNumCtx.set(key, value ?? null);
		if (value !== undefined) {
			logger?.debug?.(
				`[ollama] ${modelId} declares num_ctx ${value}; using it rather than the ${OLLAMA_DEFAULT_NUM_CTX} default`,
			);
		}
		const family = parseDeclaredFamily(payload);
		declaredFamily.set(key, family ?? null);
		if (family !== undefined) {
			logger?.debug?.(`[ollama] ${modelId} declares family ${family}`);
		}
		const trained = parseDeclaredTrainedCtx(payload);
		declaredTrainedCtx.set(key, trained ?? null);
		declaredTemperature.set(key, parseDeclaredTemperature(payload) ?? null);
		declaredThinkBudgetMessage.set(
			key,
			parseDeclaredThinkBudgetMessage(payload) ?? null,
		);
		declaredCapabilities.set(key, parseDeclaredCapabilities(payload) ?? null);
	} catch (error) {
		if (signal?.aborted) {
			throw signal.reason ?? error;
		}
		declaredNumCtx.set(key, null);
		declaredFamily.set(key, null);
		declaredTrainedCtx.set(key, null);
		declaredTemperature.set(key, null);
		declaredThinkBudgetMessage.set(key, null);
		declaredCapabilities.set(key, null);
	}
	await untilAborted(account, signal);
	const resolved = readResolvedOllamaWindow(baseUrl, modelId);
	if (
		resolved !== undefined &&
		readDeclaredNumCtx(baseUrl, modelId) === undefined
	) {
		logger?.debug?.(
			`[ollama] ${modelId} is a cloud model declaring no num_ctx; using its published window of ${resolved} rather than the ${OLLAMA_DEFAULT_NUM_CTX} default`,
		);
	}
}

/**
 * Forget what every model declared, so the next prime reads `/api/show` again.
 *
 * A host that outlives a session calls this when one starts. A model rebuilt
 * under the same name between two runs -- a new Modelfile, the same tag --
 * otherwise keeps the window, temperature and think-budget message read
 * before the rebuild for as long as the process lives.
 */
export function forgetDeclaredModelInfo(): void {
	declaredNumCtx.clear();
	declaredFamily.clear();
	declaredTrainedCtx.clear();
	declaredTemperature.clear();
	declaredThinkBudgetMessage.clear();
	declaredCapabilities.clear();
}

/** Test seam: forget every looked-up window and family. */
export function resetDeclaredNumCtx(): void {
	forgetDeclaredModelInfo();
	resetOllamaAccountStatus();
}

/**
 * Resolve the `num_predict` to request from the resolved model's output cap.
 *
 * `ollama-ai-provider-v2` names `num_predict` in its provider-options schema
 * and nowhere else: it never derives one from the request's
 * `maxOutputTokens`. So the per-turn cap the agent computes — and states in the
 * system prompt — reached Ollama on no request at all, and two things followed
 * from that.
 *
 * The cap itself was not enforced. Worse, Ollama sizes the thinking budget from
 * `min(num_predict, num_ctx)`: with no `num_predict` the whole context window is
 * the base, so a 128k-context model on effort `medium` (one quarter) was
 * allowed 32,000 thinking tokens while the prompt told it 8,000 — the figure
 * `/api/show` reports when asked with the cap the session believes it is
 * sending. Measured on a real session: single thinking blocks of ~16,000
 * tokens, twice the stated bound, and runs ending on "reached the maximum
 * output token limit" with the entire allowance spent reasoning and no tool
 * call emitted.
 *
 * Sending it makes both numbers true at once, which is the point: the bound in
 * the prompt is only worth stating if the server holds the model to it.
 */
export function readOllamaNumPredict(
	request: Pick<GatewayStreamRequest, "maxTokens">,
	context: GatewayProviderContext,
): number | undefined {
	// The request's cap first, and not only as a fallback ordering: it is the
	// number `buildOutputBudgetSection` puts in the system prompt, including
	// when the gateway synthesized it from a default. A local model's catalog
	// entry usually carries no output cap at all, so reading the model alone
	// would leave this undefined on exactly the models that need it.
	for (const value of [request.maxTokens, context.model?.maxOutputTokens]) {
		if (typeof value === "number" && Number.isFinite(value) && value > 0) {
			return Math.floor(value);
		}
	}
	return undefined;
}

/**
 * Time to wait for the response to start when no timeout is configured.
 *
 * Deliberately generous: Ollama holds `/api/chat` open while it cold-loads
 * the model and only sends response headers once loading finishes, so with a
 * large model (or a large `num_ctx`, which this vendor requests) the first
 * request of a session routinely takes minutes before the stream starts.
 * A tight budget here turns every cold load into a user-facing timeout error
 * (see cline/cline#12829 — the legacy handler's 30s default was only
 * tolerable because its retry decorator silently re-issued the request until
 * the model was loaded). Unreachable servers are not this timeout's job:
 * connection-level failures (refused, DNS) reject on their own immediately,
 * and users can always cancel a request from the UI. This only bounds the
 * accepted-but-silent case, and 5 minutes matches the header-timeout default
 * other AI SDK-based agents use.
 */
export const OLLAMA_DEFAULT_TIMEOUT_MS = 300_000;

/**
 * Read the configured request timeout (the legacy `requestTimeoutMs`
 * setting); zero/invalid values fall back to the default.
 */
export function readOllamaTimeoutMs(
	config: GatewayResolvedProviderConfig,
): number {
	const timeoutMs = config.timeoutMs;
	if (
		typeof timeoutMs === "number" &&
		Number.isFinite(timeoutMs) &&
		timeoutMs > 0
	) {
		return Math.floor(timeoutMs);
	}
	return OLLAMA_DEFAULT_TIMEOUT_MS;
}

/**
 * Wrap a fetch so the *response* must start within `timeoutMs`. Once headers
 * arrive the timer is cleared — streaming the body is never interrupted.
 * Mirrors the legacy handler, which raced the chat call (stream start)
 * against a timeout rather than bounding the whole generation.
 */
/**
 * A dispatcher with Node's stream timeouts switched off, or undefined where
 * there is none to configure.
 *
 * Node's `fetch` is undici, and undici applies a `bodyTimeout` (5 minutes by
 * default) *between body chunks* — it is not a budget for the whole response,
 * only for how long any single gap in it may be.
 *
 * Thinking itself is not the gap: Ollama streams reasoning deltas, so a model
 * that is thinking is sending chunks. The gap is before the first token —
 * prompt prefill, which the server does after the response headers are out.
 * At a large context that is minutes of silence on an otherwise healthy
 * connection, and undici aborts it with `UND_ERR_BODY_TIMEOUT`.
 *
 * This interacts with our own transcript rewrites, which is why it surfaced
 * now. A stale-read rewrite changes bytes mid-transcript and invalidates the
 * provider's prefix cache from that point, so the next request re-prefills
 * what would otherwise have been cached — the longest possible gap, produced
 * by the cleanup that is supposed to help. `headersTimeout` goes for the
 * related cold-load reason: Ollama holds the response open while it loads a
 * model and sends no headers until it is ready.
 *
 * Removing these is safe precisely because this vendor already brings its own
 * bound: `withOllamaResponseTimeout` fails a request that never *starts*. What
 * is being given up is only the rule that a started response must keep
 * arriving at a fixed rate, which is the rule a thinking model breaks by
 * design.
 *
 * Resolved once, lazily, and never rethrows: a runtime without undici (a
 * browser, a custom fetch) simply gets no dispatcher and keeps its own
 * behaviour.
 *
 * The import alone is not enough in a bundled host, and that is not a
 * hypothetical. A variable specifier is invisible to a bundler by
 * construction — that is the point of it — so esbuild leaves `import("undici")`
 * in the output as a *runtime* resolution against the extension's own
 * directory. A packaged VSIX ships no `node_modules`, so it resolved nothing,
 * the catch below swallowed it, and every build shipped with undici's default
 * five-minute `bodyTimeout` still in force while reporting nothing at all.
 * `UND_ERR_BODY_TIMEOUT` kept ending runs across four releases that were
 * supposed to have fixed it.
 *
 * Hence {@link setOllamaNoStreamTimeoutDispatcher}: a host that already has
 * undici linked hands one in, and the dynamic import stays as the fallback for
 * hosts that do not. Nothing here reaches for a bundler-visible import, because
 * that is exactly what this package cannot have.
 */
let cachedDispatcher: unknown;
let dispatcherResolved = false;

/**
 * Supply the dispatcher instead of having this module find one.
 *
 * For hosts that bundle: the injected value is used as-is and no import is
 * attempted. Passing `undefined` clears an earlier injection and lets the
 * import run again, which is what tests need between cases.
 */
export function setOllamaNoStreamTimeoutDispatcher(dispatcher: unknown): void {
	cachedDispatcher = dispatcher;
	dispatcherResolved = dispatcher !== undefined;
}

/**
 * Whether a dispatcher is in force, for hosts that want to say so in a log.
 *
 * Exported because the absence of one is invisible from the outside and was
 * invisible for four releases: the wrapper works either way, and the only
 * symptom is a timeout minutes later that looks like a network fault.
 */
export function hasOllamaNoStreamTimeoutDispatcher(): boolean {
	return cachedDispatcher !== undefined;
}

/**
 * A fetch that is known to honour `init.dispatcher`, when the host has one.
 *
 * `dispatcher` is undici's extension to `RequestInit`, and it only does
 * anything if the fetch reading it *is* undici's. `globalThis.fetch` is undici
 * in plain Node, so passing the dispatcher there is enough — but not every host
 * leaves that global alone. A VS Code extension host installs its own
 * proxy-aware fetch over the global, and a wrapper that rebuilds the request
 * from the fields it knows about drops the ones it does not. The dispatcher
 * then goes out with every request and takes effect on none of them.
 *
 * That is not a hypothetical either. It is why `UND_ERR_BODY_TIMEOUT` survived
 * the fix that installed the dispatcher: the vendor logged `attached` on a
 * dispatcher that was silently discarded one layer up, and the default
 * five-minute `bodyTimeout` kept killing prefill. The log was true and useless.
 *
 * So a host that has undici hands over its `fetch` as well as its `Agent`, and
 * the two travel together.
 *
 * A caller-supplied `config.fetch` wins only when it is actually routing
 * something. The distinction matters because the VS Code host supplies one
 * unconditionally — `@/shared/net` documents its VS Code branch as "uses global
 * fetch (VSCode provides proxy configuration)" — so preferring any supplied
 * fetch meant preferring the global, and the dispatcher went on being ignored
 * with a log line reading `fetch: caller-supplied` to prove it. Where the
 * supplied fetch *is* the global there is nothing to defer to; where it is not,
 * it is a proxy agent or a test double and it keeps precedence.
 */
let injectedFetch: typeof fetch | undefined;

export function setOllamaFetch(value: typeof fetch | undefined): void {
	injectedFetch = value;
}

export function hasOllamaFetch(): boolean {
	return injectedFetch !== undefined;
}

/**
 * The same two facts, for the other vendors that talk to a local server.
 *
 * The undici problem is not Ollama's -- it belongs to any endpoint whose
 * prefill can outrun a five-minute header timeout, which is every local engine
 * serving a long agentic prompt. The state stays here rather than being
 * duplicated: one dispatcher, one fetch, one place a host installs them. The
 * names are the debt from this having been an Ollama-only concern first.
 */
export async function resolveLocalStreamDispatcher(): Promise<unknown> {
	return resolveNoStreamTimeoutDispatcher();
}

/** The fetch known to honour `init.dispatcher`, if a host handed one over. */
export function localStreamFetch(): typeof fetch | undefined {
	return injectedFetch;
}

async function resolveNoStreamTimeoutDispatcher(): Promise<unknown> {
	if (dispatcherResolved) {
		return cachedDispatcher;
	}
	dispatcherResolved = true;
	try {
		// The specifier is a variable on purpose: a literal makes `undici` a hard
		// build-time dependency of this package, and this package also builds for
		// the browser, where there is no undici to depend on. Kept optional and
		// resolved at runtime, it stays a capability rather than a requirement.
		const specifier = "undici";
		const undici = (await import(specifier)) as {
			Agent?: new (options: Record<string, unknown>) => unknown;
		};
		cachedDispatcher = undici.Agent
			? new undici.Agent({ bodyTimeout: 0, headersTimeout: 0 })
			: undefined;
	} catch {
		cachedDispatcher = undefined;
	}
	return cachedDispatcher;
}

function requestUrl(input: Parameters<typeof fetch>[0]): string {
	if (typeof input === "string") {
		return input;
	}
	if (input instanceof URL) {
		return input.toString();
	}
	return (input as Request).url;
}

export function withOllamaResponseTimeout(
	baseFetch: typeof fetch,
	timeoutMs: number,
	dispatcher?: unknown,
	options?: { logger?: BasicLogger; toolResultText?: boolean },
): typeof fetch {
	return (async (input, init) => {
		const url = requestUrl(input);
		// One parse serves both jobs: the images have to be folded back onto the
		// tool message they came from, and the health probe wants to name the
		// model it is waiting for. These bodies are a quarter of a megabyte.
		const rewritten = rewriteOllamaChatBody(init?.body, {
			toolResultText: options?.toolResultText === true,
		});
		if (rewritten?.merged) {
			options?.logger?.debug?.(
				`[ollama] folded ${rewritten.merged} tool-result image message(s) back onto their tool messages`,
			);
		}
		const probe = createOllamaHealthProbe({
			url,
			fetch: baseFetch,
			model: rewritten?.model,
			dispatcher,
			logger: options?.logger,
		});
		const timeoutController = new AbortController();
		// The wait for the first byte is bounded by the server's own liveness
		// rather than by a constant. Prefill at a large context is silence of
		// exactly the shape a dead server makes, and the only thing that tells
		// the two apart is asking.
		const headerWatcher = watchForStall({
			probe,
			intervalMs: timeoutMs,
			logger: options?.logger,
			label: "response",
			onDead: (elapsedMs) =>
				timeoutController.abort(
					new Error(
						`Ollama did not start responding within ${Math.round(
							elapsedMs / 1000,
						)} seconds and stopped answering health checks`,
					),
				),
		});
		// AbortSignal.any keeps upstream cancellation live for the entire
		// request (including body streaming after the timer is cleared) and
		// cleans up its own listeners — no manual listener management.
		const upstreamSignal = init?.signal;
		const signal = upstreamSignal
			? AbortSignal.any([upstreamSignal, timeoutController.signal])
			: timeoutController.signal;
		// `dispatcher` is an undici extension to RequestInit; a runtime that does
		// not know the key ignores it, and it is undefined where there is no
		// undici to configure. Resolved by the caller rather than awaited here:
		// an await before `baseFetch` moves the call after any synchronous
		// abort, so a signal that fires immediately would be attached too late.
		let response: Response;
		try {
			response = await baseFetch(input, {
				...init,
				...(rewritten ? { body: rewritten.body } : {}),
				signal,
				...(dispatcher ? { dispatcher } : {}),
				// The same rule again, arriving from the other runtime. Bun's fetch
				// applies its own bound on the gap between body chunks, and
				// `dispatcher` is undici's key — Bun does not read it, so everything
				// argued above about `bodyTimeout` was true and had no effect wherever
				// the CLI runs. Measured on Bun 1.3.14 against a local server: a stream
				// that goes silent dies at 300s with `TimeoutError: The operation timed
				// out.`; the same stream with this flag was still alive past 800s; and
				// a stream sending a chunk every 30s ran to completion at 600s. So it
				// is a bound on the gap rather than a budget for the whole response,
				// and the gap is what this vendor exists to allow.
				//
				// A timeout that names nothing is what makes this expensive. The
				// message carries no host, no URL and no subsystem, so it reads as a
				// network fault and gets blamed on the server. The two bounds that are
				// actually ours both say so — `Ollama did not start responding within
				// Ns` and `Ollama stopped responding: no response data for Ns` — and
				// both ask the server whether it is alive instead of trusting a
				// constant. Giving this one up costs nothing those two do not cover.
				//
				// Unknown keys in a fetch init are ignored, so this is inert on Node
				// for the same reason `dispatcher` is inert on Bun.
				// `timeout` is Bun's extension to RequestInit and `dispatcher` is
				// undici's; neither is in the DOM lib, so the cast goes through
				// `unknown` rather than claiming a direct overlap that does not exist.
				timeout: false,
			} as unknown as RequestInit);
		} finally {
			headerWatcher.stop();
		}
		// The same rule, applied to the body. undici's `bodyTimeout` is switched
		// off wherever the dispatcher takes, and was never honoured where it did
		// not; either way the bound that matters is this one.
		return withStallWatchdog(response, {
			probe,
			logger: options?.logger,
			label: "response data",
		});
	}) as typeof fetch;
}

/**
 * Ollama's wire names for the sampling parameters, in the order the API docs
 * list them.
 *
 * Spelled out rather than derived from the camelCase keys: `top_k` is not what
 * a naive transform produces from `topK`, and a settings screen that silently
 * sends `topk` looks exactly like one whose values do nothing.
 */
const OLLAMA_SAMPLING_WIRE_NAMES = {
	temperature: "temperature",
	topK: "top_k",
	topP: "top_p",
	minP: "min_p",
	typicalP: "typical_p",
	repeatLastN: "repeat_last_n",
	repeatPenalty: "repeat_penalty",
	presencePenalty: "presence_penalty",
	frequencyPenalty: "frequency_penalty",
	seed: "seed",
	numPredict: "num_predict",
	numKeep: "num_keep",
	numGpu: "num_gpu",
	stop: "stop",
	thinkBudget: "think_budget",
	thinkBudgetMessage: "think_budget_message",
} as const satisfies Record<
	Exclude<keyof ProviderSamplingOptions, "reasoningLevel">,
	string
>;

/**
 * Translate configured sampling parameters onto the wire.
 *
 * Only fields the user actually set are sent. An unset field is not a zero: a
 * local model carries a sampler in its Modelfile — often one that was tuned and
 * measured against that quant — and a client that sends a complete set on every
 * request silently replaces it. An empty `stop` list is dropped for the same
 * reason.
 */
export function buildOllamaSamplingOptions(
	sampling: ProviderSamplingOptions | undefined,
): Record<string, unknown> {
	if (!sampling) {
		return {};
	}
	const options: Record<string, unknown> = {};
	for (const [key, wireName] of Object.entries(OLLAMA_SAMPLING_WIRE_NAMES)) {
		const value = sampling[key as keyof ProviderSamplingOptions];
		if (value === undefined || value === null) {
			continue;
		}
		if (typeof value === "number" && !Number.isFinite(value)) {
			continue;
		}
		if (typeof value === "string" && value.trim() === "") {
			continue;
		}
		if (Array.isArray(value)) {
			const entries = value.filter((entry) => entry.trim() !== "");
			if (entries.length === 0) {
				continue;
			}
			options[wireName] = entries;
			continue;
		}
		options[wireName] = value;
	}
	return options;
}

/**
 * The budget shares a stored thinking level can name.
 *
 * Until the level and the budget were separated, the Ollama panel's "Thinking
 * level" dropdown stored its choice in `reasoning.effort`, and the server read
 * that level as a share of the response. That dropdown is still the budget and
 * still writes the same field, so every saved profile keeps its value; what
 * changed is where the value goes. It is sent as `think_budget`, never as the
 * model's level. `xhigh` is the dropdown's spelling of `max`.
 */
const OLLAMA_THINK_BUDGET_SHARES: ReadonlySet<string> = new Set([
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
]);

/**
 * `think` and `think_budget` for one request, each from its own setting.
 *
 * - `think` is the model's level when one was chosen (`sampling.reasoningLevel`),
 *   `false` when thinking is off, and `true` otherwise -- the model's default
 *   level. A level is never read as a bound.
 * - `think_budget` is `sampling.thinkBudget` when set, else the share the
 *   budget dropdown stored in `reasoning.effort`. Nothing when thinking is off.
 *
 * On a server from before the separation a level in `think` still outranks
 * `think_budget`; with no level chosen the budget applies there exactly as it
 * does on a current one, so a profile that never picks a level gets the same
 * bound from both.
 */
export function resolveOllamaThinking(input: {
	/** `"none"` for thinking off, as `toAiSdkReasoning` reports it. */
	requested?: string;
	/** The stored `reasoning.effort`: the budget dropdown's share. */
	effort?: string;
	sampling?: ProviderSamplingOptions;
}): { think: boolean | string; thinkBudget?: string } {
	if (input.requested === "none") {
		return { think: false };
	}
	const level = input.sampling?.reasoningLevel?.trim();
	const configured = input.sampling?.thinkBudget?.trim();
	const effort = input.effort?.trim().toLowerCase();
	const thinkBudget =
		configured ||
		(effort && OLLAMA_THINK_BUDGET_SHARES.has(effort) ? effort : undefined);
	return {
		think: level || true,
		...(thinkBudget ? { thinkBudget } : {}),
	};
}

/** Read the sampling parameters carried on the resolved provider config. */
export function readOllamaSamplingOptions(
	config: GatewayResolvedProviderConfig,
): ProviderSamplingOptions | undefined {
	const sampling = config.options?.sampling;
	return sampling && typeof sampling === "object"
		? (sampling as ProviderSamplingOptions)
		: undefined;
}

export async function createOllamaProviderModule(
	config: GatewayResolvedProviderConfig,
	context: GatewayProviderContext,
): Promise<ProviderFactoryResult> {
	// An API key is only needed for Ollama Cloud (ollama.com); local servers
	// accept unauthenticated requests, so a missing key is not an error. This
	// provider takes auth through headers rather than an `apiKey` field, so the
	// bearer is built here; an explicitly configured header still wins.
	const apiKey = await resolveApiKey(config);
	// xOllama on its own port: an unset URL is Ollama's to the package below.
	const xollama = config.providerId === "xollama";
	const baseURL = normalizeOllamaBaseUrl(
		config.baseUrl || (xollama ? XOLLAMA_DEFAULT_BASE_URL : undefined),
	);
	const headers = {
		...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
		...config.headers,
	};
	// Reported at the point of use, not only where it is installed. A host that
	// injects one and a host that finds one are indistinguishable from here,
	// and so is a host that got neither — the wrapper works either way and the
	// only symptom is a stall minutes later that reads as a network fault.
	const streamDispatcher = await resolveNoStreamTimeoutDispatcher();
	// A supplied fetch that is merely the global is not a routing decision, and
	// the global is the one that discards `init.dispatcher`.
	const suppliedFetch =
		config.fetch && config.fetch !== globalThis.fetch
			? config.fetch
			: undefined;
	// The dispatcher decides the order, not the supplier. `dispatcher` is
	// undici's own extension to `RequestInit`, so a wrapper that rebuilds the
	// request from the fields it knows about drops it -- and a caller-supplied
	// fetch is exactly such a wrapper, installed for proxy and CA config that a
	// local Ollama endpoint does not go through anyway. Preferring it silently
	// reinstated undici's five-minute `headersTimeout` on a request the log had
	// just called timeout-free. Measured: a 71,963-token prompt whose prefill
	// ran past that limit died 917 seconds later -- three attempts at 300
	// seconds -- reported as `UND_ERR_HEADERS_TIMEOUT` and reading as a network
	// fault. The dispatcher only means something to a fetch that reads it, so
	// when there is one to honour, that fetch goes first.
	const requestFetch =
		streamDispatcher && injectedFetch
			? injectedFetch
			: (suppliedFetch ?? injectedFetch);
	const usingSuppliedFetch = requestFetch === suppliedFetch;
	// xOllama's local key on everything this provider sends it, probes and
	// PolyKV calls included, not only on the chat the package sends.
	// Innermost, so a saved body is the one the server got, every field the
	// layers below add included. See `request-capture.ts`.
	// xOllama's engine key, or plain Ollama's conversation id, which has no
	// engine key to carry it (`handler-factory.ts`).
	const captureOptions = context.config?.options as
		| Record<string, unknown>
		| undefined;
	const captureSession =
		captureOptions?.polykvSessionId ?? captureOptions?.requestCaptureSessionId;
	const sentFetch = withModelRequestCapture(
		ensureFetch(requestFetch),
		typeof captureSession === "string" && captureSession
			? captureSession
			: undefined,
	);
	const serverFetch = xollama
		? withXollamaAuth(
				sentFetch,
				config.baseUrl || XOLLAMA_DEFAULT_BASE_URL,
				headers,
			)
		: sentFetch;
	context.logger?.debug(
		streamDispatcher
			? `[ollama] stream dispatcher attached: undici body/headers timeouts disabled (fetch: ${
					usingSuppliedFetch
						? "caller-supplied — it may discard the dispatcher, leaving undici's defaults in force"
						: injectedFetch
							? "host undici"
							: "global — the dispatcher may be discarded by it"
				})`
			: "[ollama] no stream dispatcher: undici's default bodyTimeout applies to this request",
	);
	// Before the first request, so the window the model declares is in hand by
	// the time `provider.ollama.native-options` builds `num_ctx`. Awaited here
	// rather than resolved lazily: a `num_ctx` that changes between turns makes
	// Ollama reload the model mid-task.
	await primeDeclaredNumCtx(
		config.baseUrl,
		context.model?.id,
		serverFetch,
		context.logger,
		context.signal,
	);
	// Whether this server re-renders `thinking` back into the prompt, measured
	// here rather than named anywhere. It costs two `/api/chat` calls with
	// `num_predict: 1`, once per model per process, and it has to run before the
	// first request because `toAiSdkMessages` decides what to send from the
	// answer -- and the compaction pipeline reads the same cache, so the two
	// must not disagree about what the request contains. Deliberately at first
	// use and not at settings time: the probe needs the weights loaded, and a
	// 27B model loading because a panel opened is not a trade worth making.
	// Built once and shared with the probe below: the probe issues real
	// `/api/chat` requests that can sit through a cold model load, so it needs
	// the same dispatcher and the same absent body timeout as the turns do. An
	// unwrapped probe fetch puts undici's five-minute `headersTimeout` back on
	// exactly the request most likely to exceed it.
	// xOllama's own request fields, inside the timeout layer so the body the
	// health probe and the image fold read is the one that is sent.
	// Generation notices, innermost so the field rides on the body every other
	// layer has finished. xOllama only: stock Ollama has no such field.
	const noticeOptions = (context.config?.options ?? {}) as Record<
		string,
		unknown
	>;
	const noticeSession = noticeOptions.polykvSessionId;
	const noticesFetch = xollama
		? withGenerationNotices(serverFetch, {
				settings: readGenerationNoticeSettings(noticeOptions),
				sessionId:
					typeof noticeSession === "string" && noticeSession
						? noticeSession
						: undefined,
				sideCall:
					noticeOptions.polykvSideCallOf !== undefined ||
					noticeOptions.polykvBooking !== undefined,
				isChat: (url) => /\/api\/chat$/.test(url),
				capability: async () =>
					(await probeXollama(config.baseUrl, serverFetch))?.generationNotice,
				signalUrl: `${xollamaOrigin(config.baseUrl)}/api/xollama/notice`,
				...(config.headers ? { headers: config.headers } : {}),
			})
		: serverFetch;
	const xollamaWindow = readXollamaWindowOptions(
		context.config?.options as Record<string, unknown> | undefined,
		context.model?.contextWindow,
	);
	const fieldsFetch = xollama
		? withXollamaRequestFields(noticesFetch, {
				...(context.logger ? { logger: context.logger } : {}),
				window: xollamaWindow,
				pooling:
					(
						(context.config?.options as Record<string, unknown> | undefined)
							?.polykv as { enabled?: unknown } | undefined
					)?.enabled !== false,
				pinPrefix:
					(
						(context.config?.options as Record<string, unknown> | undefined)
							?.polykv as { pinPrefix?: unknown } | undefined
					)?.pinPrefix !== false,
				engine: () => xollamaEngineRequest(context),
			})
		: serverFetch;
	// A swarm agent on a plain xOllama model with pool seats runs as it would
	// on opencoti: attached to its group's owner, through the engine proxy.
	const wireFetch = xollama
		? await untilAborted(
				xollamaWorkerFetch(config, context, fieldsFetch, serverFetch),
				context.signal,
			)
		: fieldsFetch;
	const timeoutFetch = withOllamaResponseTimeout(
		wireFetch,
		readOllamaTimeoutMs(config),
		streamDispatcher,
		{
			logger: context.logger,
			toolResultText: context.config?.toolResultFormat === "text",
		},
	);
	if (context.model?.id) {
		// On xOllama at the size the conversation will ask for, so the model is
		// loaded once and at that size (`xollamaLoadPlacement`). Both probes are
		// shared with other requests for the same server, so an abort ends this
		// request's wait: the reasoning probe stops once nobody waits on it, and
		// the placement read keeps its own bound.
		const placement = xollama
			? await untilAborted(
					xollamaLoadPlacement(
						config.baseUrl || XOLLAMA_DEFAULT_BASE_URL,
						xollamaWindow,
						serverFetch,
					),
					context.signal,
				)
			: undefined;
		await primeOllamaReinjection(
			config.baseUrl,
			context.model.id,
			timeoutFetch,
			{
				...(placement ? { placement } : {}),
				// The chat's own `num_ctx` (provider-option-rules reads the same),
				// so the probe loads the model the way the turn will.
				options: { num_ctx: readOllamaNumCtx(context) },
			},
			context.signal,
		);
	}
	// Before the first request, because the SDK reads this global at the moment
	// it logs. The provider warns once per reasoning part per request about a
	// message conversion it then throws away -- see `sdk-warnings` for why that
	// is false and what it costs to leave in.
	installAiSdkWarningLogger({
		...(context.logger ? { logger: context.logger } : {}),
	});
	// Outermost, so the header that names the queue is gone before anything
	// below could send it, and only for xOllama: stock Ollama has no such field.
	const progressFetch = xollama
		? withXollamaToolCallProgress(timeoutFetch, { logger: context.logger })
		: timeoutFetch;
	// Outside everything else: a cloud-model request waits here for one of the
	// ollama.com account's slots, which every session, agent and side call on
	// any server signed in as that account shares, before the stall watcher
	// below starts timing it.
	const providerFetch = withOllamaAccountSlots(progressFetch, {
		baseUrl: resolveOllamaOrigin(config.providerId, config.baseUrl),
		probeFetch: serverFetch,
		providerId: config.providerId,
		...(context.logger ? { logger: context.logger } : {}),
	});
	const provider = createOllama({
		...(baseURL ? { baseURL } : {}),
		...(Object.keys(headers).length > 0 ? { headers } : {}),
		compatibility: "strict",
		fetch: providerFetch,
	});
	// `num_ctx` and the sampler no longer ride on the model: this package has no
	// model-level options hook, so they reach the wire as request-scoped
	// provider options built by `provider.ollama.native-options`. That rule is
	// also the only place they can be merged rather than replace what the
	// option-rule pipeline already composed.
	// Empty-response retries (a common local-backend glitch that otherwise
	// hard-fails the task) are no longer attached here. `ai-sdk.ts` wraps every
	// provider's model in them, outside whatever the vendor attaches, which is
	// the placement this vendor wanted anyway -- a retry has to re-run the whole
	// request. Attaching them here as well would retry twice; opting out through
	// `retryEmptyResponses: false` would lose them. The shared defaults are the
	// ones this vendor was already passing.
	//
	// `keepToolImagesMiddleware` is the half of the shared media
	// handling that this vendor wants: the budget checks and base64 validation,
	// without the relocation to a synthetic user message. The native API carries
	// `images` on a tool message — the vendored converter is patched to fill it
	// — and relocating instead costs the model its entire reasoning history,
	// because a chat template replays thinking only from the last user turn
	// onward. See `ollama-tool-images.ts`, which folds the relocation back at
	// the wire layer if it ever reappears.
	return {
		operations: {
			language: (modelId: string) =>
				wrapLanguageModel({
					model: provider.chat(modelId) as LanguageModelV4,
					middleware: [keepToolImagesMiddleware],
				}),
		},
		buildStreamConfig: buildOllamaStreamConfig,
	};
}

/**
 * What core put on this xOllama call for the engine, read per request: a
 * compaction call's exact booking, whether the lead tree may take it, and a
 * pool it borrows. The lead's own pool is never "borrowed": the provider
 * builds that one itself.
 */
function xollamaEngineRequest(
	context: GatewayProviderContext,
): XollamaEngineRequest {
	const options = (context.config?.options ?? {}) as Record<string, unknown>;
	const booking = (options.polykvBooking as { numCtx?: unknown } | undefined)
		?.numCtx;
	const sessionId = options.polykvSessionId;
	const live =
		typeof sessionId === "string" ? getPolykvSession(sessionId) : undefined;
	return {
		...(typeof booking === "number" && Number.isInteger(booking) && booking > 0
			? { booking }
			: {}),
		...(options.polykvLeadPool === false ? { leadPool: false } : {}),
		...(live && live.layout !== "lead" ? { borrowedPool: live.poolId } : {}),
		...(typeof sessionId === "string" && sessionId
			? { sessionKey: sessionId }
			: {}),
		...(typeof options.polykvSideCallOf === "string" && options.polykvSideCallOf
			? { sideCallOf: options.polykvSideCallOf }
			: {}),
	};
}

/**
 * The swarm worker layer for a delegated agent on xOllama, or `fieldsFetch`
 * itself where the agent is not one or the model cannot pool it.
 *
 * Pooled only where the engine is the client's to drive: a plain model (a
 * council's pools are xOllama's), with seats for client pools, on a server
 * that negotiates windows -- a worker is counted against the window its turn
 * reports in `X-Context-Window`, and without the header every pooled turn
 * reads as a pool the server lost.
 *
 * The worker layer sits outside xOllama's request fields, so the pool and
 * window it places are on the body those fields see, and every call it makes
 * to the engine goes through the same fields -- the render its pools are cut
 * from included, which is what makes the render match the chat.
 */
async function xollamaWorkerFetch(
	config: GatewayResolvedProviderConfig,
	context: GatewayProviderContext,
	fieldsFetch: typeof fetch,
	serverFetch: typeof fetch,
): Promise<typeof fetch> {
	const modelId = context.model?.id;
	const request = readOpencotiRequestOptions(context);
	if (!modelId || !request.worker) {
		return fieldsFetch;
	}
	const baseUrl = config.baseUrl || XOLLAMA_DEFAULT_BASE_URL;
	const [model, server] = await Promise.all([
		readXollamaModel(baseUrl, modelId, serverFetch),
		probeXollama(baseUrl, serverFetch),
	]);
	if (
		model === undefined ||
		model.council ||
		model.clientPools <= 0 ||
		!server?.features.includes(XOLLAMA_CONTEXT_WINDOW_FEATURE)
	) {
		return fieldsFetch;
	}
	return createPolykvWorkerFetch({
		fetch: xollamaEngineFetch(fieldsFetch),
		worker: request.worker,
		baseUrl: xollamaEngineRoot(baseUrl, modelId),
		dialect: OLLAMA_WIRE_DIALECT,
		...(request.workerMaxTokens !== undefined
			? { workerMaxTokens: request.workerMaxTokens }
			: {}),
		...(request.agentWindow ? { agentWindow: request.agentWindow } : {}),
		...(context.logger
			? {
					log: (message: string) => context.logger?.log(`[xollama] ${message}`),
				}
			: {}),
	});
}

/**
 * The effort to offer where a level has to be named and none was chosen.
 *
 * `medium` rather than the strongest: asking a model to think is not asking it
 * to think as hard as it can. On Ollama an effort level also bounds how much of
 * the response the model may spend inside the thinking block, so the middle of
 * the scale is the reading that leaves room for an answer.
 *
 * It is deliberately **not** sent for a request that named no level. A level is
 * a budget here, and it outranks the model's own `PARAMETER think_budget`, so
 * naming one on the user's behalf silently overrides the model — see
 * `provider.ollama.native-options`, which sends a bare `think: true` instead.
 */
export const OLLAMA_DEFAULT_REASONING_EFFORT = "medium" as const;

/**
 * Ollama's stream config: the shared one, plus a level whenever the request did
 * not settle on one.
 *
 * The AI SDK's vocabulary is a scale of efforts — `none`, `minimal`, `low`,
 * `medium`, `high`, `xhigh` — with no plain "on". `provider-default` is the
 * nearest thing, but it means "whatever the model was constructed with", and
 * this vendor constructs models with no reasoning setting precisely so
 * reasoning stays a per-request decision.
 *
 * A request that named no level gets no level from here. It used to get
 * `medium`, on the reasoning that an absent config means "never asked" rather
 * than "off" — which is still true, and still matters: with `think` absent a
 * reasoning model thinks into `content` instead, measured as a turn at ~51k
 * input with 32,000 output tokens available ending on "Model reached the
 * maximum output token limit before completing the turn".
 *
 * What was wrong was answering that with a level. On Ollama a level *is* a
 * budget and it outranks the model's own `PARAMETER think_budget`, so the
 * default capped an unbounded model at 2,000 tokens and halved a model that
 * declared `high`. Saying "think" without saying how much is now
 * `provider.ollama.native-options`'s job, as a bare `think: true`; the
 * measurements are in the comment there.
 *
 * This function keeps only the half that is genuinely top-level: a level the
 * user chose, passed through untouched, and `"none"` for an explicit off. The
 * portable resolver's `medium`-for-`enabled: true` is cleared, because that is
 * the synthesis this exists to undo.
 *
 * An explicit `enabled: false` still means off — it reaches
 * `buildAiSdkStreamConfig` as `"none"`, so `config.reasoning` is already set
 * and this leaves it alone. Only the unset case is filled in, and only here:
 * Ollama is the provider whose wire format has a `think` field, so it is the
 * provider that has to say what silence means.
 *
 */
export function buildOllamaStreamConfig(
	request: GatewayStreamRequest,
	context: GatewayProviderContext,
): Partial<CallSettings> {
	const config = buildAiSdkStreamConfig(request, context);
	// xOllama names the engine session on every turn, so opencoti keeps the
	// session's slot and admits its turns as a running session's.
	// Its council also reads which tools only read.
	const sessionHeaders =
		context.config?.providerId === "xollama"
			? {
					...xollamaSessionHeaders(request.sessionId),
					...xollamaReadOnlyHeaders(request.tools),
					// Where the text of a tool call still being written goes; see
					// `xollama-tool-progress`. Only a turn that can call a tool.
					...(request.tools && request.tools.length > 0
						? { [STREAM_SIDE_PARTS_HEADER]: openStreamSideParts().id }
						: {}),
				}
			: {};
	// Resolved from the request, not from `config.reasoning`: the portable
	// resolver fills the latter with `medium` for a bare `enabled: true`, and
	// Ollama can carry a level *and* a budget, so a level reaching the wire has
	// to be one somebody actually chose.
	const named = toAiSdkReasoning(request.reasoning);
	return {
		...config,
		reasoning: named,
		...(Object.keys(sessionHeaders).length > 0
			? { headers: { ...config.headers, ...sessionHeaders } }
			: {}),
	};
}
