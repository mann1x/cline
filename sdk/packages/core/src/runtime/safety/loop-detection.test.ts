import { describe, expect, it } from "vitest";
import { describeRepeatedCall, LoopDetectionTracker } from "./loop-detection";

/**
 * The case these cover is the one the consecutive counter missed.
 *
 * Measured on a live session: the same `editor` call — same path, same range,
 * the same 684 characters — was sent twelve times and answered "No change"
 * every time. Two calls to a different line in the middle reset the
 * consecutive count twice, so the run continued for another forty messages
 * before the hard stop arrived.
 */
describe("LoopDetectionTracker", () => {
	const call = { name: "editor", input: { path: "a.ts", start_line: 94 } };
	const other = { name: "editor", input: { path: "a.ts", start_line: 112 } };

	// Interleaved deliberately: without something in between, the consecutive
	// rule fires first and these tests would not be exercising the new one.
	function failTimes(tracker: LoopDetectionTracker, times: number) {
		for (let attempt = 0; attempt < times; attempt += 1) {
			tracker.inspect(call);
			tracker.noteOutcome(false);
			tracker.inspect(other);
			tracker.noteOutcome(true);
		}
	}

	it("lets a lead poll agents_status as often as it likes", () => {
		const tracker = new LoopDetectionTracker();
		const poll = { name: "agents_status", input: {} };
		for (let attempt = 0; attempt < 20; attempt += 1) {
			expect(tracker.inspect(poll).kind).toBe("ok");
			tracker.noteOutcome(true);
		}
	});

	it("lets the browser scroll down a long page with the same call", () => {
		// Reported 2026-10-09: seven `scroll_down` calls down one dashboard, a
		// different screenshot after each, and the run was stopped as a loop.
		const tracker = new LoopDetectionTracker();
		const scroll = { name: "browser", input: { action: "scroll_down" } };
		for (let viewport = 0; viewport < 12; viewport += 1) {
			expect(tracker.inspect(scroll).kind).toBe("ok");
			tracker.noteOutcome(true, false, `screenshot ${viewport}`);
		}
	});

	it("still warns when scrolling keeps showing the same thing", () => {
		const tracker = new LoopDetectionTracker();
		const scroll = { name: "browser", input: { action: "scroll_down" } };
		const kinds: string[] = [];
		for (let attempt = 0; attempt < 5; attempt += 1) {
			kinds.push(tracker.inspect(scroll).kind);
			tracker.noteOutcome(true, false, "the bottom of the page");
		}
		expect(kinds).toContain("soft");
	});

	it("still counts a browser call that does not move the page, when it fails", () => {
		const tracker = new LoopDetectionTracker();
		const open = {
			name: "browser",
			input: { action: "open", url: "http://localhost:8080/" },
		};
		const kinds: string[] = [];
		for (let attempt = 0; attempt < 8; attempt += 1) {
			kinds.push(tracker.inspect(open).kind);
			tracker.noteOutcome(false);
		}
		expect(kinds).toContain("hard");
	});

	// GLM, 1795892410937_l8m1l: forward refused, server restarted with
	// remote_run, the same forward told "nothing about them has changed".
	it("judges a remote call afresh after a call that can change the terminal", () => {
		const tracker = new LoopDetectionTracker();
		const forward = {
			name: "remote_read",
			input: { action: "forward", port: 8710, terminal: "solidpc" },
		};
		const restart = {
			name: "remote_run",
			input: { command: "bash site/restart_http.sh", terminal: "solidpc" },
		};
		const kinds: string[] = [];
		for (let attempt = 0; attempt < 8; attempt += 1) {
			kinds.push(tracker.inspect(forward).kind);
			tracker.noteOutcome(false);
			expect(tracker.inspect(restart).kind).toBe("ok");
			tracker.noteOutcome(true);
		}
		expect(kinds.every((kind) => kind === "ok")).toBe(true);
	});

	it("leaves repeated remote commands, screenshots and browser steps alone", () => {
		const tracker = new LoopDetectionTracker();
		for (const name of ["remote_run", "remote_desktop", "remote_browser"]) {
			const call = {
				name,
				input: { action: "screenshot", terminal: "solidpc" },
			};
			for (let attempt = 0; attempt < 8; attempt += 1) {
				expect(tracker.inspect(call).kind).toBe("ok");
				tracker.noteOutcome(false);
			}
		}
	});

	it("still stops an unchanged remote call with nothing in between", () => {
		const tracker = new LoopDetectionTracker();
		const forward = {
			name: "remote_read",
			input: { action: "forward", port: 8710, terminal: "solidpc" },
		};
		const kinds: string[] = [];
		for (let attempt = 0; attempt < 8; attempt += 1) {
			kinds.push(tracker.inspect(forward).kind);
			tracker.noteOutcome(false);
		}
		expect(kinds).toContain("hard");
	});

	// User ruling (2026-11-14): a repeat that succeeds is not a mistake, so it
	// starts no streak of identical calls.
	it("starts no streak for an identical call that keeps succeeding", () => {
		const tracker = new LoopDetectionTracker();
		const open = {
			name: "browser",
			input: { action: "open", url: "http://localhost:8080/" },
		};
		const kinds: string[] = [];
		for (let attempt = 0; attempt < 8; attempt += 1) {
			kinds.push(tracker.inspect(open).kind);
			tracker.noteOutcome(true, false, `load ${attempt}`);
		}
		expect(kinds.every((kind) => kind === "ok")).toBe(true);
	});

	describe("a write that keeps landing on the same text", () => {
		const land = (
			tracker: LoopDetectionTracker,
			call: { name: string; input: unknown },
			times: number,
		) => {
			const verdicts = [];
			for (let i = 0; i < times; i++) {
				verdicts.push(tracker.inspect(call));
				tracker.noteOutcome(true, false, "Replaced line 3, revision #4");
				tracker.inspect(reading);
				tracker.noteOutcome(true);
			}
			return verdicts;
		};

		it("carries the answer on an editor cycle, so a landing can be recognised", () => {
			const tracker = new LoopDetectionTracker();
			const edit = {
				name: "editor",
				input: { path: "a.ts", start_line: 3, new_text: "B" },
			};
			const verdicts = land(tracker, edit, 3);
			expect(verdicts[2].kind).toBe("soft");
			expect(verdicts[2].landed?.answer).toBe("Replaced line 3, revision #n");
			expect(verdicts[2].landed?.message).toContain("has now landed 3 times");
		});

		it("does not on a restore, nor on an awk that only prints", () => {
			const restore = {
				name: "restore_file",
				input: { path: "a.ts", revision: "1" },
			};
			const printing = {
				name: "awk",
				input: { files: ["a.ts"], program: "{print}" },
			};
			const editing = {
				name: "awk",
				input: { files: ["a.ts"], program: "{print}", in_place: true },
			};
			expect(land(new LoopDetectionTracker(), restore, 3)[2].landed).toBe(
				undefined,
			);
			expect(land(new LoopDetectionTracker(), printing, 3)[2].landed).toBe(
				undefined,
			);
			expect(
				land(new LoopDetectionTracker(), editing, 3)[2].landed,
			).toBeDefined();
		});
	});

	it("counts the second failure of an identical call as the second", () => {
		const tracker = new LoopDetectionTracker();
		tracker.inspect(call);
		tracker.noteOutcome(false);
		const verdict = tracker.inspect(call);
		expect(verdict.kind).toBe("soft");
		expect(verdict.kind === "soft" && verdict.message).toContain(
			"has now failed 2 times",
		);
	});

	// A read between the repeats, as in the session that ran twelve refused
	// edits. An edit that lands in between is another matter: it changes the
	// file, so the call is judged afresh (below).
	const reading = { name: "read_files", input: { files: [{ path: "a.ts" }] } };

	it("stops a call that keeps failing even when other calls interrupt it", () => {
		const tracker = new LoopDetectionTracker();

		for (let round = 0; round < 6; round += 1) {
			expect(tracker.inspect(call).kind).not.toBe("hard");
			tracker.noteOutcome(false);
			// The interruption that used to reset everything.
			tracker.inspect(reading);
			tracker.noteOutcome(true);
		}

		const verdict = tracker.inspect(call);
		expect(verdict.kind).toBe("hard");
		expect(verdict.message).toContain("already been made 6 times and failed");
	});

	it("counts the failures down out loud before it stops", () => {
		const tracker = new LoopDetectionTracker();

		// The first failure gets no countdown: one failure is ordinary.
		expect(tracker.inspect(call).kind).toBe("ok");
		tracker.noteOutcome(false);

		const remaining: string[] = [];
		for (let round = 0; round < 5; round += 1) {
			const verdict = tracker.inspect(call);
			expect(verdict.kind).toBe("soft");
			remaining.push(verdict.message ?? "");
			tracker.noteOutcome(false);
			tracker.inspect(reading);
			tracker.noteOutcome(true);
		}

		expect(remaining[0]).toContain("only 5 strikes left");
		expect(remaining[3]).toContain("only 2 strikes left");
		expect(remaining[4]).toContain("this is the LAST strike");
		expect(tracker.inspect(call).kind).toBe("hard");
	});

	it("never counts a call that worked", () => {
		const tracker = new LoopDetectionTracker();

		for (let round = 0; round < 20; round += 1) {
			expect(tracker.inspect(call).kind).toBe("ok");
			tracker.noteOutcome(true);
			// Something else in between, so the consecutive rule stays quiet too.
			tracker.inspect(other);
			tracker.noteOutcome(true);
		}
	});

	it("forgives a call that starts working again", () => {
		const tracker = new LoopDetectionTracker();

		failTimes(tracker, 4);
		// The edit-fix-retry cycle: it failed, the cause was addressed, it works.
		tracker.inspect(call);
		tracker.noteOutcome(true);

		failTimes(tracker, 4);
		expect(tracker.inspect(call).kind).not.toBe("hard");
	});

	it("keeps the consecutive rule for a call whose outcome never arrives", () => {
		const tracker = new LoopDetectionTracker();

		let verdict = tracker.inspect(call);
		for (let attempt = 1; attempt < 5; attempt += 1) {
			verdict = tracker.inspect(call);
		}

		expect(verdict.kind).toBe("hard");
		expect(verdict.message).toContain("consecutive identical calls");
	});

	// Asked for after a pandorum run that looped on `editor`: "if from 2 or more
	// tool calls in sequence are detected identical, we warn and nudge the
	// model". Three meant the second repeat passed unremarked, which is the one
	// a model can still be turned around on cheaply.
	it("warns on the second identical call in a row", () => {
		const tracker = new LoopDetectionTracker();

		expect(tracker.inspect(call).kind).toBe("ok");
		const second = tracker.inspect(call);

		expect(second.kind).toBe("soft");
		expect(second.message).toContain("2 consecutive identical calls");
	});

	// The half the consecutive rule cannot see. Replayed against the pandorum
	// session that ran twelve refused `editor` calls, the consecutive counter
	// fired zero times: every repeat had a `read_files` between it and the one
	// before. What repeated was the pair -- the same call, and the same answer
	// back -- which is a cycle however far apart its halves are.
	it("warns when the same call keeps returning the same answer", () => {
		const tracker = new LoopDetectionTracker();

		for (let round = 0; round < 2; round += 1) {
			expect(tracker.inspect(call).kind).toBe("ok");
			tracker.noteOutcome(true, false, "the same answer");
			tracker.inspect(other);
			tracker.noteOutcome(true, false, "something else");
		}

		const verdict = tracker.inspect(call);
		expect(verdict.kind).toBe("soft");
		expect(verdict.message).toContain("the same answer");
	});

	// A repeat that moves is work, not a loop: the edit-run-edit-run cycle is
	// the same command every time and a different result every time.
	it("stays quiet while the answer keeps changing", () => {
		const tracker = new LoopDetectionTracker();

		for (let round = 0; round < 6; round += 1) {
			expect(tracker.inspect(call).kind).toBe("ok");
			tracker.noteOutcome(true, false, `answer ${round}`);
			tracker.inspect(other);
			tracker.noteOutcome(true, false, "something else");
		}
	});

	it("forgets everything on reset", () => {
		const tracker = new LoopDetectionTracker();

		failTimes(tracker, 6);
		tracker.reset();

		expect(tracker.inspect(call).kind).toBe("ok");
	});
});

describe("a call the tool has declared a no-op", () => {
	const call = {
		name: "editor",
		input: { path: "game.html", start_line: 94, end_line: 96, new_text: "…" },
	};

	// Measured: this exact shape was sent seven times against six "No change"
	// refusals, with the whole file re-read between four of them. Twenty-four
	// minutes, no edit, and the run ended on the loop stop anyway. That budget
	// is what the strike count spends — the difference is that every refusal
	// after the first now says how much of it is left.
	it("explains the first repeat, then counts down to the stop", () => {
		const tracker = new LoopDetectionTracker();

		expect(tracker.inspect(call).kind).toBe("ok");
		tracker.noteOutcome(false, true);

		// Four, not six. A refusal the tool reached by comparing the payload
		// against the file cannot come out differently for identical arguments,
		// so the budget is the advice: three distinct warnings, then the stop.
		// At six, measured live, the extra strikes bought three more identical
		// calls at ~5,000 output tokens each and the run stopped anyway.
		const warned = tracker.inspect(call);
		expect(warned.kind).toBe("soft");
		expect(warned.message).toContain("refused as a no-op");
		expect(warned.message).toContain("already in place");
		expect(warned.message).toContain("only 3 strikes left");
		tracker.noteOutcome(false, true);

		const later: string[] = [];
		for (let strike = 2; strike < 4; strike += 1) {
			const verdict = tracker.inspect(call);
			expect(verdict.kind).toBe("soft");
			later.push(verdict.message ?? "");
			tracker.noteOutcome(false, true);
		}

		expect(later[0]).toContain("only 2 strikes left");
		expect(later[1]).toContain("this is the LAST strike");
		// The last warning is the last rung of the ladder, so the attempt after
		// it is one taken with nothing left to say.
		expect(later[1]).toContain("Leave this alone now");

		const verdict = tracker.inspect(call);
		expect(verdict.kind).toBe("hard");
		expect(verdict.message).toContain("answered it in advance");
		expect(verdict.message).toContain("refused 4 times");
	});

	it("gives a payload that goes futile again its own warning", () => {
		// The warning belongs to the episode, not to the payload for the rest of
		// the session: an edit that starts working again has changed situation.
		const tracker = new LoopDetectionTracker();

		tracker.inspect(call);
		tracker.noteOutcome(false, true);
		expect(tracker.inspect(call).kind).toBe("soft");
		tracker.noteOutcome(true);

		// The consecutive rule still has its say -- this is the same call a third
		// time -- but the futile ladder is what this test is about, and that has
		// been handed back its whole budget.
		expect(tracker.inspect(call).message ?? "").not.toContain("strikes left");
		tracker.noteOutcome(false, true);
		const fresh = tracker.inspect(call);
		expect(fresh.kind).toBe("soft");
		// The strikes go with it: the new episode gets the whole budget.
		expect(fresh.message).toContain("only 3 strikes left");
	});

	// Measured: `editor` applied lines 94-97, then the identical call was sent
	// twice more. The second was refused as a no-op and the third stopped the
	// run -- with two successful edits among the four turns before it. The model
	// was told the text matched the file, which reads like a failure, and never
	// that its own edit had put it there.
	it("says the work already landed before it stops a repeat of a success", () => {
		const tracker = new LoopDetectionTracker();

		expect(tracker.inspect(call).kind).toBe("ok");
		tracker.noteOutcome(true);

		// Warned as a repeat, but not yet as a no-op: the tool has not refused
		// it at this point and the model must not be told its work landed twice.
		expect(tracker.inspect(call).message ?? "").not.toContain(
			"already succeeded",
		);
		tracker.noteOutcome(false, true);

		const first = tracker.inspect(call);
		expect(first.kind).toBe("soft");
		expect(first.message).toContain("already succeeded");
		tracker.noteOutcome(false, true);

		// Said once, because it answers a question the later warnings do not:
		// after that the countdown carries the message.
		const second = tracker.inspect(call);
		expect(second.message).not.toContain("already succeeded");
		expect(second.message).toContain(
			"unchanged from the one that was just refused",
		);
	});

	// Session 4odkd: `new_text` a copy of `old_text`, refused as a no-op three
	// times, and the second answer said the call was not landing where the
	// model thought. It was landing exactly there.
	it("says the change was never written, not that the call missed, when new_text repeats old_text", () => {
		const tracker = new LoopDetectionTracker();
		const copied = {
			name: "editor",
			input: { path: "a.js", old_text: "x();});}", new_text: "x();});}" },
		};
		const messages: string[] = [];
		for (let attempt = 0; attempt < 3; attempt++) {
			messages.push(tracker.inspect(copied).message ?? "");
			tracker.noteOutcome(false, true);
		}
		const said = messages.join("\n");
		expect(said).toContain(
			"the change you described was never written into `text`",
		);
		expect(said).not.toContain("not landing where you think");
	});

	// A verdict on a call is a verdict on the file as it was. Once another
	// edit lands on that file, the same call may well be right.
	it("judges a call afresh after another edit lands on its file", () => {
		const tracker = new LoopDetectionTracker();
		const noOp = {
			name: "editor",
			input: { file_path: "C:\\repo\\game.html", old_text: "a", new_text: "b" },
		};
		const other = {
			name: "editor",
			input: { file_path: "c:/repo/game.html", start_line: 3, new_text: "x" },
		};

		tracker.inspect(noOp);
		tracker.noteOutcome(false, true);
		expect(tracker.inspect(noOp).kind).toBe("soft");
		tracker.noteOutcome(false, true);

		// A different edit to the same file applies.
		expect(tracker.inspect(other).kind).toBe("ok");
		tracker.noteOutcome(true);

		// The refusals were about the file before it: no warning, no strikes.
		expect(tracker.inspect(noOp)).toEqual({ kind: "ok" });
	});

	it("still stops a failing edit answered the same way, with landed edits between", () => {
		const tracker = new LoopDetectionTracker();
		const call = { name: "editor", input: { path: "a.ts", start_line: 94 } };
		const other = { name: "editor", input: { path: "a.ts", start_line: 112 } };
		const kinds: string[] = [];
		for (let turn = 0; turn < 8; turn += 1) {
			kinds.push(tracker.inspect(call).kind);
			tracker.noteOutcome(false, false, "old_text not found on line 94");
			tracker.inspect(other);
			tracker.noteOutcome(true, false, `revision #${turn + 2}`);
		}
		expect(kinds).toContain("hard");
	});

	it("keeps the verdict when the edit that landed was on another file", () => {
		const tracker = new LoopDetectionTracker();
		const noOp = {
			name: "editor",
			input: { file_path: "a.html", old_text: "a", new_text: "b" },
		};
		tracker.inspect(noOp);
		tracker.noteOutcome(false, true);
		tracker.inspect({
			name: "editor",
			input: { file_path: "b.html", start_line: 1, new_text: "x" },
		});
		tracker.noteOutcome(true);
		expect(tracker.inspect(noOp).kind).toBe("soft");
	});

	// An ordinary failure may stop failing — a range that had moved, a read that
	// had gone stale. Only a no-op is answerable in advance.
	it("does not shorten the leash for an ordinary failure", () => {
		const tracker = new LoopDetectionTracker();

		tracker.inspect(call);
		tracker.noteOutcome(false);
		expect(tracker.inspect(call).kind).not.toBe("hard");
	});

	it("only binds the identical payload", () => {
		const tracker = new LoopDetectionTracker();

		tracker.inspect(call);
		tracker.noteOutcome(false, true);

		const different = {
			name: "editor",
			input: { ...call.input, new_text: "something else" },
		};
		expect(tracker.inspect(different).kind).toBe("ok");
	});

	it("is forgiven once that payload does something", () => {
		const tracker = new LoopDetectionTracker();

		tracker.inspect(call);
		tracker.noteOutcome(false, true);
		tracker.inspect(call);
		tracker.noteOutcome(true);

		// The no-op ladder is spent; what is left is the ordinary repeat notice.
		expect(tracker.inspect(call).message ?? "").not.toContain("no-op");
	});

	it("is cleared by reset, so a new task starts even", () => {
		const tracker = new LoopDetectionTracker();

		tracker.inspect(call);
		tracker.noteOutcome(false, true);
		tracker.reset();

		expect(tracker.inspect(call).kind).toBe("ok");
	});
});

/**
 * The countdown says the run is ending. It does not say what to do instead,
 * and measured, that is not enough: one transaction took nine "strikes left"
 * warnings and the last-strike notice and was still stopped for repeating the
 * same call.
 */
describe("steering a repeated call somewhere else", () => {
	const edit = {
		name: "editor",
		input: { path: "a.js", old_text: "x", new_text: "y" },
	};

	function warn(tracker: LoopDetectionTracker, times: number): string[] {
		const seen: string[] = [];
		for (let i = 0; i < times; i++) {
			seen.push(tracker.inspect(edit).message ?? "");
			tracker.noteOutcome(false, true);
		}
		return seen;
	}

	it("says something different each time rather than repeating itself", () => {
		const tracker = new LoopDetectionTracker();
		tracker.inspect(edit);
		tracker.noteOutcome(false, true);

		const [first, second, third] = warn(tracker, 3);

		expect(first).not.toBe(second);
		expect(second).not.toBe(third);
	});

	it("asks for the current state before it asks for anything else", () => {
		const tracker = new LoopDetectionTracker();
		tracker.inspect(edit);
		tracker.noteOutcome(false, true);

		expect(warn(tracker, 1)[0]).toContain("reads rather than writes");
	});

	// The remedy has to be one the tool actually takes. Told to "use
	// coordinates", a model whose call was a shell command will invent
	// something that does not exist.
	it("offers coordinates to an editing tool", () => {
		const tracker = new LoopDetectionTracker();
		tracker.inspect(edit);
		tracker.noteOutcome(false, true);

		const message = warn(tracker, 2)[1];
		expect(message).toContain("start_column");
		// It must not read as "send only the coordinates". Measured: eight
		// editor calls in one transaction carried every argument except a
		// `new_text` by that name, and were refused for it.
		expect(message).toContain("still called `text`");
	});

	it("offers a tool that does not edit something it can do", () => {
		const search = { name: "grep", input: { pattern: "dPw" } };
		const tracker = new LoopDetectionTracker();
		tracker.inspect(search);
		tracker.noteOutcome(false, true);

		const seen: string[] = [];
		for (let i = 0; i < 2; i++) {
			seen.push(tracker.inspect(search).message ?? "");
			tracker.noteOutcome(false, true);
		}

		expect(seen[1]).not.toContain("start_column");
		expect(seen[1]).toContain("change what produces it");
	});

	it("tells it to work on something else before the run ends", () => {
		const tracker = new LoopDetectionTracker();
		tracker.inspect(edit);
		tracker.noteOutcome(false, true);

		expect(warn(tracker, 3)[2]).toContain("Leave this alone");
	});

	// A hard verdict reports what was repeated and how often, and stops there.
	// It does not steer -- that reached the person under a red row offering
	// Retry and Start New Task, telling them to "take the next thing that is
	// still wrong and work on that", reported as "not useful".
	//
	// Nor does it say what happens next, which is the consumer's to decide: the
	// FIRST hard verdict is delivered as a last warning and the call still runs.
	// This message used to end "The run is being stopped here", and on pandorum
	// session 1789276298025_l5yr9 it said so at strike 4 while the run carried
	// on for another twenty-two messages and ended at strike 5.
	it("reports rather than advises in the verdict that ends it", () => {
		const tracker = new LoopDetectionTracker();
		tracker.inspect(edit);
		tracker.noteOutcome(false, true);
		let last = "";
		for (let i = 0; i < 8; i++) {
			const verdict = tracker.inspect(edit);
			last = verdict.message ?? "";
			if (verdict.kind === "hard") {
				break;
			}
			tracker.noteOutcome(false, true);
		}

		expect(last).not.toContain("Leave this alone");
		expect(last).toContain("was refused");
		expect(last).toContain("the result cannot be either");
		// The consequence belongs to the consumer, which is the only place that
		// knows whether this verdict is the last warning or the stop.
		expect(last).not.toContain("The run is being stopped here");
		expect(last).not.toContain("stopped to avoid a loop");
		expect(last).not.toContain("Retry");
	});

	// The countdown is what makes the stop honest, and it is load-bearing on
	// its own: the steering is added to it, not swapped for it.
	it("still counts the strikes out loud", () => {
		const tracker = new LoopDetectionTracker();
		tracker.inspect(edit);
		tracker.noteOutcome(false, true);

		expect(warn(tracker, 1)[0]).toContain("strikes left");
	});
});

/**
 * The restore/read/edit carousel.
 *
 * Measured on pandorum 2026-09-18, session `1789748860618_ya4ps` (4.100.132,
 * v9-agentic on opencoti): `restore_file` → `read_files` → `editor` ten times
 * over, with byte-identical arguments on all three from the fourth round on --
 * the same 5,678-character `editor` payload twelve times, the same
 * `{"path":"manic_miner.html","revision":"original"}` ten times. **Not one
 * notice was emitted**: a scan of the session for every warning this file can
 * produce found zero.
 *
 * Each of the three guards was blind for its own reason. The barren counter
 * counts failures, and these calls *succeeded*. The consecutive counter is
 * defeated by anything in between, and there were two calls in between. And
 * the cycle counter -- the one built for exactly this -- was defeated by the
 * revision ordinal: the two results differed in three characters,
 *
 *   `manic_miner.html` is now revision #13 (136 lines)
 *   `manic_miner.html` is now revision #15 (136 lines)
 *
 * so every round looked like a new answer and reset the count to one. The
 * number that makes the message informative is the number that made the loop
 * invisible.
 */
describe("a call answered the same way but for the revision it names", () => {
	const editor = {
		name: "editor",
		input: {
			path: "manic_miner.html",
			start_line: 84,
			end_line: 97,
			new_text: "class Level {",
		},
	};
	const restore = {
		name: "restore_file",
		input: { path: "manic_miner.html", revision: "original" },
	};
	const read = {
		name: "read_files",
		input: { files: [{ path: "manic_miner.html" }] },
	};

	/** The live answers, with only the ordinal changing. */
	const editorAnswer = (revision: number) =>
		`{"query":"edit:manic_miner.html","result":"Replaced lines 84-97 ... \`manic_miner.html\` is now revision #${revision} (136 lines)"}`;
	const restoreAnswer = (revision: number) =>
		`\`manic_miner.html\` is back to the original (#1): 136 lines. That is now revision #${revision}.`;

	/**
	 * One turn of the carousel, exactly as the session ran it. The editor's own
	 * verdict is what these tests read: the other two calls have cycles of their
	 * own, and an assertion over all three passes on whichever fires first.
	 */
	function round(tracker: LoopDetectionTracker, revision: number): string {
		tracker.inspect(restore);
		tracker.noteOutcome(true, false, restoreAnswer(revision));
		tracker.inspect(read);
		// The read is answered differently every round in the live session too:
		// its output carries the same ordinal.
		tracker.noteOutcome(true, false, `136 lines, revision #${revision}`);
		const verdict = tracker.inspect(editor);
		tracker.noteOutcome(true, false, editorAnswer(revision + 1));
		return verdict.kind;
	}

	it("is a repeat, not a new answer", () => {
		const tracker = new LoopDetectionTracker();
		const kinds: string[] = [];

		for (let turn = 0; turn < 3; turn += 1) {
			kinds.push(round(tracker, 10 + turn * 2));
		}

		// The third time this editor call is sent, it has already been answered
		// the same way twice -- which is what the ordinal was hiding.
		expect(kinds).toEqual(["ok", "ok", "soft"]);
	});

	// A warning that can only ever be a warning is a warning the run can ignore
	// ten times, which is what happened. Re-running a passing test suite is the
	// case the softness protects, and an `editor` re-applying a byte-identical
	// payload is not that case: it cannot be progress, however it is answered.
	it("stops a write tool that keeps being answered the same way", () => {
		const tracker = new LoopDetectionTracker();
		const kinds: string[] = [];

		for (let turn = 0; turn < 8; turn += 1) {
			kinds.push(round(tracker, 10 + turn * 2));
		}

		expect(kinds).toContain("hard");
	});

	// The reason the cycle rule was written soft. A read re-sent after each
	// edit that keeps answering the same is sometimes a loop and sometimes a
	// check that the edit held, and nothing here can tell them apart -- so it
	// says what it sees and lets the run continue.
	it("only warns about a read that keeps answering the same", () => {
		const tracker = new LoopDetectionTracker();
		const search = { name: "grep", input: { pattern: "dPw" } };
		const kinds: string[] = [];

		for (let turn = 0; turn < 8; turn += 1) {
			kinds.push(tracker.inspect(search).kind);
			tracker.noteOutcome(true, false, "93: dPw(c,x){");
			tracker.inspect(read);
			tracker.noteOutcome(true, false, "136 lines");
		}

		expect(kinds).toContain("soft");
		expect(kinds).not.toContain("hard");
	});

	// pandorum g5tmt: the task's oracle, `.\run_game.exe manic_miner.html`, was
	// flagged as a repeat. A command answers about the workspace, so running it
	// again after each edit is the job -- whether it passes, fails, or prints
	// the same thing every time.
	it("leaves a command alone however often it is run", () => {
		const tracker = new LoopDetectionTracker();
		const oracle = {
			name: "run_commands",
			input: { commands: [".\\run_game.exe manic_miner.html"] },
		};
		const kinds: string[] = [];

		for (let turn = 0; turn < 8; turn += 1) {
			kinds.push(tracker.inspect(oracle).kind);
			tracker.noteOutcome(false, false, '{"ok":false}');
			kinds.push(tracker.inspect(oracle).kind);
			tracker.noteOutcome(true, false, '{"ok":false}');
			tracker.inspect(read);
			tracker.noteOutcome(true, false, "136 lines");
		}

		expect(new Set(kinds)).toEqual(new Set(["ok"]));
	});

	it("still lets a command break another call's run of repeats", () => {
		const tracker = new LoopDetectionTracker();
		const oracle = { name: "run_commands", input: { commands: ["npm test"] } };

		tracker.inspect(editor);
		tracker.noteOutcome(true);
		tracker.inspect(oracle);
		tracker.noteOutcome(true);

		expect(tracker.inspect(editor).kind).toBe("ok");
	});
});

describe("describeRepeatedCall", () => {
	it("names the tool and quotes its arguments, each string cut short", () => {
		const text = describeRepeatedCall("editor", {
			path: "manic_miner.html",
			start_line: 94,
			new_text: "x".repeat(200),
		});
		expect(text).toContain(
			'`editor` {path: "manic_miner.html", start_line: 94, new_text: "',
		);
		expect(text).toContain("…");
		expect(text.length).toBeLessThan(140);
	});

	it("flattens whitespace and says when there are no arguments", () => {
		expect(describeRepeatedCall("grep", { pattern: "a\n\n  b" })).toBe(
			'`grep` {pattern: "a b"}',
		);
		expect(describeRepeatedCall("list", undefined)).toBe(
			"`list` with no arguments",
		);
	});
});

// "Failed every time, the arguments have not changed, so neither will the
// result" is about the file as it was. A write the tracker does not see -- a
// shell `sed -i`, a rollback, the user -- made it false, and the call that
// would now have worked was stopped.
describe("a verdict on a call whose file has since changed", () => {
	async function withFile(run: (root: string) => Promise<void>) {
		const fs = await import("node:fs/promises");
		const os = await import("node:os");
		const path = await import("node:path");
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "loop-stamp-"));
		try {
			await fs.writeFile(path.join(root, "game.js"), "let a = 1;\n");
			await run(root);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	}
	const failing = {
		name: "editor",
		input: { path: "game.js", old_text: "let b = 2;", new_text: "let b = 3;" },
	};
	const elsewhere = { name: "read_files", input: { paths: ["other.js"] } };

	function failOnce(tracker: LoopDetectionTracker) {
		const verdict = tracker.inspect(failing);
		tracker.noteOutcome(false);
		tracker.inspect(elsewhere);
		tracker.noteOutcome(true);
		return verdict;
	}

	it("judges the call afresh once the file it names has changed", async () => {
		await withFile(async (root) => {
			const fs = await import("node:fs/promises");
			const tracker = new LoopDetectionTracker(undefined, { root });
			for (let attempt = 0; attempt < 6; attempt += 1) {
				failOnce(tracker);
			}
			expect(tracker.inspect(failing).kind).toBe("hard");
			tracker.noteOutcome(false);

			// The text the call looks for is put there by something else.
			await fs.writeFile(`${root}/game.js`, "let a = 1;\nlet b = 2;\n");

			expect(tracker.inspect(failing).kind).toBe("ok");
		});
	});

	it("still stops the same call on the same file", async () => {
		await withFile(async (root) => {
			const tracker = new LoopDetectionTracker(undefined, { root });
			for (let attempt = 0; attempt < 6; attempt += 1) {
				failOnce(tracker);
			}
			const verdict = tracker.inspect(failing);
			expect(verdict.kind).toBe("hard");
			expect(verdict.message).toContain("failed every time");
		});
	});
});
