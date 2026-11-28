import type {
	ModelInfo,
	ReasoningHistoryMode,
	ToolResultContent,
} from "@cline/llms";
import { resolveDefaultMaxOutputTokens } from "@cline/llms";
import {
	asStructuredToolResultEntry,
	CHARS_PER_TOKEN,
	estimateThinkingTokens,
	estimateTokens,
	imageCostReplacer,
	type MessageWithMetadata,
	measureRequestInputChars,
	renderToolResultText,
	type StructuredToolResultEntry,
	seedRequestTokenCalibration,
	TOOL_RESULT_SERIALIZED_JSON,
	type ToolResultFormat,
} from "@cline/shared";

export { CHARS_PER_TOKEN, estimateThinkingTokens, estimateTokens };

import type { CoreCompactionSummarizerConfig } from "../../types/config";
import type { ProviderConfig } from "../../types/provider-settings";
import type { ToolLedgerEntry } from "./tool-ledger";

export const DEFAULT_MAX_INPUT_TOKENS = 128_000;
/** Estimate the usable input share when only a context window is reported. */
export const CONTEXT_WINDOW_INPUT_RATIO = 0.9;
/** Compact once the transcript consumes this share of the usable input budget. */
export const COMPACTION_TRIGGER_RATIO = 0.9;
/**
 * Upper bound on how far the provider's actual input count may scale the
 * compaction budget down relative to the character-based estimate. Dense
 * content realistically tokenizes ~2-3x denser than the 3-chars-per-token
 * assumption; the cap stops a pathologically small estimate from collapsing
 * the budget and compacting every turn.
 */
export const MAX_INPUT_UNDERESTIMATE_FACTOR = 4;
export const DEFAULT_TARGET_RATIO = 0.7;
export const DEFAULT_PRESERVE_RECENT_TOKENS = 20_000;

/** The window the flat 20,000 default was chosen against. */
const PRESERVE_RECENT_REFERENCE_WINDOW = 128_000;

/**
 * How the recency floor grows with the window.
 *
 * Sub-linear on purpose. A window ten times larger does not mean ten times as
 * much recent work is worth carrying — the useful tail is the current task, and
 * that is set by the task, not by the hardware. But it does not stay flat
 * either: 20,000 tokens is a third of a 64k window and 2% of a million.
 *
 * Two-thirds is the exponent that puts 20,000 at 128k and ~79,000 at 1M, which
 * are the two anchors this was specified against.
 */
const PRESERVE_RECENT_WINDOW_EXPONENT = 2 / 3;

/**
 * The largest share of a compaction's target the recent tail may claim.
 *
 * The summary and the thinking retrospective have to fit in the same target,
 * and they are what a long task runs on. Without this the ladder wins every
 * argument on a small window: at 32k it would ask for 7,900 tokens out of a
 * 9,700 target and leave the summary nothing to be written into.
 */
const PRESERVE_RECENT_TARGET_SHARE = 0.6;

/**
 * The recency floor for a given window.
 *
 * `DEFAULT_PRESERVE_RECENT_TOKENS` was a single number applied to every model,
 * which is right for exactly one window size. Measured against the two ends it
 * has to serve: on a 32k window it asks to preserve more than the compaction
 * target, so compaction can reclaim nothing; on a 1M window it throws away
 * everything but the last few turns of a task with room for forty times that.
 */
export function resolvePreserveRecentTokens(input: {
	contextWindow?: number;
	maxInputTokens?: number;
	messageTargetTokens?: number;
	override?: number;
}): number {
	if (isPositiveFiniteNumber(input.override)) {
		return input.override;
	}
	const window = isPositiveFiniteNumber(input.contextWindow)
		? input.contextWindow
		: isPositiveFiniteNumber(input.maxInputTokens)
			? input.maxInputTokens / CONTEXT_WINDOW_INPUT_RATIO
			: undefined;
	const ladder =
		window === undefined
			? DEFAULT_PRESERVE_RECENT_TOKENS
			: Math.round(
					DEFAULT_PRESERVE_RECENT_TOKENS *
						(window / PRESERVE_RECENT_REFERENCE_WINDOW) **
							PRESERVE_RECENT_WINDOW_EXPONENT,
				);
	if (!isPositiveFiniteNumber(input.messageTargetTokens)) {
		return Math.max(1, ladder);
	}
	return Math.max(
		1,
		Math.min(
			ladder,
			Math.floor(input.messageTargetTokens * PRESERVE_RECENT_TARGET_SHARE),
		),
	);
}
/** Floor for a compaction summary, and the cap when no window is known. */
// Upstream raised this to 8,192 (#14378: a model that reasons by default can
// spend a tight budget thinking and return no summary). Not taken: here it is
// the floor under the output budget ladder below, and at 8,192 it overrides
// the ladder's 70/30 split on every window up to ~120k -- the summary takes
// the retrospective's room. The ladder's figures are the measured ones.
export const DEFAULT_SUMMARY_MAX_OUTPUT_TOKENS = 4_096;

/**
 * The floor the window-derived ladder may not go below.
 *
 * Distinct from the default above, which answers a different question: that one
 * is what to ask for when the window is unknown, and it is generous because a
 * reasoning model that gets too small a budget spends all of it thinking and
 * returns no summary at all. This one is the bottom of a ladder that has a
 * window to scale against, where scaling down is the whole point.
 */
const MIN_SUMMARY_OUTPUT_TOKENS = 1_024;
/**
 * Ceiling for a compaction summary, however much window is free.
 *
 * A summary is the whole of what survives the messages it replaces, so it is
 * worth spending real tokens on -- but it also becomes the context every later
 * turn carries, so it cannot be allowed to grow into the space compaction just
 * freed. This is the point past which a longer summary stops being a better one.
 */
export const MAX_SUMMARY_OUTPUT_TOKENS = 8_192;
/** Share of the usable input budget a summary may occupy. */
export const SUMMARY_OUTPUT_WINDOW_SHARE = 0.08;

export const TOOL_RESULT_CHAR_LIMIT = 2_000;
export const FILE_CONTENT_CHAR_LIMIT = 2_000;
/**
 * The longest a single argument of a tool call is written into a transcript
 * pasted into a compaction request. Reasoning and file contents already had a
 * bound there and arguments did not: f099u (pandorum, 2026-10-22) put two
 * refused edits of 141,009 and 272,888 characters into every summary and
 * reviewer request, 571,425 characters each. What a call was for is in its
 * other arguments; what it wrote is in the file, or was never applied.
 */
export const TOOL_INPUT_VALUE_CHAR_LIMIT = 4_000;
export const MIN_TRUNCATED_MESSAGE_TOKENS = 8;

/**
 * How much a compaction summary is allowed to write.
 *
 * The flat default was applied whatever the window: one compaction sent a
 * 67,363-character transcript into a 110,000-token window and asked for 1,024
 * tokens back, leaving roughly 87,000 unused on the single generation every
 * turn after it depends on. Sizing from the window keeps a small model's
 * summary small and lets a large window buy a complete one.
 */
/**
 * Lower a derived summary budget to what the model says it can emit.
 *
 * The ladder sizes the budget from the window, which is the right question to
 * ask of the *context*; it is not a statement about the model's output limit.
 * Reported capability only ever lowers the number -- it is a ceiling, not a
 * product default, so it never raises a budget the ladder set lower.
 */
function clampToModelOutputCapability(
	config: ProviderConfig,
	tokens: number,
): number {
	const modelMaxTokens =
		config.modelInfo?.maxTokens ??
		config.knownModels?.[config.modelId]?.maxTokens;
	return isPositiveFiniteNumber(modelMaxTokens)
		? Math.min(tokens, Math.floor(modelMaxTokens))
		: tokens;
}

export function resolveSummaryMaxOutputTokens(
	maxInputTokens: number | undefined,
): number {
	if (!isPositiveFiniteNumber(maxInputTokens)) {
		return DEFAULT_SUMMARY_MAX_OUTPUT_TOKENS;
	}
	return Math.min(
		MAX_SUMMARY_OUTPUT_TOKENS,
		Math.max(
			MIN_SUMMARY_OUTPUT_TOKENS,
			Math.floor(maxInputTokens * SUMMARY_OUTPUT_WINDOW_SHARE),
		),
	);
}

/**
 * What the summary and the retrospective may spend together, by generation.
 *
 * A first compaction is summarising one stretch of work. A fifth is carrying
 * everything the task has learned, and holding that to the same budget is how a
 * long session degrades: the standing context stops growing while the thing it
 * has to describe keeps going, so the model relearns what it already knew and
 * repeats mistakes it has already made.
 *
 * Shares of the compaction target rather than of the window, because the target
 * is what these compete for. The last rung is the ceiling — beyond it the
 * standing context crowds out the recent turns it is supposed to give
 * perspective on.
 */
const COMPACTION_BUDGET_LADDER = [0.33, 0.4, 0.45, 0.5, 0.55] as const;

/** The summary's share of the combined budget. It writes first. */
const SUMMARY_BUDGET_SHARE = 0.7;

/**
 * The retrospective's bounds, as shares of the combined budget.
 *
 * It is written second and takes what the summary left, so its cap is a range
 * rather than a number: a summary that used its whole 70% leaves the floor of
 * 30%, and one that came in at half leaves the ceiling of 50%. What it must not
 * do is expand to fill the room — the instruction to be terse is in the prompt,
 * and this is only the wall behind it.
 */
const THINKING_BUDGET_MAX_SHARE = 0.5;
const THINKING_BUDGET_MIN_SHARE = 0.2;

export interface CompactionOutputBudgets {
	/** Generation of the compaction being written, 1-based. */
	generation: number;
	/** Summary and retrospective together. */
	combinedTokens: number;
	summaryMaxTokens: number;
}

export function resolveCompactionOutputBudgets(input: {
	messageTargetTokens?: number;
	maxInputTokens?: number;
	generation?: number;
}): CompactionOutputBudgets {
	const generation = Math.max(
		1,
		Math.floor(isPositiveFiniteNumber(input.generation) ? input.generation : 1),
	);
	const share =
		COMPACTION_BUDGET_LADDER[
			Math.min(generation, COMPACTION_BUDGET_LADDER.length) - 1
		];
	// Falls back to the window-derived cap when there is no target to take a
	// share of, which is the first request of a session and every manual
	// compaction that names its own budget.
	const combinedTokens = isPositiveFiniteNumber(input.messageTargetTokens)
		? Math.max(
				DEFAULT_SUMMARY_MAX_OUTPUT_TOKENS,
				Math.floor(input.messageTargetTokens * share),
			)
		: resolveSummaryMaxOutputTokens(input.maxInputTokens);
	return {
		generation,
		combinedTokens,
		summaryMaxTokens: Math.max(
			DEFAULT_SUMMARY_MAX_OUTPUT_TOKENS,
			Math.floor(combinedTokens * SUMMARY_BUDGET_SHARE),
		),
	};
}

/**
 * What is left for the retrospective once the summary has been written.
 *
 * Measured against what the summary actually cost, not what it was allowed:
 * the point of writing them in this order is that an economical summary buys
 * the retrospective room rather than wasting it.
 */
export function resolveThinkingSummaryMaxTokens(input: {
	budgets: CompactionOutputBudgets;
	summaryTokens: number;
}): number {
	const { combinedTokens } = input.budgets;
	const remaining = combinedTokens - Math.max(0, input.summaryTokens);
	return Math.max(
		Math.floor(combinedTokens * THINKING_BUDGET_MIN_SHARE),
		Math.min(Math.floor(combinedTokens * THINKING_BUDGET_MAX_SHARE), remaining),
	);
}

export { resolveDefaultMaxOutputTokens };

/**
 * Floor on the trigger, as a share of the window.
 *
 * Output room is subtracted from the window, and on a small window a large cap
 * can eat most of it -- a 32,000 cap against a 40,000 window would put the
 * trigger at 8,000 and compact almost every turn. Below this share the cap is
 * the unreasonable figure, not the transcript.
 */
const MIN_TRIGGER_WINDOW_SHARE = 0.5;

/**
 * The share of the window reserved for output before this session has produced
 * any turns to measure.
 *
 * `modelMaxTokens` is a ceiling, not a forecast. Reserving all of it takes the
 * whole cap out of the transcript's budget on every turn, including the turns
 * that answer in two hundred tokens -- measured on a 110,000-token window with a
 * 32,000 cap, that is 21% of the window permanently unavailable to pay for an
 * output that almost never arrives.
 *
 * A quarter is the cold-start compromise. Once turns have been observed, the
 * reservation is sized from them instead; see {@link resolveObservedOutputTokens}.
 */
const COLD_START_OUTPUT_ROOM_WINDOW_SHARE = 0.25;

/**
 * How many recent assistant turns the reservation is measured over.
 *
 * Long enough that one unusually long think does not set the budget for the
 * rest of the session, short enough to follow a model that changes register --
 * a run that reasons in three lines for twenty turns and then opens a 40,000
 * token think has changed what it needs, and the reservation has to notice
 * within a few turns rather than a hundred.
 */
const OUTPUT_ROOM_SAMPLE_TURNS = 12;

/**
 * The newest turns, whose largest always counts in full: see
 * {@link resolveObservedOutputTokens}. Older than this, a single turn larger
 * than every other is not what the next reply will cost.
 */
const OUTPUT_ROOM_RECENT_TURNS = 3;

/**
 * Multiplier on the observed high-water turn.
 *
 * The next turn is not bounded by the last twelve, so the measurement is a
 * starting point rather than an answer. Half again leaves room for a turn
 * somewhat larger than anything seen without reserving for one that never comes.
 */
const OUTPUT_ROOM_HEADROOM = 1.5;

/**
 * Never reserve less than this, however quiet the session has been.
 *
 * 8,000 because that is where the retry ladder in `@cline/agents` stops
 * halving: below it an output cap is not a smaller budget, it is an unusable
 * one. The floor matters more now that the reservation is measured from what
 * the transcript carries rather than from what the turns were billed --
 * context footprint systematically understates what a turn needed to *produce*
 * it, because the reasoning it took is not in the footprint. Measured on
 * pandorum 2026-09-18: a session whose cap walked down to 12,286 started
 * emitting whole-file rewrites cut mid-JSON, arriving as pathless `editor`
 * calls. A 2,048-token reservation is on the wrong side of that.
 */
const MIN_OUTPUT_ROOM_TOKENS = 8_000;

/**
 * The largest share of the window the measurement may claim.
 *
 * Above half the window, reserving for output and having a transcript become
 * the same argument, and the floor below settles it anyway.
 */
const MAX_MEASURED_OUTPUT_ROOM_WINDOW_SHARE = 0.5;

/**
 * What one message costs in the context as the provider will receive it.
 *
 * The index comes along because the answer depends on position: under a
 * `reasoningHistory` of `last` only the final assistant turn still carries its
 * reasoning, and a measurer handed a message on its own cannot know whether it
 * is that one.
 */
export type MeasureContextTokens = (
	message: MessageWithMetadata,
	index: number,
) => number;

/**
 * What this session's turns have actually cost, as a basis for how much of the
 * window to hold back for the next one.
 *
 * The two models this was measured on want opposite things. One answers a tool
 * call in 24 to 2,164 output tokens and never reasons at length: holding 32,000
 * tokens back for it spends a fifth of the window on nothing. The other opens
 * 35,000 to 45,000 characters of thinking on most turns, around 17,000 tokens,
 * and a reservation sized for the first model would put it into overflow
 * recovery repeatedly. No single fraction serves both, and the transcript
 * already says which one is running.
 *
 * The high-water mark of the recent window rather than the mean: the reservation
 * exists for the largest turn, and an average over a session that thinks on one
 * turn in four describes none of them.
 *
 * **Measured from the transcript, never from the bill.** `metrics.outputTokens`
 * is what the provider charged for generating the turn, and a turn whose
 * reasoning has since been condensed away is still carrying its original
 * invoice. Measured on pandorum 2026-09-19: a capped think billed 30,786 tokens
 * and was replaced with a 624-character note the same second, and the bill went
 * on reserving half a 65,536-token window for the next twelve turns -- pinning
 * the trigger to its 50% floor while the turns that followed produced 130 and
 * 144 tokens. `measure` is the caller's estimator for what a message costs in
 * the context as it stands, which is the question the reservation is asking.
 */
export function resolveObservedOutputTokens(
	messages: readonly MessageWithMetadata[],
	measure: MeasureContextTokens,
	sampleTurns = OUTPUT_ROOM_SAMPLE_TURNS,
): number | undefined {
	const observed: number[] = [];
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const message = messages[index];
		if (message.role !== "assistant") {
			continue;
		}
		const contextTokens = measure(message, index);
		if (isPositiveFiniteNumber(contextTokens)) {
			observed.push(contextTokens);
		}
		if (observed.length >= sampleTurns) {
			break;
		}
	}
	// One turn is not a pattern, and the first turn of a session is routinely
	// the smallest one it will produce.
	if (observed.length < 2) {
		return undefined;
	}
	// Newest first. The newest turns count at their full size: a long one there
	// is a model that has changed register. Past them, one turn alone is an
	// outlier and the second largest sets the room. pandorum .211: a single
	// 83k-character spawn call (50 agents written out by hand) held half a
	// 128k window back for the next twelve turns, and the lead compacted at
	// 50% with the bar showing half full.
	const recent = Math.max(...observed.slice(0, OUTPUT_ROOM_RECENT_TURNS));
	const older = [...observed].sort((a, b) => b - a);
	const typical =
		older.length >= 4 ? (older[1] as number) : (older[0] as number);
	return Math.max(recent, typical);
}

/**
 * What a compaction written as the conversation's next turn needs on top of
 * the conversation: its instruction and its summary.
 *
 * One function because two things ask it. The trigger asks before the fact,
 * so that compaction starts while this still fits; the continuation asks at
 * the moment it would start, and steps aside when it does not. Harness run
 * 0432 (2026-10-11) is what two different answers cost: the trigger waited
 * for 90% of an 85,106-token window, the writer's request then measured
 * 92,738, and each such compaction fell back to a summary that did not fit
 * beside the conversation either, released the conversation's window and made
 * the next turn read its whole prompt again.
 */
export const CONTINUATION_WRITER_INSTRUCTION_TOKENS = 3_072;

export function resolveContinuationWriterRoomTokens(
	contextWindow: number | undefined,
): number {
	return (
		CONTINUATION_WRITER_INSTRUCTION_TOKENS +
		Math.max(
			DEFAULT_SUMMARY_MAX_OUTPUT_TOKENS,
			resolveSummaryMaxOutputTokens(contextWindow),
		)
	);
}

/** Where the turn in progress starts: the newest assistant message. */
function lastAssistantIndexOf(
	messages: readonly MessageWithMetadata[],
): number {
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		if (messages[index]?.role === "assistant") {
			return index;
		}
	}
	return -1;
}

/**
 * What the conversation has gained since its last request was measured: the
 * newest assistant message and the results that followed it.
 *
 * The provider's count is of the request that produced that message, so it
 * holds neither. In run 0432 the count was 78,895 and the conversation the
 * writer had to continue was about 90,000.
 */
export function resolvePendingTurnTokens(
	messages: readonly MessageWithMetadata[],
	measure: MeasureContextTokens,
): number {
	const start = lastAssistantIndexOf(messages);
	if (start < 0) {
		return 0;
	}
	let total = 0;
	for (let index = start; index < messages.length; index += 1) {
		const tokens = measure(messages[index] as MessageWithMetadata, index);
		total += isPositiveFiniteNumber(tokens) ? tokens : 0;
	}
	return total;
}

/**
 * How much one turn adds to the conversation, from this session's own turns:
 * an assistant message and everything up to the next one.
 *
 * Read the way {@link resolveObservedOutputTokens} reads output, for the same
 * reason: the newest turns count in full, and past them a single large turn is
 * an outlier and the second largest sets the figure.
 */
export function resolveObservedTurnGrowthTokens(
	messages: readonly MessageWithMetadata[],
	measure: MeasureContextTokens,
	sampleTurns = OUTPUT_ROOM_SAMPLE_TURNS,
): number | undefined {
	const observed: number[] = [];
	let turn = 0;
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const message = messages[index] as MessageWithMetadata;
		const tokens = measure(message, index);
		turn += isPositiveFiniteNumber(tokens) ? tokens : 0;
		if (message.role !== "assistant") {
			continue;
		}
		observed.push(turn);
		turn = 0;
		if (observed.length >= sampleTurns) {
			break;
		}
	}
	if (observed.length < 2) {
		return undefined;
	}
	const recent = Math.max(...observed.slice(0, OUTPUT_ROOM_RECENT_TURNS));
	const older = [...observed].sort((a, b) => b - a);
	const typical =
		older.length >= 4 ? (older[1] as number) : (older[0] as number);
	return Math.max(recent, typical);
}

/**
 * The largest prompt that still leaves the model room to answer.
 *
 * The trigger used to ask only whether the prompt fit. It does not follow that
 * a reply fits: a turn needs the prompt *and* its output inside one window, and
 * the output cap is up to `maxTokens`. Measured live on a 110,000-token window
 * with a 32,000 cap -- the transcript was allowed to 99,000, the request path
 * then found 11,000 short of what it needed and sent no cap at all, and the turn
 * died on the output limit with compaction still reporting there was room.
 *
 * Taking the smaller of the two keeps the old ratio as an upper bound while
 * making room for a full turn the binding constraint, which is what it is.
 */
/**
 * The tokens held back for the next reply, sized to this session's own turns.
 *
 * Extracted from {@link resolveCompactionTriggerTokens} so the two readers of
 * this number cannot drift apart. The trigger asks it *before* a turn -- how
 * much of the window must stay free -- and the starved-cap check asks it
 * *after* one, against the cap the request path actually resolved. A second
 * figure for the same quantity is the disagreement this file exists to end.
 *
 * The declared room comes from the gateway rather than being restated here: it
 * synthesizes a cap in exactly this situation, and that default is a share of
 * the window, so the flat 32,000 this used to be under-reserved on every window
 * wider than 128k.
 */
export function resolveOutputRoomTokens(input: {
	contextWindow?: number;
	modelMaxTokens?: number;
	observedOutputTokens?: number;
}): number {
	if (!isPositiveFiniteNumber(input.contextWindow)) {
		return MIN_OUTPUT_ROOM_TOKENS;
	}
	const declaredRoom = isPositiveFiniteNumber(input.modelMaxTokens)
		? input.modelMaxTokens
		: resolveDefaultMaxOutputTokens({ contextWindow: input.contextWindow });
	return isPositiveFiniteNumber(input.observedOutputTokens)
		? Math.min(
				declaredRoom,
				input.contextWindow * MAX_MEASURED_OUTPUT_ROOM_WINDOW_SHARE,
				Math.max(
					MIN_OUTPUT_ROOM_TOKENS,
					input.observedOutputTokens * OUTPUT_ROOM_HEADROOM,
				),
			)
		: Math.min(
				declaredRoom,
				input.contextWindow * COLD_START_OUTPUT_ROOM_WINDOW_SHARE,
			);
}

export function resolveCompactionTriggerTokens(input: {
	maxInputTokens: number;
	contextWindow?: number;
	modelMaxTokens?: number;
	/** The high-water output of recent turns, from {@link resolveObservedOutputTokens}. */
	observedOutputTokens?: number;
	/**
	 * Set where compaction would be written as the conversation's next turn.
	 * The trigger then also holds back what that turn needs, so compaction
	 * starts while it still fits: the writer's own room, what the conversation
	 * has gained since the count the trigger compares was taken, and one more
	 * turn like this session's.
	 */
	continuation?: {
		/** {@link resolvePendingTurnTokens}; 0 when the compared count is current. */
		pendingTokens: number;
		/** {@link resolveObservedTurnGrowthTokens}. */
		turnGrowthTokens?: number;
	};
}): number {
	const ratioTrigger = input.maxInputTokens * COMPACTION_TRIGGER_RATIO;
	if (!isPositiveFiniteNumber(input.contextWindow)) {
		return ratioTrigger;
	}
	const outputRoom = resolveOutputRoomTokens(input);
	const floor = input.contextWindow * MIN_TRIGGER_WINDOW_SHARE;
	const roomTrigger = Math.max(input.contextWindow - outputRoom, floor);
	if (!input.continuation) {
		return Math.min(ratioTrigger, roomTrigger);
	}
	const pending = Math.max(0, input.continuation.pendingTokens);
	const continuationTrigger = Math.max(
		input.contextWindow -
			resolveContinuationWriterRoomTokens(input.contextWindow) -
			pending -
			// With no pattern yet, the turn in progress stands in for the next.
			Math.max(0, input.continuation.turnGrowthTokens ?? pending),
		floor,
	);
	return Math.min(ratioTrigger, roomTrigger, continuationTrigger);
}

export interface FileOperationSummary {
	readFiles: string[];
	modifiedFiles: string[];
}

export interface CompactionSummaryMetadata {
	kind: "compaction_summary";
	displayRole: "system";
	userRunSpan: number;
	summary: string;
	details: FileOperationSummary;
	tokensBefore: number;
	generatedAt: number;
	/**
	 * How many compactions this summary is the product of, 1-based.
	 *
	 * Carried on the message because it is the only durable record of it: the
	 * summary chains through its own metadata, and the output budget ladder is
	 * indexed by this number.
	 */
	generation: number;
	/** The retrospective written alongside this summary, if there was one. */
	thinkingSummary?: string;
	/**
	 * The harness's record of the calls this summary stands for. Read by the
	 * chat row, and by the next compaction through `toolLedgerEntries`.
	 */
	toolLedger?: string;
	/**
	 * The same record, structured, so the next generation can carry it.
	 *
	 * A ledger used to live for exactly one generation, on the reasoning that
	 * anything fed back accumulates without bound. That is true of prose and
	 * false of a record: a record can be evicted, and `evictToolLedger` does
	 * it in the order that keeps what cannot be recovered. What the one-shot
	 * rule cost was the standing evidence -- after a compaction the model no
	 * longer knew it had a checker to run, and went back to declaring the work
	 * done on a reading of the source.
	 */
	toolLedgerEntries?: ToolLedgerEntry[];
	/**
	 * Everything the user actually typed, verbatim, oldest first.
	 *
	 * Written by the harness and never by the model, which is the whole point.
	 * The prompt asks for the instructions word for word and the model
	 * paraphrases them, and from the second generation the only copy left is
	 * the paraphrase inside the previous summary -- so each compaction
	 * paraphrases a paraphrase. Measured on pandorum session
	 * 1789852877349_7bbnd, where a request naming the command to run came back
	 * as "The user is asking me to fix the collision in `manic_miner.html`"
	 * and the model never ran the command again.
	 *
	 * Never evicted. It is small, and it is the one thing in a transcript that
	 * exists nowhere else once the messages are gone.
	 */
	userRequests?: string[];
	/**
	 * The files a call has put in front of the model, over every generation
	 * so far. A summary line about a file outside it states what nobody read
	 * (`unread-files.ts`); carried because the next fold's calls are not the
	 * only ones that opened files.
	 */
	seenFiles?: string[];
}

export type EstimateMessageTokens = (message: MessageWithMetadata) => number;

/**
 * Measures the request a transcript would produce, for reporting.
 *
 * Distinct from `EstimateMessageTokens`, which sums whole serialized messages
 * and so counts reasoning the provider is not sent and metadata that never
 * leaves the host. That sum is the right input for a cut decision, where the
 * comparison is between two transcripts measured the same way, and the wrong
 * one for a number shown beside the context meter.
 */
export type MeasureReportedTokens = (
	messages: readonly MessageWithMetadata[],
) => number;

function isPositiveFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/**
 * Resolve the model's usable prompt budget. A reported input limit is
 * authoritative but cannot exceed the context window. When the model only
 * reports a context window, retain a conservative margin for request overhead.
 */
export function resolveEffectiveMaxInputTokens(
	input: Pick<ModelInfo, "maxInputTokens" | "contextWindow">,
): number | undefined {
	const contextWindow = isPositiveFiniteNumber(input.contextWindow)
		? input.contextWindow
		: undefined;
	const maxInputTokens = isPositiveFiniteNumber(input.maxInputTokens)
		? input.maxInputTokens
		: undefined;

	if (maxInputTokens !== undefined) {
		return contextWindow === undefined
			? maxInputTokens
			: Math.min(maxInputTokens, contextWindow);
	}

	return contextWindow === undefined
		? undefined
		: contextWindow * CONTEXT_WINDOW_INPUT_RATIO;
}

export function truncateText(text: string, limit: number): string {
	if (text.length <= limit) {
		return text;
	}
	return `${text.slice(0, limit)}\n...[truncated ${text.length - limit} chars]`;
}

/**
 * The tool outputs that carry no `type` discriminator.
 *
 * `read_files`, `run_commands` and `search_codebase` answer with
 * `ToolOperationResult` objects -- `{query, result, success, error?}` -- and
 * `toPersistedToolResultContent` stores them in the same array as text and
 * file blocks, because the persisted codec "accepts a wider runtime value set
 * than the public `ToolResultContent` type describes". Anything here that
 * switches on `block.type` alone therefore has to say what it does with the
 * rest, and returning "" is the wrong answer: it blanked 50 of the 99 tool
 * results in one measured pandorum session -- 414,337 characters, every file
 * read and all three of the checker's verdicts among them. The summarizer saw
 * a call followed by nothing and filled the gap with what it assumed had
 * happened, so a session whose checker returned `ok:false` three times was
 * summarised as "the game is running" and the next context believed it.
 */
export type { StructuredToolResultEntry };
export { asStructuredToolResultEntry };

function stringifyEntryField(value: unknown): string {
	if (value === undefined || value === null) {
		return "";
	}
	return typeof value === "string" ? value : JSON.stringify(value);
}

/**
 * Render one structured entry in the vocabulary the replay prompt asks the
 * model to write its own tool blocks in, so what it reads and what it writes
 * are the same shape. The query is repeated even though the `[Bot tool calls]`
 * line above already carries it: a `read_files` result is one entry per range,
 * and the query is the only thing that says which range each result is.
 */
function formatStructuredToolResult(entry: StructuredToolResultEntry): string {
	const lines: string[] = [];
	const query = stringifyEntryField(entry.query);
	if (query) {
		lines.push(query);
	}
	const error = stringifyEntryField(entry.error);
	if (error) {
		lines.push(`\u2192 failed: ${error}`);
	}
	const result = stringifyEntryField(entry.result);
	if (result) {
		lines.push(`\u2192 ${result}`);
	} else if (!error) {
		// A pattern that matched nothing is an answer, not a failure, and the
		// tool descriptions say so. Silence here would read as the blanking
		// this function exists to end.
		lines.push(
			entry.success === false ? "\u2192 failed" : "\u2192 (no output)",
		);
	}
	return lines.join("\n");
}

/**
 * How a session's tool results are rendered, for the parts of compaction the
 * model reads: the summarizer's transcript, the call record, a condensed
 * note's outcomes. Absent, or `json`, is the rendering they always had.
 */
export interface ToolResultRendering {
	format?: ToolResultFormat;
	/** The block's `serialized` mark, so a codec-written string is parsed back. */
	serialized?: string;
}

/**
 * Under `text`: the result as `renderToolResultText` lays it out, cut to the
 * same limits the `json` path cuts it to.
 */
function flattenRenderedToolResult(
	content: ToolResultContent["content"],
	serialized: string | undefined,
): string {
	let value: unknown = content;
	if (
		typeof content === "string" &&
		serialized === TOOL_RESULT_SERIALIZED_JSON
	) {
		try {
			value = JSON.parse(content);
		} catch {
			value = content;
		}
	}
	if (typeof value === "string") {
		return truncateText(value, TOOL_RESULT_CHAR_LIMIT);
	}
	if (Array.isArray(value)) {
		return renderToolResultText(
			truncateToolResultContentForCompaction(
				value as Exclude<ToolResultContent["content"], string>,
			),
		);
	}
	const entry = asStructuredToolResultEntry(value);
	if (entry) {
		return renderToolResultText(truncateStructuredToolResultEntry(entry));
	}
	return truncateText(renderToolResultText(value), TOOL_RESULT_CHAR_LIMIT);
}

export function flattenToolResultContent(
	content: ToolResultContent["content"],
	rendering?: ToolResultRendering,
): string {
	if (rendering?.format === "text") {
		return flattenRenderedToolResult(content, rendering.serialized);
	}
	const truncated = truncateToolResultContentForCompaction(content);
	if (typeof truncated === "string") {
		return truncated;
	}
	return truncated
		.map((block) => {
			const structured = asStructuredToolResultEntry(block);
			if (structured) {
				return formatStructuredToolResult(structured);
			}
			switch (block.type) {
				case "text":
					return block.text;
				case "file":
					return `<file path="${block.path}">\n${block.content}\n</file>`;
				case "image":
					return `[image:${block.mediaType}]`;
				default:
					return "";
			}
		})
		.join("\n");
}

function truncateStructuredToolResultEntry(
	entry: StructuredToolResultEntry,
): StructuredToolResultEntry {
	// A copy, because the entry belongs to the live transcript and compaction
	// only ever reads it. Truncating in place would shorten the message the
	// session is still sending.
	const truncated: StructuredToolResultEntry = { ...entry };
	if (typeof truncated.query === "string") {
		truncated.query = truncateText(truncated.query, TOOL_RESULT_CHAR_LIMIT);
	}
	if (typeof truncated.result === "string") {
		truncated.result = truncateText(truncated.result, TOOL_RESULT_CHAR_LIMIT);
	}
	if (typeof truncated.error === "string") {
		truncated.error = truncateText(truncated.error, TOOL_RESULT_CHAR_LIMIT);
	}
	return truncated;
}

export function truncateToolResultContentForCompaction(
	content: ToolResultContent["content"],
): ToolResultContent["content"] {
	if (typeof content === "string") {
		return truncateText(content, TOOL_RESULT_CHAR_LIMIT);
	}
	return content.map((block) => {
		const structured = asStructuredToolResultEntry(block);
		if (structured) {
			// The same cast the persisted codec makes, for the same reason: the
			// array holds more shapes than its element type names.
			return truncateStructuredToolResultEntry(
				structured,
			) as unknown as typeof block;
		}
		switch (block.type) {
			case "text":
				return {
					...block,
					text: truncateText(block.text, TOOL_RESULT_CHAR_LIMIT),
				};
			case "file":
				return {
					...block,
					content: truncateText(block.content, FILE_CONTENT_CHAR_LIMIT),
				};
			case "image":
				return block;
			default:
				return block;
		}
	});
}

export function formatToolInput(input: Record<string, unknown>): string {
	return Object.entries(input)
		.map(([key, value]) => `${key}=${JSON.stringify(value)}`)
		.join(", ");
}

/**
 * A call's arguments for a transcript: each string value past
 * {@link TOOL_INPUT_VALUE_CHAR_LIMIT} keeps its beginning and its end, and
 * says how much of it was left out.
 */
export function formatToolInputForTranscript(
	input: Record<string, unknown>,
): string {
	return Object.entries(input)
		.map(([key, value]) => {
			if (
				typeof value !== "string" ||
				value.length <= TOOL_INPUT_VALUE_CHAR_LIMIT
			) {
				return `${key}=${JSON.stringify(value)}`;
			}
			const head = value.slice(0, (TOOL_INPUT_VALUE_CHAR_LIMIT * 3) / 4);
			const tail = value.slice(value.length - TOOL_INPUT_VALUE_CHAR_LIMIT / 4);
			const lines = value.split("\n").length;
			const omitted = value.length - head.length - tail.length;
			return `${key}=${JSON.stringify(`${head}\n...[${omitted} of ${value.length} chars (${lines} lines) left out]...\n${tail}`)}`;
		})
		.join(", ");
}

export function serializeMessage(
	message: MessageWithMetadata,
	format?: ToolResultFormat,
	/** Each call's number in the tool ledger's key, by call id. */
	callNumbers?: ReadonlyMap<string, number>,
): string {
	if (typeof message.content === "string") {
		return `[${message.role === "user" ? "User" : "Bot"}]: ${message.content}`;
	}
	const lines: string[] = [];
	for (const block of message.content) {
		switch (block.type) {
			case "text":
				lines.push(
					`[${message.role === "user" ? "User" : "Bot"}]: ${block.text}`,
				);
				break;
			case "thinking":
				lines.push(`[Bot thinking]: ${truncateText(block.thinking, 2_000)}`);
				break;
			case "redacted_thinking":
				lines.push("[Bot thinking]: [redacted]");
				break;
			case "tool_use": {
				// Numbered as the key numbers it, so the writer cites the call by
				// reading its number here, not by counting calls down the page.
				const number = callNumbers?.get(block.id);
				lines.push(
					`[Bot tool calls]: ${number !== undefined ? `#${number} ` : ""}${block.name}(${formatToolInputForTranscript(block.input)})`,
				);
				break;
			}
			case "tool_result":
				lines.push(
					`[Tool result]: ${flattenToolResultContent(block.content, {
						...(format ? { format } : {}),
						...(block.serialized ? { serialized: block.serialized } : {}),
					})}`,
				);
				break;
			case "file":
				lines.push(
					`[${message.role === "user" ? "User" : "Bot"} file ${block.path}]: ${truncateText(block.content, FILE_CONTENT_CHAR_LIMIT)}`,
				);
				break;
			case "image":
				lines.push(
					`[${message.role === "user" ? "User" : "Bot"} image]: ${block.mediaType}`,
				);
				break;
			case "media":
				lines.push(
					`[Bot generated ${block.media.modality}]: ${block.media.mediaType}`,
				);
				break;
		}
	}
	return lines.join("\n");
}

/**
 * Render the discarded reasoning against what it produced.
 *
 * The retrospective's whole value is the pairing. Reasoning on its own reads as
 * a plan and every plan reads as sound; it is the outcome next to it that shows
 * which ones were. So each turn is one block: what the model thought, what it
 * then called, and how that call came back -- applied, refused as a no-op,
 * failed, or refused by the loop guard.
 *
 * Tool results are reduced to their verdict rather than included. A retrospective
 * about method has no use for the contents of a file, and on the transcripts this
 * was built against the results are most of the bytes.
 */
export function serializeReasoningWithOutcomes(
	messages: MessageWithMetadata[],
	format?: ToolResultFormat,
): string {
	const outcomeByToolUseId = new Map<string, string>();
	for (const message of messages) {
		if (!Array.isArray(message.content)) {
			continue;
		}
		for (const block of message.content) {
			if (block.type === "tool_result") {
				outcomeByToolUseId.set(
					block.tool_use_id,
					describeToolOutcome(block, format),
				);
			}
		}
	}

	const turns: string[] = [];
	for (const message of messages) {
		if (message.role !== "assistant" || !Array.isArray(message.content)) {
			continue;
		}
		const thinking = message.content
			.filter((block) => block.type === "thinking")
			.map((block) => block.thinking.trim())
			.filter(Boolean)
			.join("\n");
		const calls = message.content
			.filter((block) => block.type === "tool_use")
			.map(
				(block) =>
					`  ${block.name} -> ${outcomeByToolUseId.get(block.id) ?? "no result recorded"}`,
			);
		if (!thinking && calls.length === 0) {
			continue;
		}
		const lines: string[] = [];
		if (thinking) {
			// The reasoning is the subject here, so it keeps a far longer leash
			// than `serializeMessage` gives it -- but not an unbounded one: a
			// single runaway think should not be able to crowd out the twenty
			// turns around it.
			const cost = reasoningCostLabel(message, thinking.length);
			lines.push(`Reasoning${cost}: ${truncateText(thinking, 6_000)}`);
		}
		if (calls.length > 0) {
			lines.push(`Then called:\n${calls.join("\n")}`);
		}
		turns.push(lines.join("\n"));
	}
	return turns.join("\n\n").trim();
}

/** What a tool call came back as, in the fewest words that distinguish them. */
function describeToolOutcome(
	block: ToolResultContent,
	format?: ToolResultFormat,
): string {
	// Judged on the stored form, which says `success: false` whatever the
	// session's format; quoted in the form the model read. Judged on the
	// text form, which has no such field, every failed call read "applied".
	const serialized = block.serialized ? { serialized: block.serialized } : {};
	const stored = flattenToolResultContent(block.content, serialized);
	const text = format
		? flattenToolResultContent(block.content, { format, ...serialized })
		: stored;
	if (stored.includes("strikes left") || stored.includes("LAST strike")) {
		return "refused by the loop guard as an unchanged repeat";
	}
	if (stored.includes(NO_CHANGE_MARKER)) {
		return "refused: the change was already in the file";
	}
	if (block.is_error === true) {
		return `failed: ${truncateText(failureLine(text), 200)}`;
	}
	if (/"success"\s*:\s*false/.test(stored)) {
		return `reported failure: ${truncateText(failureLine(text), 200)}`;
	}
	return "applied";
}

/** The marker the editor builds its no-op refusal from. */
const NO_CHANGE_MARKER = "No change:";

function firstLine(text: string): string {
	const line = text.split("\n").find((value) => value.trim());
	return (line ?? text).trim();
}

/**
 * The line that says why. In the text form an entry is its query, then
 * `→ failed: why`; the query alone says nothing about the failure.
 */
function failureLine(text: string): string {
	const failed = text
		.split("\n")
		.map((line) => line.trim())
		.find((line) => line.startsWith("→ failed:"));
	return failed?.slice("→ failed:".length).trim() || firstLine(text);
}

/**
 * How much this turn's reasoning cost, when the transcript recorded it.
 *
 * Handed to the model because it is the one thing it cannot infer from reading
 * its own thinking back: whether a stretch that felt thorough was in fact the
 * turn that spent eighteen thousand tokens and produced one refused edit.
 */
function reasoningCostLabel(
	message: MessageWithMetadata,
	thinkingChars: number,
): string {
	const metrics = (message as { metrics?: { outputTokens?: number } }).metrics;
	const outputTokens = metrics?.outputTokens;
	if (typeof outputTokens !== "number" || !Number.isFinite(outputTokens)) {
		return "";
	}
	return ` (${outputTokens} output tokens, ${thinkingChars} chars of it thinking)`;
}

export function serializeConversation(
	messages: MessageWithMetadata[],
	format?: ToolResultFormat,
	callNumbers?: ReadonlyMap<string, number>,
): string {
	return messages
		.map((message) => serializeMessage(message, format, callNumbers))
		.join("\n\n")
		.trim();
}

export function createTokenEstimator(): EstimateMessageTokens {
	const cache = new WeakMap<object, number>();
	return (message) => {
		const ref = message as unknown as object;
		const cached = cache.get(ref);
		if (typeof cached === "number") {
			return cached;
		}
		let serialized: string;
		try {
			// Without `metadata`: it never reaches the model, and a compaction
			// summary keeps its ledger, summary and retrospective there as well
			// as in its content -- twice the summary's real size, counted every
			// time the transcript is measured.
			// Only the message's own: a content part's metadata may be sent.
			// An image counts what it costs the model, not its base64.
			serialized = JSON.stringify(
				message.metadata === undefined
					? message
					: { ...message, metadata: undefined },
				imageCostReplacer,
			);
		} catch {
			serialized = serializeMessage(message);
		}
		const value = estimateTokens(serialized.length);
		cache.set(ref, value);
		return value;
	};
}

export function isCompactionSummaryMessage(
	message: MessageWithMetadata,
): boolean {
	return (
		(message.metadata as { kind?: string } | undefined)?.kind ===
		"compaction_summary"
	);
}

/**
 * The compaction from which the recency tail is dropped anyway, counting from
 * 1. Zero -- the default -- never drops it, so the tail policy is whatever
 * `keepRecentMessages` says and does not change part-way through a run.
 *
 * This was 2, and that was a mistake worth recording rather than quietly
 * deleting. It meant no session ever ran a single tail policy: the first
 * compaction kept the tail and every later one dropped it. Two consequences
 * followed, both measured.
 *
 * The first compaction became the weak one by construction -- over 30 first
 * and 24 later compactions on pandorum, a median -30% leaving 20 messages
 * against -65% leaving 4. A run then refilled to the trigger within a median
 * of 12 turns and took a second compaction, which is the one the fix rate
 * falls off (85% / 63% / 50% / 25% by compaction count over 335 runs).
 *
 * The second is that it made its own evidence unreadable. The v6 A/B that
 * appeared to justify the ladder ran `--force-full-from-compaction 2` in both
 * arms, so "keep" meant keep-once-then-drop and "drop" meant drop-always. That
 * is not a contrast between keeping and dropping a tail, and it duly separated
 * nothing on the verdict. Whatever the right tail policy is, it has to be one
 * policy for a whole run before any arm can measure it.
 *
 * The override survives for anyone who wants the old behaviour deliberately;
 * it is no longer the default. The no-tail *fallback* is unaffected -- a
 * compaction that keeps the tail and still lands over the trigger retries
 * without it, which is a rescue and not a schedule.
 */
export const FORCE_FULL_FROM_COMPACTION = 0;

/**
 * Whether this compaction keeps nothing, whatever `keepRecentMessages` says.
 *
 * `from` is the compaction index it starts at: `1` drops the tail on every
 * compaction, and anything below `1` never does. Unset takes the measured
 * default above.
 */
export function dropsTailAtThisCompaction(
	messages: readonly MessageWithMetadata[],
	from: number | undefined,
): boolean {
	const threshold = from ?? FORCE_FULL_FROM_COMPACTION;
	if (!Number.isFinite(threshold) || threshold < 1) {
		return false;
	}
	let reached = 0;
	for (const message of messages) {
		const metadata = getCompactionSummaryMetadata(message);
		if (metadata) {
			reached = Math.max(reached, metadata.generation);
		}
	}
	// The one about to be written is the next rung on the ladder.
	return reached + 1 >= threshold;
}

export function getCompactionSummaryMetadata(
	message: MessageWithMetadata,
): CompactionSummaryMetadata | undefined {
	if (!isCompactionSummaryMessage(message)) {
		return undefined;
	}
	const metadata = message.metadata as Record<string, unknown> | undefined;
	if (!metadata) {
		return undefined;
	}
	const details = metadata.details as Record<string, unknown> | undefined;
	return {
		kind: "compaction_summary",
		displayRole: "system",
		userRunSpan:
			typeof metadata.userRunSpan === "number" &&
			Number.isInteger(metadata.userRunSpan) &&
			metadata.userRunSpan >= 0
				? metadata.userRunSpan
				: 1,
		summary: String(metadata.summary ?? ""),
		details: {
			readFiles: Array.isArray(details?.readFiles)
				? details.readFiles
						.filter((value): value is string => typeof value === "string")
						.map((value) => value.trim())
						.filter((value) => value.length > 0)
				: [],
			modifiedFiles: Array.isArray(details?.modifiedFiles)
				? details.modifiedFiles
						.filter((value): value is string => typeof value === "string")
						.map((value) => value.trim())
						.filter((value) => value.length > 0)
				: [],
		},
		tokensBefore: Number(metadata.tokensBefore ?? 0),
		generatedAt: Number(metadata.generatedAt ?? 0),
		// A summary written before the ladder existed carries no generation.
		// Reading it as the first is right for the only case that matters: a
		// session resumed across the upgrade starts its ladder over rather than
		// jumping to a rung it never earned.
		generation:
			typeof metadata.generation === "number" &&
			Number.isFinite(metadata.generation) &&
			metadata.generation >= 1
				? Math.floor(metadata.generation)
				: 1,
		...(typeof metadata.thinkingSummary === "string" &&
		metadata.thinkingSummary.trim()
			? { thinkingSummary: metadata.thinkingSummary }
			: {}),
		// The two the next generation carries. This function rebuilds the
		// metadata field by field, so anything not named here is dropped on the
		// way through -- which is how the first attempt at carrying these
		// produced a generation 2 with neither, while `generation` itself came
		// through correctly and made it look as though the previous summary had
		// not been found at all.
		...(Array.isArray(metadata.userRequests)
			? {
					userRequests: metadata.userRequests
						.filter((value): value is string => typeof value === "string")
						.map((value) => value.trim())
						.filter((value) => value.length > 0),
				}
			: {}),
		...(Array.isArray(metadata.toolLedgerEntries)
			? {
					toolLedgerEntries: metadata.toolLedgerEntries.filter(
						(value): value is ToolLedgerEntry =>
							typeof value === "object" &&
							value !== null &&
							typeof (value as ToolLedgerEntry).toolName === "string",
					),
				}
			: {}),
		...(Array.isArray(metadata.seenFiles)
			? {
					seenFiles: metadata.seenFiles.filter(
						(value): value is string => typeof value === "string",
					),
				}
			: {}),
	};
}

export function isToolResultOnlyUserMessage(
	message: MessageWithMetadata,
): boolean {
	if (message.role !== "user" || !Array.isArray(message.content)) {
		return false;
	}
	return (
		message.content.length > 0 &&
		message.content.every((block) => block.type === "tool_result")
	);
}

export function isTurnStartMessage(message: MessageWithMetadata): boolean {
	return (
		message.role === "user" &&
		message.metadata?.userRunSpan !== 0 &&
		!isToolResultOnlyUserMessage(message) &&
		!isCompactionSummaryMessage(message)
	);
}

/**
 * What the user typed, verbatim, in the order they typed it.
 *
 * Turn-start messages only, so a tool result and a summary the harness wrote
 * are both excluded. Consecutive duplicates collapse: a resend of the same
 * instruction is the same instruction.
 */
/** The most any single quoted request may take before its middle is cut. */
export const MAX_USER_REQUEST_CHARS = 2_000;
/** And the least, however many of them there are. */
const MIN_USER_REQUEST_CHARS = 200;
/** What the quoted requests may take together when no budget is named. */
const DEFAULT_USER_REQUEST_BUDGET_CHARS = 6_000;

/**
 * Every instruction, as fully as the budget allows.
 *
 * Nothing is dropped, because a missing instruction is the one loss this block
 * exists to prevent and a reader cannot tell an absent one from one that was
 * never given. What happens under pressure instead is elision: each request
 * keeps its head and its tail and says in the middle how much was cut, which
 * is a statement a reader can act on.
 *
 * The share is spread evenly rather than favouring the newest. The standing
 * task is usually the first thing typed and the steering is usually the last,
 * and there is no general rule about which of them the next turn needs.
 */
export function renderUserRequests(
	requests: readonly string[],
	budgetChars?: number,
): string[] {
	const kept = requests
		.map((request) => request.trim())
		.filter((request) => request.length > 0);
	if (kept.length === 0) {
		return [];
	}
	const budget = isPositiveFiniteNumber(budgetChars)
		? budgetChars
		: DEFAULT_USER_REQUEST_BUDGET_CHARS;
	const perRequest = Math.min(
		MAX_USER_REQUEST_CHARS,
		Math.max(MIN_USER_REQUEST_CHARS, Math.floor(budget / kept.length)),
	);
	return kept.map((request) => elideMiddle(request, perRequest));
}

function elideMiddle(text: string, limit: number): string {
	if (text.length <= limit) {
		return text;
	}
	const keep = Math.max(40, Math.floor(limit / 2) - 30);
	const head = text.slice(0, keep).trimEnd();
	const tail = text.slice(-keep).trimStart();
	const dropped = text.length - head.length - tail.length;
	return `${head}\n… ${dropped} characters elided by the harness …\n${tail}`;
}

export function collectUserRequests(
	messages: readonly MessageWithMetadata[],
): string[] {
	const requests: string[] = [];
	for (const message of messages) {
		if (!isTurnStartMessage(message)) {
			continue;
		}
		const text = messageText(message).trim();
		if (!text || requests[requests.length - 1] === text) {
			continue;
		}
		requests.push(text);
	}
	return requests;
}

function messageText(message: MessageWithMetadata): string {
	if (typeof message.content === "string") {
		return message.content;
	}
	return message.content
		.filter((block): block is { type: "text"; text: string } => {
			return (block as { type?: string }).type === "text";
		})
		.map((block) => block.text)
		.join("\n");
}

export function findFirstUserMessageIndex(
	messages: MessageWithMetadata[],
): number {
	for (let index = 0; index < messages.length; index += 1) {
		if (isTurnStartMessage(messages[index])) {
			return index;
		}
	}
	return -1;
}

export function findLastTurnStartIndex(
	messages: MessageWithMetadata[],
): number {
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		if (isTurnStartMessage(messages[index])) {
			return index;
		}
	}
	return 0;
}

export function findLastAssistantIndex(
	messages: MessageWithMetadata[],
): number {
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		if (messages[index].role === "assistant") {
			return index;
		}
	}
	return -1;
}

/** What the agent runtime stamps on a turn whose content it replaced. */
export function isSpoiledTurn(message: MessageWithMetadata): boolean {
	const spoiled = (message.metadata as { spoiledTurn?: unknown } | undefined)
		?.spoiledTurn;
	return typeof spoiled === "object" && spoiled !== null;
}

function isHarnessReminder(message: MessageWithMetadata): boolean {
	const metadata = message.metadata as
		| { userRunSpan?: unknown; displayRole?: unknown }
		| undefined;
	return (
		message.role === "user" &&
		metadata?.userRunSpan === 0 &&
		metadata?.displayRole === "system"
	);
}

/**
 * The transcript without a spoiled turn at its end.
 *
 * A turn that looped in its reasoning, or wrote a tool call nothing could
 * read, has already had that content replaced by a note. If it is also the
 * last thing in the transcript when compaction runs, it is the newest message
 * and so the first one the recency tail keeps -- and what the model then reads
 * straight after its replay is a turn in which it did nothing but fail.
 * Measured before the content was replaced at all (pandorum, 2026-10-10): an
 * unreadable call survived the compaction it caused and was written again,
 * unchanged, four more times.
 *
 * So the tail is the messages before it, and it is not summarised either:
 * nothing happened in it. Only when the turn called nothing. A looped turn
 * that still ended on a tool call did something, the call and its result are
 * the record of that, and they stay.
 *
 * The reminders the harness appended in answer to the turn go with it. They
 * describe a turn that is no longer there.
 */
export function withoutTrailingSpoiledTurn(
	messages: MessageWithMetadata[],
): MessageWithMetadata[] {
	let end = messages.length;
	while (end > 0 && isHarnessReminder(messages[end - 1])) {
		end -= 1;
	}
	const last = messages[end - 1];
	if (!last || last.role !== "assistant" || !isSpoiledTurn(last)) {
		return messages;
	}
	const called =
		Array.isArray(last.content) &&
		last.content.some((block) => block.type === "tool_use");
	if (called || end - 1 < 2) {
		return messages;
	}
	return messages.slice(0, end - 1);
}

export function findLatestSummaryIndex(
	messages: MessageWithMetadata[],
): number {
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		if (isCompactionSummaryMessage(messages[index])) {
			return index;
		}
	}
	return -1;
}

/**
 * A cut boundary is safe when starting the preserved tail there cannot
 * orphan half of a tool_use/tool_result pair. Typed user turns qualify,
 * and so do assistant messages: an assistant's tool_use keeps its results
 * in the user message that follows it, so both halves stay on the same
 * side of the cut. A tool_result-only user message is never safe — its
 * matching tool_use sits in the preceding assistant message and would be
 * folded into the summary, leaving an orphaned tool_result the provider
 * rejects.
 */
function isSafeCutBoundary(message: MessageWithMetadata): boolean {
	return message.role === "assistant" || isTurnStartMessage(message);
}

/**
 * The share of the material after a pinned prompt that a compaction folds when
 * the prompt-preservation cap would otherwise leave it nothing to do.
 *
 * A fraction rather than a token count, deliberately. Every absolute threshold
 * in this pipeline is only as trustworthy as the token estimator feeding it,
 * and that estimator drifts by multiples. "Half of what follows the prompt" is
 * half of what follows the prompt no matter how the counting drifts, because
 * the bias appears in both sides of the ratio and cancels.
 */
export const PINNED_PROMPT_FOLD_RATIO = 0.5;

/**
 * The share of a transcript's messages the preserved tail should reach before
 * the token floor alone is allowed to end the walk.
 *
 * A token floor on its own says nothing about how much *conversation* survives,
 * and the two come apart when messages are heavy. Measured live: a 113-message
 * transcript whose recent turns carried ~3.3k tokens each satisfied a 20,000
 * token floor after six messages, so a compaction with a ~73,000 token budget
 * kept seven. Twenty thousand tokens of two file dumps is not a thread anyone
 * can pick up.
 *
 * A quarter is chosen to be legible on a short transcript and irrelevant on a
 * long one: 25% of 500 messages will always reach the ceiling first, so the
 * ratio stops applying exactly where honouring it would be reckless.
 */
export const DEFAULT_PRESERVE_RECENT_MESSAGES_RATIO = 0.25;

/**
 * The three bounds on how much of the tail survives a compaction.
 *
 * Two lower bounds and one upper, because "how much is enough" and "how much is
 * too much" are different questions and only the second has a budget behind it.
 */
export interface RecencyBounds {
	/**
	 * Minimum tokens to preserve; the conversation is unusable below this, and
	 * never more than the budget the compacted request has to fit in — a floor
	 * above the ceiling is not a floor, it is a refusal to compact.
	 */
	tokenFloor: number;
	/** Minimum share of the transcript's messages to preserve. */
	messagesRatio: number;
	/**
	 * The most the preserved tail may cost before the last turn stops being
	 * exempt from the cut.
	 *
	 * The last typed turn survives verbatim so the model keeps the request it is
	 * working on. That exemption is unbounded, and a long tool loop under one
	 * prompt is all one turn: measured live, a 250,621-byte request compacted to
	 * 226,763 -- ten small messages folded, 9.5 percent reclaimed -- because the
	 * cut was clamped to the start of a turn that was nearly the whole
	 * transcript, and the trigger fired again on the very next turn. Past this
	 * ceiling, keeping the turn whole costs more than it is worth and the cut is
	 * allowed into it.
	 */
	lastTurnCeiling?: number;
	/**
	 * Maximum tokens to preserve. Compaction computes a target for the
	 * post-compaction request and this is what that target buys: without it the
	 * floor is also the ceiling, and every compaction folds to the minimum no
	 * matter how much room the model actually had.
	 */
	tokenCeiling: number;
}

export function resolveRecencyBounds(input: {
	preserveRecentTokens: number;
	preserveRecentMessagesRatio?: number;
	messageTargetTokens?: number;
	lastTurnCeiling?: number;
}): RecencyBounds {
	const preserve = Math.max(1, input.preserveRecentTokens);
	// Without a usable target there is nothing to spend, so the floor is also
	// the ceiling and the walk behaves as it did before there were two bounds.
	const tokenCeiling = isPositiveFiniteNumber(input.messageTargetTokens)
		? input.messageTargetTokens
		: preserve;
	const ratio = input.preserveRecentMessagesRatio;
	return {
		// A model too small to hold the default floor still has to compact:
		// asking to preserve 20,000 tokens inside a 1,200-token budget is a
		// request to keep everything, which is how a small context ends up
		// never compacting at all.
		tokenFloor: Math.min(preserve, tokenCeiling),
		lastTurnCeiling: isPositiveFiniteNumber(input.lastTurnCeiling)
			? input.lastTurnCeiling
			: undefined,
		messagesRatio:
			typeof ratio === "number" && Number.isFinite(ratio) && ratio > 0
				? Math.min(1, ratio)
				: DEFAULT_PRESERVE_RECENT_MESSAGES_RATIO,
		tokenCeiling,
	};
}

/**
 * Walk back from the newest message until the preserved tail is big enough,
 * and stop early if it would grow past what the compaction is aiming for.
 *
 * The count floor proposes and the token ceiling disposes: asking for a share
 * of the messages is what keeps a thread legible when turns are heavy, and
 * capping it in tokens is what stops that request being honoured into a
 * transcript that no longer fits. Neither bound alone survives both shapes,
 * because how many tokens a message costs is not something either can know in
 * advance.
 */
function findRecencyCandidate(
	messages: MessageWithMetadata[],
	bounds: RecencyBounds,
	estimateMessageTokens: EstimateMessageTokens,
): number {
	const countFloor = Math.min(
		messages.length,
		Math.ceil(messages.length * bounds.messagesRatio),
	);
	let total = 0;
	let kept = 0;
	let candidate = messages.length;
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		total += estimateMessageTokens(messages[index]);
		kept += 1;
		candidate = index;
		if (total >= bounds.tokenCeiling) {
			break;
		}
		if (total >= bounds.tokenFloor && kept >= countFloor) {
			break;
		}
	}
	return candidate;
}

function walkBackToSafeBoundary(
	messages: MessageWithMetadata[],
	cut: number,
	floor: number,
): number {
	let index = cut;
	while (index > floor && !isSafeCutBoundary(messages[index])) {
		index -= 1;
	}
	return index;
}

/**
 * How many messages a cut would actually fold into a summary: those before the
 * cut that no existing summary already stands for, minus any pinned message
 * that survives verbatim. Zero means the compaction cannot make progress —
 * it would replace a summary with a summary of that same summary.
 */
function countFoldableMessages(
	messages: MessageWithMetadata[],
	cutIndex: number,
	pinnedIndex: number,
): number {
	const latestSummaryIndex = findLatestSummaryIndex(
		messages.slice(0, cutIndex),
	);
	let count = 0;
	for (let index = latestSummaryIndex + 1; index < cutIndex; index += 1) {
		if (index !== pinnedIndex) {
			count += 1;
		}
	}
	return count;
}

export interface CompactionCutPlan {
	/**
	 * Everything before this index is folded into the summary; the messages
	 * from here on survive verbatim. Zero means no cut makes progress.
	 */
	cutIndex: number;
	/**
	 * A typed prompt that lies *before* the cut but must still survive
	 * verbatim, or -1 when the cut already preserves every typed prompt.
	 */
	pinnedIndex: number;
}

const NO_CUT: CompactionCutPlan = { cutIndex: 0, pinnedIndex: -1 };

/**
 * Decide where to cut a transcript, and whether the latest typed prompt has to
 * be lifted out of the folded region to survive.
 *
 * The ordinary rule is the recency budget capped at the latest typed prompt,
 * so that whole turn stays verbatim. That cap has one failure shape: after a
 * compaction the transcript reads `[summary, prompt, ...tool loop]`, so the
 * prompt sits at index 1 and the cap pins the cut there — folding only the
 * summary, which is no progress at all. An agentic run driven by a single
 * typed prompt could therefore be compacted exactly once, and every later
 * attempt returned "nothing to do" while the context kept growing.
 *
 * When that happens the cut moves past the prompt and the prompt is pinned
 * instead: it survives verbatim without holding the cut hostage. The pinned
 * cut folds at least {@link PINNED_PROMPT_FOLD_RATIO} of the material after
 * the prompt, so a compaction that runs always shrinks the transcript by a
 * measurable share of it, while still honouring the recency budget when that
 * budget asks to keep less than half.
 */
/**
 * Would preserving the whole last turn leave more than the ceiling allows?
 *
 * Measured against what the tail would actually cost, not against the message
 * count: a turn is expensive because of what is in it, and a tool loop's
 * arguments and results are most of that.
 */
function exceedsLastTurnCeiling(
	messages: MessageWithMetadata[],
	lastTurnStartIndex: number,
	bounds: RecencyBounds,
	estimateMessageTokens: EstimateMessageTokens,
): boolean {
	if (!isPositiveFiniteNumber(bounds.lastTurnCeiling)) {
		return false;
	}
	let tail = 0;
	for (let index = lastTurnStartIndex; index < messages.length; index += 1) {
		tail += estimateMessageTokens(messages[index]);
		if (tail > bounds.lastTurnCeiling) {
			return true;
		}
	}
	return false;
}

export function findCutPlan(
	messages: MessageWithMetadata[],
	bounds: RecencyBounds,
	estimateMessageTokens: EstimateMessageTokens,
): CompactionCutPlan {
	const candidate = findRecencyCandidate(
		messages,
		bounds,
		estimateMessageTokens,
	);
	if (candidate <= 0) {
		return NO_CUT;
	}

	// Never summarize away the latest typed user prompt: when one exists
	// past index 0, the cut stays at or before it so that whole turn
	// survives verbatim. Transcripts without a later typed turn (a single
	// task followed by one long tool loop) still cut at the token-budget
	// candidate.
	const lastTurnStartIndex = findLastTurnStartIndex(messages);
	// Unless keeping the whole turn is what defeats the compaction. One prompt
	// followed by a long tool loop is a single turn, so this clamp could drag the
	// cut back to near the start of the transcript and fold almost nothing:
	// measured live, a 250,621-byte request compacted to 226,763 and the trigger
	// fired again on the very next turn.
	//
	// The prompt still survives. What costs the window is the tool traffic under
	// it, not the sentence that asked for it, so an over-budget turn is cut with
	// the prompt pinned rather than summarized away -- the model keeps the
	// request it is working on and loses only the loop it can re-derive.
	if (
		lastTurnStartIndex >= 0 &&
		exceedsLastTurnCeiling(
			messages,
			lastTurnStartIndex,
			bounds,
			estimateMessageTokens,
		)
	) {
		const pinned = planPinnedCut(
			messages,
			lastTurnStartIndex,
			bounds,
			estimateMessageTokens,
		);
		if (pinned.cutIndex > 0) {
			return pinned;
		}
	}
	const cappedCut =
		lastTurnStartIndex > 0
			? Math.min(candidate, lastTurnStartIndex)
			: candidate;
	const cutIndex = walkBackToSafeBoundary(messages, cappedCut, 0);
	if (countFoldableMessages(messages, cutIndex, -1) > 0) {
		return { cutIndex, pinnedIndex: -1 };
	}

	return planPinnedCut(
		messages,
		lastTurnStartIndex,
		bounds,
		estimateMessageTokens,
	);
}

/**
 * Fold the whole transcript, keeping only the request that started the turn.
 *
 * The cut plan for the strategy that keeps no recency tail: the summary is the
 * context, so the cut is the end of the transcript and there is nothing after
 * it. None of {@link findCutPlan}'s reasoning applies, because all of it is
 * about where to stop, and this stops nowhere.
 *
 * One message is still pinned, and it is a deliberate exception rather than a
 * half-measure. The typed request that started the turn is the single thing
 * whose loss is unrecoverable *and* unnoticeable: the material worked on is
 * still on disk, the tool record is rebuilt by the ledger, but a summary that
 * drops the request leaves the model with a detailed account of work whose
 * purpose it no longer knows. That is measured, not hypothetical — a
 * jackdelta-9b session compacted 322 messages to 70 and sixteen seconds later
 * asked the user what the task was. It costs one message, and it is the one
 * message worth a guaranteed carry rather than a requested one.
 *
 * Returns `pinnedIndex: -1` when there is no typed request to pin: a
 * transcript that is entirely a previous summary plus a tool loop has nothing
 * that qualifies, and pinning index 0 there would carry the old summary
 * forward verbatim alongside the new one.
 */
export function planFullCut(
	messages: MessageWithMetadata[],
): CompactionCutPlan {
	const lastTurnStartIndex = findLastTurnStartIndex(messages);
	const pinned =
		lastTurnStartIndex >= 0 &&
		lastTurnStartIndex < messages.length &&
		isTurnStartMessage(messages[lastTurnStartIndex]);
	return {
		cutIndex: messages.length,
		pinnedIndex: pinned ? lastTurnStartIndex : -1,
	};
}

/**
 * Fold everything after one message, keeping that message verbatim.
 *
 * `pinnedIndex === 0` is allowed, and that is the fix rather than a detail.
 * The guard used to be `<= 0`, so the one shape where the prompt matters most
 * was the one shape that could not pin it: a single typed request followed by
 * a long tool loop has its only turn start at index 0, every caller's
 * `lastTurnStartIndex > 0` test failed, and the request was summarized away
 * with the rest.
 *
 * Measured on a jackdelta-9b session: 322 messages compacted to 70, and
 * neither the user's own words ("it's not working", "use the linter and lsp")
 * nor the transaction rules appear anywhere in what survived. Sixteen seconds
 * later the model asked the user what the task was and which files it was
 * working on. The summary is a good summary; it is not the request, and a
 * model cannot re-derive an instruction that no longer exists.
 */
function planPinnedCut(
	messages: MessageWithMetadata[],
	pinnedIndex: number,
	bounds: RecencyBounds,
	estimateMessageTokens: EstimateMessageTokens,
): CompactionCutPlan {
	const tailStart = pinnedIndex + 1;
	if (pinnedIndex < 0 || tailStart >= messages.length) {
		return NO_CUT;
	}
	// A summary is not a request. On a second compaction the transcript begins
	// with the previous one, and pinning that would keep a stale summary
	// verbatim for the rest of the session instead of folding it into the new
	// one -- which is what the old `<= 0` guard achieved by accident, and the
	// only thing it was right about.
	if (isCompactionSummaryMessage(messages[pinnedIndex])) {
		return NO_CUT;
	}

	let tailTokens = 0;
	for (let index = tailStart; index < messages.length; index += 1) {
		tailTokens += estimateMessageTokens(messages[index]);
	}
	// The ratio governs a large tail and the recency budget governs a small
	// one, and neither may be violated: fold at least half, but never keep
	// less than the budget asks for.
	//
	// The ceiling only ever lowers this, so the fold guarantee survives it: a
	// tail too big for the post-compaction budget gets cut to the budget, which
	// folds strictly more than half, not less.
	const keepTokens = Math.min(
		Math.max(
			tailTokens * PINNED_PROMPT_FOLD_RATIO,
			Math.min(bounds.tokenFloor, tailTokens),
		),
		bounds.tokenCeiling,
	);

	let total = 0;
	let cut = messages.length;
	for (let index = messages.length - 1; index >= tailStart; index -= 1) {
		total += estimateMessageTokens(messages[index]);
		cut = index;
		if (total >= keepTokens) {
			break;
		}
	}
	cut = walkBackToSafeBoundary(messages, cut, tailStart);
	if (countFoldableMessages(messages, cut, pinnedIndex) === 0) {
		return NO_CUT;
	}
	return { cutIndex: cut, pinnedIndex };
}

export function collectPaths(value: unknown): string[] {
	if (typeof value === "string" && value.trim().length > 0) {
		return [value];
	}
	if (Array.isArray(value)) {
		return value.flatMap((item) => collectPaths(item));
	}
	if (value && typeof value === "object") {
		const record = value as Record<string, unknown>;
		const paths: string[] = [];
		for (const key of [
			"path",
			"file_path",
			"target_file",
			"new_file_path",
			"old_file_path",
		]) {
			paths.push(...collectPaths(record[key]));
		}
		if (Array.isArray(record.files)) {
			for (const item of record.files) {
				if (item && typeof item === "object") {
					paths.push(...collectPaths((item as Record<string, unknown>).path));
				}
			}
		}
		if (Array.isArray(record.file_paths)) {
			paths.push(...collectPaths(record.file_paths));
		}
		return paths;
	}
	return [];
}

export function mergeUnique(base: string[], next: Iterable<string>): string[] {
	const seen = new Set(base);
	for (const value of next) {
		const trimmed = value.trim();
		if (!trimmed) {
			continue;
		}
		seen.add(trimmed);
	}
	return [...seen].sort((a, b) => a.localeCompare(b));
}

export function extractFileOps(
	messages: MessageWithMetadata[],
): FileOperationSummary {
	let readFiles: string[] = [];
	let modifiedFiles: string[] = [];
	for (const message of messages) {
		const summaryMetadata = getCompactionSummaryMetadata(message);
		if (summaryMetadata) {
			readFiles = mergeUnique(readFiles, summaryMetadata.details.readFiles);
			modifiedFiles = mergeUnique(
				modifiedFiles,
				summaryMetadata.details.modifiedFiles,
			);
			continue;
		}
		if (!Array.isArray(message.content)) {
			continue;
		}
		for (const block of message.content) {
			if (block.type === "file") {
				readFiles = mergeUnique(readFiles, [block.path]);
				continue;
			}
			if (block.type !== "tool_use") {
				continue;
			}
			const paths = collectPaths(block.input);
			if (block.name === "read_files") {
				readFiles = mergeUnique(readFiles, paths);
				continue;
			}
			if (block.name === "editor" || block.name === "apply_patch") {
				modifiedFiles = mergeUnique(modifiedFiles, paths);
			}
		}
	}
	return { readFiles, modifiedFiles };
}

/** Commands longer than this are truncated in dropped-work summaries. */
export const COMMAND_SUMMARY_CHAR_LIMIT = 100;

/**
 * Compact record of the tool work performed inside a span of dropped
 * messages: which files were read and edited (with line ranges when
 * known) and which commands ran.
 */
export interface ToolActivitySummary {
	readFiles: string[];
	editedFiles: string[];
	commands: string[];
}

export function hasToolActivity(summary: ToolActivitySummary): boolean {
	return (
		summary.readFiles.length > 0 ||
		summary.editedFiles.length > 0 ||
		summary.commands.length > 0
	);
}

function pushUniqueEntry(list: string[], value: string): void {
	const trimmed = value.trim();
	if (trimmed && !list.includes(trimmed)) {
		list.push(trimmed);
	}
}

function truncateCommandForSummary(command: string): string {
	if (command.length <= COMMAND_SUMMARY_CHAR_LIMIT) {
		return command;
	}
	return `${command.slice(0, COMMAND_SUMMARY_CHAR_LIMIT)}...`;
}

function formatReadFileEntry(
	record: Record<string, unknown>,
): string | undefined {
	const path = typeof record.path === "string" ? record.path.trim() : "";
	if (!path) {
		return undefined;
	}
	const start = record.start_line;
	const end = record.end_line;
	if (typeof start === "number" && typeof end === "number") {
		return `${path}:${start}-${end}`;
	}
	return path;
}

/**
 * Pull the edited line range out of an editor tool result. Editor results
 * embed a numbered diff (`-467: ...` / `+467: ...`), usually inside a
 * JSON-encoded payload's `result` field; the range is the min/max line
 * number seen. Returns undefined when no diff line numbers are found.
 */
function extractDiffLineRange(
	content: ToolResultContent["content"],
): { start: number; end: number } | undefined {
	let text =
		typeof content === "string"
			? content
			: content
					.map((block) =>
						block.type === "text"
							? block.text
							: block.type === "file"
								? block.content
								: "",
					)
					.join("\n");
	try {
		const parsed = JSON.parse(text) as { result?: unknown };
		if (parsed && typeof parsed.result === "string") {
			text = parsed.result;
		}
	} catch {
		// Not JSON-encoded; scan the raw text.
	}
	let start = Number.POSITIVE_INFINITY;
	let end = Number.NEGATIVE_INFINITY;
	for (const match of text.matchAll(/(?:^|\n|\\n)[-+](\d+): /g)) {
		const line = Number(match[1]);
		if (!Number.isFinite(line)) {
			continue;
		}
		start = Math.min(start, line);
		end = Math.max(end, line);
	}
	return start <= end ? { start, end } : undefined;
}

/**
 * Summarize the tool work inside a span of messages that compaction is
 * dropping. Read ranges come from read_files inputs; edited ranges come
 * from the numbered diff in the matching editor result when present.
 */
export function summarizeToolActivity(
	messages: MessageWithMetadata[],
): ToolActivitySummary {
	const readFiles: string[] = [];
	const editedFiles: string[] = [];
	const commands: string[] = [];
	const editorPathsByToolUseId = new Map<string, string>();
	for (const message of messages) {
		if (!Array.isArray(message.content)) {
			continue;
		}
		for (const block of message.content) {
			if (block.type === "tool_use") {
				const input = (block.input ?? {}) as Record<string, unknown>;
				if (block.name === "read_files") {
					if (Array.isArray(input.files)) {
						for (const file of input.files) {
							if (file && typeof file === "object") {
								const entry = formatReadFileEntry(
									file as Record<string, unknown>,
								);
								if (entry) {
									pushUniqueEntry(readFiles, entry);
								}
							}
						}
					} else {
						for (const path of collectPaths(input)) {
							pushUniqueEntry(readFiles, path);
						}
					}
					continue;
				}
				if (block.name === "editor" || block.name === "apply_patch") {
					const path = collectPaths(input)[0];
					if (path) {
						editorPathsByToolUseId.set(block.id, path);
					}
					continue;
				}
				if (block.name === "run_commands") {
					const commandList = Array.isArray(input.commands)
						? input.commands
						: [];
					for (const command of commandList) {
						if (typeof command === "string" && command.trim()) {
							pushUniqueEntry(
								commands,
								truncateCommandForSummary(command.trim()),
							);
						}
					}
				}
				continue;
			}
			if (block.type === "tool_result") {
				const path = editorPathsByToolUseId.get(block.tool_use_id);
				if (!path) {
					continue;
				}
				const range = extractDiffLineRange(block.content);
				pushUniqueEntry(
					editedFiles,
					range ? `${path}:${range.start}-${range.end}` : path,
				);
				editorPathsByToolUseId.delete(block.tool_use_id);
			}
		}
	}
	// Editor calls whose results fell outside the span still count as edits.
	for (const path of editorPathsByToolUseId.values()) {
		pushUniqueEntry(editedFiles, path);
	}
	return { readFiles, editedFiles, commands };
}

export function formatToolActivitySummary(
	summary: ToolActivitySummary,
): string {
	return [
		`Files read:\n${summary.readFiles.join("\n")}`,
		`Files edited:\n${summary.editedFiles.join("\n")}`,
		`Commands ran:\n${summary.commands.join("\n")}`,
	].join("\n\n");
}

export function renderFilesSection(fileOps: FileOperationSummary): string {
	const readLines =
		fileOps.readFiles.length > 0
			? fileOps.readFiles.map((path) => `- ${path}`).join("\n")
			: "- none";
	const modifiedLines =
		fileOps.modifiedFiles.length > 0
			? fileOps.modifiedFiles.map((path) => `- ${path}`).join("\n")
			: "- none";
	return `## Files\nRead:\n${readLines}\nModified:\n${modifiedLines}`;
}

export function ensureFilesSection(
	summary: string,
	fileOps: FileOperationSummary,
): string {
	if (/^## Files$/im.test(summary)) {
		return summary.trim();
	}
	return `${summary.trim()}\n\n${renderFilesSection(fileOps)}`.trim();
}

/**
 * What the summarizer is asked for when nothing else is configured.
 *
 * The summary replaces the turns it stands for, permanently: every later turn
 * reads this and never the conversation again. So the instruction that matters
 * is not "be concise" -- brevity is what loses the work -- but which specific
 * things must survive the compression. The old default asked for a concise,
 * factual note under five headings and said nothing about identifiers, paths,
 * decisions already taken or approaches already ruled out, which is exactly
 * what a model needs in order not to redo them.
 *
 * `{{files_read}}` and `{{files_edited}}` are substituted before sending. A
 * template that omits them still gets a Files section appended, because losing
 * track of which files are in play is the one failure that makes a summary
 * actively misleading rather than merely thin.
 */
export const DEFAULT_COMPACTION_PROMPT = `You are writing the hand-over note for a session that is about to lose its transcript. Everything below will be discarded; only your note survives, and whoever continues this work will have nothing else to go on.

Write for that reader. Prefer specifics over summary: exact names, identifiers and paths, quoted wording, error text, commands, and numbers. Do not compress away detail that would have to be rediscovered — an over-long note costs a little context, a vague one costs the whole investigation.

## Goal
What is being built or fixed, in one or two sentences, including any constraint the user stated.

## Done
What is finished and verified, with the evidence — which files changed, what the test or command said. Be specific enough that none of it gets redone.

## In progress
What is underway right now, and exactly where it stopped.

## Ruled out
Approaches already tried that did not work, and why. Omit if none — but never drop one that was tried, or it will be tried again.

## Key facts
Decisions taken, values discovered, identifiers, signatures, and anything learned about the material at hand that would not be obvious to someone looking at it fresh. Omit if none.

## Next
The immediate next steps, in order.

Write them for a reader holding no file contents. Where a step touches a file it
must begin by reading the part it touches, and no step may say to write, rewrite
or restore content that this note does not itself contain — that reader would
have to reconstruct it from memory, and what it produces will be a worse version
of something that is still on disk. Prefer the smallest change that achieves the
result over redoing the whole of anything.

## Files
Read: {{files_read}}
Edited: {{files_edited}}`;

function renderCompactionPrompt(
	template: string,
	fileOps: FileOperationSummary,
): string {
	const read = fileOps.readFiles.join(", ") || "none";
	const edited = fileOps.modifiedFiles.join(", ") || "none";
	const rendered = template
		.replaceAll("{{files_read}}", read)
		.replaceAll("{{files_edited}}", edited);
	if (rendered.includes(read) && rendered.includes(edited)) {
		return rendered;
	}
	// A custom template that names neither placeholder still gets the file list:
	// a summary that has lost track of which files are in play is worse than a
	// thin one, because it reads as authoritative.
	return `${rendered.trim()}\n\n## Files\nRead: ${read}\nEdited: ${edited}`;
}

export function buildSummaryRequest(options: {
	previousSummary?: string;
	conversationText: string;
	fileOps: FileOperationSummary;
	/** Overrides {@link DEFAULT_COMPACTION_PROMPT}; blank falls back to it. */
	promptTemplate?: string;
	/**
	 * What the user typed, quoted by the harness.
	 *
	 * The prompt asks the summary to open with what was asked, verbatim, and
	 * the transcript below does not always contain it: a prompt the cut pinned
	 * survives outside the span being summarized, so on the one-prompt-then-a-
	 * long-loop shape the summarizer was asked to quote an instruction it had
	 * never been shown. It did the honest thing and wrote that the
	 * instructions were missing from its view, into the summary, where the
	 * next turn reads it first.
	 */
	userRequests?: readonly string[];
	/**
	 * What the quoted block may spend of the summarizer's own input.
	 *
	 * Sized by the caller against the summarizer's limit rather than left at
	 * the default: on a small model the unbounded block is a large share of
	 * the whole request, and it pushed the summary over its output budget and
	 * into a retry -- paying a second model call to quote an instruction more
	 * fully than the model had room to read.
	 */
	userRequestBudgetChars?: number;
	/**
	 * The numbered record of the calls, for the replay to cite.
	 *
	 * Supplied so citing a number is a lookup rather than a memory feat: the
	 * writer is asked to put `[#7]` where a call belongs, and it can only do
	 * that if it can see which call is 7.
	 */
	toolLedger?: string;
	/**
	 * The writer already holds the transcript: it is writing as the next turn
	 * of the conversation (compaction as a continuation). This says which part
	 * of that context the replay covers, and takes the place of the
	 * `Conversation:` section -- repeating the transcript as text is exactly
	 * the prefill a continuation exists to avoid.
	 */
	conversationInContext?: string;
}): string {
	const template = options.promptTemplate?.trim() || DEFAULT_COMPACTION_PROMPT;
	const rendered = renderCompactionPrompt(template, options.fileOps);
	const parts: string[] = [
		// The default note is written for a transcript pasted after it. A
		// continuation's transcript is the conversation above the request.
		options.conversationInContext?.trim()
			? rendered.replace(
					"Everything below will be discarded;",
					"The conversation above will be discarded;",
				)
			: rendered,
	];

	if (options.previousSummary?.trim()) {
		parts.push(`Previous summary:\n${options.previousSummary.trim()}`);
	}

	const quoted = renderUserRequests(
		options.userRequests ?? [],
		options.userRequestBudgetChars,
	);
	if (quoted.length > 0) {
		parts.push(
			[
				"What the user asked, in their own words. The harness quoted these; they are not always present in the transcript, and they are what you must reproduce verbatim rather than describe:",
				"",
				...quoted.map(
					(request) => `<user_request>\n${request}\n</user_request>`,
				),
			].join("\n"),
		);
	}

	if (options.toolLedger?.trim()) {
		parts.push(
			`The calls you made, numbered. Cite these as \`[#N]\` in your replay rather than writing them out:\n${options.toolLedger.trim()}`,
		);
	}

	parts.push(
		options.conversationInContext?.trim()
			? options.conversationInContext.trim()
			: `Conversation:\n${options.conversationText || "(empty)"}`,
	);

	return parts.join("\n\n");
}

/**
 * The second phase's prompt: a retrospective, not a second summary.
 *
 * The summary describes what happened. This describes how the work went, which
 * is the part that dies with the thinking blocks compaction discards -- every
 * wrong turn, every retry, every stretch spent on an approach that was never
 * going to work. A model that starts from a summary alone starts with no memory
 * of having been wrong, and makes the same mistakes in the same order.
 *
 * Written hard against verbosity, because the models this matters most for are
 * the ones that ruminate: on a coder model that hits its thinking cap most
 * turns, an unbounded "reflect on your reasoning" produces more of exactly the
 * behaviour it is meant to flag. Hence the ban on specifics -- those are in the
 * summary, and repeating them here spends the budget twice for one fact.
 */
export const DEFAULT_THINKING_COMPACTION_PROMPT = `You are writing down what you now think about how this work has been going. It goes back into your own context after compaction, beside the replay of what happened, and you will read it as your own thought — so write it as the thought you are having right now, not as a report on a session.

You are reading your own reasoning from the work about to be discarded, together with what each stretch of it produced: which tool calls landed, which were refused, which were retried unchanged, and which turns ran long.

Write in the **first person, present tense**, in plain prose, in the same voice as the replay. You are not assessing something finished: you are in the middle of the work and saying how it is going. No headings, no bullet lists, no preamble, no sign-off.

Say, in whatever order the thought runs:

- what is working — the approaches that are producing progress, as approaches rather than as events;
- what is not — the approaches that cost time and produce nothing, with the failure named: repeating an unchanged call, editing from a stale read, rewriting where narrowing would do, chasing a symptom;
- where the time is going — the stretches that are expensive against what they achieve, including any turn where the reasoning runs long without converging;
- what you do differently from here — concrete enough to act on, short enough to remember.

Sentences that open the way these do are the right shape: "What is working is …", "What keeps costing me is …", "Most of my time is going into …", "From here I …".

Rules:
- No file names, line numbers, code, identifiers or values. Those are in the replay. This is about method.
- No narration of the sequence of events. What you think of it, not what happened.
- Leave out anything with nothing worth saying.
- Short. A dozen sentences is a good one; a page is a failed one.`;

export function buildThinkingSummaryRequest(options: {
	previousThinkingSummary?: string;
	reasoningText: string;
	/** Overrides {@link DEFAULT_THINKING_COMPACTION_PROMPT}; blank falls back. */
	promptTemplate?: string;
}): string {
	const parts: string[] = [
		options.promptTemplate?.trim() || DEFAULT_THINKING_COMPACTION_PROMPT,
	];
	if (options.previousThinkingSummary?.trim()) {
		parts.push(
			`Your retrospective from the previous compaction. Carry forward what still holds, revise what does not, and do not simply restate it:\n${options.previousThinkingSummary.trim()}`,
		);
	}
	parts.push(
		`Your reasoning and what it produced:\n${options.reasoningText || "(none)"}`,
	);
	return parts.join("\n\n");
}

export function resolveSummarizerConfig(options: {
	activeProviderConfig: ProviderConfig;
	summarizer?: CoreCompactionSummarizerConfig;
	/**
	 * The summarizer's usable input budget, once it is known. Left out on the
	 * first pass, which exists to resolve that budget from the merged model.
	 */
	maxInputTokens?: number;
	/**
	 * The output cap for this call, when the caller has one.
	 *
	 * The window-derived default is flat for the life of a session; the
	 * generation ladder is not, and the retrospective's cap is not even known
	 * until the summary has been written. Both are decided by the caller.
	 */
	outputTokenCap?: number;
}): ProviderConfig {
	const summarizer = options.summarizer;
	const summaryMaxOutputTokens = isPositiveFiniteNumber(options.outputTokenCap)
		? options.outputTokenCap
		: resolveSummaryMaxOutputTokens(options.maxInputTokens);
	const withSummarizerDefaults = (
		config: ProviderConfig,
		maxOutputTokens: number,
	): ProviderConfig => {
		if (config.providerId === "openai-codex") {
			const { maxOutputTokens: _maxOutputTokens, ...rest } = config;
			return {
				...rest,
				thinking: false,
				auxiliary: true,
			};
		}
		// `auxiliary` travels with every summariser config there is, so the call
		// it produces cannot be mistaken for the conversation's when the request
		// path records what it just sent.
		return { ...config, maxOutputTokens, thinking: false, auxiliary: true };
	};
	if (!summarizer) {
		// The caller's cap outranks the config's own. This branch runs on the
		// *active* provider config, whose `maxOutputTokens` is the user's
		// per-turn cap for doing the work -- 32,000 on the model this was
		// measured against -- and was never a statement about how long a summary
		// should be. Letting it stand would leave the ladder describing a budget
		// that nothing enforced.
		return withSummarizerDefaults(
			options.activeProviderConfig,
			isPositiveFiniteNumber(options.outputTokenCap)
				? options.outputTokenCap
				: (options.activeProviderConfig.maxOutputTokens ??
						clampToModelOutputCapability(
							options.activeProviderConfig,
							summaryMaxOutputTokens,
						)),
		);
	}
	const baseProviderConfig =
		summarizer.providerConfig?.providerId === summarizer.providerId
			? summarizer.providerConfig
			: undefined;
	// A summarizer configured with its own cap keeps it: unlike the active
	// provider's, that number was chosen to size a summary, so it is a decision
	// the ladder has no business overruling.
	const summarizerConfig: ProviderConfig = {
		...(baseProviderConfig ?? {}),
		providerId: summarizer.providerId,
		modelId: summarizer.modelId,
		apiKey: summarizer.apiKey ?? baseProviderConfig?.apiKey,
		baseUrl: summarizer.baseUrl ?? baseProviderConfig?.baseUrl,
		headers: summarizer.headers ?? baseProviderConfig?.headers,
		modelInfo: summarizer.modelInfo ?? baseProviderConfig?.modelInfo,
		knownModels: summarizer.knownModels ?? baseProviderConfig?.knownModels,
	};
	return withSummarizerDefaults(
		summarizerConfig,
		summarizer.maxOutputTokens ??
			(isPositiveFiniteNumber(options.outputTokenCap)
				? options.outputTokenCap
				: clampToModelOutputCapability(
						summarizerConfig,
						summaryMaxOutputTokens,
					)),
	);
}

/** The retrospective and what the harness adds to it, as one text. */
export function composeRetrospective(
	thinkingSummary: string | undefined,
	harnessThoughts: string | undefined,
): string {
	return [thinkingSummary?.trim(), harnessThoughts?.trim()]
		.filter((part): part is string => !!part)
		.join("\n\n");
}

/** Marks the synthetic turn below, for the code that has to recognise it. */
export const COMPACTION_RETROSPECTIVE_KIND = "compaction_retrospective";

export function isRetrospectiveTurn(message: MessageWithMetadata): boolean {
	return (
		(message.metadata as { kind?: string } | undefined)?.kind ===
		COMPACTION_RETROSPECTIVE_KIND
	);
}

/**
 * The retrospective as a turn of the model's own, carried as its reasoning.
 *
 * As a text block in the summary it is something the model is told. The point
 * of it is the opposite: that the model comes back from a compaction having
 * already thought about how the work has been going -- including what the
 * harness saw and it could not -- and acts on that as it acts on any thought
 * of its own. That needs an assistant turn, because reasoning is only valid
 * on one; a reasoning part on the summary itself, which has the user role,
 * failed at the wire the first time it was tried.
 *
 * `pinnedReasoning` is what keeps it there. The replay policy sends back only
 * the newest reasoning, and this turn stops being the newest on the very next
 * request; the provider layer honours the pin where the server renders the
 * field, and sends the same words as the turn's text where it does not, so
 * the retrospective is never dropped and never sent as unsigned reasoning to
 * an API that would refuse it.
 *
 * Only with a kept tail. A request cannot end on an assistant message, and a
 * harness note appended after it would put a user turn between it and the
 * model's next thought -- which, on the servers this is for, is exactly what
 * removes earlier reasoning from the prompt.
 */
export function buildRetrospectiveTurn(text: string): MessageWithMetadata {
	return {
		role: "assistant",
		content: [
			{ type: "thinking", thinking: text },
			{ type: "text", text: "I am picking the work back up from here." },
		],
		metadata: {
			kind: COMPACTION_RETROSPECTIVE_KIND,
			pinnedReasoning: true,
			userRunSpan: 0,
		},
	};
}

export function buildSummaryMessage(options: {
	summary: string;
	fileOps: FileOperationSummary;
	tokensBefore: number;
	userRunSpan: number;
	generation?: number;
	/** The retrospective, prepended as this message's own reasoning. */
	thinkingSummary?: string;
	/**
	 * What the harness adds to the retrospective in the model's own voice --
	 * see `synthesizeCapThoughts`.
	 *
	 * Shown with the retrospective and not stored as part of it: the next
	 * compaction hands `metadata.thinkingSummary` back as the previous
	 * retrospective, and a count of this generation's events fed into that
	 * would be restated as if it still described the work.
	 */
	harnessThoughts?: string;
	/**
	 * The retrospective travels in a turn of its own, as that turn's reasoning
	 * (see {@link buildRetrospectiveTurn}), so it is left out of this message.
	 */
	retrospectiveAsTurn?: boolean;
	/**
	 * The measured record of the tool calls being folded, appended after the
	 * summary — see {@link renderToolLedger}.
	 *
	 * Deliberately not part of `metadata.summary`, which is what the next
	 * compaction hands the model as `previousSummary`. A ledger that fed back
	 * would be re-emitted into the summary that replaces it, and each
	 * generation would carry every earlier generation's calls: the transcript
	 * would shrink while the summary grew, which is the one outcome compaction
	 * cannot have. So a ledger lives for exactly one generation, and by the
	 * next one its calls are in the prose.
	 */
	toolLedger?: string;
	/** The same ledger, structured, for the generation after this one. */
	toolLedgerEntries?: ToolLedgerEntry[];
	/** Everything the user typed, verbatim, oldest first. */
	userRequests?: string[];
	/** How much room the quoted requests may take, all together. */
	userRequestBudgetChars?: number;
	/** The files calls have opened, for the next generation. */
	seenFiles?: string[];
}): MessageWithMetadata {
	const thinkingSummary = options.thinkingSummary?.trim();
	const shownRetrospective = options.retrospectiveAsTurn
		? ""
		: composeRetrospective(thinkingSummary, options.harnessThoughts);
	const toolLedger = options.toolLedger?.trim();
	// What is shown is also what is stored, and stored is what the next
	// generation carries. Keeping the untouched originals in metadata was the
	// first attempt and it costs more than it buys: `estimateMessageTokens`
	// serializes the whole message, metadata included, so a summary carrying
	// twenty full requests measured 86,564 tokens against a 28,780 trigger
	// while its content was 3,083 characters. The elision is bounded below --
	// no request is ever shown at less than `MIN_USER_REQUEST_CHARS` -- so a
	// long instruction degrades once and then holds, and a short one, which is
	// what almost every instruction is, is never touched at all.
	const shownRequests = renderUserRequests(
		options.userRequests ?? [],
		options.userRequestBudgetChars,
	);
	return {
		role: "user",
		content: [
			// First, because it is the task. Everything else in this message is
			// an account of work done towards it, and an account read before the
			// instruction it serves is read without a test to apply to it.
			//
			// Harness text, quoted rather than described: the model has already
			// been asked for these word for word and has already paraphrased
			// them, and by the second generation a paraphrase is all there is to
			// paraphrase from.
			...(shownRequests.length > 0
				? [
						{
							type: "text" as const,
							text: `What the user asked, in their own words — every instruction given so far, quoted by the harness:\n\n${shownRequests
								.map((request) => `<user_request>\n${request}\n</user_request>`)
								.join("\n\n")}\n\n`,
						},
					]
				: []),
			// Ahead of the summary, because it is what the model should read
			// first: how the work went, before what the work was.
			//
			// As text, not as a reasoning block. That was the first attempt and
			// it fails at the wire: reasoning parts are only valid on an
			// assistant message, and this message is the user turn that replaces
			// the transcript. A live run died on
			// `AI_TypeValidationError: The messages do not match the
			// ModelMessage[] schema` with a perfectly good retrospective inside
			// it. The heading carries the framing that the block type cannot.
			...(shownRetrospective
				? [
						{
							type: "text" as const,
							// The trailing break is load-bearing. A converter is free
							// to join a message's text parts with nothing between
							// them, and Ollama's does: the retrospective ran
							// straight into the next block on the wire, as
							// `…before attempting further modifications.Context
							// summary:`. Ending the part rather than trusting the
							// join keeps the two readable however they are
							// concatenated.
							text: `Retrospective on the work this summary replaces — your own assessment, carried forward:\n\n${shownRetrospective}\n\n`,
						},
					]
				: []),
			{
				type: "text",
				text: `Context summary:\n\n${options.summary}`,
			},
			// After the summary, because it is evidence for it rather than a
			// second account of it: the model's prose says what happened, this
			// says what was actually called and what came back. Where the two
			// disagree the disagreement is visible instead of silent.
			...(toolLedger
				? [
						{
							type: "text" as const,
							text: `\n\nThe tool calls this summary stands for, recorded by the harness rather than written by the model:\n\n${toolLedger}\n\n`,
						},
					]
				: []),
		],
		metadata: {
			kind: "compaction_summary",
			displayRole: "system",
			userRunSpan: options.userRunSpan,
			summary: options.summary,
			details: options.fileOps,
			tokensBefore: options.tokensBefore,
			generatedAt: Date.now(),
			generation: Math.max(1, Math.floor(options.generation ?? 1)),
			...(thinkingSummary ? { thinkingSummary } : {}),
			// Carried here as well as in the content, so a reader can see it.
			// It was on the wire from the first version and rendered nowhere,
			// which is indistinguishable from not being written: "I can only
			// guess they are there cause they are not in the summary displayed
			// in the chat panel". Separate from `summary` for the reason the
			// ledger is kept out of that field -- a ledger inside `summary`
			// becomes the next generation's `previousSummary` and accumulates.
			...(toolLedger ? { toolLedger } : {}),
			...(options.toolLedgerEntries && options.toolLedgerEntries.length > 0
				? { toolLedgerEntries: options.toolLedgerEntries }
				: {}),
			...(shownRequests.length > 0 ? { userRequests: shownRequests } : {}),
			...(options.seenFiles && options.seenFiles.length > 0
				? { seenFiles: options.seenFiles }
				: {}),
		} satisfies CompactionSummaryMetadata,
	};
}

/**
 * Recover the token calibration from a transcript that was written by an
 * earlier process.
 *
 * Every assistant turn records what the provider counted for the request that
 * produced it, so a resumed session is not actually uncalibrated — it just
 * starts as if it were, because the calibration lives in process memory. That
 * gap is what makes a resume compact immediately: the character estimate reads
 * roughly twice the real size of a transcript (three assumed characters per
 * token against a measured 5.9), and twice a normal working context is over any
 * threshold.
 *
 * The newest turn with a recorded count is used, paired with the request that
 * produced it — the messages before it, plus the system prompt and tools, which
 * is the same payload {@link measureRequestInputChars} measures live. Both the
 * ratio and the count are adopted, so the first decision after a resume is made
 * on the same evidence the last decision before it was.
 *
 * Nothing happens once a live response has been observed, and nothing happens
 * for a transcript that carries no counts (a fresh session, or a provider that
 * reports no usage) — those keep the estimate they always had.
 */
export function seedCalibrationFromTranscript(request: {
	systemPrompt?: string;
	messages: MessageWithMetadata[];
	tools?: unknown[];
	reasoningHistory?: ReasoningHistoryMode;
	/** As the request path renders tool results; see `ToolResultFormat`. */
	toolResultFormat?: ToolResultFormat;
	/** Whose transcript this is, so the seeded count answers only to it. */
	sessionId?: string;
}): void {
	for (let index = request.messages.length - 1; index >= 0; index -= 1) {
		const message = request.messages[index];
		if (message?.role !== "assistant") {
			continue;
		}
		const tokens = message.metrics?.inputTokens;
		if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens <= 0) {
			continue;
		}
		seedRequestTokenCalibration(
			measureRequestInputChars(
				{
					systemPrompt: request.systemPrompt,
					messages: request.messages.slice(0, index),
					tools: request.tools,
				},
				{
					reasoningHistory: request.reasoningHistory,
					toolResultFormat: request.toolResultFormat,
				},
			),
			tokens,
			request.sessionId,
		);
		return;
	}
}
