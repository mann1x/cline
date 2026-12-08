import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createShellTool } from "./definitions";
import { createShellExecutor } from "./executors/bash";
import {
	collapseCarriageReturns,
	createRunningCommandsGuard,
	describeOtherRunning,
	ESCAPES_REMOVED_NOTE,
	keySequence,
	LEFT_BEHIND_MS,
	normalizeKeyName,
	RunningCommands,
	runningCommandsOf,
} from "./running-commands";
import { checkShellSyntax, describeSyntaxRefusal } from "./shell-syntax-check";
import type { ToolOperationResult } from "./types";

const posix = process.platform !== "win32";

const context = {
	sessionId: "running-commands-test",
	agentId: "agent-1",
	conversationId: "conv-1",
	iteration: 1,
};

describe("key names", () => {
	it("accepts the spellings models use", () => {
		expect(normalizeKeyName("Enter")).toBe("enter");
		expect(normalizeKeyName("return")).toBe("enter");
		expect(normalizeKeyName("ctrl+c")).toBe("ctrl-c");
		expect(normalizeKeyName("^C")).toBe("ctrl-c");
		expect(normalizeKeyName("Control-D")).toBe("ctrl-d");
		expect(normalizeKeyName("arrow_down")).toBe("down");
		expect(normalizeKeyName("Esc")).toBe("escape");
		expect(normalizeKeyName("F13")).toBeUndefined();
	});

	it("sends Enter as a newline on a pipe and a carriage return in a terminal", () => {
		expect(keySequence("enter", "pipe")).toBe("\n");
		expect(keySequence("enter", "terminal")).toBe("\r");
		expect(keySequence("up", "pipe")).toBe("\u001b[A");
	});
});

describe.runIf(posix)("syntax check", () => {
	it("refuses what bash cannot parse and says it would wait for more", async () => {
		const verdict = await checkShellSyntax("/bin/bash", 'echo "unclosed');
		const refusal = describeSyntaxRefusal(verdict);
		expect(refusal).toContain("Not run");
		expect(refusal).toContain("incomplete");
		// The line is said once, without bash's "/bin/bash: -c:" prefix.
		expect(refusal).not.toContain("-c:");
		expect(refusal).not.toMatch(/Line 1: line 1/);
	});

	it("lets a complete command through", async () => {
		expect(
			describeSyntaxRefusal(
				await checkShellSyntax("/bin/bash", "echo 'ok' | wc -c"),
			),
		).toBeUndefined();
	});

	it("says nothing about a shell it cannot ask", async () => {
		expect(
			await checkShellSyntax("/no/such/shell-xyz", "echo hi"),
		).toBeUndefined();
		expect(await checkShellSyntax("cmd.exe", "echo hi")).toBeUndefined();
	});
});

describe.runIf(posix)("a command that outlives its call", () => {
	let dir: string;
	const menu = [
		"import sys, time",
		"print('1) say hello')",
		"print('2) count to 3')",
		"print('3) quit')",
		"while True:",
		"    choice = input('Choose: ').strip()",
		"    if choice == '1': print('hello there')",
		"    elif choice == '2':",
		"        for i in range(1, 4): print(i)",
		"    elif choice == '3':",
		"        print('bye'); sys.exit(0)",
		"    else: print('no such option: ' + choice)",
	].join("\n");

	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "running-commands-"));
		writeFileSync(join(dir, "menu.py"), menu);
	});
	afterAll(() => rmSync(dir, { recursive: true, force: true }));

	const tool = () =>
		createShellTool(createShellExecutor({ shell: "/bin/bash" }), {
			cwd: dir,
			bashTimeoutMs: 60_000,
			shell: "/bin/bash",
		});
	const call = async (
		t: ReturnType<typeof tool>,
		input: unknown,
	): Promise<ToolOperationResult> =>
		(
			(await t.execute(
				input as never,
				context as never,
			)) as ToolOperationResult[]
		)[0];

	it("returns a menu at its prompt, takes choices, and reports the end", async () => {
		const t = tool();
		const started = await call(t, {
			commands: ["python3 menu.py"],
			wait_seconds: 2,
		});
		expect(started.success).toBe(true);
		expect(started.result).toContain("3) quit");
		expect(started.result).toMatch(/Choose:\s*\n\[Still running/);
		expect(started.result).toContain("Still running as cmd-1");

		const counted = await call(t, {
			input: { id: "cmd-1", text: "2", keys: ["enter"] },
		});
		expect(counted.result).toMatch(/1\n2\n3/);
		expect(counted.result).toContain("Still running as cmd-1");
		expect(counted.result).not.toContain("3) quit");

		const ended = await call(t, { input: { id: "cmd-1", text: "3\n" } });
		expect(ended.success).toBe(true);
		expect(ended.result).toContain("bye");
		expect(ended.result).toContain("The command has finished");

		const gone = await call(t, { input: { id: "cmd-1", keys: ["enter"] } });
		expect(gone.success).toBe(false);
		expect(gone.error).toContain('No running command "cmd-1"');
	}, 60_000);

	it("interrupts with ctrl-c and stops on request", async () => {
		const t = tool();
		const first = await call(t, {
			commands: ["echo start; sleep 30; echo never"],
			wait_seconds: 1,
		});
		expect(first.result).toContain("start");
		const id = /Still running as (cmd-\d+)/.exec(first.result as string)?.[1];
		expect(id).toBeDefined();
		const interrupted = await call(t, { input: { id, keys: ["ctrl-c"] } });
		expect(interrupted.result).toContain("The command has finished");
		expect(interrupted.result).not.toContain("never");

		const second = await call(t, { commands: ["sleep 30"], wait_seconds: 1 });
		const id2 = /Still running as (cmd-\d+)/.exec(second.result as string)?.[1];
		const stopped = await call(t, { input: { id: id2, stop: true } });
		expect(stopped.result).toContain("[Stopped: the command has ended.]");
		expect(stopped.success).toBe(true);
		expect(stopped.error).toBeUndefined();
		expect(stopped.result).not.toMatch(/failed|aborted/i);
	}, 60_000);

	it("gives the rest of the output when a command ends after a partial return", async () => {
		const t = tool();
		const first = await call(t, {
			commands: ["echo one; sleep 2; echo two"],
			wait_seconds: 1,
		});
		expect(first.result).toContain("one");
		expect(first.result).not.toContain("two");
		const rest = await call(t, { input: { id: "cmd-1", wait_seconds: 10 } });
		expect(rest.result).toContain("two");
		expect(rest.result).not.toMatch(/one/);
		expect(rest.result).toContain("The command has finished");
	}, 60_000);

	it("is not killed by the executor's own timeout once handed back", async () => {
		// Live test 2026-12-01: spin.py came back as still running at 29.8 s and
		// the executor's 30 s timer killed it before the model's Ctrl+C.
		const t = createShellTool(
			createShellExecutor({ shell: "/bin/bash", timeoutMs: 3_000 }),
			{ cwd: dir, bashTimeoutMs: 60_000, shell: "/bin/bash" },
		);
		const first = await call(t, {
			commands: ["sleep 6; echo late"],
			wait_seconds: 1,
		});
		const id = /Still running as (cmd-\d+)/.exec(first.result as string)?.[1];
		const rest = await call(t, { input: { id, wait_seconds: 15 } });
		expect(rest.success).toBe(true);
		expect(rest.result).toContain("late");
	}, 60_000);

	it("does not run a command the shell cannot parse", async () => {
		const t = tool();
		const refused = await call(t, { commands: ['echo "unclosed'] });
		expect(refused.success).toBe(false);
		expect(refused.error).toContain("Not run");
	});

	it("does not start an interpreter that would wait for keyboard input", async () => {
		const t = tool();
		const refused = await call(t, { commands: ["python3 - menu.py"] });
		expect(refused.success).toBe(false);
		expect(refused.error).toContain(
			"`python3 - menu.py` starts an interactive interpreter",
		);
		// Its input given another way, it runs.
		const ran = await call(t, {
			commands: ["printf 'print(6*7)' | python3 -"],
		});
		expect(ran.success).toBe(true);
		expect(ran.result).toContain("42");
	});
});

describe.runIf(posix)("the still-running line", () => {
	it("is given in full once, then as a one-line reminder", async () => {
		const t = createShellTool(createShellExecutor({ shell: "/bin/bash" }), {
			cwd: tmpdir(),
			bashTimeoutMs: 60_000,
			shell: "/bin/bash",
		});
		const run = async (input: unknown) =>
			(
				(await t.execute(
					input as never,
					context as never,
				)) as ToolOperationResult[]
			)[0].result as string;
		const first = await run({ commands: ["sleep 20"], wait_seconds: 1 });
		expect(first).toContain("If it is waiting for input");
		const id = /Still running as (cmd-\d+)/.exec(first)?.[1];
		const second = await run({ input: { id, wait_seconds: 1 } });
		expect(second).toContain(`Still running as ${id}`);
		expect(second).not.toContain("If it is waiting for input");
		expect(second.length).toBeLessThan(260);
		await run({ input: { id, stop: true } });
	}, 30_000);
});

describe("carriage-return redraws", () => {
	it("keeps only the last state of a redrawn line", () => {
		expect(
			collapseCarriageReturns("start\n\rdl  0%\rdl 50%\rdl100%\nInstall? "),
		).toBe("start\ndl100%\nInstall? ");
		expect(collapseCarriageReturns("a\r\nb\r\n")).toBe("a\nb\n");
		expect(collapseCarriageReturns("done 100%\r")).toBe("done 100%");
		expect(collapseCarriageReturns("plain")).toBe("plain");
	});
});

describe.runIf(posix)("the list form", () => {
	it("lists running commands with their last line, and says when none is", async () => {
		const t = createShellTool(createShellExecutor({ shell: "/bin/bash" }), {
			cwd: tmpdir(),
			bashTimeoutMs: 60_000,
			shell: "/bin/bash",
		});
		const run = async (input: unknown) =>
			(
				(await t.execute(
					input as never,
					context as never,
				)) as ToolOperationResult[]
			)[0];
		const empty = await run({ input: { list: true } });
		expect(empty.success).toBe(true);
		expect(empty.result).toContain("No command is running");
		const started = await run({
			commands: ["echo ready to go; sleep 20"],
			wait_seconds: 1,
		});
		const id = /Still running as (cmd-\d+)/.exec(started.result as string)?.[1];
		const listed = (await run({ input: { list: true } })).result as string;
		expect(listed).toContain(`${id}: echo ready to go; sleep 20`);
		expect(listed).toContain("last line: ready to go");
		expect(listed).toMatch(/running \d+\.\d s, quiet for/);
		const unknown = await run({ input: { id: "cmd-99", keys: ["enter"] } });
		expect(unknown.error).toContain('{"input": {"list": true}}');
		await run({ input: { id, stop: true } });
	}, 30_000);
});

describe("output a terminal would colour", () => {
	it("cuts dropped output at a line, so no partial line heads the result", () => {
		const running = new RunningCommands(60_000);
		const entry = running.start("flood", new AbortController());
		for (let line = 1; line <= 3000; line++) {
			running.append(entry, `line ${line} ${"x".repeat(16)}\n`);
		}
		const text = running.takeUnread(entry);
		const [notice, first] = text.split("\n");
		expect(notice).toMatch(
			/^\[\d+ earlier characters of output were dropped\]$/,
		);
		expect(first).toMatch(/^line \d+ x{16}$/);
		expect(text.trimEnd().endsWith("line 3000 xxxxxxxxxxxxxxxx")).toBe(true);
	});

	it("says escape codes were removed, and writes them out when asked", () => {
		const running = new RunningCommands(60_000);
		const plain = running.start("color", new AbortController());
		running.append(plain, "\u001b[31mred\u001b[0m ok\n");
		const stripped = running.takeUnread(plain);
		expect(stripped).toContain("red ok");
		expect(stripped).toContain(ESCAPES_REMOVED_NOTE);

		const colored = running.start("color", new AbortController());
		running.append(colored, "red ok\n", "\u001b[31mred\u001b[0m ok\n");
		const kept = running.takeUnread(colored, { colors: true });
		expect(kept).toBe("\\e[31mred\\e[0m ok\n");

		const none = running.start("plain", new AbortController());
		running.append(none, "nothing to strip\n");
		expect(running.takeUnread(none)).not.toContain(ESCAPES_REMOVED_NOTE);

		// The Windows console's own cursor, title and reset codes are not colour.
		const console = running.start("console", new AbortController());
		running.append(
			console,
			"PASS quick\n",
			"\u001b[?25l\u001b]0;python\u0007\u001b[2;1HPASS quick\u001b[m\u001b[?25h\n",
		);
		expect(running.takeUnread(console)).not.toContain(ESCAPES_REMOVED_NOTE);
	});

	it("waits a moment for an exit only when the wait ends close behind a line", async () => {
		const running = new RunningCommands(60_000);
		const quiet = running.start("quiet", new AbortController());
		running.append(quiet, "working\n");
		const started = Date.now();
		// A long quiet wait is not stretched by the exit grace.
		expect(
			await running.wait(quiet, {
				maxMs: 10_000,
				quietMs: 400,
				minMs: 0,
				exitGraceMs: 150,
			}),
		).toBe("quiet");
		expect(Date.now() - started).toBeLessThan(700);
		// A short one is, and an exit within it reads as finished.
		const keys = running.start("keys", new AbortController());
		running.append(keys, "all keys done\n");
		setTimeout(
			() => running.finish(keys, { query: "keys", result: "", success: true }),
			250,
		);
		expect(
			await running.wait(keys, {
				maxMs: 10_000,
				quietMs: 200,
				minMs: 0,
				exitGraceMs: 400,
			}),
		).toBe("done");
	});

	it("says why a call came back, and names the list when several commands run", () => {
		const running = new RunningCommands(60_000);
		const busy = running.start("busy", new AbortController());
		running.append(busy, "working 30\n");
		running.stillRunningLine(busy); // the first one is the full how-to
		const line = running.stillRunningLine(busy, {
			end: "max",
			waitedMs: 30_000,
		});
		expect(line).toContain("it was still printing when the 30.0 s wait ended");
		expect(line).not.toContain("lists them");
		running.start("second", new AbortController());
		expect(running.stillRunningLine(busy)).toContain(
			'2 commands are running; {"input": {"list": true}} lists them.',
		);
	});
});

describe.runIf(posix)("colours, screenshots and the end of a command", () => {
	let dir: string;
	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "running-colors-"));
		writeFileSync(
			join(dir, "color.py"),
			[
				"import sys, time",
				"print('\\x1b[31mERROR\\x1b[0m and \\x1b[32mOK\\x1b[0m', flush=True)",
				"input('Go? ')",
				"print('done', flush=True)",
				"time.sleep(1)",
			].join("\n"),
		);
	});
	afterAll(() => rmSync(dir, { recursive: true, force: true }));

	const render = vi.fn(async (_request: unknown) => ({
		data: Buffer.from("png-bytes"),
		width: 1044,
		height: 60,
	}));
	const tool = () =>
		createShellTool(createShellExecutor({ shell: "/bin/bash" }), {
			cwd: dir,
			bashTimeoutMs: 60_000,
			shell: "/bin/bash",
			createRenderDriver: () => ({ render }),
		});
	const run = async (
		t: ReturnType<typeof tool>,
		input: unknown,
		seesImages = false,
	) =>
		(await t.execute(
			input as never,
			{
				...context,
				metadata: { modelSupportsImages: seesImages },
			} as never,
		)) as unknown[];

	it("keeps colour codes when asked, and says they were removed when not", async () => {
		const plain = (await run(tool(), {
			commands: ["printf '\\033[33mwarn\\033[0m\\n'"],
		})) as ToolOperationResult[];
		expect(plain[0]?.result).toContain("warn");
		expect(plain[0]?.result).toContain(ESCAPES_REMOVED_NOTE);
		const kept = (await run(tool(), {
			commands: ["printf '\\033[33mwarn\\033[0m\\n'"],
			colors: true,
		})) as ToolOperationResult[];
		expect(kept[0]?.result).toContain("\\e[33mwarn\\e[0m");
	}, 30_000);

	it("returns the screen as an image to a model that sees, as text otherwise", async () => {
		const t = tool();
		await run(t, { commands: ["python3 color.py"], wait_seconds: 2 });
		const blind = (await run(t, {
			input: { id: "cmd-1", screenshot: true, wait_seconds: 1 },
		})) as ToolOperationResult[];
		expect(blind[0]?.result).toContain(
			"[No screenshot: you cannot see images here. The screen as text:]",
		);
		expect(blind[0]?.result).toContain("ERROR and OK");
		const seen = (await run(
			t,
			{ input: { id: "cmd-1", screenshot: true, wait_seconds: 1 } },
			true,
		)) as Array<Record<string, unknown>>;
		expect(seen[1]).toEqual({
			type: "image",
			data: Buffer.from("png-bytes").toString("base64"),
			mediaType: "image/png",
		});
		expect(String(seen[0]?.text)).toContain("[Screenshot: the terminal screen");
		const request = render.mock.calls[0]?.[0] as { html: string } | undefined;
		expect(request?.html).toContain("color: #cc0000");

		// The program prints its last line, then takes a second to exit: the
		// call waits for the exit instead of reporting it still running.
		const ended = (await run(t, {
			input: { id: "cmd-1", keys: ["enter"] },
		})) as ToolOperationResult[];
		expect(ended[0]?.result).toContain("done");
		expect(ended[0]?.result).toContain("The command has finished");
	}, 60_000);
});

describe("commands left running", () => {
	const loop =
		'$bytes = [System.IO.File]::ReadAllBytes("run_game.exe"); $out = ""; foreach($b in $bytes){ $cur += [char]$b }';

	it("names a running command that repeats the new one", () => {
		const running = new RunningCommands(60_000);
		running.start(loop, new AbortController());
		const note = describeOtherRunning(running, `${loop}; Write-Output DONE`);
		expect(note).toContain("cmd-1");
		expect(note).toContain("looks like the same work");
		expect(note).toContain('{"input": {"id": "<id>", "stop": true}}');
		expect(describeOtherRunning(running, "node check.js")).toBeUndefined();
	});

	it("names one nobody has read for a minute, whatever it runs", () => {
		// pandorum, 2026-12-07: cmd-11 was an inline loop, the next ones a script.
		const running = new RunningCommands(60_000);
		const left = running.start(loop, new AbortController());
		left.lastTouchedAt = Date.now() - LEFT_BEHIND_MS - 1_000;
		const note = describeOtherRunning(running, "& 'extract.ps1'");
		expect(note).toMatch(/cmd-1 .*not read for \d+\.\d s/);
		left.done = true;
		expect(describeOtherRunning(running, "& 'extract.ps1'")).toBeUndefined();
	});

	it("asks once per command before the turn ends", () => {
		const running = new RunningCommands(60_000);
		const guard = createRunningCommandsGuard(running);
		expect(guard()).toBeUndefined();
		running.start("npm run dev", new AbortController());
		expect(guard()).toContain("- cmd-1: npm run dev");
		expect(guard()).toBeUndefined();
		running.start("node check.js", new AbortController());
		const second = guard();
		expect(second).toContain("cmd-2");
		expect(second).not.toContain("cmd-1");
	});

	it("is reachable from the tool, through a wrapper's spread", () => {
		const t = createShellTool(createShellExecutor({ shell: "/bin/bash" }), {
			cwd: tmpdir(),
			bashTimeoutMs: 60_000,
		});
		expect(runningCommandsOf({ ...t })).toBeInstanceOf(RunningCommands);
		expect(runningCommandsOf({})).toBeUndefined();
	});
});
