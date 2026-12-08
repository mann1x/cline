import { describe, expect, it } from "vitest";
import { describeInteractiveStart } from "./interactive-start-check";

const refused = (command: string) =>
	describeInteractiveStart(command) !== undefined;

describe("commands that would wait at an interpreter's prompt", () => {
	it("refuses the pandorum command and names what it started", () => {
		// 2026-12-08: meant as "run Python on this file"; it left an
		// interactive Python in the terminal.
		const command =
			"cd c:\\Users\\manni\\source\\repos\\test && (for /s %i in (manic_miner.html) do @echo %~xi) 2>nul; python - 'c:\\Users\\manni\\source\\repos\\test\\manic_miner.html'";
		const refusal = describeInteractiveStart(command);
		expect(refusal).toContain("`python -` starts an interactive interpreter");
		expect(refusal).toContain('`python -c "..."`');
	});

	it("refuses a bare interpreter and the interactive flag", () => {
		for (const command of [
			"python",
			"python3",
			"python3.14",
			"py",
			"py -3.12",
			"C:\\Python314\\python.exe",
			"& python -",
			"node",
			"node -",
			"node --interactive",
			"python -i script.py",
			"ipython",
			"cd src && python",
		]) {
			expect(refused(command), command).toBe(true);
		}
	});

	it("runs scripts, inline code, modules and print-and-exit options", () => {
		for (const command of [
			"python script.py",
			"python -u script.py --flag",
			'python -c "print(1)"',
			"python -c 'import sys; print(sys.version)'",
			"python -m pip install x",
			"python -W ignore script.py",
			"python --version",
			"py -0p",
			"py --list",
			'node -e "console.log(1)"',
			"node --require ts-node/register app.ts",
			"node app.js",
			"pip install python",
			"echo python",
			"Get-Command python",
		]) {
			expect(refused(command), command).toBe(false);
		}
	});

	it("leaves an interpreter alone when its input comes from a file or a pipe", () => {
		for (const command of [
			"python - < script.py",
			"python -<script.py",
			"cat script.py | python -",
			"Get-Content script.py | python -",
			"echo print(1) | python",
		]) {
			expect(refused(command), command).toBe(false);
		}
	});
});
