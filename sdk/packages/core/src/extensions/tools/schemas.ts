/**
 * Zod Schemas for Default Tool Inputs
 *
 * These schemas define the input structure for each default tool
 * and are used for both validation and JSON Schema generation.
 */

import { EDITOR_FILE_PATH_ARG } from "@cline/shared";
import { z } from "zod";

export const INPUT_ARG_CHAR_LIMIT = 6000;

/**
 * Character ceiling for a single `editor` payload.
 *
 * Higher than the shared limit because an edit is not a shell command: the
 * text is a region of a file, and its size is set by the file rather than by
 * how concise the model is being. Measured on a 156-message session — a
 * class-body replacement came to 6,407 characters and was refused for being
 * 407 over, which cost a re-read and several follow-up edits to say the same
 * thing. The guard is still here to catch a runaway payload; it should not be
 * catching ordinary work.
 */
export const DEFAULT_EDITOR_ARG_CHAR_LIMIT = 32_000;

/**
 * Resolve the ceiling, allowing a deployment to move it.
 *
 * The number that actually constrains an edit is the per-turn output cap, and
 * that is a property of the model, not of this file. At a 32,000-token cap with
 * 16,000 reserved for thinking there is roughly 41,000 characters of room for
 * the reply, so a 16,000-character ceiling was leaving most of the budget
 * unusable; a smaller local model may want it lower again. Read once at module
 * load — the value is interpolated into the tool description the model reads,
 * so it cannot be allowed to change underneath a running session and leave the
 * prompt describing a limit that is no longer enforced.
 *
 * Anything unparseable, zero or negative falls back to the default rather than
 * disabling the guard: a typo in an environment variable should not silently
 * remove a safety limit.
 */
function resolveEditorArgCharLimit(): number {
	const raw = process.env.CLINE_EDITOR_ARG_CHAR_LIMIT?.trim();
	if (!raw) {
		return DEFAULT_EDITOR_ARG_CHAR_LIMIT;
	}
	const parsed = Number(raw);
	if (!Number.isFinite(parsed) || parsed <= 0) {
		return DEFAULT_EDITOR_ARG_CHAR_LIMIT;
	}
	return Math.floor(parsed);
}

export const EDITOR_ARG_CHAR_LIMIT = resolveEditorArgCharLimit();

/**
 * A boolean that also accepts the string a model actually sends.
 *
 * Measured: a model called `read_files` with
 * `{path, start_line: "108", end_line: "108", line_numbers: "false"}`. The
 * numbers coerced — they are `z.coerce.number()` — and the quoted boolean did
 * not, so the whole union failed and the tool answered `✖ Invalid input`
 * with no field named. Every boolean in this file is reachable the same way,
 * so none of them is strict.
 */
const LooseBoolean = z.preprocess((value) => {
	if (typeof value === "string") {
		const normalized = value.trim().toLowerCase();
		if (normalized === "true") {
			return true;
		}
		if (normalized === "false") {
			return false;
		}
	}
	return value;
}, z.boolean());

/**
 * Schema for read tool input
 */
const AbsolutePath = z
	.string()
	.describe("The absolute path of a text file to read content from");

export const ReadFileLineRangeSchema = z
	.object({
		// Models sometimes emit line numbers as strings; coerce so a `"3"` does not
		// reject the whole tool call. The advertised JSON Schema is unaffected.
		start_line: z.coerce
			.number()
			.int()
			.positive()
			.nullable()
			.optional()
			.describe(
				"Optional one-based starting line number to read from; use null or omit for the start of the file",
			),
		end_line: z.coerce
			.number()
			.int()
			.positive()
			.nullable()
			.optional()
			.describe(
				"Optional one-based ending line number to read through; use null or omit to read to the end of the file or the read cap, whichever comes first",
			),
	})
	.describe("Optional inclusive one-based file line range");

export const ReadFileRequestSchema = z
	.object({
		path: AbsolutePath,
		start_line: ReadFileLineRangeSchema.shape.start_line,
		end_line: ReadFileLineRangeSchema.shape.end_line,
		line_numbers: LooseBoolean.nullable()
			.optional()
			.describe(
				"Whether to prefix each line with its number. True by default, because line numbers are how you address an edit. Set false when you are going to copy text out of the result into another tool: the `123 | ` prefix is not in the file, and text pasted back with it cannot match.",
			),
	})
	.describe(
		"A file read request with optional inclusive one-based line bounds. Always include path; start_line/end_line must be on the same object as the path they apply to, never in a separate array element",
	);

/**
 * Schema for read_files tool input
 */
export const ReadFilesInputSchema = z.object({
	files: z
		.array(ReadFileRequestSchema)
		.describe(
			"Array of file read requests; each element is one file and must include path. Omit start_line/end_line or set them to null to read from the start; provide integers on the same object as the path to return only that inclusive one-based line range — never emit a range as its own array element. Reads are capped, so page through long files with start_line/end_line. Prefer this tool over running terminal command to get file content for better performance and reliability.",
		),
});

const ReadFileRangeAliasFields = {
	start_line: ReadFileLineRangeSchema.shape.start_line,
	end_line: ReadFileLineRangeSchema.shape.end_line,
};

/**
 * Tolerant per-entry schema for read requests. Some models emit the path
 * under `file_path`/`filePath` instead of `path`; normalize those aliases to
 * the canonical shape so downstream code only ever sees `path`.
 */
const LooseReadFileRequestSchema = z.union([
	ReadFileRequestSchema,
	z
		.object({ file_path: AbsolutePath, ...ReadFileRangeAliasFields })
		.transform(({ file_path, ...rest }) => ({ path: file_path, ...rest })),
	z
		.object({ filePath: AbsolutePath, ...ReadFileRangeAliasFields })
		.transform(({ filePath, ...rest }) => ({ path: filePath, ...rest })),
]);

/**
 * Union schema for read_files tool input, allowing either a single string, an array of strings, or the full object schema
 */
export const ReadFilesInputUnionSchema = z.union([
	ReadFilesInputSchema,
	LooseReadFileRequestSchema,
	z.array(LooseReadFileRequestSchema),
	z.array(z.string()),
	z.string(),
	z.object({
		files: z.array(z.union([AbsolutePath, LooseReadFileRequestSchema])),
	}),
	z.object({ files: LooseReadFileRequestSchema }),
	z.object({ files: AbsolutePath }),
	z.object({ file_paths: z.array(AbsolutePath) }),
	z.object({ file_paths: z.string() }),
	z.object({
		paths: z.array(z.union([AbsolutePath, LooseReadFileRequestSchema])),
	}),
	z.object({ paths: LooseReadFileRequestSchema }),
	z.object({ paths: z.string() }),
]);

/**
 * A string the model meant as a list.
 *
 * Measured on a live 9B session: `search_codebase` was called six times with
 * `queries` holding the *text* `["Math.random()<", "Math.random()>", ...` --
 * a JSON array, serialised, and truncated mid-way. Every string branch below
 * already accepts a lone string as one query, so that whole literal became one
 * regex, and `[` opens a character class: the tool answered
 * `Invalid regex pattern: Unterminated character class`. The model read that as
 * an escaping problem, spent a thousand tokens on backslashes, and then gave up
 * on the tool and shelled out to PowerShell -- which took the same argument the
 * same way and failed identically.
 *
 * So a string that opens with `[` is treated as what it plainly is. Parsed, it
 * becomes the list it was meant to be. Unparseable, it is refused by name
 * rather than run: a truncated array is a marshalling fault, and searching for
 * its text finds nothing while looking like a search that ran.
 *
 * The test is deliberately narrow: an opening bracket followed by a quote. A
 * regex character class (`[a-z]+`) and a shell test (`[ -f package.json ]`)
 * both open with a bracket and neither is a list, so a looser check would
 * refuse two things that work today -- which the tests below caught it doing.
 */
export function parseArrayString(
	value: string,
): { list: string[] } | { refused: string } | undefined {
	if (!/^\s*\[\s*["']/.test(value)) {
		return undefined;
	}

	const strict = readStringList(value);
	if (strict.list) {
		return { list: strict.list };
	}
	if (!strict.error) {
		// It is valid JSON and it is not a list of strings -- `["a", 3]`, say.
		// That is not this guard's business, and refusing it here would take a
		// value the schemas below still accept.
		return undefined;
	}

	// A lone backslash and a raw newline have one reading each, so taking them
	// is not a guess. `\s` in a regex is not a JSON escape and never can be, and
	// a control character inside a JSON string is not legal there either -- both
	// are the model writing a shell command into a JSON string and escaping it
	// once instead of twice.
	const normalised = readStringList(escapeWhatCouldOnlyBeLiteral(value));
	if (normalised.list) {
		return { list: normalised.list };
	}

	const single = readSingleEntry(value);
	if (single) {
		return single;
	}

	return { refused: refusal(strict.error, value) };
}

/** `JSON.parse`, narrowed to the one shape a list field can use. */
function readStringList(value: string): {
	list?: string[];
	error?: unknown;
} {
	let parsed: unknown;
	try {
		parsed = JSON.parse(value);
	} catch (error) {
		return { error };
	}
	if (
		!Array.isArray(parsed) ||
		!parsed.every((entry) => typeof entry === "string")
	) {
		return {};
	}
	const list = (parsed as string[])
		.map((entry) => entry.trim())
		.filter(Boolean);
	return list.length > 0 ? { list } : {};
}

/** The escapes JSON defines. Anything else after a backslash is not one. */
const JSON_ESCAPES = new Set(['"', "\\", "/", "b", "f", "n", "r", "t", "u"]);

/**
 * Escape the characters that could not have meant anything else.
 *
 * Walks the text in JSON's own terms and rewrites only two things inside a
 * string: a backslash that opens no valid escape, and a raw control character.
 * Neither is legal JSON, so neither can be carrying structure -- they are
 * literal text that arrived under-escaped, and writing them properly is a
 * transcription, not a repair.
 *
 * Quotes are never touched here. A bare quote *is* ambiguous: it could close
 * an entry or sit inside one, and that question is answered further down,
 * where there is only one entry and so only one answer.
 */
function escapeWhatCouldOnlyBeLiteral(value: string): string {
	let out = "";
	let inString = false;
	let index = 0;
	while (index < value.length) {
		const char = value[index];
		if (!inString) {
			if (char === '"') {
				inString = true;
			}
			out += char;
			index += 1;
			continue;
		}
		if (char === "\\") {
			const next = value[index + 1] ?? "";
			if (JSON_ESCAPES.has(next)) {
				out += char + next;
				index += 2;
				continue;
			}
			out += "\\\\";
			index += 1;
			continue;
		}
		if (char === '"') {
			inString = false;
			out += char;
			index += 1;
			continue;
		}
		const code = char.charCodeAt(0);
		if (code < 0x20) {
			out += `\\u${code.toString(16).padStart(4, "0")}`;
			index += 1;
			continue;
		}
		out += char;
		index += 1;
	}
	return out;
}

/**
 * One entry, taken as written.
 *
 * Measured: 23 of the 28 unescaped-quote failures were a single command, and
 * with no `","` anywhere there is nothing to split and so nothing to split
 * wrongly. Every quote inside belongs to the command, and the entry is exactly
 * the text between the outer quotes.
 *
 * Two conditions keep a truncated payload out. It must close with `]`, and the
 * body must not end on a lone backslash -- a command cut mid-escape ends that
 * way, and it is the one signal that separates "quoted badly" from "cut
 * short". Without it this would hand a half-written command to a shell, which
 * is the failure this whole guard exists to prevent.
 */
function readSingleEntry(
	value: string,
): { list: string[] } | { refused: string } | undefined {
	const trimmed = value.trim();
	if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) {
		return undefined;
	}
	if (/","|",\s+"/.test(value)) {
		return undefined;
	}
	const inner = trimmed.slice(1, -1).trim();
	const quote = inner[0];
	if ((quote !== '"' && quote !== "'") || !inner.endsWith(quote)) {
		return undefined;
	}
	const body = inner.slice(1, -1);
	if (/(?<!\\)\\$/.test(body)) {
		return {
			refused: `${MALFORMED_ARRAY_MESSAGE} It also ends on a lone backslash, which is what a value cut off mid-escape looks like, so it has not been run.`,
		};
	}
	const reading = readStringList(
		escapeWhatCouldOnlyBeLiteral(`["${escapeBareQuotes(body)}"]`),
	);
	return reading.list ? { list: reading.list } : undefined;
}

/** Make every quote the model did not escape into one it did. */
function escapeBareQuotes(body: string): string {
	let out = "";
	let index = 0;
	while (index < body.length) {
		const char = body[index];
		if (char === "\\" && index + 1 < body.length) {
			out += char + body[index + 1];
			index += 2;
			continue;
		}
		out += char === '"' ? '\\"' : char;
		index += 1;
	}
	return out;
}

/**
 * Say where it broke.
 *
 * The old message named truncation, which was the cause seven times in ten --
 * and the advice that followed, "send an actual array", was unfollowable for a
 * model that believed it had. One run made the same mistake 56 times. The
 * position and the text around it are the part it can act on.
 */
function refusal(error: unknown, value: string): string {
	const message = error instanceof Error ? error.message : "";
	const at = /position (\d+)/.exec(message);
	if (!at) {
		return MALFORMED_ARRAY_MESSAGE;
	}
	const position = Number(at[1]);
	const from = Math.max(0, position - 20);
	const fragment = value.slice(from, position + 20).replace(/\s+/g, " ");
	return `${MALFORMED_ARRAY_MESSAGE} It stops parsing at position ${position}, around \`${fragment}\` -- most often a quote inside an entry that needs to be written \\" , or a backslash that needs to be written \\\\.`;
}

/** What the model is told about a list it sent as text that will not parse. */
export const MALFORMED_ARRAY_MESSAGE =
	"This looks like a JSON array that was sent as a string and did not survive the trip -- it starts with `[` but does not parse. Send the field as an actual array of strings, one entry per item, rather than as text.";

/**
 * Turn one string into the list it was meant to be, or keep it as one entry.
 *
 * Shared by `search_codebase` and `run_commands`, which took the same malformed
 * argument in the same session and failed in two different ways.
 *
 * A truncated list throws rather than adding a zod issue, and the difference
 * matters inside a union: an issue only makes that one branch lose, and the
 * next branch along accepts any string — so the malformed literal would be run
 * anyway, which is the behaviour being fixed. A thrown error leaves the union
 * entirely and reaches the model as the message.
 */
export function stringToList(value: string): string[] {
	const parsed = parseArrayString(value);
	if (parsed === undefined) {
		return [value];
	}
	if ("refused" in parsed) {
		throw new Error(parsed.refused);
	}
	return parsed.list;
}

/**
 * A list field that also accepts the single value it was given instead.
 *
 * Every list-taking tool advertises `array`, and models routinely send the one
 * element bare -- `paths: "src/game.js"` for a single file. Measured across 240
 * pandorum sessions and 365 harness runs: `expected array, received string` is
 * the whole of `grep`'s format failures and a third of `awk`'s, and in every
 * case the value itself was correct.
 *
 * Built on {@link stringToList} so the three list fields agree on the hard case
 * as well as the easy one: a string that opens `["` is the model's own array
 * serialised, and a truncated one is refused by name rather than searched for
 * as literal text.
 */
export function listOrSingle(describe: string) {
	return z
		.union([z.array(z.string()), z.string().transform(stringToList)])
		.describe(describe);
}

/**
 * Schema for search_codebase tool input
 */
export const SearchCodebaseInputSchema = z.object({
	queries: z
		.array(z.string())
		.describe("Array of regex search queries to execute"),
	context_lines: z.coerce
		.number()
		.int()
		.min(0)
		.max(50)
		.nullable()
		.optional()
		.describe(
			"How many lines to show either side of each match, 0 to 50. Defaults to 2. Use 0 for just the matching lines.",
		),
	max_per_file: z.coerce
		.number()
		.int()
		.positive()
		.max(200)
		.nullable()
		.optional()
		.describe(
			"How many matches to report per file. Defaults to 1, which is right for finding *which* files mention something. Raise it when you need every occurrence within one file — how many times a name appears, and where each one is, up to 200.",
		),
});

/** The two tuning fields, shared by every object shape below. */
const SearchOptionFields = {
	context_lines: SearchCodebaseInputSchema.shape.context_lines,
	max_per_file: SearchCodebaseInputSchema.shape.max_per_file,
};

/**
 * Union schema for search_codebase tool input, allowing either a single string,
 * an array of strings, or the full object schema.
 *
 * `query` is accepted alongside `queries` because the tool teaches the singular
 * itself: every result comes back as `{ query, result, success }`, and the tool
 * description says so in as many words. Measured on a live session, a model that
 * had read its own search results then sent `{"query":"SpectatorSelectionCard"}`
 * and got `✖ Invalid input` — a union that matches no branch names no field, so
 * it retried the same shape twice more before giving up on the tool. `read_files`
 * already takes `path`, `file_path`, `filePath`, `files`, `file_paths` and
 * `paths`; this one had four branches and none of them singular.
 *
 * Every branch normalises to the canonical `{ queries: string[] }`, and the two
 * option fields ride along on the object branches. They did not before: a
 * `{queries: "x", max_per_file: 10}` matched the bare `{queries: string}` branch,
 * which stripped the unknown key, so the search silently ran at the default of
 * one match per file.
 */
export const SearchCodebaseUnionInputSchema = z
	.union([
		SearchCodebaseInputSchema,
		z.array(z.string()).transform((queries) => ({ queries })),
		z.string().transform((query) => ({ queries: stringToList(query) })),
		z
			.object({ queries: z.string(), ...SearchOptionFields })
			.transform(({ queries, ...rest }) => ({
				queries: stringToList(queries),
				...rest,
			})),
		z
			.object({ query: z.array(z.string()), ...SearchOptionFields })
			.transform(({ query, ...rest }) => ({ queries: query, ...rest })),
		z
			.object({ query: z.string(), ...SearchOptionFields })
			.transform(({ query, ...rest }) => ({
				queries: stringToList(query),
				...rest,
			})),
		// `{queries: [{query: "..."}]}` -- each query wrapped in an object,
		// which is what a model reaches for when the field is named `queries`
		// and it is holding one search per entry. The six branches above all
		// assumed the entries were strings, so this shape matched none of them
		// and came back as a bare `Invalid input` naming no field.
		z
			.object({
				queries: z.array(
					z.union([
						z.string(),
						z
							.object({
								query: z.string().optional(),
								pattern: z.string().optional(),
								text: z.string().optional(),
							})
							.transform(({ query, pattern, text }) => query ?? pattern ?? text)
							.refine((value): value is string => typeof value === "string"),
					]),
				),
				...SearchOptionFields,
			})
			.transform(({ queries, ...rest }) => ({ queries, ...rest })),
	])
	// Piped back through the canonical schema so the caller is handed one shape
	// rather than a six-way union it has to narrow. Every branch already produces
	// something this accepts; the pipe is what makes that a type as well as a
	// convention.
	.pipe(SearchCodebaseInputSchema);

const CommandInputSchema = z.string().describe(
	// "Within 12000 characters to avoid timeouts" was neither enforced nor
	// true: length does not make a command slow (bash audit m5).
	"The non-interactive shell command to execute. Nothing can answer a prompt, so a command that waits for input runs until it times out.",
);

export const StructuredCommandInputSchema = z.object({
	command: z
		.string()
		.min(1)
		.describe("The executable to run directly without shell parsing."),
	args: z
		.array(z.string())
		.optional()
		.describe("Optional argv list passed directly to the executable."),
});

export const StructuredCommandEntrySchema = z.union([
	CommandInputSchema,
	StructuredCommandInputSchema,
]);

export const RunCommandsInputSchema = z.object({
	commands: z
		.array(CommandInputSchema)
		.describe("Array of complete shell command strings to execute."),
	// Only meaningful when the user has configured QA credentials; the tool
	// description lists the names when there are any and says nothing when
	// there are none. Optional everywhere, because a command that spells
	// `$QA_PASSWORD` out is already asking.
	credentials: z
		.array(z.string())
		.optional()
		.describe(
			"Names of configured QA credentials these commands need, for a command that does not name them itself (a test runner reading its own environment). Values are set only for this call and are not given to you; output is masked where it contains one as written or URL-, JSON-, base64- or hex-encoded.",
		),
});

/**
 * What the model is shown: the parsing schema plus the forms that continue a
 * running command (running-commands.ts). Parsing still goes through
 * RunCommandsInputSchema, whose `commands` stays required, so an empty call
 * is refused as before.
 */
export const RunCommandsToolInputSchema = RunCommandsInputSchema.extend({
	commands: z
		.array(CommandInputSchema)
		.optional()
		.describe(
			'Array of complete shell command strings to execute. Leave out when sending "input".',
		),
	wait_seconds: z
		.number()
		.optional()
		.describe(
			"Longest wait before the call returns what the commands printed so far (default 30). A command still running then keeps running.",
		),
	colors: z
		.boolean()
		.optional()
		.describe(
			"Keep the output's colour and cursor codes, written out as text (\\e[31m), to check what a program emits. Default: removed.",
		),
	input: z
		.object({
			id: z
				.string()
				.optional()
				.describe(
					'The id a result gave a running command, such as cmd-1. Not needed with "list".',
				),
			list: z
				.boolean()
				.optional()
				.describe(
					"List the commands still running, with their ids and last output line.",
				),
			text: z
				.string()
				.optional()
				.describe(
					'Text to type, as given; no Enter is added. Add the key "enter" to submit it.',
				),
			keys: z
				.array(z.string())
				.optional()
				.describe(
					"Keys to press after the text: enter, tab, escape, up, down, left, right, backspace, space, ctrl-c, ctrl-d. ctrl-d ends the input; in a Windows terminal it is sent as Ctrl+Z then Enter, the console's end of input, and shows as ^Z.",
				),
			wait_seconds: z
				.number()
				.optional()
				.describe(
					"Longest wait for its output (default 10 after input, 30 for a plain read).",
				),
			stop: z.boolean().optional().describe("End the command."),
			colors: z
				.boolean()
				.optional()
				.describe(
					"Keep the colour and cursor codes in the output, written out as text (\\e[31m).",
				),
			screenshot: z
				.boolean()
				.optional()
				.describe(
					"Also return an image of the terminal screen as a person sees it (colours, menus, full-screen programs), if you can see images.",
				),
			window: z
				.object({
					handle: z
						.string()
						.optional()
						.describe("Which window, as listed; default the first."),
					click: z
						.array(z.number())
						.optional()
						.describe("[x, y] in the window's picture, in pixels."),
					double: z.boolean().optional().describe("Double-click."),
					right: z.boolean().optional().describe("Right-click."),
					text: z.string().optional().describe("Type this into the window."),
					keys: z
						.array(z.string())
						.optional()
						.describe(
							"Then press these: enter, tab, escape, space, backspace, delete, up, down, left, right, home, end, alt-f4, ctrl-a, ctrl-c, ctrl-s.",
						),
					close: z.boolean().optional().describe("Close the window."),
				})
				.optional()
				.describe(
					"A window the command opened (a game, an installer, an error box): {} lists them with a picture of the first; click, text/keys and close act on one, and the picture after comes back.",
				),
		})
		.optional()
		.describe(
			'Continue a command a result reported as still running, instead of "commands": read more output, send it text and keys, or stop it. {"list": true} lists the running commands.',
		),
});

const StructuredCommandsInputSchema = z.object({
	commands: z.array(StructuredCommandEntrySchema),
});

/**
 * One command, however the model chose to spell it.
 *
 * Measured live: `run_commands` answered `Invalid input` to every call in a
 * session -- for `echo` as much as for a pipeline -- and the model concluded
 * the tool was "definitively non-functional in this environment". The union
 * accepted `cmd` at the top level but not inside `commands`, and `args` only
 * as an array, so a single spelling slip failed the whole call with a message
 * that named no field.
 *
 * These are the unambiguous spellings only. Each is transformed to the
 * canonical entry so everything downstream sees one shape.
 */
const ARGV_MIN_LENGTH = 1;

const LooseCommandEntrySchema = z.union([
	CommandInputSchema,
	StructuredCommandInputSchema,
	// `args` as a single string rather than a list.
	z
		.object({ command: z.string().min(1), args: z.string() })
		.transform(({ command, args }) => ({ command, args: [args] })),
	// `cmd` inside `commands`, which the top level already accepted.
	z
		.object({
			cmd: z.string().min(1),
			args: z.union([z.array(z.string()), z.string()]).optional(),
		})
		.transform(({ cmd, args }) => ({
			command: cmd,
			...(args === undefined
				? {}
				: { args: typeof args === "string" ? [args] : args }),
		})),
	// The other names models reach for when they mean "a shell command".
	z
		.object({ shell_command: z.string().min(1) })
		.transform(({ shell_command }) => shell_command),
	z.object({ script: z.string().min(1) }).transform(({ script }) => script),
	// An argv list: first element is the executable, the rest are arguments.
	z
		.array(z.string())
		.min(ARGV_MIN_LENGTH)
		.transform((argv) => ({ command: argv[0], args: argv.slice(1) })),
]);

/**
 * Union schema for run_commands tool input. More flexible.
 */
export const RunCommandsInputUnionSchema = z.union([
	RunCommandsInputSchema,
	StructuredCommandsInputSchema,
	z.object({ commands: z.array(LooseCommandEntrySchema) }),
	// A list sent as text, before the loose entry reads the same value as one
	// shell command. The same 9B session that fed `search_codebase` a truncated
	// JSON array fed this one `["powershell -Command \"...` -- and running that
	// literal as a command is worse than refusing it, because a shell will
	// happily start something out of the first token.
	z.object({ commands: z.string() }).transform(({ commands }) => ({
		commands: stringToList(commands),
	})),
	z.object({ commands: LooseCommandEntrySchema }),
	z.array(StructuredCommandInputSchema),
	StructuredCommandInputSchema,
	z.object({ command: CommandInputSchema }),
	z.object({ cmd: CommandInputSchema }),
	// Before the loose entry, and deliberately: a bare list of strings has
	// always meant a list of shell commands, and the loose entry would read the
	// same value as one argv list. Order is the only thing separating them.
	z.array(z.string()),
	// A bare string holding a serialised list, placed before the loose entry:
	// that branch accepts any string and would read the whole literal as one
	// command. Only a string that actually parses as a JSON array of strings
	// gets here, so `[ -f file ] && ...` is still just a command.
	z
		.string()
		.refine((value) => parseArrayString(value) !== undefined)
		.transform((value) => ({ commands: stringToList(value) })),
	LooseCommandEntrySchema,
	z.string(),
]);

/**
 * Schema for a single web fetch request
 */
export const WebFetchRequestSchema = z.object({
	url: z.string().describe("The URL to fetch"),
	prompt: z.string().min(2).describe("Analysis prompt for the fetched content"),
});

/**
 * Schema for fetch_web_content tool input
 */
export const FetchWebContentInputSchema = z.object({
	requests: z
		.array(WebFetchRequestSchema)
		.describe("Array of the URLs for the web fetch requests"),
});

/**
 * What the tool will actually accept, as opposed to what it advertises.
 *
 * The advertised shape stays `{requests: [{url, prompt}]}` — one shape to
 * document, and the batching it exists for is the point. But the wrapper is
 * the single most-missed detail in this whole tool set: measured on a live
 * session, a model sent `{url, prompt}` three times, got
 * `Invalid input: expected array, received undefined → at requests` three
 * times, and never worked out what to change. `read_files` has long tolerated
 * the same slip in its own shape; this brings `fetch_web_content` in line.
 *
 * Only the unambiguous flattenings are accepted. Nothing here guesses at a
 * missing `prompt`.
 */
export const LooseFetchWebContentInputSchema = z.union([
	FetchWebContentInputSchema,
	// `{url, prompt}` — one request, sent without its wrapper.
	WebFetchRequestSchema.transform((request) => ({ requests: [request] })),
	// `{requests: {url, prompt}}` — wrapper present, array forgotten.
	z
		.object({ requests: WebFetchRequestSchema })
		.transform(({ requests }) => ({ requests: [requests] })),
	// `[{url, prompt}, ...]` — the array alone.
	z.array(WebFetchRequestSchema).transform((requests) => ({ requests })),
]);

/**
 * The names a model reaches for when it means `text`, the editor's body.
 *
 * `text` is the name the model is shown since 2026-11-20; it was `new_text`.
 * The reason is the order arguments are written in: Gemma 4's renderer sorts
 * a tool's parameters and every earlier call's arguments by name, and v9
 * writes 99% of its calls that way (2,705 of 2,744 on pandorum, 4.100.277+).
 * `start_line`, `old_text` and `path` sorted after `new_text`, so they came
 * after the long body, and `start_line` went missing in 7% of short edits and
 * 18% of 200+-line ones -- 195 refusals and 1.95M characters regenerated in
 * three weeks. Every other argument sorts before `text`. See
 * `editorNewText` in `@cline/shared` for code that reads stored calls.
 *
 * `new_text` is still taken, and is the first alias tried: older sessions,
 * other hosts' templates and models trained on it send it.
 *
 * This is a landing net kept on judgement, not on evidence: every refused
 * `editor` call in the campaign that measured it was missing its body outright
 * rather than sending it under another name. A first reading of that data said
 * otherwise and it was wrong. It stays because the cost of catching a synonym
 * is one rename and the cost of missing one is a spent turn, and a smaller
 * model is likelier to reach for the ordinary word.
 *
 * Accepting the synonym is safe in a way that repairing a payload is not, and
 * the difference is worth stating. Nothing here reconstructs a value or infers
 * intent: the schema has no `text`, `content` or `replacement` field of its
 * own, so a string under one of those names has exactly one thing it can be,
 * and it arrived whole. A `new_text` that was cut short still fails, as it
 * must — a call truncated mid-value patched up and executed writes the
 * fragment over the file it names, and says nothing.
 *
 * `new_text` wins wherever both are present: a model that sent the real
 * argument meant it, and a stray `text` beside it is not a vote.
 */
const NEW_TEXT_ALIASES = ["new_text", "content", "replacement"] as const;

export function withNewTextAlias(value: unknown): unknown {
	if (value == null || typeof value !== "object" || Array.isArray(value)) {
		return value;
	}
	const input = value as Record<string, unknown>;
	if (typeof input.text === "string") {
		// The real argument wins; a stray alias beside it is dropped rather
		// than left for the schema to strip without a word.
		const rest = { ...input };
		for (const alias of NEW_TEXT_ALIASES) delete rest[alias];
		return rest;
	}
	for (const alias of NEW_TEXT_ALIASES) {
		if (typeof input[alias] === "string") {
			const { [alias]: aliased, ...rest } = input;
			return { ...rest, text: aliased };
		}
	}
	return value;
}

/** Arguments that address a region without saying what belongs in it. */
const EDITOR_ADDRESSING_ARGS = [
	"old_text",
	"start_line",
	"end_line",
	"start_column",
	"end_column",
	"insert_line",
	"insert_column",
	"occurrence",
	"replace_all",
] as const;

/** Arguments that belong to `read_files`, which the editor's schema drops. */
const READ_FILES_ARGS = ["files", "line_numbers"] as const;

/**
 * Say what an incomplete `editor` call was trying to be.
 *
 * "Missing required argument `new_text`" is accurate and, on the calls that
 * earn it, not enough. Measured across eleven runs, six `editor` calls were
 * refused for a missing argument and five of them had addressed a region and
 * sent no body: the model was deleting a range and had no reason to think a
 * deletion needed a replacement to be spelled out. The sixth carried
 * `line_numbers` — a `read_files` argument — and was a read wearing the wrong
 * envelope, which the refusal, complaining only about `new_text`, hid.
 *
 * Every line here is read off the arguments that arrived. Nothing is guessed,
 * and in particular no path is ever proposed: the tool that fills in the file
 * a model forgot to name is the tool that edits the wrong one.
 */
export function describeEditorArgumentGap(value: unknown): string | null {
	if (value == null || typeof value !== "object" || Array.isArray(value)) {
		return null;
	}
	const input = value as Record<string, unknown>;
	const has = (key: string) => input[key] !== undefined && input[key] !== null;
	const notes: string[] = [];

	if (!has("text") && !has("new_text") && EDITOR_ADDRESSING_ARGS.some(has)) {
		notes.push(
			'`text` is what goes into the region you addressed, and every form of this call needs it — a deletion included. To delete that region rather than replace it, send `text: ""`.',
		);
	}
	if (!has(EDITOR_FILE_PATH_ARG)) {
		notes.push(
			"`file_path` is the one file this call edits. It is not carried over from an earlier call and is never inferred, so a call without it is not aimed at anything.",
		);
	}
	// pandorum otpes, 2026-11-25: `editor` with `revision: "original"` and no
	// `text`, to put the file back after two whole-class rewrites went wrong.
	// The answer named only the missing `text`, and the run ended there; the
	// tool that does it is one call away.
	if (has("revision")) {
		const revision =
			typeof input.revision === "string" || typeof input.revision === "number"
				? JSON.stringify(input.revision)
				: '"original"';
		notes.push(
			`\`revision\` is not an argument of \`editor\`, which only writes the \`text\` you send. To put a version of the file back whole, call \`restore_file\` with \`path\` and \`revision: ${revision}\`; to see it first without changing anything, \`read_files\` with that \`revision\`.`,
		);
	}
	const readArgs = READ_FILES_ARGS.filter(has);
	if (readArgs.length > 0) {
		const names = readArgs.map((arg) => `\`${arg}\``).join(" and ");
		notes.push(
			`${names} ${readArgs.length === 1 ? "is an argument" : "are arguments"} of \`read_files\`, not of \`editor\`, and ${readArgs.length === 1 ? "was" : "were"} dropped here. If you meant to look at that range rather than change it, call \`read_files\`.`,
		);
	}
	return notes.length > 0 ? notes.join("\n") : null;
}

/**
 * Schema for editor tool input
 */
export const EditFileInputSchema = z
	.object({
		path: z
			.string()
			.min(1)
			.describe("The absolute path for the action to be performed on"),
		old_text: z
			.string()
			.nullable()
			.optional()
			.describe(
				`Exact text to replace (must match exactly once). Only without start_line/end_line: with line numbers, the lines already say what is replaced, so leave this out. Keep this at or below ${EDITOR_ARG_CHAR_LIMIT} characters; a match string approaching that length means you are retyping the file, so address the region with start_line/end_line instead.`,
			),
		new_text: z
			.string()
			.describe(
				`What the addressed lines, text or position become; the whole content when creating a file. Every call needs it; "" deletes. Keep this at or below ${EDITOR_ARG_CHAR_LIMIT} characters for an edit. A whole-file write has no limit: start_line: 1 with end_line at or past the end of the file, or text alone for a file that does not exist yet.`,
			),
		// See start_line above: coerced so a stringified line number still applies.
		insert_line: z.coerce
			.number()
			.int()
			.nullable()
			.optional()
			.describe(
				"Positive one-based line to insert before: the text is added and nothing is replaced. Use line_count + 1 to append at the end of the file.",
			),
		start_line: z.coerce
			.number()
			.int()
			.nullable()
			.optional()
			.describe(
				"First line to replace, one-based. Always send it with end_line: the two name the lines text replaces, both inclusive (for one line, both are that line). Use lines when the text to replace is long, minified or repeated: a line number is unambiguous where an exact match is not.",
			),
		end_line: z.coerce
			.number()
			.int()
			.nullable()
			.optional()
			.describe(
				"Last line to replace, inclusive. Always send it with start_line. A number at or past the end of the file means through the end of the file, so you never need the exact count.",
			),
		start_column: z.coerce
			.number()
			.int()
			.nullable()
			.optional()
			.describe(
				"Optional positive one-based first character to replace on start_line. Diagnostics report a column, so this is the unit for a one-character fix on a long or minified line: nothing else on the line is retyped or at risk. Columns are counted the way those diagnostics count them, in UTF-16 units: a character outside the Basic Multilingual Plane, such as an emoji, takes two.",
			),
		end_column: z.coerce
			.number()
			.int()
			.nullable()
			.optional()
			.describe(
				"Optional positive one-based last character to replace, inclusive, on end_line. Defaults to start_column, so start_column on its own replaces exactly that one character.",
			),
		insert_column: z.coerce
			.number()
			.int()
			.nullable()
			.optional()
			.describe(
				"Optional positive one-based column on insert_line. When provided, text is inserted *before* that character on the existing line rather than as a new line; use line_length + 1 to append at the end of the line. This is how you add a single missing bracket without touching the rest of the line.",
			),
		occurrence: z.coerce
			.number()
			.int()
			.nullable()
			.optional()
			.describe(
				"Which occurrence of old_text to replace when it appears more than once, one-based in file order. Omit when old_text is unique. Cannot be combined with replace_all.",
			),
		replace_all: LooseBoolean.nullable()
			.optional()
			.describe(
				"Replace every occurrence of old_text instead of requiring exactly one. Cannot be combined with occurrence.",
			),
	})
	.describe(
		"Edit a text file: replace lines start_line..end_line with text, replace old_text with text, insert text at insert_line, or create a missing file from text. Prefer using this tool for file edits over shell commands.",
	);

/**
 * The editor's arguments as the model is shown them and writes them.
 *
 * The same arguments as {@link EditFileInputSchema}, with the file named
 * `file_path` rather than `path` and listed first. `file_path` sorts before
 * `new_text`, which `path` did not, and a template that renders a call's
 * arguments by name puts it there: see `editorFilePath` in `@cline/shared`
 * for the runs this comes from. The executor still takes `path`;
 * {@link toEditFileInput} is the one place the two meet.
 */
export const EditorToolInputSchema = z
	.object({
		[EDITOR_FILE_PATH_ARG]: EditFileInputSchema.shape.path,
		...EditFileInputSchema.omit({ path: true, new_text: true }).shape,
		// Last, and named to sort last: see `withNewTextAlias`.
		text: EditFileInputSchema.shape.new_text,
	})
	.describe(EditFileInputSchema.description ?? "");

export type EditorToolInput = z.infer<typeof EditorToolInputSchema>;

/**
 * A call that names its file with the old `path` is still aimed at that
 * file. Applied before validation, like {@link withNewTextAlias}, so the
 * schema the model is shown names one argument. `file_path` wins when both
 * are present.
 */
export function withFilePathAlias(value: unknown): unknown {
	if (value == null || typeof value !== "object" || Array.isArray(value)) {
		return value;
	}
	const input = value as Record<string, unknown>;
	if (!("path" in input)) {
		return value;
	}
	const { path, ...rest } = input;
	return rest[EDITOR_FILE_PATH_ARG] === undefined
		? { ...rest, [EDITOR_FILE_PATH_ARG]: path }
		: rest;
}

export function toEditFileInput(input: EditorToolInput): EditFileInput {
	const { file_path, text, ...rest } = input;
	return { path: file_path, ...rest, new_text: text };
}

/**
 * Schema for apply_patch tool input
 */
export const ApplyPatchInputSchema = z
	.object({
		input: z
			.string()
			.min(1)
			.describe(
				"The freeform apply_patch payload in the canonical patch grammar (e.g *** Begin Patch, *** Update File:, @@, and *** End Patch).",
			),
	})
	.describe(
		"Modify or create a text file by applying patches using the canonical apply_patch diff grammar. Prefer sending the patch body directly rather than wrapping it in shell syntax. IMPORTANT: large patches can time out, so use small chunks and multiple calls when possible.",
	);
export const ApplyPatchInputUnionSchema = z.union([
	ApplyPatchInputSchema,
	z.string(),
]);

/**
 * Schema for skills tool input
 */
export const SkillsInputSchema = z.object({
	skill: z.string().min(1).describe("Name of the skill to execute."),
	args: z
		.string()
		.nullable()
		.optional()
		.describe("Arguments for the skill; use null when omitted"),
});

/**
 * Schema for ask_followup_question tool input
 */
export const AskQuestionInputSchema = z.object({
	question: z
		.string()
		.min(1)
		.describe(
			'The single question to ask the user. E.g. "How can I help you?"',
		),
	options: z
		.array(z.string().min(1))
		.min(2)
		.max(5)
		.describe(
			"Array of 2-5 user-selectable answer options for the single question. List the one you would pick first and end it with ' (recommended)'; mark none only when the choice turns on the user's taste or on something only they know.",
		),
});

export const SubmitInputSchema = z.object({
	summary: z
		.string()
		.min(10)
		.describe(
			"Summarization of the investigation, steps taken, and resolution status to submit at the end of the session. Before submitting, re-read the task requirements together with any provided tests or assertions, and confirm from your own tool output — not from assumption — that your solution produces the expected results at the expected file locations.",
		),
	verified: z
		.boolean()
		.describe(
			`Have you verified that the issue is resolved to the best of your knowledge, including updating and creating all the requested files and items? 'True' if you have completed the investigation and gathered concrete evidence that every requirement is met.\n'False' if you have done all you can but cannot resolve the issue or if you are stuck and cannot proceed further.\nIMPORTANT: verify by EXECUTION, not by assumption. Before setting 'true' you must have observed evidence in this session that your solution works:\n- If the task provides or references specific tests, run those exact test(s) and include the passing output in your reasoning. If they still fail, revise and re-run.\n- If no tests are provided, construct your own check: actually run the program, script, or command you produced; confirm every required output file exists at the exact path requested; and confirm its contents match the required format, data types, and values. Read the output back as evidence.\nPhrases like "assume it works", "should be correct", or "probably fine" are NOT verification. Do NOT set 'true' unless your tool output shows the requirements are met; if you cannot obtain such evidence, set 'false'.`,
		),
});

/**
 * Schema for the grep tool input.
 *
 * The flag names are spelled out rather than carried as `-i`/`-v`/`-E`, because
 * a model reading the schema has to guess what a single letter means and a
 * wrong guess here silently changes which lines come back.
 */
export const GrepInputSchema = z.object({
	pattern: z.string().describe("The pattern to search for."),
	paths: z
		.array(z.string())
		.optional()
		.describe(
			"Files or directories to search. Defaults to the workspace root, searched recursively.",
		),
	ignore_case: z.boolean().optional().describe("Match without regard to case."),
	invert: z
		.boolean()
		.optional()
		.describe("Return the lines that do NOT match."),
	fixed: z
		.boolean()
		.optional()
		.describe(
			"Treat the pattern as literal text rather than a regular expression.",
		),
	word: z.boolean().optional().describe("Match whole words only."),
	extended: z
		.boolean()
		.optional()
		.describe(
			"Read the pattern as an extended regular expression (ERE). Without this it is a basic one (BRE), where `+ ? ( ) { } |` are literal characters.",
		),
	count: z
		.boolean()
		.optional()
		.describe("Report how many lines matched per file instead of the lines."),
	files_with_matches: z
		.boolean()
		.optional()
		.describe("Report only the names of the files that contain a match."),
	line_numbers: z
		.boolean()
		.optional()
		.describe("Prefix each line with its number. On unless set to false."),
	context: z.coerce
		.number()
		.int()
		.min(0)
		.max(50)
		.optional()
		.describe(
			"How many lines of context to show either side of a match, 0 to 50. A wide window fills the output budget quickly; past that, read the file instead.",
		),
	max_count: z.coerce
		.number()
		.int()
		.positive()
		.optional()
		.describe("Stop after this many matching lines per file."),
});

/**
 * Schema for the sed tool input.
 */
export const SedInputSchema = z.object({
	script: z
		.string()
		.describe(
			"The sed script, e.g. `s/foo/bar/g`, `/^debug/d`, or `2,5s/^/# /`. Several commands may be separated by newlines or `;`.",
		),
	files: z
		.array(z.string())
		.min(1)
		.describe("The files to run the script over."),
	in_place: z
		.boolean()
		.optional()
		.describe(
			"Write the result back to each file. Without this the result is only printed, which is the way to check a script before committing to it.",
		),
	quiet: z
		.boolean()
		.optional()
		.describe(
			"Print only what the script explicitly prints, as `sed -n` does. Without it sed prints every line as well, so `12p` gives the whole file with line 12 twice; to show some lines, set this.",
		),
	extended: z
		.boolean()
		.optional()
		.describe(
			"Read addresses and `s///` patterns as extended regular expressions (ERE). Without this they are basic ones (BRE).",
		),
});

/**
 * Schema for the awk tool input.
 */
export const AwkInputSchema = z.object({
	program: z
		.string()
		.describe(
			"The awk program, e.g. `{print $1}` or `NR>1 {sum+=$2} END {print sum}`.",
		),
	files: z
		.array(z.string())
		.optional()
		.describe(
			"The files to run over. A program with only a BEGIN block needs none.",
		),
	field_separator: z
		.string()
		.optional()
		.describe("The input field separator, as `awk -F` sets it."),
	variables: z
		.record(z.string(), z.string())
		.optional()
		.describe("Variables to pre-set, as `awk -v name=value` sets them."),
});

// =============================================================================
// Type Definitions (derived from Zod schemas)
// =============================================================================

/**
 * Input for the grep tool
 */
export type GrepToolInput = z.infer<typeof GrepInputSchema>;

/**
 * Input for the sed tool
 */
export type SedToolInput = z.infer<typeof SedInputSchema>;

/**
 * Input for the awk tool
 */
export type AwkToolInput = z.infer<typeof AwkInputSchema>;

/**
 * Input for a single file read request
 */
export type ReadFileRequest = z.infer<typeof ReadFileRequestSchema>;

/**
 * Input for the read_files tool
 */
export type ReadFilesInput = z.infer<typeof ReadFilesInputSchema>;

/**
 * Input for the search_codebase tool
 */
export type SearchCodebaseInput = z.infer<typeof SearchCodebaseInputSchema>;

/**
 * Input for the run_commands tool
 */
export type RunCommandsInput = z.infer<typeof RunCommandsInputSchema>;
export type StructuredCommandInput = z.infer<
	typeof StructuredCommandInputSchema
>;

/**
 * Web fetch request parameters
 */
export type WebFetchRequest = z.infer<typeof WebFetchRequestSchema>;

/**
 * Input for the fetch_web_content tool
 */
export type FetchWebContentInput = z.infer<typeof FetchWebContentInputSchema>;

/**
 * Input for the editor tool
 */
export type EditFileInput = z.infer<typeof EditFileInputSchema>;

/**
 * Input for the apply_patch tool
 */
export type ApplyPatchInput = z.infer<typeof ApplyPatchInputSchema>;

/**
 * Input for the skills tool
 */
export type SkillsInput = z.infer<typeof SkillsInputSchema>;

/**
 * Input for the ask_followup_question tool
 */
export type AskQuestionInput = z.infer<typeof AskQuestionInputSchema>;

/**
 * Input for the submit and exit tool
 */
export type SubmitInput = z.infer<typeof SubmitInputSchema>;

/**
 * What `grep`, `sed` and `awk` accept, as against what they advertise.
 *
 * The advertised shape keeps `array`, because that is the shape that batches.
 * These wrappers only widen the door: the one field each of them gets wrong is
 * the file list, and it is always wrong the same way. Every other field is the
 * canonical schema's own, so the parsed output is the canonical type already --
 * no pipe back through it, which `z.coerce` fields make ill-typed anyway.
 */
/**
 * `patterns` or `queries` in place of `pattern`.
 *
 * `search_codebase` takes `queries` and `read_files` takes `files`, so a model
 * writes the plural here too: three calls in two sessions on pandorum,
 * 2026-10-10 (onak1, xkuuh), each answered "Missing required argument
 * `pattern`". One entry is the pattern. Several are alternatives, which only
 * an extended expression can say, so they are joined with `|` and read as
 * one. With `fixed` each is literal text: its syntax characters are escaped
 * and the list is searched as alternatives all the same.
 */
function pluralGrepPattern(input: unknown): unknown {
	if (input === null || typeof input !== "object" || Array.isArray(input)) {
		return input;
	}
	const args = input as Record<string, unknown>;
	if (typeof args.pattern === "string") {
		return input;
	}
	const plural = args.patterns ?? args.queries;
	const list = (typeof plural === "string" ? [plural] : plural) as unknown;
	if (
		!Array.isArray(list) ||
		list.length === 0 ||
		!list.every((entry) => typeof entry === "string" && entry.length > 0)
	) {
		return input;
	}
	if (list.length === 1) {
		return { ...args, pattern: list[0] };
	}
	if (args.fixed === true) {
		return {
			...args,
			pattern: list
				.map((entry: string) => entry.replace(/[.[\]\\*^$+?(){}|]/g, "\\$&"))
				.join("|"),
			extended: true,
			fixed: false,
		};
	}
	return { ...args, pattern: list.join("|"), extended: true };
}

export const GrepInputUnionSchema = z.preprocess(
	pluralGrepPattern,
	GrepInputSchema.extend({
		paths: listOrSingle(
			"Files or directories to search. Defaults to the workspace root, searched recursively.",
		).optional(),
	}),
);

export const SedInputUnionSchema = SedInputSchema.extend({
	files: listOrSingle("The files to transform."),
});

export const AwkInputUnionSchema = AwkInputSchema.extend({
	files: listOrSingle("The files to read.").optional(),
});

/**
 * Schema for the extract_document tool input.
 *
 * Every optional field takes `null` as well as absence: models send
 * `"range": null` for "no range", and a strict optional would fail the whole
 * call on it.
 */
export const ExtractDocumentInputSchema = z.object({
	path: z
		.string()
		.min(1)
		.max(INPUT_ARG_CHAR_LIMIT)
		.describe(
			"The document to read: an absolute path, or one relative to the workspace root.",
		),
	format: z
		.enum(["markdown", "text"])
		.nullable()
		.optional()
		.describe(
			'"markdown" (default) keeps headings, lists, tables and picture links; "text" is the words only.',
		),
	range: z
		.string()
		.max(200)
		.nullable()
		.optional()
		.describe(
			'Which pages (PDF), slides (PPTX, ODP), sheets (XLSX, ODS) or chapters (EPUB, MOBI, AZW3, FB2) to read, one-based: "1-5", "3", "1-5,9,12-". Omit to read the whole document.',
		),
	images: z
		.enum(["files", "inline", "none"])
		.nullable()
		.optional()
		.describe(
			'"files" (default) writes the pictures to an images folder beside the text and links them from it; "inline" does that and also attaches the first few to this result, for a model that can see images; "none" skips pictures.',
		),
	output_dir: z
		.string()
		.max(INPUT_ARG_CHAR_LIMIT)
		.nullable()
		.optional()
		.describe(
			"Where to write the text and pictures, inside the workspace. Omit for .cline/extracted/<document name>/; set it only when the user asks for another place.",
		),
	password: z
		.string()
		.max(1000)
		.nullable()
		.optional()
		.describe(
			"The password of an encrypted PDF or Office document, when the user has given one.",
		),
	ocr: z
		.enum(["auto", "tesseract", "vision", "none"])
		.nullable()
		.optional()
		.describe(
			'How scanned PDF pages are read: "auto" (default) uses the user\'s setting; "tesseract" recognizes text on this machine; "vision" asks the vision model, which reads handwriting and complex layouts better; "none" skips it.',
		),
	ocr_languages: z
		.string()
		.max(200)
		.nullable()
		.optional()
		.describe(
			'tesseract language codes for the scanned pages, such as "eng+deu"; omit for the user\'s setting.',
		),
	describe_images: z
		.boolean()
		.nullable()
		.optional()
		.describe(
			"Have the vision model describe each extracted picture, into images/index.json and the alt text; omit for the user's setting.",
		),
	max_chars: z.coerce
		.number()
		.int()
		.min(1000)
		.max(400_000)
		.nullable()
		.optional()
		.describe(
			"How much of the text to return in this result: 1000 to 400000 characters, 60000 when omitted. The whole text is always written to the file.",
		),
});
export type ExtractDocumentInput = z.infer<typeof ExtractDocumentInputSchema>;
