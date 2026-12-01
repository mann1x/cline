import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createShellTool } from "./definitions";
import { createShellExecutor } from "./executors/bash";
import {
	collapseCarriageReturns,
	keySequence,
	normalizeKeyName,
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
