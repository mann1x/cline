import { toolResultForModel } from "../agent";
import { withRecentToolImages } from "./tool-images";
import type { ToolResultFormat } from "./tool-result-text";

/**
 * Chars-per-token approximation used for compaction triggering, request-size
 * diagnostics and the remaining-context term of the output cap.
 *
 * 3 chars/token is the starting point: it deliberately over-counts against the
 * conventional 4 so trigger thresholds fire before provider rejection rather
 * than after. It stays the value in force until a provider reports what a
 * request actually cost, after which `observeRequestTokens` replaces it with
 * the measured ratio for that provider and that content.
 *
 * The reason to prefer a measured ratio over a conservative constant is that
 * over-counting is only safe in one direction. It makes the compaction trigger
 * fire early (safe), but it also shrinks the remaining-context term that caps
 * output (not safe) -- and that term is a difference of two large numbers, so
 * it amplifies whatever error the approximation carries. Measured against one
 * provider's own tokenizer, 3 ran 15-18% high on reasoning-heavy English, and
 * a 0.14% error in the estimate became an 18.4% error in the cap. Safety
 * margin belongs in the thresholds that want it -- which already state it
 * explicitly -- not in the approximation every caller reads.
 */

export const CHARS_PER_TOKEN = 3;

/**
 * The same approximation, for reasoning text specifically.
 *
 * One ratio for a whole request is a weighted average of two populations that
 * do not tokenize alike. A serialized request is mostly JSON, code and tool
 * output — punctuation, escapes and identifiers, where a character is often
 * not a token's worth of anything, measured on this workload at 3.8 to 4.4
 * characters per token. Reasoning is prose the model wrote for itself, and runs
 * near 2.7.
 *
 * Averaging them works exactly as long as the mix holds still, and it does not:
 * reasoning was between 32% and 61% of a live transcript by characters and
 * moved every turn. Each departure from the average becomes error, and the
 * error is not symmetric in consequence. A request that is unusually
 * reasoning-heavy is *undercounted*, which is the direction that lets a request
 * be built too large — measured live at 71,610 estimated tokens for a request
 * the server then rejected against a 110,000 window, which cost that run its
 * transcript: overflow recovery is deliberately deterministic, so it fell to
 * basic compaction and cut nineteen messages to three.
 *
 * So the two are counted apart. This is the starting point for the reasoning
 * half, replaced by measurement as soon as a turn reports what its own output
 * cost.
 */
export const THINKING_CHARS_PER_TOKEN = 2.7;

/**
 * A ratio outside these bounds says something went wrong with the measurement
 * rather than something about the content -- a truncated request, a provider
 * counting something other than the prompt -- so it is discarded.
 *
 * The upper bound has to clear what a large-vocabulary tokenizer does to a
 * serialized request, which is well past the 4-ish chars/token of plain English:
 * `measureRequestInputChars` counts JSON, where every quote, brace and escape is
 * a character but rarely a token of its own. Measured on Gemma-4 (262k vocab)
 * against its own count: 645,803 serialized characters for 78,138 prompt tokens,
 * a ratio of 8.26. At a ceiling of 8 that observation -- and every later one in
 * the session -- was discarded as broken, so the ratio stayed frozen at a stale
 * 5.07 while the estimate it fed ran 1.7x high, and the remaining-context term
 * of the output cap decayed from 14,695 tokens to 60 over ten turns.
 */
/**
 * How much of a measured count must survive the reasoning term for the
 * remainder to be evidence about the rest of the request.
 */
const RESIDUAL_SIGNAL_SHARE = 0.2;
const MIN_OBSERVED_CHARS_PER_TOKEN = 1.2;
const MAX_OBSERVED_CHARS_PER_TOKEN = 16;

/** Weight given to the newest observation once a baseline exists. */
const OBSERVATION_WEIGHT = 0.3;

/**
 * Calibration state, held on `globalThis` rather than in module scope.
 *
 * Module scope would be the obvious home and is the wrong one here, because
 * this module does not exist once at runtime. `@cline/llms` bundles internal
 * workspace code into its own output ("bundle internal workspace code" --
 * llms/bun.mts filters `@cline/*` out of `external`), while `@cline/core`
 * keeps its declared dependencies external and imports the published package.
 * So the gateway, which records what a request cost, and the compaction
 * pipeline, which reads it back, run against two different copies of this file
 * with two different sets of module variables.
 *
 * That is not a hypothetical: it shipped. Across 14 consecutive compaction
 * decisions the observed request count stayed `undefined` and the ratio stayed
 * on its 3.0 default while the provider was reporting real counts on every
 * turn -- so the trigger fell back to an estimate running 1.96x high, and
 * compacted transcripts that had ample room.
 *
 * `Symbol.for` resolves through the cross-realm registry, so every copy of
 * this module -- however many the bundler produces -- addresses the same slot.
 */
const CALIBRATION_STATE = Symbol.for("cline.shared.tokenCalibration");

interface TokenCalibrationState {
	charsPerToken?: number;
	thinkingCharsPerToken?: number;
	requestTokens?: number;
	requestTokensChars?: number;
	requestTokensReasoningChars?: number;
	requestTokensOwner?: string;
	contextOverflow?: ContextOverflowReport;
	contextOverflowOwner?: string;
	outputCap?: OutputCapReport;
	outputCapOwner?: string;
}

/**
 * Who a record in this slot describes, and who may read it back.
 *
 * The three records below -- what the last request cost, what capped it, and
 * whether it found room at all -- are statements about one conversation, held
 * in one process-wide slot. Everything that streams through the gateway used to
 * be able to write them, and one of the two hosts never set the flag that opts
 * out: a vision description or a commit message could leave its own small count
 * standing as "the last request", and the compaction pass that read it next
 * concluded the transcript had room it did not have (mann1x/cline#68).
 *
 * So a write says whose it is and a read says who is asking. Unknown on either
 * side answers yes -- a caller that cannot name itself gets the old behaviour
 * rather than nothing, which keeps a missing id costing an estimate instead of
 * a measurement.
 */
function ownerAnswersFor(
	owner: string | undefined,
	reader: string | undefined,
): boolean {
	if (owner === undefined || reader === undefined) {
		return true;
	}
	return owner === reader;
}

/**
 * What the request path found when it ran out of room.
 *
 * Every other trigger in this file is a projection: a character count, a ratio,
 * a share held back against the ratio being wrong. This one is not. It is the
 * budget arithmetic having already failed for a request that was about to go
 * out, which is true whatever the projections said.
 */
export interface ContextOverflowReport {
	contextWindow: number;
	estimatedInputTokens: number;
	reserveTokens: number;
	remainingContext: number;
	minOutputTokens: number;
}

/**
 * Which term set the output cap on the last request.
 *
 * `requested` is the caller's own limit (a configured `num_predict`, say),
 * `model-max-output` the model's declared ceiling, `default` the synthesized
 * fallback -- none of which compaction can move. `remaining-context` and
 * `context-overflow` are the window: the room left after the prompt, which is
 * exactly what compaction makes.
 */
export type OutputCapSource =
	| "requested"
	| "default"
	| "model-max-output"
	| "remaining-context"
	| "context-overflow"
	| "uncapped";

/**
 * What limited the reply, recorded for whoever has to react to a truncation.
 *
 * A turn cut off at its output cap looks identical either way -- same finish
 * reason, same half-written message -- but the two causes want opposite
 * responses. A window-bound cap is compaction's to fix. A cap that came from
 * the request or the model is not: shrinking the transcript cannot raise it, so
 * compacting there spends the transcript to change nothing, and the turn is
 * retried against the same ceiling with less of the work it was doing.
 */
export interface OutputCapReport {
	maxTokens?: number;
	source: OutputCapSource;
	/** Whether the winning term was the context window. */
	windowBound: boolean;
	/**
	 * The input estimate the window-bound term was computed from.
	 *
	 * Carried so a reader can ask whether the cap is corroborated. A cap is a
	 * conclusion drawn from an estimate, and an estimate can be wrong in the
	 * direction that starves it -- at which point acting on the cap means
	 * acting on the error. The provider's own count for the same request is
	 * the check, and this is the only number that makes the comparison
	 * possible.
	 */
	estimatedInputTokens?: number;
	/**
	 * The window the cap was resolved against, when the model declares one.
	 * Whatever decided the cap: a reader that wants to know what else fits
	 * beside the request needs the window, and a cap the caller asked for
	 * says nothing about it.
	 */
	contextWindow?: number;
}

function calibration(): TokenCalibrationState {
	const container = globalThis as unknown as Record<symbol, unknown>;
	const existing = container[CALIBRATION_STATE] as
		| TokenCalibrationState
		| undefined;
	if (existing) {
		return existing;
	}
	const created: TokenCalibrationState = {};
	container[CALIBRATION_STATE] = created;
	return created;
}

/**
 * The ratio in force: measured if a provider has reported one, otherwise the
 * conservative default.
 */
export function charsPerToken(): number {
	return calibration().charsPerToken ?? CHARS_PER_TOKEN;
}

/** The reasoning ratio in force: measured if a turn has reported one. */
export function thinkingCharsPerToken(): number {
	return calibration().thinkingCharsPerToken ?? THINKING_CHARS_PER_TOKEN;
}

/**
 * Record what a turn's own output cost, to calibrate the reasoning ratio.
 *
 * The evidence is already in the transcript: a completed assistant turn carries
 * the provider's own output-token count alongside the characters it produced.
 * Only turns that are mostly reasoning are used — the caller decides that,
 * since it is the one holding the message — because a turn that is mostly a
 * tool call would teach this ratio about JSON.
 */
export function observeThinkingTokens(chars: number, tokens: number): void {
	if (!Number.isFinite(chars) || !Number.isFinite(tokens)) {
		return;
	}
	if (chars <= 0 || tokens <= 0) {
		return;
	}
	const ratio = chars / tokens;
	if (
		ratio < MIN_OBSERVED_CHARS_PER_TOKEN ||
		ratio > MAX_OBSERVED_CHARS_PER_TOKEN
	) {
		return;
	}
	const state = calibration();
	state.thinkingCharsPerToken =
		state.thinkingCharsPerToken === undefined
			? ratio
			: state.thinkingCharsPerToken * (1 - OBSERVATION_WEIGHT) +
				ratio * OBSERVATION_WEIGHT;
}

/** Tokens for reasoning text, which is denser than the rest of a request. */
/**
 * What this request costs, anchored to the last one that was actually counted.
 *
 * A character estimate of a whole transcript compounds every error in the ratio
 * across every character. Measured live on 2026-09-17 that estimate ran between
 * 0.73x and 3.30x the provider's own count on the same conversation, the worst
 * being 270,826 against a measured 117,430 -- and it was that number, not the
 * compaction trigger, that forced a compaction at 56% of the window.
 *
 * The provider already tells us what the previous request cost. So only the
 * difference needs projecting: the characters added since are estimated, and
 * everything before them is the measurement. The ratio can be wrong by a
 * factor of two and the answer stays close, because it applies to a delta
 * rather than to the whole.
 *
 * Falls back to the plain estimate when there is nothing to anchor to -- the
 * first request of a session, or a measurement belonging to another
 * conversation.
 */
const positive = (value: unknown): value is number =>
	typeof value === "number" && Number.isFinite(value) && value > 0;

export function anchoredRequestTokens(
	chars: number,
	reasoningChars: number,
	reader?: string,
): number {
	const plain = (total: number, reasoning: number): number =>
		reasoning > 0 && reasoning < total
			? estimateTokens(total - reasoning) + estimateThinkingTokens(reasoning)
			: estimateTokens(total);
	const state = calibration();
	const anchorTokens = lastObservedRequestTokens(reader);
	const anchorChars = state.requestTokensChars;
	if (!positive(anchorTokens) || !positive(anchorChars)) {
		return plain(chars, reasoningChars);
	}
	const delta = chars - anchorChars;
	// The whole-request ratio, used when the split below cannot be taken. It
	// prices the delta as an average of two populations that do not tokenize
	// alike, which is only harmless while one of them is absent.
	const blended = (): number =>
		delta === 0
			? anchorTokens
			: Math.max(
					1,
					Math.round(anchorTokens + delta / (anchorChars / anchorTokens)),
				);
	// Reasoning at its own rate, on the path that actually runs.
	//
	// The caller measures `reasoningChars` and the call site documents it as
	// load-bearing, but once an anchor existed it was never read: the entire
	// delta went through the blended ratio. On a provider that transmits
	// reasoning history a turn adding nothing but a long think was priced as
	// prose -- 50,000 characters of thinking costing 12,500 tokens at a
	// blended 4.0 instead of 18,519 at the measured reasoning rate, understated
	// by a third, in the direction that hides an overflow rather than invents
	// one. Ollama resolves `reasoningHistory` to "none" so both terms are zero
	// there and this degenerates to exactly the arithmetic above.
	const thinkingRatio = thinkingCharsPerToken();
	const anchorReasoning = Math.min(
		anchorChars,
		state.requestTokensReasoningChars ?? 0,
	);
	if (
		!positive(thinkingRatio) ||
		(anchorReasoning <= 0 && reasoningChars <= 0)
	) {
		return blended();
	}
	// What the anchor cost once its reasoning is charged separately. A count
	// too small to cover its own reasoning leaves nothing to calibrate content
	// against -- refused as a ratio upstream, but still kept as the anchor.
	const anchorContentTokens = anchorTokens - anchorReasoning / thinkingRatio;
	const anchorContentChars = anchorChars - anchorReasoning;
	if (!positive(anchorContentTokens) || !positive(anchorContentChars)) {
		return blended();
	}
	const contentRatio = anchorContentChars / anchorContentTokens;
	const reasoning = Math.min(chars, Math.max(0, reasoningChars));
	const contentDelta = chars - reasoning - anchorContentChars;
	return Math.max(
		1,
		Math.round(
			anchorContentTokens +
				contentDelta / contentRatio +
				reasoning / thinkingRatio,
		),
	);
}

export function estimateThinkingTokens(chars: number): number {
	return Math.max(1, Math.ceil(chars / thinkingCharsPerToken()));
}

/**
 * Record that a request of `chars` characters cost `tokens` input tokens
 * according to the provider. The first observation is taken whole -- the
 * default it replaces is a guess, not a measurement -- and subsequent ones are
 * smoothed, so one unusual request cannot move the estimate far.
 *
 * The count and the ratio are judged separately, because the two bounds above
 * reject for different reasons and only one of them indicts the count.
 *
 * Above the ceiling, `tokens` is small against the characters -- an unusual
 * tokenizer, or a measurement that counted more characters than the provider
 * was sent. The pairing is what is wrong, not the count, and discarding both
 * froze `lastObservedRequestTokens` at a count from fourteen turns earlier
 * while the compaction trigger kept reading it.
 *
 * Below the floor, `tokens` approaches or passes the number of characters it
 * was supposedly counted from, and no tokenizer does that. There the count is
 * the impossible term, so it goes out with the ratio.
 */
export function observeRequestTokens(
	chars: number,
	tokens: number,
	reasoningChars?: number,
	owner?: string,
	contextWindow?: number,
): void {
	if (!Number.isFinite(chars) || !Number.isFinite(tokens)) {
		return;
	}
	if (chars <= 0 || tokens <= 0) {
		return;
	}
	// A prompt cannot be larger than the window it was served in. Unlike the
	// ratio guards below this needs no judgement about tokenizers: the request
	// came back, so it fit, so a count above the window is arithmetic that did
	// not happen. Measured on harness run 20260918-010944-0364: the provider
	// reported 166,848 input tokens against a 131,072-token window, at a ratio
	// of 2.65 that both pairing guards pass. That count became the anchor and
	// the next iteration overestimated by 2.06x, tripping the overflow check at
	// 43% of the window -- the trigger prefers a provider count over its own
	// estimate precisely because a count "cannot be wrong", so an impossible
	// one has to be refused here or nothing downstream will.
	//
	// Refused as evidence of anything, count and ratio together, for the same
	// reason as the sub-floor case below. The bound is the window itself: a
	// request that exactly fills it is the ordinary state just before
	// compaction.
	if (positive(contextWindow) && tokens > contextWindow) {
		return;
	}
	const state = calibration();
	// With the reasoning share known, this ratio describes the rest of the
	// request rather than a blend of two populations. Charging reasoning at its
	// own rate first and calibrating on what is left is what keeps the two
	// halves of the estimate from both trying to account for the same
	// characters.
	const reasoning =
		typeof reasoningChars === "number" &&
		Number.isFinite(reasoningChars) &&
		reasoningChars > 0
			? Math.min(reasoningChars, chars)
			: 0;
	let ratio = chars / tokens;
	if (reasoning > 0 && reasoning < chars) {
		const remainingTokens = tokens - estimateThinkingTokens(reasoning);
		if (remainingTokens > 0) {
			ratio = (chars - reasoning) / remainingTokens;
		}
	}
	// The residual has to be big enough to say something. When the reasoning
	// term claims nearly the whole count, `remainingTokens` is the difference of
	// two large numbers and the ratio it yields is noise amplified: measured on
	// 2026-09-17, `charsPerToken` climbed 4.11 -> 13.13 across one session as the
	// reasoning share rose, then fell back to 3.04 once a compaction removed it.
	// A ratio derived from that residual describes the error in the reasoning
	// rate, not the density of the content.
	if (
		reasoning > 0 &&
		tokens - estimateThinkingTokens(reasoning) < tokens * RESIDUAL_SIGNAL_SHARE
	) {
		state.requestTokens = tokens;
		state.requestTokensChars = chars;
		state.requestTokensReasoningChars = reasoning;
		state.requestTokensOwner = owner;
		return;
	}
	if (ratio < MIN_OBSERVED_CHARS_PER_TOKEN) {
		// A count this function has just judged impossible is not evidence of
		// what the request cost either -- and the compaction trigger prefers it
		// over its own estimate precisely because a provider's count "cannot be
		// wrong". Measured on pandorum session 1789201117876_5t3as against a
		// 64,000-token window: one usage event reported 138,549 input tokens
		// for 138,262 characters, a ratio of 1.0. The ratio was refused
		// (`charsPerToken` stayed 3.61 all session) but the count was kept,
		// beat the estimate of 48,258, and compacted a transcript holding
		// 45,783 real tokens -- which the chat then announced to the user as
		// "138.5k -> 104.7k tokens".
		return;
	}
	state.requestTokens = tokens;
	state.requestTokensChars = chars;
	state.requestTokensReasoningChars = reasoning;
	state.requestTokensOwner = owner;
	if (ratio > MAX_OBSERVED_CHARS_PER_TOKEN) {
		return;
	}
	state.charsPerToken =
		state.charsPerToken === undefined
			? ratio
			: state.charsPerToken * (1 - OBSERVATION_WEIGHT) +
				ratio * OBSERVATION_WEIGHT;
}

/**
 * Adopt a measurement taken from somewhere other than a live response, and only
 * while nothing has been measured in this process.
 *
 * A resumed session starts with no measurement at all, so the trigger falls
 * back to the character estimate — and that estimate assumes three characters
 * per token, against a measured 5.9 for real transcript content. Measured live
 * on two consecutive resumes: 237,977 and 261,494 estimated tokens against a
 * 115,200 trigger, both compacting immediately, while the same session had been
 * reporting 108,099 and 72,995 actual tokens minutes earlier in the previous
 * process. Every resume after a host restart therefore threw away most of the
 * transcript before the first request.
 *
 * The measurement is out there: the transcript records what the provider
 * counted for each turn it already ran. This is how it gets back in. It never
 * overwrites a live observation — a real response is always better evidence
 * than a reconstruction of one.
 */
export function seedRequestTokenCalibration(
	chars: number,
	tokens: number,
	owner?: string,
): void {
	if (calibration().charsPerToken !== undefined) {
		return;
	}
	observeRequestTokens(chars, tokens, undefined, owner);
}

/**
 * What the last request actually cost, according to the provider, or
 * `undefined` before any response has been seen.
 *
 * Unlike an estimate this cannot be wrong -- it is what was counted -- but it
 * describes the previous request rather than the next one, so a caller trades
 * exactness for being one turn behind.
 */
export function lastObservedRequestTokens(reader?: string): number | undefined {
	const state = calibration();
	return ownerAnswersFor(state.requestTokensOwner, reader)
		? state.requestTokens
		: undefined;
}

/**
 * Record that a request could not be given a usable output budget.
 *
 * The request path is the only place that learns this, and it learns it too
 * late to act: the prompt is already built. Compaction runs before the *next*
 * request and is the thing that can do something about it, so the finding is
 * left here for it to collect.
 *
 * This is deliberately not a threshold. A window whose remaining room will not
 * hold a minimum reply is full, whether or not any ratio agreed -- which is the
 * property that makes it worth having alongside the estimate-driven trigger
 * rather than instead of it.
 */
export function noteContextOverflow(
	report: ContextOverflowReport,
	owner?: string,
): void {
	const state = calibration();
	state.contextOverflow = report;
	state.contextOverflowOwner = owner;
}

/**
 * Take the pending overflow report, if there is one, and clear it.
 *
 * Consumed rather than read so a single overflow forces a single compaction:
 * left set, it would force one on every following turn, including the ones the
 * compaction it triggered had already made room for.
 */
export function consumeContextOverflow(
	reader?: string,
): ContextOverflowReport | undefined {
	const state = calibration();
	if (!ownerAnswersFor(state.contextOverflowOwner, reader)) {
		return undefined;
	}
	const report = state.contextOverflow;
	state.contextOverflow = undefined;
	state.contextOverflowOwner = undefined;
	return report;
}

/**
 * Record which term capped the reply on the request that just went out.
 *
 * Read rather than consumed, unlike the overflow report above: that one is an
 * event that must force exactly one compaction, this one is a standing fact
 * about the last request, overwritten by the next. A reader asking "was the cap
 * that just truncated this turn the window's?" wants the answer to survive
 * being asked, and every request rewrites it before the question can go stale.
 */
export function noteOutputCap(report: OutputCapReport, owner?: string): void {
	const state = calibration();
	state.outputCap = report;
	state.outputCapOwner = owner;
}

/** What capped the last request, or `undefined` before the first one. */
export function lastOutputCap(reader?: string): OutputCapReport | undefined {
	const state = calibration();
	return ownerAnswersFor(state.outputCapOwner, reader)
		? state.outputCap
		: undefined;
}

/** Drop any measured ratio and fall back to `CHARS_PER_TOKEN`. */
export function resetTokenCalibration(): void {
	const state = calibration();
	state.charsPerToken = undefined;
	state.thinkingCharsPerToken = undefined;
	state.requestTokens = undefined;
	state.requestTokensChars = undefined;
	// Cleared with the anchor it belongs to. It is only read when
	// `requestTokensChars` is set, so leaving it behind changed nothing today --
	// and would have been a stale reasoning split the moment anything read it
	// on its own.
	state.requestTokensReasoningChars = undefined;
	state.requestTokensOwner = undefined;
	state.contextOverflow = undefined;
	state.contextOverflowOwner = undefined;
	state.outputCap = undefined;
	state.outputCapOwner = undefined;
}

export function estimateTokens(chars: number): number {
	return Math.max(1, Math.ceil(chars / charsPerToken()));
}

export interface TokenEstimatedRequest {
	systemPrompt?: string;
	messages: readonly unknown[];
	tools?: readonly unknown[];
}

/**
 * What one image costs a vision model, in characters of the estimate: about
 * 1,340 tokens at 3.5 characters a token. Measured 2026-11-28 on
 * glm-5.3-flash:cloud: a 1280×800 image added 1,336 prompt tokens against
 * the same request without it (1,379 vs 43), and the model named all five
 * colour bands in order; without the image it said there was none.
 *
 * Its base64 is not what the model reads, and counting it as text is what
 * compacted GLM three times in twelve minutes (session 1795892410937_l8m1l):
 * two desktop screenshots, 2.1 MB of base64 each, estimated as 915k tokens of
 * a request Ollama counted at 51k.
 */
export const IMAGE_ESTIMATE_CHARS = 4700;
const IMAGE_STAND_IN = "i".repeat(IMAGE_ESTIMATE_CHARS);

/**
 * A `JSON.stringify` replacer for measuring: an image's data is replaced by a
 * stand-in of what the image costs, everything else is kept.
 */
export function imageCostReplacer(_key: string, value: unknown): unknown {
	if (
		typeof value === "object" &&
		value !== null &&
		(value as { type?: unknown }).type === "image" &&
		typeof (value as { data?: unknown }).data === "string" &&
		(value as { data: string }).data.length > IMAGE_ESTIMATE_CHARS
	) {
		return { ...value, data: IMAGE_STAND_IN };
	}
	return value;
}

function safeStringify(value: unknown): string {
	const seen = new WeakSet<object>();
	try {
		return (
			JSON.stringify(value, (key, rawValue: unknown) => {
				const nestedValue = imageCostReplacer(key, rawValue);
				if (typeof nestedValue === "bigint") {
					return nestedValue.toString();
				}
				if (typeof nestedValue !== "object" || nestedValue === null) {
					return nestedValue;
				}
				if (seen.has(nestedValue)) {
					return "[Circular]";
				}
				seen.add(nestedValue);
				return nestedValue;
			}) ?? ""
		);
	} catch {
		return String(value ?? "");
	}
}

/**
 * Serialized size of the complete provider request payload, in characters.
 *
 * Separate from the token estimate because a caller that will later learn the
 * request's true token cost needs the character count to pair with it -- see
 * `observeRequestTokens`.
 */
/**
 * How much of the transcript's reasoning the provider will actually send.
 *
 * Mirrors the request path's own rule. Kept as a plain value rather than a
 * predicate so the estimator does not have to know which providers do what.
 */
export type ReasoningHistoryMode = "all" | "last" | "none";

/**
 * What a profile stores, which is one value wider than what the request path
 * uses.
 *
 * `auto` is a question, not an answer: it is resolved per model against a
 * measured capability before anything reads it. Keeping it out of
 * `ReasoningHistoryMode` is what stops it reaching `withSentReasoningOnly`,
 * where it has no meaning and would silently behave as "all".
 */
export type ReasoningHistorySetting = ReasoningHistoryMode | "auto";

/**
 * How prior reasoning travels, which is two questions rather than one.
 *
 * `scope` is how much of it goes at all, and it is the only half the estimator
 * needs: it counts characters that reach the server, and both channels do.
 *
 * `channel` is the route. `native` is the reasoning part the transport carries
 * in its own field. `inline` is the fallback goose takes when the field exists
 * and the server's chat template renders none of it: the block is folded into
 * the assistant's own text, wrapped in `<think>`, because content is the one
 * thing every template does render. It is measurably not the same request --
 * the field costs nothing when it is dropped, and the inlined text costs what
 * it says -- but the alternative is a model that cannot see what it worked out
 * one turn ago.
 *
 * The two are orthogonal on purpose. A scope of `none` makes the channel moot,
 * and an explicit scope never selects `inline`: the fallback exists to make
 * `auto` do something sensible against a template that drops the field, not to
 * overrule an operator who asked for nothing.
 */
export interface ReasoningHistoryPlan {
	scope: ReasoningHistoryMode;
	channel: "native" | "inline";
}

/** The plan a bare mode means: that scope, over the transport's own field. */
export function nativeReasoningHistoryPlan(
	scope: ReasoningHistoryMode,
): ReasoningHistoryPlan {
	return { scope, channel: "native" };
}

/**
 * The messages as the provider will send them, for measurement purposes.
 *
 * The estimator measured the request it was handed; the provider then dropped
 * most of its reasoning and sent the rest. Everything between those two points
 * was counted and never transmitted.
 *
 * This was not a rounding error. Measured on a live 43-message session,
 * reasoning was between 32% and 61% of the transcript by characters, and the
 * share moved every turn as the model alternated between long thinking and
 * tool work -- so the estimate ran 5% high on one turn and 45% high two turns
 * later. Calibration cannot absorb that: pairing an inflated character count
 * with a true token count only teaches the ratio the *average* inflation, and
 * every departure from that average becomes error, always in the direction that
 * overstates the prompt and shrinks the output cap.
 */
function withSentReasoningOnly(
	messages: TokenEstimatedRequest["messages"],
	mode: ReasoningHistoryMode,
): TokenEstimatedRequest["messages"] {
	if (mode === "all" || messages === undefined) {
		return messages;
	}
	// "the last reasoning there is", not "the last message" -- the final message
	// is usually a tool result, and taking it would drop every block.
	let lastReasoningIndex = -1;
	if (mode === "last") {
		for (let i = messages.length - 1; i >= 0; i -= 1) {
			if (hasReasoningPart((messages[i] as { content?: unknown })?.content)) {
				lastReasoningIndex = i;
				break;
			}
		}
	}
	return messages.map((message, index) => {
		const content = (message as { content?: unknown }).content;
		if (index === lastReasoningIndex || !hasReasoningPart(content)) {
			return message;
		}
		return {
			...(message as object),
			content: (content as unknown[]).filter((part) => !isReasoningPart(part)),
		} as (typeof messages)[number];
	});
}

/**
 * Both spellings of a reasoning part.
 *
 * The runtime's own messages call it `reasoning`; the stored transcript and the
 * `apiMessages` the compaction pipeline measures call it `thinking`. A filter
 * that knew only one would silently do nothing on the other -- which is not a
 * visible failure, just an estimate quietly back to counting what is never sent.
 */
const REASONING_PART_TYPES = new Set([
	"reasoning",
	"thinking",
	"redacted_thinking",
]);

function isReasoningPart(part: unknown): boolean {
	return (
		typeof part === "object" &&
		part !== null &&
		REASONING_PART_TYPES.has((part as { type?: string }).type ?? "")
	);
}

function hasReasoningPart(content: unknown): boolean {
	return Array.isArray(content) && content.some(isReasoningPart);
}

/**
 * How many of a request's characters are reasoning.
 *
 * Measured the same way the whole request is — serialized — so the two counts
 * are in the same unit and one can be subtracted from the other without the
 * remainder quietly meaning something else.
 */
export function measureRequestReasoningChars(
	request: TokenEstimatedRequest,
	options?: {
		reasoningHistory?: ReasoningHistoryMode;
		toolResultFormat?: ToolResultFormat;
	},
): number {
	const messages = withSentReasoningOnly(
		request.messages,
		options?.reasoningHistory ?? "all",
	);
	let chars = 0;
	for (const message of messages) {
		const content = (message as { content?: unknown }).content;
		if (!Array.isArray(content)) {
			continue;
		}
		for (const part of content) {
			if (isReasoningPart(part)) {
				chars += safeStringify(part).length;
			}
		}
	}
	return chars;
}

export function measureRequestInputChars(
	request: TokenEstimatedRequest,
	options?: {
		reasoningHistory?: ReasoningHistoryMode;
		toolResultFormat?: ToolResultFormat;
	},
): number {
	const messages = withRenderedToolResults(
		withSentReasoningOnly(
			withRecentToolImages(request.messages),
			options?.reasoningHistory ?? "all",
		),
		options?.toolResultFormat,
	);
	let serialized: string;
	try {
		serialized = JSON.stringify(
			{
				systemPrompt: request.systemPrompt,
				messages,
				tools: request.tools,
			},
			imageCostReplacer,
		);
	} catch {
		serialized = [
			safeStringify(request.systemPrompt),
			safeStringify(messages),
			safeStringify(request.tools),
		].join("\n");
	}
	return serialized.length;
}

/**
 * The messages as a `text` session sends them: every tool result rendered,
 * its note after it. Measured any other way the count includes the JSON
 * escapes the request no longer carries.
 */
function withRenderedToolResults(
	messages: TokenEstimatedRequest["messages"],
	format: ToolResultFormat | undefined,
): TokenEstimatedRequest["messages"] {
	if (format !== "text" || messages === undefined) {
		return messages;
	}
	return messages.map((message) => {
		const content = (message as { content?: unknown }).content;
		if (!Array.isArray(content)) {
			return message;
		}
		let changed = false;
		const rendered = content.map((part) => {
			const typed = part as {
				type?: unknown;
				output?: unknown;
				content?: unknown;
				note?: string;
				serialized?: string;
			};
			if (typed.type !== "tool-result" && typed.type !== "tool_result") {
				return part;
			}
			changed = true;
			const field = typed.type === "tool-result" ? "output" : "content";
			const { note, serialized, ...rest } = typed;
			return {
				...rest,
				[field]: toolResultForModel(typed[field], note, {
					format,
					...(serialized ? { serialized } : {}),
				}),
			};
		});
		return changed
			? ({
					...(message as object),
					content: rendered,
				} as (typeof messages)[number])
			: message;
	});
}

/**
 * Estimate the complete provider request payload so request execution and
 * pre-request policies use the same definition of input utilization.
 */
export function estimateRequestInputTokens(
	request: TokenEstimatedRequest,
	options?: {
		reasoningHistory?: ReasoningHistoryMode;
		toolResultFormat?: ToolResultFormat;
	},
): number {
	const chars = measureRequestInputChars(request, options);
	const reasoningChars = Math.min(
		chars,
		measureRequestReasoningChars(request, options),
	);
	if (reasoningChars <= 0) {
		return estimateTokens(chars);
	}
	// Counted apart because they do not tokenize alike, and because the mix
	// moves every turn. See THINKING_CHARS_PER_TOKEN.
	return (
		estimateTokens(chars - reasoningChars) +
		estimateThinkingTokens(reasoningChars)
	);
}
