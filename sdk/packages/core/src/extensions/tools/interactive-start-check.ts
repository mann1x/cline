/**
 * Commands that start an interpreter reading its program from the keyboard.
 *
 * `python -`, a bare `python` or `node`, and `python -i` all wait at a prompt
 * for someone to type. Nobody can: in a VS Code terminal the prompt holds the
 * terminal, and in a process without a terminal the interpreter reads nothing
 * and exits, having done nothing the model meant. On pandorum (2026-12-08)
 * `python - 'c:\...\manic_miner.html'` (meant as "run Python on this file")
 * left an interactive Python in the terminal; VS Code reported it as a
 * finished command, and the next eleven commands were typed into Python.
 *
 * Refused before anything runs, with the forms that do work. Input given to
 * it some other way (`python - < script.py`, `... | python -`) is left alone:
 * then the interpreter reads that, not the keyboard.
 */

/** Interpreters this knows the options of. */
type Interpreter = "python" | "node";

function interpreterOf(program: string): Interpreter | undefined {
	const name = program
		.replace(/^["']|["']$/g, "")
		.replace(/\\/g, "/")
		.split("/")
		.pop()
		?.toLowerCase()
		.replace(/\.exe$/, "");
	if (!name) return undefined;
	if (
		/^(python|pythonw)(\d+(\.\d+)*)?$/.test(name) ||
		name === "py" ||
		name === "ipython"
	) {
		return "python";
	}
	if (name === "node" || name === "nodejs") return "node";
	return undefined;
}

/** Options that take the next word as their value, which is then not the script. */
const VALUE_OPTIONS: Record<Interpreter, ReadonlySet<string>> = {
	python: new Set(["-W", "-X", "--check-hash-based-pycs"]),
	node: new Set([
		"-r",
		"--require",
		"--import",
		"--loader",
		"--experimental-loader",
		"--conditions",
		"-C",
		"--env-file",
	]),
};

/** Options that run code given on the command line, or only print and exit. */
const NON_INTERACTIVE: Record<Interpreter, ReadonlySet<string>> = {
	python: new Set([
		"-c",
		"-m",
		"-V",
		"-VV",
		"--version",
		"-h",
		"-?",
		"--help",
		"--help-all",
		"--help-env",
		"--help-xoptions",
		// The Windows launcher's listings.
		"-0",
		"-0p",
		"--list",
		"--list-paths",
	]),
	node: new Set([
		"-e",
		"--eval",
		"-p",
		"--print",
		"-v",
		"--version",
		"-h",
		"--help",
		"--check",
		"-c",
		"--test",
		"--run",
	]),
};

const INTERACTIVE: Record<Interpreter, ReadonlySet<string>> = {
	python: new Set(["-i"]),
	node: new Set(["-i", "--interactive"]),
};

/** Split into words, keeping quoted text together. Good enough for the first few words. */
function words(segment: string): string[] {
	return segment.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
}

/**
 * The simple commands of a line, with whether each reads a pipe. Quotes are
 * respected; anything subtler (subshells, here-docs) only makes this see
 * fewer commands, never more.
 */
function simpleCommands(line: string): { text: string; piped: boolean }[] {
	const out: { text: string; piped: boolean }[] = [];
	let current = "";
	let quote: string | undefined;
	let piped = false;
	const push = (nextPiped: boolean) => {
		if (current.trim()) out.push({ text: current.trim(), piped });
		current = "";
		piped = nextPiped;
	};
	for (let i = 0; i < line.length; i++) {
		const ch = line[i];
		if (quote) {
			if (ch === quote) quote = undefined;
			current += ch;
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			current += ch;
			continue;
		}
		const two = line.slice(i, i + 2);
		if (two === "&&" || two === "||") {
			push(false);
			i++;
			continue;
		}
		if (ch === ";" || ch === "\n" || ch === "&") {
			push(false);
			continue;
		}
		if (ch === "|") {
			push(true);
			continue;
		}
		current += ch;
	}
	push(false);
	return out;
}

/** What starts an interactive prompt in one simple command, or undefined. */
function interactiveStart(segment: {
	text: string;
	piped: boolean;
}): string | undefined {
	if (segment.piped) return undefined;
	const tokens = words(segment.text);
	// PowerShell's call operator: `& python -`.
	if (tokens[0] === "&") tokens.shift();
	const program = tokens[0];
	if (!program) return undefined;
	const interpreter = interpreterOf(program);
	if (!interpreter) return undefined;
	// Input from a file or a string is input; the keyboard is not asked.
	if (tokens.some((token) => token.includes("<"))) {
		return undefined;
	}
	let interactive = false;
	for (let i = 1; i < tokens.length; i++) {
		const token = tokens[i];
		if (token === "-") return `${program} -`;
		if (NON_INTERACTIVE[interpreter].has(token))
			return interactive ? `${program} -i` : undefined;
		if (INTERACTIVE[interpreter].has(token)) {
			interactive = true;
			continue;
		}
		if (token.startsWith("-")) {
			if (VALUE_OPTIONS[interpreter].has(token)) i++;
			continue;
		}
		// A script: it runs, and only `-i` keeps the prompt afterwards.
		return interactive ? `${program} -i` : undefined;
	}
	return interactive ? `${program} -i` : program;
}

/** The refusal for a command that would wait at an interpreter's prompt, or undefined. */
export function describeInteractiveStart(command: string): string | undefined {
	for (const segment of simpleCommands(command)) {
		const found = interactiveStart(segment);
		if (!found) continue;
		return (
			`Not run: \`${found}\` starts an interactive interpreter that waits for keyboard input, and nothing can type into it here. ` +
			"In a terminal it would hold the terminal at its prompt, and every later command would be typed into it instead of the shell. " +
			'To run code, pass it as a script file (`python script.py`, `node script.js`), inline (`python -c "..."`, `node -e "..."`), ' +
			"or give the interpreter its input (`python - < script.py`)."
		);
	}
	return undefined;
}
