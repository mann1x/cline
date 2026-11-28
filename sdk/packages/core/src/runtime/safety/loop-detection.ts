/**
 * Repeated tool-call loop detection.
 *
 * @see PLAN.md §3.1 — helpers moved from `packages/agents/src/context/loop-detection.ts`.
 * @see PLAN.md §3.2.3 — public surface of `LoopDetectionTracker`.
 *
 * The pure helpers (`createLoopDetectionState`, `resetLoopDetectionState`,
 * `toolCallSignature`, `checkRepeatedToolCall`) are ported verbatim. The
 * `LoopDetectionTracker` class is a thin wrapper that owns a
 * `LoopDetectionState` and exposes the `inspect()` / `reset()` surface that
 * `SessionRuntime` installs as a `beforeTool` hook per §3.2.3.
 */

import { statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { editorNewText, type LoopDetectionConfig } from "@cline/shared";

// =============================================================================
// Pure helpers (verbatim port)
// =============================================================================

/**
 * How many times one call may fail, be told so, and be sent again unchanged
 * before the run is stopped.
 *
 * Counted per signature, not per adjacency: the consecutive counter is defeated
 * by any call in between. Measured on a live session, the same `editor` call —
 * same path, same range, the same 684 characters — was sent twelve times and
 * reported "No change" every time, because two calls to a different line in the
 * middle reset the consecutive count twice.
 *
 * Only failures count, which is what makes this safe. Re-checking the same file
 * after each edit is how work gets done (commands are not counted at all);
 * those calls succeed, and a success clears the tally for that signature. What
 * accrues here is strictly a call that has been tried and got nowhere.
 *
 * The value matches `maxConsecutiveMistakes` deliberately: those two are the
 * only things that stop a run for repetition, and a model told it has "strikes
 * left" should not discover that a second, shorter budget was also counting.
 * The first failure is free of any countdown — one failure is ordinary, and a
 * warning there would cry wolf. Every attempt after it is warned by name, so by
 * the time the run stops the model has been told five times, ending with the
 * last-strike notice.
 */
const STRIKE_LIMIT = 6;

/**
 * The same countdown, for a call the tool has already answered in advance.
 *
 * Six strikes is a budget for failures that might come out differently -- a
 * locked file, a range that has since moved. A refusal the tool reached by
 * comparing the payload against the file is not one of those: identical
 * arguments give an identical answer, provably, and every strike after the
 * advice runs out buys another turn of the same thing. Measured live, at six:
 * one 4,991-character replacement sent seven times, ~5,000 output tokens each,
 * and the run stopped anyway.
 *
 * Four, so the ladder finishes rather than repeats. The three warnings are
 * distinct moves -- look at what is there, address it differently, leave it and
 * work on something else -- and the fourth attempt is the one taken after all
 * three were read. Stopping there is stopping when the advice is spent, which
 * is the last moment the stop can still be about the model's behaviour rather
 * than about the budget.
 */
const FUTILE_STRIKE_LIMIT = 4;

/**
 * The countdown itself, in the model's own second person.
 *
 * Escalating rather than uniform because a repeated identical warning reads as
 * boilerplate — the point is that the last one cannot be mistaken for the first.
 */
function strikeWarning(remaining: number): string {
	if (remaining <= 1) {
		return "WARNING: this is the LAST strike! Another failure and the system will STOP the session! Do not send this call again — change the arguments, use a different tool, or say what you are stuck on.";
	}
	return `Warning: you have only ${remaining} strikes left before the system will stop the session. Sending the same call again spends one for nothing.`;
}

/**
 * Somewhere to go, which the countdown alone does not give.
 *
 * Measured: one transaction took nine `strikes left` warnings and the
 * last-strike notice — ten in all — and was still stopped for repeating the
 * same call. Every one of those told it the run was ending and none told it
 * what to do instead, so it kept doing the only thing it had. The transcripts
 * show the model reaching for this by itself: "let me take a fundamentally
 * different approach" appears fourteen times in one transaction, arrived at
 * unaided and too late.
 *
 * So the warning now carries a different concrete move each time, and they
 * escalate in scope rather than in volume: check the state, then change how
 * the call is addressed, then change what is being worked on at all. A model
 * that has read the same instruction three times has learned nothing from the
 * third; one that is handed a new thing to try has somewhere to put the turn.
 *
 * Kept to one short paragraph each. This rides on a tool result the model is
 * already reading, and a wall of advice under a failed call is skimmed.
 */
function steeringFor(
	attempt: number,
	toolName: string,
	copied = false,
): string {
	// `new_text` a copy of `old_text` lands exactly where the model meant and
	// changes nothing, so "look at the target" and "address it by position"
	// both send it after the wrong thing. Measured on pandorum session
	// 1792835223239_4odkd (jackodf-9b): three calls retyping the whole of a
	// 387-character line 90, each with the intent "Remove extra }; from dDec
	// closing" and none with the `};` removed; the guard's second answer told
	// it the call was not landing where it thought.
	if (copied && attempt <= 2 && EDITING_TOOL_NAMES.has(toolName)) {
		return "Your `text` is the same text as your `old_text`, so this call finds what you meant and changes none of it: the change you described was never written into `text`. On a long line, do not send the whole line again — name the line with `start_line` and send as `old_text` only the few characters that change, with `text` as they should read.";
	}
	if (attempt <= 1) {
		return `Before sending anything else: look at what this call targets as it is right now, with a tool that reads rather than writes, and compare that against what you meant it to be. If it already says what you wanted, this piece is done — record that and move to the next one.`;
	}
	if (attempt === 2) {
		// The addressing advice is only true for a tool that edits by matching
		// text, and naming the wrong remedy is worse than naming none: a model
		// told to "use coordinates" on a shell command will invent something.
		return EDITING_TOOL_NAMES.has(toolName)
			? `If it does not say what you wanted, this call is not landing where you think it is. Change how it addresses the file rather than what it writes: give \`start_line\` and \`start_column\` in place of \`old_text\`, keeping \`text\` — the replacement body is still required and is still called \`text\`. Matching text is exactly what fails on a long or minified line, and a position cannot be mistyped into matching nothing.`
			: `If the answer matters, change what produces it rather than asking again. Nothing about this call has changed, so nothing about its answer can — something has to happen first: make the edit, or use a different tool that answers the same question from the file itself.`;
	}
	return `Leave this alone now. Take the next thing that is still wrong and work on that; come back here only with something you have not already tried. If there is nothing else wrong, say in one sentence what is blocking you and stop — that is more use than another attempt.`;
}

/** An edit whose `text` repeats its `old_text`: one that can only ever be a no-op. */
function copiesItsAnchor(input: unknown): boolean {
	if (!input || typeof input !== "object") return false;
	const { old_text: oldText } = input as Record<string, unknown>;
	return (
		typeof oldText === "string" &&
		oldText !== "" &&
		oldText === editorNewText(input)
	);
}

/**
 * Tools whose calls address a file by matching its text, and can therefore be
 * redirected to address it by position instead.
 *
 * Named rather than inferred: the steering above hands out a specific remedy,
 * and it has to be one the tool actually takes.
 */
const EDITING_TOOL_NAMES = new Set(["editor", "apply_patch"]);

export interface LoopDetectionState {
	lastToolName: string;
	lastToolSignature: string;
	consecutiveIdenticalCount: number;
	/** Per `name:signature`, how many times it has been tried and failed. */
	barrenCounts: Map<string, number>;
	/**
	 * Signatures the tool has declared no-ops. Separate from `barrenCounts`
	 * because this is not a tally: one such outcome is already conclusive.
	 */
	futileKeys: Set<string>;
	/**
	 * Signatures that have succeeded at least once this session.
	 *
	 * A repeat of one of these is a different situation from a repeat that has
	 * only ever failed: the work is done and the model has not registered it.
	 */
	appliedKeys: Set<string>;
	/** Signatures already told once that their work had landed. */
	settledKeys: Set<string>;
	/**
	 * Per futile signature, how many strikes it has spent.
	 *
	 * Kept apart from `barrenCounts` because a futile call is refused before it
	 * runs, so it never reaches `noteOutcome` to be tallied there.
	 */
	futileStrikes: Map<string, number>;
	/** The call awaiting its outcome, so the result can be attributed. */
	pendingKey: string;
	/** The tool of the call awaiting its outcome. */
	pendingName: string;
	/**
	 * Per signature, the files its call names. A write that lands on one of
	 * them makes every verdict on those calls stale.
	 */
	keyPaths: Map<string, string[]>;
	/**
	 * Per signature, the last answer it got and how many times in a row that
	 * same answer came back. The no-progress half of the detector: a call whose
	 * result never changes is not advancing the task, however far apart its
	 * repeats are.
	 */
	resultCycles: Map<string, { signature: string; repeats: number }>;
}

export function createLoopDetectionState(): LoopDetectionState {
	return {
		lastToolName: "",
		lastToolSignature: "",
		consecutiveIdenticalCount: 0,
		pendingName: "",
		keyPaths: new Map(),
		barrenCounts: new Map(),
		futileKeys: new Set(),
		appliedKeys: new Set(),
		settledKeys: new Set(),
		futileStrikes: new Map(),
		pendingKey: "",
		resultCycles: new Map(),
	};
}

export function resetLoopDetectionState(state: LoopDetectionState): void {
	state.lastToolName = "";
	state.lastToolSignature = "";
	state.consecutiveIdenticalCount = 0;
	state.barrenCounts.clear();
	state.futileKeys.clear();
	state.appliedKeys.clear();
	state.settledKeys.clear();
	state.futileStrikes.clear();
	state.pendingKey = "";
	state.pendingName = "";
	state.keyPaths.clear();
	state.resultCycles.clear();
}

/**
 * The files a call names, folded so `C:\a\b.html` and `c:/a/b.html` agree:
 * `path`, `file_path`, `paths` and the `path` of each of `files`.
 */
function namedPaths(input: unknown): string[] {
	return [
		...new Set(
			spelledPaths(input).map((path) => path.replace(/\\/g, "/").toLowerCase()),
		),
	];
}

/** The same paths as {@link namedPaths}, as written: for the filesystem. */
function spelledPaths(input: unknown): string[] {
	if (!input || typeof input !== "object") return [];
	const held = input as Record<string, unknown>;
	const found: unknown[] = [held.path, held.file_path];
	if (Array.isArray(held.paths)) found.push(...held.paths);
	if (Array.isArray(held.files)) {
		for (const file of held.files) {
			found.push(
				file && typeof file === "object"
					? (file as Record<string, unknown>).path
					: file,
			);
		}
	}
	return found.filter(
		(path): path is string => typeof path === "string" && path !== "",
	);
}

/**
 * What the files a call names look like now: size and modification time, or
 * "missing". A verdict on a call is a verdict on those files as they were;
 * once they change it no longer holds.
 */
function stampFiles(paths: readonly string[], root: string): string {
	return paths
		.map((spelled) => {
			const full = isAbsolute(spelled) ? spelled : resolve(root, spelled);
			try {
				const stat = statSync(full);
				return `${full}:${stat.size}:${stat.mtimeMs}`;
			} catch {
				return `${full}:missing`;
			}
		})
		.join("\u0000");
}

function sortKeys(value: unknown): unknown {
	if (value == null || typeof value !== "object") return value;
	if (Array.isArray(value)) return value.map(sortKeys);
	const sorted: Record<string, unknown> = {};
	for (const key of Object.keys(value as Record<string, unknown>).sort()) {
		sorted[key] = sortKeys((value as Record<string, unknown>)[key]);
	}
	return sorted;
}

export function toolCallSignature(input: unknown): string {
	if (input == null) return "null";
	if (typeof input === "string") return input;
	if (typeof input !== "object") return String(input);
	try {
		return JSON.stringify(sortKeys(input));
	} catch {
		return String(input);
	}
}

/** Longest a string argument is quoted in {@link describeRepeatedCall}. */
const REPEATED_CALL_VALUE_CHARS = 48;

/**
 * A repeated call as someone who did not make it can read it: the tool and
 * its arguments, each string cut short.
 *
 * For the lead, whose "LOOPING" notice about a delegated agent used to say
 * only that the loop guard fired. The agent knows what it was repeating; the
 * lead deciding whether to resume it with other instructions did not, so it
 * could only say "stop repeating" (pandorum h0o2o, 2026-09-28).
 */
export function describeRepeatedCall(name: string, input: unknown): string {
	const quote = (value: unknown): string => {
		if (typeof value === "string") {
			const flat = value.replace(/\s+/g, " ").trim();
			return JSON.stringify(
				flat.length > REPEATED_CALL_VALUE_CHARS
					? `${flat.slice(0, REPEATED_CALL_VALUE_CHARS - 1)}…`
					: flat,
			);
		}
		if (Array.isArray(value)) {
			return `[${value.slice(0, 3).map(quote).join(", ")}${value.length > 3 ? ", …" : ""}]`;
		}
		if (value && typeof value === "object") {
			const entries = Object.entries(value as Record<string, unknown>);
			return `{${entries
				.slice(0, 6)
				.map(([key, inner]) => `${key}: ${quote(inner)}`)
				.join(", ")}${entries.length > 6 ? ", …" : ""}}`;
		}
		return String(value);
	};
	return `\`${name}\` ${input == null ? "with no arguments" : quote(input)}`;
}

/**
 * The tools that change the workspace.
 *
 * Named rather than inferred: there is no flag on `AgentTool` saying a tool
 * writes, and guessing from the name would count `read_files` the day someone
 * adds `read_files_and_fix`. A tool this does not know about counts as an
 * ordinary call, which is the safe direction -- it withholds a stop rather than
 * inventing one.
 *
 * `restore_file` is one of them. It is the only tool here that writes by
 * *removing* work, and a run that keeps calling it is the specific loop this
 * set was extended for.
 */
export const WRITE_CLASS_TOOL_NAMES: ReadonlySet<string> = new Set([
	"editor",
	"apply_patch",
	"sed",
	"awk",
	"write_to_file",
	"new_file",
	"restore_file",
]);

/**
 * Tools that report on something that moves by itself, so the same call can
 * rightly be sent again and again: a lead waiting on its agents polls
 * `agents_status`, and each answer is a later picture of them. The guard's
 * premise -- "the arguments have not changed, so neither will the result" --
 * does not hold for them. Measured on pandorum 2026-09-26: a lead in a side
 * turn polled `agents_status` six times with no arguments while its swarm ran,
 * and the guard stopped it.
 */
export const POLLING_TOOL_NAMES: ReadonlySet<string> = new Set([
	"agents_status",
	"await_agents",
	"team_status",
	"team_list_runs",
	"team_await_runs",
	"team_read_mailbox",
]);

/**
 * Tools that run a command, which the guard leaves alone entirely.
 *
 * A command's answer is about the workspace, not about its arguments: the same
 * test, build or oracle run after each edit is the job, and an answer that does
 * not change is the evidence that the edit did not fix it. Measured on pandorum
 * g5tmt (2026-10-24): `.\run_game.exe manic_miner.html`, the task's own oracle,
 * was flagged "The model repeated a call to run_commands", telling the model
 * to change approach when it had done exactly what it should.
 *
 * Unlike {@link POLLING_TOOL_NAMES} a command still breaks another call's run
 * of repeats: it can change the workspace, so a call sent before and after it
 * is not the same question twice.
 */
export const COMMAND_TOOL_NAMES: ReadonlySet<string> = new Set([
	"run_commands",
	// The same, on a remote terminal: a command, a live browser tab, a live
	// desktop. A screenshot or snapshot sent twice is a later picture.
	"remote_run",
	"remote_browser",
	"remote_desktop",
]);

/**
 * Tools that can change a remote terminal. The file stamps that clear a local
 * verdict cannot see a remote machine, so after one of these every verdict on
 * a remote call is dropped: "nothing about them has changed" was told to GLM
 * (session 1795892410937_l8m1l) right after it had restarted the very server
 * the refused `remote_read forward` was asking about.
 */
const REMOTE_CHANGING_TOOL_NAMES: ReadonlySet<string> = new Set([
	"remote_run",
	"remote_write",
	"remote_copy",
	"remote_browser",
	"remote_desktop",
]);

/**
 * The answer a tool gave, with the part that cannot repeat taken out.
 *
 * `editor` and `restore_file` both end their message with the revision the file
 * is now at, and that ordinal goes up on every write. So two answers that are
 * otherwise byte-identical are never equal, and a detector comparing answers
 * sees a fresh one every time.
 *
 * Measured on pandorum 2026-09-18, session `1789748860618_ya4ps`: ten rounds of
 * `restore_file` → `read_files` → `editor` with byte-identical arguments, and
 * the two editor answers differed in three characters --
 * `is now revision #13` against `is now revision #15`. The cycle counter reset
 * to one on every round and no warning was ever produced. The number that makes
 * the message useful to the model is the number that made the loop invisible to
 * the guard, so it is removed here and nowhere else: the model still reads the
 * real revision.
 */
export function loopResultSignature(output: unknown): string {
	return normalizeResultSignature(toolCallSignature(output));
}

/**
 * Applied here rather than only at the call site, so the rule cannot be
 * bypassed by a caller that hands over a signature of its own. It is
 * idempotent, so doing it twice costs nothing.
 */
function normalizeResultSignature(raw: string): string {
	return raw.replace(/#\d+/g, "#n");
}

/**
 * A call that moves its own subject, so the same arguments ask a new question
 * every time: `browser` `scroll_down` shows the next viewport, and reading a
 * long page is that one call sent again and again. The consecutive rule's
 * premise -- "the arguments have not changed, so neither will the result" --
 * is false for it. Reported 2026-10-09: seven scrolls down one dashboard, a
 * different screenshot after each, and the run stopped at the seventh.
 *
 * Only the consecutive rule is lifted. The answer is still compared, so a
 * scroll that has reached the end of the page -- same screenshot, same console
 * -- is caught by the no-progress cycle like any other call.
 */
export function callMovesItsOwnSubject(call: LoopDetectionCall): boolean {
	if (call.name !== "browser") {
		return false;
	}
	const action =
		call.input && typeof call.input === "object"
			? (call.input as { action?: unknown }).action
			: undefined;
	return action === "scroll_down" || action === "scroll_up";
}

export interface LoopCheckResult {
	softWarning: boolean;
	hardEscalation: boolean;
}

export function checkRepeatedToolCall(
	state: LoopDetectionState,
	toolName: string,
	signature: string,
	config: LoopDetectionConfig,
): LoopCheckResult {
	if (
		toolName === state.lastToolName &&
		signature === state.lastToolSignature
	) {
		state.consecutiveIdenticalCount++;
	} else {
		state.consecutiveIdenticalCount = 1;
	}
	state.lastToolName = toolName;
	state.lastToolSignature = signature;

	return {
		softWarning: state.consecutiveIdenticalCount === config.softThreshold,
		hardEscalation: state.consecutiveIdenticalCount >= config.hardThreshold,
	};
}

// =============================================================================
// Class wrapper (new — per PLAN.md §3.2.3)
// =============================================================================

/**
 * Verdict returned by {@link LoopDetectionTracker.inspect}.
 *
 * - `"ok"`   — no repeated call detected.
 * - `"soft"` — soft-warning threshold reached; SessionRuntime may surface a
 *              recovery notice but should not block the call.
 * - `"hard"` — hard-escalation threshold reached; SessionRuntime decides what
 *              follows from it.
 *
 * `message` is the diagnosis only, never the consequence. What happens next is
 * the consumer's to decide and to word: the first hard verdict is delivered to
 * the model as a last warning and the run continues, so a message that ended
 * "stopping to avoid a loop" would have described something that did not
 * happen. See `inspectLoopForToolCall` in the session orchestrator.
 */
export interface LoopDetectionVerdict {
	kind: "ok" | "soft" | "hard";
	message?: string;
	/**
	 * For a no-progress cycle on a call that writes a file: the answer that
	 * keeps coming back, and what to tell the model if this call lands and
	 * gives it again.
	 *
	 * A repeat that succeeds is not a mistake (user ruling, 2026-11-14), so a
	 * verdict stands down when its call works -- except this one. A write that
	 * lands for the third time on the same text with the same result means
	 * something keeps putting that text back and the edit keeps going back on
	 * top: the restore-and-reapply carousel. The success is the loop, so the
	 * verdict holds, but only if this call's answer is that answer again; one
	 * that differs is progress. Replayed over 3,762 pandorum sessions: 44
	 * reach the third landing and 12 the sixth, and every one is either an
	 * edit undone in between (by `restore_file` in 27, by another edit in 18)
	 * or a write that changed nothing, reported as a success.
	 */
	landed?: { answer: string; message: string };
}

/**
 * Whether a call writes the file it names, for {@link LoopDetectionVerdict.landed}.
 *
 * Not `restore_file`: going back to one revision again and again, with
 * different edits tried in between, is exploring, and the restore cap bounds
 * it; the carousel shows on the edit that is re-applied. Not `sed` or `awk`
 * without `in_place`: those only print.
 */
function writesItsFile(call: LoopDetectionCall): boolean {
	if (!WRITE_CLASS_TOOL_NAMES.has(call.name) || call.name === "restore_file") {
		return false;
	}
	if (call.name === "sed" || call.name === "awk") {
		return (
			call.input != null &&
			typeof call.input === "object" &&
			(call.input as { in_place?: unknown }).in_place === true
		);
	}
	return true;
}

/** Minimal call shape the tracker needs; matches `AgentToolCallPart` subset. */
export interface LoopDetectionCall {
	name: string;
	input: unknown;
}

/**
 * Two, not three, for the soft warning.
 *
 * Asked for after a pandorum run looped on `editor`: "if from 2 or more tool
 * calls in sequence are detected identical, we warn and nudge the model". The
 * second identical call is the cheapest moment to turn a model around -- it has
 * spent one turn, not two -- and the warning is a notice on a tool result, not
 * a stop. The hard threshold is untouched: what changed is when the model is
 * told, not when the run ends.
 */
const DEFAULT_CONFIG: LoopDetectionConfig = {
	softThreshold: 2,
	hardThreshold: 5,
};

/**
 * Identical (call, result) pairs before the cycle is named.
 *
 * Three, meaning the call has already been answered identically twice and is
 * being sent a third time. The consecutive counter cannot see this: replayed
 * against the pandorum session that spent 477 s on twelve refused `editor`
 * calls, it fired zero times, because a `read_files` sat between every repeat
 * and the one before it. What repeated was the pair.
 *
 * Deliberately soft and never hard. A read re-sent after each edit that keeps
 * answering the same is sometimes a loop and sometimes a check that the edit
 * held, and the two are indistinguishable from here -- so this says what it
 * sees and never ends a run on it. Commands are not counted at all; see
 * {@link COMMAND_TOOL_NAMES}.
 */
const CYCLE_REPEAT_LIMIT = 3;

/**
 * The same cycle, for a tool whose repeat cannot be work.
 *
 * Six, matching `STRIKE_LIMIT`, so a model told it has strikes left does not
 * discover a second and shorter budget was also counting. Three warnings are
 * read before the sixth attempt, which is the ladder finishing rather than
 * repeating.
 *
 * Only for {@link WRITE_CLASS_TOOL_NAMES}. A read answered the same way is
 * sometimes a loop and sometimes the job, and nothing here can separate them
 * -- those keep warning and never stop.
 */
const CYCLE_HARD_LIMIT = 6;

/**
 * Per-session repeated-tool-call detector.
 *
 * `SessionRuntime` owns the instance and installs a `beforeTool` hook
 * (see `AgentRuntimeHooks.beforeTool`) that calls `inspect()` to decide
 * whether to return `{ skip, stop, reason }`.
 */
export class LoopDetectionTracker {
	private readonly config: LoopDetectionConfig;
	private readonly state: LoopDetectionState = createLoopDetectionState();
	/** Where relative paths in a call resolve, to see whether they changed. */
	private readonly root: string | undefined;
	/**
	 * The files a failed or no-op call named, as they were when it was judged.
	 * The verdicts said "nothing has changed, so neither will the result"; a
	 * write the tracker never sees -- a shell `sed -i`, a rollback, the user --
	 * made that false, and the call that would now work was stopped.
	 */
	private readonly stamps = new Map<string, string>();
	private pendingSpelled: string[] = [];

	constructor(
		config?: Partial<LoopDetectionConfig>,
		options: { root?: string } = {},
	) {
		this.config = {
			softThreshold: config?.softThreshold ?? DEFAULT_CONFIG.softThreshold,
			hardThreshold: config?.hardThreshold ?? DEFAULT_CONFIG.hardThreshold,
		};
		this.root = options.root;
	}

	/** Drop what was concluded about one call, so it is judged afresh. */
	private forgetVerdicts(key: string): void {
		this.state.barrenCounts.delete(key);
		this.state.futileKeys.delete(key);
		this.state.settledKeys.delete(key);
		this.state.futileStrikes.delete(key);
		this.stamps.delete(key);
	}

	inspect(call: LoopDetectionCall): LoopDetectionVerdict {
		if (REMOTE_CHANGING_TOOL_NAMES.has(call.name)) {
			const remoteKeys = new Set(
				[
					...this.state.barrenCounts.keys(),
					...this.state.futileKeys,
					...this.state.settledKeys,
					...this.state.futileStrikes.keys(),
				].filter((key) => key.startsWith("remote_")),
			);
			for (const key of remoteKeys) this.forgetVerdicts(key);
		}
		if (POLLING_TOOL_NAMES.has(call.name)) {
			// Not counted, and not an interruption of any other call's run of
			// repeats either: nothing is recorded for its outcome.
			this.state.pendingKey = "";
			return { kind: "ok" };
		}
		if (COMMAND_TOOL_NAMES.has(call.name)) {
			this.state.pendingKey = "";
			this.state.lastToolName = call.name;
			this.state.lastToolSignature = "";
			this.state.consecutiveIdenticalCount = 0;
			return { kind: "ok" };
		}
		const signature = toolCallSignature(call.input);
		const key = `${call.name}:${signature}`;
		this.state.pendingKey = key;
		this.state.pendingName = call.name;
		const paths = namedPaths(call.input);
		if (paths.length > 0) this.state.keyPaths.set(key, paths);
		this.pendingSpelled = spelledPaths(call.input);
		const stamped = this.stamps.get(key);
		if (
			stamped !== undefined &&
			this.root !== undefined &&
			stampFiles(this.pendingSpelled, this.root) !== stamped
		) {
			this.forgetVerdicts(key);
		}

		// A call the tool has already declared a no-op is on a countdown. The
		// barren counter is for calls that fail for reasons that might change — a
		// file that was locked, a range that has since moved. This is not one of
		// those: the tool compared the payload against the file and found them
		// identical, and the payload is byte-for-byte the same one. Measured: the
		// same `editor` call, lines 94-96 and the same 1,336 characters, sent
		// seven times against six "No change" refusals, with a full re-read of the
		// file between four of them. Twenty-four minutes, and no edit.
		//
		// What that run never got was a warning it could act on: every refusal
		// read the same, so nothing marked the run as being about to end. The
		// budget is spent out loud instead, counting down by name.
		if (this.state.futileKeys.has(key)) {
			const strike = (this.state.futileStrikes.get(key) ?? 0) + 1;
			this.state.futileStrikes.set(key, strike);
			const remaining = FUTILE_STRIKE_LIMIT - strike;
			if (remaining > 0) {
				// One case is not a loop: the same call already *worked*, and what is
				// being repeated is a success the model did not register. Measured: an
				// `editor` call applied lines 94-97, then was sent twice more
				// unchanged; the second was refused as a no-op and the third stopped
				// the run, with two successful edits in the four turns before it. The
				// model was told the text matched the file, which is true and reads
				// like a failure, and never that its own edit was what put it there.
				// So the first warning says which of the two situations this is.
				const explanation = this.state.settledKeys.has(key)
					? `This \`${call.name}\` call is unchanged from the one that was just refused.`
					: this.state.appliedKeys.has(key)
						? `This \`${call.name}\` call already succeeded earlier in this task, and the file still holds exactly what it wrote — that is why sending it again is refused as a no-op rather than applied. Nothing is wrong and nothing was lost: this edit is done. Move on to the next thing that still needs changing, and if you are unsure what that is, re-read the file and compare it against what you set out to fix.`
						: `This \`${call.name}\` call was refused as a no-op: what it sends is character-for-character what the file already holds, so the change it asks for is already in place. Nothing failed and nothing was lost. Sending it again unchanged cannot do anything — move on to the next thing that still needs changing, and if this is not the state you meant the file to be in, the range or the text has to differ, not the attempt.`;
				this.state.settledKeys.add(key);
				return {
					kind: "soft",
					message: `${explanation}\n\n${steeringFor(strike, call.name, copiesItsAnchor(call.input))}\n\n${strikeWarning(remaining)}`,
				};
			}
			return {
				kind: "hard",
				message: `This exact call to \`${call.name}\` was refused ${strike} times because the tool compared it against the file and answered it in advance. The arguments are unchanged, so the result cannot be either.`,
			};
		}

		const barren = this.state.barrenCounts.get(key) ?? 0;
		if (barren >= STRIKE_LIMIT) {
			return {
				kind: "hard",
				message: `This exact call to \`${call.name}\` has already been made ${barren} times and failed every time. The arguments have not changed between attempts, so neither will the result.`,
			};
		}
		// Composed before the call runs but attached only once it has failed,
		// so the count includes it: "failed 1 time" was shown on the second
		// failure of an identical call (pandorum kf07w, 2026-11-14).
		// The same countdown for a call that keeps failing outright. The first
		// failure is the tool's own error and nothing more — a single failure is
		// ordinary and does not need a warning attached to it.
		if (barren > 0) {
			return {
				kind: "soft",
				message: `This \`${call.name}\` call has now failed ${barren + 1} times with these exact arguments, and nothing about them has changed between attempts.\n\n${steeringFor(barren, call.name)}\n\n${strikeWarning(STRIKE_LIMIT - barren)}`,
			};
		}

		// The no-progress cycle, checked before the consecutive rule because it
		// is the one that survives an interleaved call.
		const cycle = this.state.resultCycles.get(key);
		if (cycle && cycle.repeats >= CYCLE_REPEAT_LIMIT - 1) {
			// The consecutive counter still has to see this call, or an
			// interleaved loop would never reach the hard threshold.
			checkRepeatedToolCall(this.state, call.name, signature, this.config);
			// A warning that can only ever be a warning is one the run can
			// ignore, and on pandorum it was ignored for ten rounds. The
			// softness protects one case -- a read re-sent after each edit that
			// keeps answering the same, which is sometimes a loop and sometimes
			// a check that the edit held. A write tool re-sent unchanged is
			// not that case: a byte-identical payload applied to the same range
			// cannot be progress, however it is answered.
			const landedTimes = cycle.repeats + 1;
			const landedHead = `This \`${call.name}\` call has now landed ${landedTimes} times with the same arguments, each time on the same text and with the same result.`;
			if (
				WRITE_CLASS_TOOL_NAMES.has(call.name) &&
				cycle.repeats >= CYCLE_HARD_LIMIT - 1
			) {
				return {
					kind: "hard",
					message: `This \`${call.name}\` call has been made ${cycle.repeats} times with the same arguments and answered the same way every time. It changes the file to a state it has already been in, so repeating it cannot move the task forward.`,
					...(writesItsFile(call)
						? {
								landed: {
									answer: cycle.signature,
									message: `${landedHead} It puts the file into a state it has already been in, so repeating it cannot move the task forward.`,
								},
							}
						: {}),
				};
			}
			return {
				kind: "soft",
				message: `This \`${call.name}\` call has been answered ${cycle.repeats} times with the same answer, and the arguments have not changed. Whatever it is being asked, it has already said everything it is going to say.

${steeringFor(cycle.repeats, call.name)}`,
				...(writesItsFile(call)
					? {
							landed: {
								answer: cycle.signature,
								message: `${landedHead} Something keeps putting that text back -- a restore, or another edit undoing this one -- and this edit goes back on top of it, so the file is going round in a circle, not forward. What this edit does is already known. Look at what is still wrong with it in place and change something else; if this edit is right, keep it and stop undoing it.`,
							},
						}
					: {}),
			};
		}

		if (callMovesItsOwnSubject(call)) {
			// Still an interruption of any other call's run of repeats.
			this.state.lastToolName = call.name;
			this.state.lastToolSignature = signature;
			this.state.consecutiveIdenticalCount = 1;
			return { kind: "ok" };
		}
		const result = checkRepeatedToolCall(
			this.state,
			call.name,
			signature,
			this.config,
		);
		if (result.hardEscalation) {
			return {
				kind: "hard",
				message: `Detected ${this.state.consecutiveIdenticalCount} consecutive identical calls to \`${call.name}\`. The arguments have not changed between them, so neither will the result.`,
			};
		}
		if (result.softWarning) {
			return {
				kind: "soft",
				message: `Detected ${this.state.consecutiveIdenticalCount} consecutive identical calls to \`${call.name}\`.\n\n${steeringFor(this.state.consecutiveIdenticalCount - 2, call.name)}`,
			};
		}
		return { kind: "ok" };
	}

	/**
	 * Attribute an outcome to the call `inspect()` last saw.
	 *
	 * A productive call clears its own tally rather than merely not adding to
	 * it: a command that works, stops working, then works again is a normal
	 * edit-test cycle, and it should not inherit a count from the failures in
	 * between.
	 */
	noteOutcome(
		productive: boolean,
		futile = false,
		resultSignature?: string,
	): void {
		const key = this.state.pendingKey;
		if (key === "") {
			return;
		}
		// The cycle tally is kept whatever the outcome was: a call that keeps
		// succeeding with the same answer is exactly the case the failure
		// counters below are blind to.
		if (resultSignature !== undefined) {
			const answer = normalizeResultSignature(resultSignature);
			const cycle = this.state.resultCycles.get(key);
			this.state.resultCycles.set(
				key,
				cycle && cycle.signature === answer
					? { signature: answer, repeats: cycle.repeats + 1 }
					: { signature: answer, repeats: 1 },
			);
		}
		if (productive) {
			// A write that landed changes what every other call on that file
			// would get: an edit refused as a no-op, an anchor that was not
			// there. Those verdicts were about the file before this write, so
			// they go with it, and the same call sent again is judged afresh.
			//
			// The no-progress cycle is kept. It is keyed on the answer, so a
			// call the change really affects gets a new answer and restarts it
			// by itself; and it is what stops a restore-and-reapply carousel,
			// where every turn is a write that lands.
			if (WRITE_CLASS_TOOL_NAMES.has(this.state.pendingName)) {
				const written = this.state.keyPaths.get(key) ?? [];
				for (const [other, paths] of this.state.keyPaths) {
					if (other === key || !paths.some((path) => written.includes(path))) {
						continue;
					}
					this.state.barrenCounts.delete(other);
					this.state.futileKeys.delete(other);
					this.state.settledKeys.delete(other);
					this.state.futileStrikes.delete(other);
				}
			}
			this.state.barrenCounts.delete(key);
			this.state.futileKeys.delete(key);
			this.stamps.delete(key);
			// Nor does a run of identical calls count against a call that worked:
			// a repeat that succeeds is not a mistake, so it starts no streak.
			if (
				`${this.state.lastToolName}:${this.state.lastToolSignature}` === key
			) {
				this.state.consecutiveIdenticalCount = 0;
			}
			// The warning is spent with the episode it belonged to: if this
			// payload goes futile again later, that is a new situation and gets
			// its own warning before the stop.
			this.state.settledKeys.delete(key);
			this.state.futileStrikes.delete(key);
			this.state.appliedKeys.add(key);
			return;
		}
		if (this.root !== undefined && this.pendingSpelled.length > 0) {
			this.stamps.set(key, stampFiles(this.pendingSpelled, this.root));
		}
		if (futile) {
			// Recorded rather than counted: the next identical call is stopped on
			// sight, because the tool has already compared this payload against
			// the file and found nothing to do.
			this.state.futileKeys.add(key);
			return;
		}
		this.state.barrenCounts.set(
			key,
			(this.state.barrenCounts.get(key) ?? 0) + 1,
		);
	}

	reset(): void {
		resetLoopDetectionState(this.state);
		this.stamps.clear();
	}
}
