/**
 * Default AgentTool Definitions
 *
 * Factory functions for creating the default tools.
 */

import {
	type AgentTool,
	type AgentToolContext,
	createTool,
	getDefaultShell,
	getPowerShellEdition,
	getShellKind,
	type ITelemetryService,
	noteMissingEditor,
	validateWithZod,
	zodToJsonSchema,
} from "@cline/shared";
import { captureRunCommandsTimeout } from "../../services/telemetry/core-events";
import {
	noteCommandWindows,
	runWindowRequest,
	type WindowRequest,
} from "./command-windows";
import { CommandExitError, CommandTerminationError } from "./executors/bash";
import { MAX_LINE_COUNT_SCAN } from "./executors/file-read";
import {
	MAX_COMMAND_OUTPUT_CHARS,
	MAX_LINE_CHARS,
	MAX_LONE_LINE_CHARS,
	MAX_READ_LINES,
	MAX_SEARCH_OUTPUT_CHARS,
} from "./executors/output-limits";
import { MAX_TEXT_STREAM_BYTES } from "./executors/whole-file";
import { windowDriver } from "./gui-windows";
import {
	abandonedWriteMessage,
	applySharedReadOptions,
	coalesceOrphanReadRanges,
	expandBracketedPathLists,
	formatError,
	formatReadFileQuery,
	formatRunCommandQueryPreview,
	getEditorSizeError,
	getReadFileRangeError,
	normalizeRunCommandsInput,
	TimeoutError,
	withTimeout,
} from "./helpers";
import { describeInteractiveStart } from "./interactive-start-check";
import {
	createSecretRedactor,
	describeQaCredentials,
	type QaCredential,
	qaCredentialNames,
	resolveCredentialEnv,
} from "./qa-credentials";
import type { RenderDriver } from "./render-image";
import {
	COMMAND_KEY_NAMES,
	type CommandInputWriter,
	type CommandKey,
	collapseCarriageReturns,
	describeOtherRunning,
	describeRunningCommands,
	ESCAPES_REMOVED_NOTE,
	finalTail,
	normalizeKeyName,
	RUN_COMMANDS_EXIT_GRACE_MS,
	RUNNING_COMMANDS,
	type RunningCommand,
	RunningCommands,
	showEscapes,
} from "./running-commands";
import {
	type ApplyPatchInput,
	ApplyPatchInputSchema,
	ApplyPatchInputUnionSchema,
	type AskQuestionInput,
	AskQuestionInputSchema,
	AwkInputSchema,
	AwkInputUnionSchema,
	type AwkToolInput,
	describeEditorArgumentGap,
	type EditFileInput,
	EditorToolInputSchema,
	type ExtractDocumentInput,
	ExtractDocumentInputSchema,
	type FetchWebContentInput,
	FetchWebContentInputSchema,
	GrepInputSchema,
	GrepInputUnionSchema,
	type GrepToolInput,
	LooseFetchWebContentInputSchema,
	type ReadFileRequest,
	type ReadFilesInput,
	ReadFilesInputSchema,
	ReadFilesInputUnionSchema,
	RunCommandsToolInputSchema,
	type SearchCodebaseInput,
	SearchCodebaseInputSchema,
	SearchCodebaseUnionInputSchema,
	SedInputSchema,
	SedInputUnionSchema,
	type SedToolInput,
	type SkillsInput,
	SkillsInputSchema,
	type StructuredCommandInput,
	type SubmitInput,
	SubmitInputSchema,
	toEditFileInput,
	withFilePathAlias,
	withNewTextAlias,
} from "./schemas";
import { checkShellSyntax, describeSyntaxRefusal } from "./shell-syntax-check";
import { renderTerminalScreen, terminalScreenWidth } from "./terminal-screen";
import type {
	ApplyPatchExecutor,
	AskQuestionExecutor,
	AwkExecutor,
	CreateDefaultToolsOptions,
	DefaultToolsConfig,
	EditorExecutor,
	ExtractDocumentExecutor,
	FileReadExecutor,
	GrepExecutor,
	SearchExecutor,
	SedExecutor,
	SemanticSearchExecutor,
	ShellExecutor,
	ShellToolContext,
	SkillsExecutorWithMetadata,
	ToolOperationResult,
	VerifySubmitExecutor,
	WebFetchExecutor,
} from "./types";

// =============================================================================
// Helper Functions
// =============================================================================

function getStringMetadata(
	context: AgentToolContext,
	key: string,
): string | undefined {
	const value = context.metadata?.[key];
	return typeof value === "string" ? value : undefined;
}

function captureRunCommandsTimeoutFromContext(
	telemetry: ITelemetryService | undefined,
	context: AgentToolContext,
	properties: {
		effectiveTimeoutMs: number;
		timeoutSource: "default_setting" | "configured_setting";
		commandCount: number;
		durationMs: number;
	},
): void {
	captureRunCommandsTimeout(telemetry, {
		tool_name: "run_commands",
		effective_timeout_ms: properties.effectiveTimeoutMs,
		timeout_source: properties.timeoutSource,
		command_count: properties.commandCount,
		duration_ms: properties.durationMs,
		ulid: context.sessionId,
		mode: getStringMetadata(context, "mode"),
		source: getStringMetadata(context, "source"),
		session_id: context.sessionId,
		agent_id: context.agentId,
		conversation_id: context.conversationId,
		run_id: context.runId,
		iteration: context.iteration,
		tool_call_id: context.toolCallId,
	});
}

function getHeredocDelimiter(command: string): string | undefined {
	const match = command.match(
		/(?<![<])<<-?\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_./-]+))/,
	);
	return match?.[1] ?? match?.[2] ?? match?.[3];
}

function coalesceSplitHeredocCommands(commands: string[]): string[] {
	const coalesced: string[] = [];
	for (let index = 0; index < commands.length; index += 1) {
		const command = commands[index];
		const delimiter = getHeredocDelimiter(command);
		if (!delimiter) {
			coalesced.push(command);
			continue;
		}

		const endIndex = commands.findIndex(
			(nextCommand, nextIndex) =>
				nextIndex > index && nextCommand.trim() === delimiter,
		);
		if (endIndex === -1) {
			coalesced.push(command);
			continue;
		}

		const parts = [command];
		while (index < endIndex) {
			index += 1;
			const nextCommand = commands[index];
			parts.push(nextCommand);
		}
		coalesced.push(parts.join("\n"));
	}
	return coalesced;
}

function coalesceAdjacentStringHeredocs(
	commands: Array<string | StructuredCommandInput>,
): Array<string | StructuredCommandInput> {
	const coalesced: Array<string | StructuredCommandInput> = [];
	let stringRun: string[] = [];

	const flushStringRun = () => {
		if (stringRun.length > 0) {
			coalesced.push(...coalesceSplitHeredocCommands(stringRun));
			stringRun = [];
		}
	};

	for (const command of commands) {
		if (typeof command === "string") {
			stringRun.push(command);
			continue;
		}

		flushStringRun();
		coalesced.push(command);
	}

	flushStringRun();
	return coalesced;
}

/**
 * The credentials a call asked for, off the raw input.
 *
 * Read defensively rather than through the schema because `run_commands`
 * accepts a union of nine input shapes -- a bare string, an argv list, a single
 * command object -- and only the object form can carry this field at all. A
 * model that puts it somewhere else gets no credentials rather than a
 * validation failure that loses the whole call.
 */
function readRequestedCredentials(input: unknown): string[] {
	if (typeof input !== "object" || input === null) {
		return [];
	}
	const requested = (input as { credentials?: unknown }).credentials;
	if (typeof requested === "string") {
		return [requested];
	}
	if (!Array.isArray(requested)) {
		return [];
	}
	return requested.filter((name): name is string => typeof name === "string");
}

/** A command quiet this long has probably finished printing or is waiting for input. */
const RUN_COMMANDS_QUIET_MS = 5_000;
/** How long a call waits before handing back what a command printed so far. */
const RUN_COMMANDS_DEFAULT_WAIT_MS = 30_000;
/** After input, the program usually answers at once. */
const RUN_COMMANDS_INPUT_QUIET_MS = 1_500;
const RUN_COMMANDS_INPUT_DEFAULT_WAIT_MS = 10_000;
/** A running command nobody reads or writes for this long is stopped. */
const RUN_COMMANDS_IDLE_LIMIT_MS = 10 * 60_000;

function waitLimitMs(requestedSeconds: unknown, timeoutMs: number): number {
	const requested =
		typeof requestedSeconds === "number" && Number.isFinite(requestedSeconds)
			? Math.max(1, requestedSeconds) * 1000
			: RUN_COMMANDS_DEFAULT_WAIT_MS;
	// Under a short timeout (tests, a user who set seconds) the timeout keeps
	// deciding, as it always has.
	return timeoutMs > 2_000
		? Math.min(requested, timeoutMs - 250)
		: timeoutMs + 1_000;
}

async function executeShellCommands(
	commands: Array<string | StructuredCommandInput>,
	options: {
		executor: ShellExecutor;
		cwd: string;
		context: AgentToolContext;
		timeoutMs: number;
		timeoutSource: "default_setting" | "configured_setting";
		telemetry?: ITelemetryService;
		/** QA credentials this call may draw on; see `qa-credentials.ts`. */
		credentials?: readonly QaCredential[];
		/** Names the call asked for, for a command that references none by text. */
		requestedCredentials?: readonly string[];
		/** Commands that may outlive this call; see running-commands.ts. */
		running?: RunningCommands;
		/** The shell that will run them, for the syntax check. */
		shell?: string;
		/** The call's `wait_seconds`. */
		waitSeconds?: unknown;
		/** The call's `colors`: keep escape sequences, written out. */
		colors?: boolean;
		/** Commands run in a terminal with a screen (interactive-start-check.ts). */
		terminal?: boolean;
	},
): Promise<ToolOperationResult[]> {
	const { executor, cwd, context, timeoutMs, timeoutSource, telemetry } =
		options;
	const credentials = options.credentials ?? [];
	// Built once for the call, and applied to every result rather than only to
	// the commands that received a credential. A command that was given nothing
	// can still print one -- out of a config file it read, out of a framework
	// that resolved its own environment -- and that is the leak worth catching.
	const redact = createSecretRedactor(credentials);
	const withheldNames = qaCredentialNames([...credentials]);
	const running = options.running;
	const maxWaitMs = waitLimitMs(options.waitSeconds, timeoutMs);
	// All checked before any starts, so commands still start in the order given.
	const shell = options.shell;
	const refusals = await Promise.all(
		commands.map(async (command) => {
			const text =
				typeof command === "string"
					? command
					: "args" in command
						? [command.command, ...(command.args ?? [])].join(" ")
						: command.command;
			const syntax =
				shell && (typeof command === "string" || !("args" in command))
					? describeSyntaxRefusal(await checkShellSyntax(shell, text))
					: undefined;
			// Parsed, and would then wait for keyboard input for ever.
			return (
				syntax ??
				describeInteractiveStart(text, { shell, terminal: options.terminal })
			);
		}),
	);

	return Promise.all(
		commands.map(
			async (command, commandIndex): Promise<ToolOperationResult> => {
				const startedAt = Date.now();
				// The command itself is echoed back as `query`, so a value the model
				// inlined instead of referencing would return in the transcript from
				// here even if the command printed nothing.
				const query = redact(formatRunCommandQueryPreview(command));
				const refusal = refusals[commandIndex];
				if (refusal) {
					return { query, result: "", error: refusal, success: false };
				}
				const env = resolveCredentialEnv(credentials, {
					command,
					requested: options.requestedCredentials,
				});
				// The timeout stops the command rather than only giving up on it:
				// raced alone, it reported "timed out" while the process kept
				// running and writing (automaticum audit 2026-11-08, readers 9).
				const stop = new AbortController();
				const forward = () => stop.abort(context.signal?.reason);
				if (context.signal?.aborted) forward();
				else context.signal?.addEventListener("abort", forward, { once: true });
				const stopTimer = setTimeout(
					() =>
						stop.abort(
							new TimeoutError(
								`Command timed out after ${timeoutMs}ms and was stopped`,
								timeoutMs,
							),
						),
					timeoutMs,
				);
				// Under a timeout of a couple of seconds (tests, a user who chose it)
				// the timeout decides alone, as it always did.
				const others =
					timeoutMs > 2_000 && running
						? describeOtherRunning(running, query)
						: undefined;
				const entry =
					timeoutMs > 2_000 ? running?.start(query, stop) : undefined;
				// Once this call has returned, the command's output is kept for the
				// next read rather than streamed into a finished tool call.
				let returned = false;
				const inputHook = entry
					? {
							commandInput: (writer: CommandInputWriter) => {
								entry.writer = writer;
							},
						}
					: {};
				const commandContext: ShellToolContext =
					context.emitUpdate || entry
						? {
								...inputHook,
								...context,
								signal: stop.signal,
								emitUpdate: (update) => {
									const payload =
										update &&
										typeof update === "object" &&
										!Array.isArray(update)
											? (update as Record<string, unknown>)
											: { update };
									const { raw, ...forward } = payload;
									if (entry && typeof payload.chunk === "string") {
										running?.append(
											entry,
											payload.chunk,
											typeof raw === "string" ? raw : undefined,
										);
									}
									if (!returned) {
										context.emitUpdate?.({
											...forward,
											commandIndex,
											query,
										});
									}
								},
							}
						: { ...context, signal: stop.signal };
				// A backstop for an executor that ignores the signal; the stop is
				// what ends a command on time.
				const backstop = new Promise<never>((_, reject) => {
					stop.signal.addEventListener(
						"abort",
						() => {
							setTimeout(
								() =>
									reject(
										new TimeoutError(
											`Command was asked to stop and did not stop within ${RUN_COMMANDS_STOP_GRACE_MS / 1000} s; it may still be running`,
											timeoutMs,
										),
									),
								RUN_COMMANDS_STOP_GRACE_MS,
							).unref?.();
						},
						{ once: true },
					);
				});
				const outcome = (async (): Promise<ToolOperationResult> => {
					try {
						const output = await Promise.race([
							// Called with three arguments when there is nothing to say, so
							// an executor that has never heard of per-call options sees the
							// call it has always seen.
							//
							// `withhold` goes on every command once any credential exists,
							// including the ones that get nothing: its job is to take the
							// declared names *out* of the inherited environment, which
							// matters most for the commands that did not ask.
							credentials.length > 0
								? executor(command, cwd, commandContext, {
										...(Object.keys(env).length > 0 ? { env } : {}),
										withhold: withheldNames,
									})
								: executor(command, cwd, commandContext),
							backstop,
						]);
						return {
							query,
							result: redact(output),
							success: true,
						};
					} catch (error) {
						if (error instanceof TimeoutError) {
							captureRunCommandsTimeoutFromContext(telemetry, context, {
								// The configured timeout, not the backstop's.
								effectiveTimeoutMs: timeoutMs,
								timeoutSource,
								commandCount: commands.length,
								durationMs: Date.now() - startedAt,
							});
						}
						if (
							error instanceof CommandExitError ||
							error instanceof CommandTerminationError
						) {
							return {
								query,
								result: redact(error.output),
								error: redact(error.message),
								success: false,
							};
						}
						// What it printed before the timeout stays: the description
						// promises it, and it is usually where the hang is.
						if (error instanceof TimeoutError && error.output) {
							return {
								query,
								result: redact(error.output),
								error: redact(
									`${error.message}. What it printed before then is above.`,
								),
								success: false,
							};
						}
						const msg = formatError(error);
						return {
							query,
							result: "",
							error: redact(`Command failed: ${msg}`),
							success: false,
						};
					} finally {
						clearTimeout(stopTimer);
						context.signal?.removeEventListener("abort", forward);
					}
				})();
				if (!entry || !running) {
					return outcome;
				}
				void outcome.then((result) => running.finish(entry, result));
				const waitStart = Date.now();
				const end = await running.wait(entry, {
					maxMs: maxWaitMs,
					quietMs: RUN_COMMANDS_QUIET_MS,
					minMs: RUN_COMMANDS_QUIET_MS,
					exitGraceMs: RUN_COMMANDS_EXIT_GRACE_MS,
				});
				returned = true;
				const withOthers = (
					result: ToolOperationResult,
				): ToolOperationResult =>
					others
						? {
								...result,
								result: `${result.result ? `${result.result}\n` : ""}${others}`,
							}
						: result;
				if (entry.done && entry.outcome) {
					running.forget(entry);
					return withOthers(
						withEscapes(entry.outcome, entry, options.colors === true),
					);
				}
				// Still running: hand back what it printed and keep it under its id.
				// The timeout no longer applies; nobody reading it for a while does.
				clearTimeout(stopTimer);
				running.touch(entry);
				const partial = redact(
					running.takeUnread(entry, { colors: options.colors === true }),
				).trimEnd();
				return withOthers({
					query,
					result: `${partial ? `${partial}\n` : ""}${running.stillRunningLine(entry, { end, waitedMs: Date.now() - waitStart })}`,
					success: true,
				});
			},
		),
	);
}

/**
 * An `input` result with a picture of the command's screen: the output
 * replayed into a terminal emulator and drawn by the host's browser. A model
 * that cannot see images, or a host with no browser, gets the screen as text.
 */
export async function withScreenshot(
	result: ToolOperationResult,
	entry: RunningCommand,
	options: {
		driver?: () => Promise<RenderDriver>;
		cwd: string;
		seesImages: boolean;
	},
): Promise<
	| ToolOperationResult[]
	| Array<
			| { type: "text"; text: string }
			| { type: "image"; data: string; mediaType: string }
	  >
> {
	const asText = (why: string, screenText?: string) => [
		{
			...result,
			result: `${typeof result.result === "string" ? result.result : ""}\n[No screenshot: ${why}.${screenText !== undefined ? ` The screen as text:]\n${screenText}` : "]"}`,
		},
	];
	let screen: Awaited<ReturnType<typeof renderTerminalScreen>>;
	try {
		screen = await renderTerminalScreen(entry.screenHistory);
	} catch (error) {
		return asText(`the screen could not be rebuilt (${formatError(error)})`);
	}
	if (!options.seesImages) {
		return asText("you cannot see images here", screen.text);
	}
	if (!options.driver) {
		return asText("this host has no browser to draw it", screen.text);
	}
	try {
		const driver = await options.driver();
		const picture = await driver.render({
			html: screen.html,
			baseDir: options.cwd,
			width: terminalScreenWidth(screen.cols),
			fitContent: true,
			scale: 1,
			transparent: false,
			wantSvg: false,
			format: "png",
		});
		const text = [
			result.query,
			typeof result.result === "string" ? result.result : "",
			result.error ? `Error: ${result.error}` : "",
			`[Screenshot: the terminal screen, ${screen.cols} columns by ${screen.rows} rows.]`,
		]
			.filter(Boolean)
			.join("\n");
		return [
			{ type: "text", text },
			{
				type: "image",
				data: picture.data.toString("base64"),
				mediaType: "image/png",
			},
		];
	} catch (error) {
		return asText(`drawing it failed (${formatError(error)})`, screen.text);
	}
}

/**
 * A finished command's result as the call asked for it: with its escape
 * sequences written out (`colors`), or with a line saying they were removed.
 * The host's own result has them removed already; the raw output is the
 * registry's.
 */
function withEscapes(
	outcome: ToolOperationResult,
	entry: RunningCommand,
	colors: boolean,
): ToolOperationResult {
	if (typeof outcome.result !== "string") return outcome;
	if (colors) {
		// The whole output, unless it outgrew what is kept.
		if (!entry.screenHistory || entry.screenHistory.length >= 200_000) {
			return outcome;
		}
		return {
			...outcome,
			result: showEscapes(collapseCarriageReturns(entry.screenHistory)),
		};
	}
	return entry.escapesRemoved && outcome.result.trim()
		? {
				...outcome,
				result: `${outcome.result.trimEnd()}\n${ESCAPES_REMOVED_NOTE}`,
			}
		: outcome;
}

/**
 * The `input` form of a call: read more of a running command, send it text
 * and keys, or stop it.
 */
async function continueRunningCommand(
	rawInput: unknown,
	options: {
		running: RunningCommands;
		timeoutMs: number;
		redact: (text: string) => string;
		/** Set by the call: the entry it read, for a screenshot. */
		onEntry?: (entry: RunningCommand) => void;
	},
): Promise<ToolOperationResult> {
	const { running, redact } = options;
	const input =
		rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)
			? (rawInput as Record<string, unknown>)
			: {};
	if (input.list === true) {
		return {
			query: "list running commands",
			result: describeRunningCommands(running),
			success: true,
		};
	}
	const id = typeof input.id === "string" ? input.id : String(input.id ?? "");
	const active = running.list().map((command) => command.id);
	const known = active.length
		? `Running now: ${active.join(", ")}.`
		: "No command is running.";
	const query = `input to ${id || "(no id)"}`;
	const entry = id ? running.get(id) : undefined;
	if (!entry) {
		return {
			query,
			result: "",
			error: `No running command "${id}". ${known} Start one with "commands"; "input" only continues a command that a call reported as still running. {"input": {"list": true}} lists them.`,
			success: false,
		};
	}
	running.touch(entry);
	options.onEntry?.(entry);
	const colors = input.colors === true;
	const text = typeof input.text === "string" ? input.text : "";
	const rawKeys = Array.isArray(input.keys)
		? input.keys
		: typeof input.keys === "string"
			? [input.keys]
			: [];
	const keys: CommandKey[] = [];
	for (const raw of rawKeys) {
		const key = normalizeKeyName(String(raw));
		if (!key) {
			return {
				query,
				result: "",
				error: `Unknown key "${String(raw)}". Keys: ${COMMAND_KEY_NAMES.join(", ")}. Send other text in "text".`,
				success: false,
			};
		}
		keys.push(key);
	}
	const sent = [
		text ? JSON.stringify(text) : "",
		...keys.map((key) => `[${key}]`),
	]
		.filter(Boolean)
		.join(" + ");
	const label = `${query}${sent ? `: ${sent}` : input.stop === true ? ": stop" : ": read"} (${entry.query})`;

	const finishWith = (prefix: string, stopped = false): ToolOperationResult => {
		const outcome = entry.outcome as ToolOperationResult;
		const unread = running.takeUnread(entry, { colors });
		// The host's final result has no escape sequences: with `colors`, what
		// was unread (raw) is the rest.
		const tail = redact(
			colors
				? unread
				: finalTail(
						entry,
						typeof outcome.result === "string" ? outcome.result : "",
						unread,
					),
		).trimEnd();
		running.forget(entry);
		// Stopped on request is the outcome asked for, not a failure: it read
		// as "[Stopped.] ... Command failed: Command execution aborted"
		// (oracle run, 2026-12-01).
		if (stopped) {
			return {
				query: label,
				result: `${tail ? `${tail}\n` : ""}[Stopped: the command has ended.]`,
				success: true,
			};
		}
		const ending = outcome.success
			? "[The command has finished.]"
			: `[The command has finished: ${outcome.error ?? "it failed"}]`;
		return {
			query: label,
			result: `${prefix}${tail ? `${tail}\n` : ""}${ending}`,
			...(outcome.success ? {} : { error: outcome.error }),
			success: outcome.success,
		};
	};

	if (entry.done) {
		return finishWith(
			sent ? "[It had already finished; nothing was sent.]\n" : "",
		);
	}
	if (input.stop === true) {
		entry.stop.abort(new Error("Stopped on request"));
		await running.wait(entry, {
			maxMs: RUN_COMMANDS_STOP_GRACE_MS + 1_000,
			quietMs: Number.POSITIVE_INFINITY,
			minMs: 0,
		});
		if (entry.done) {
			return finishWith("", true);
		}
		const unread = redact(running.takeUnread(entry)).trimEnd();
		running.forget(entry);
		return {
			query: label,
			result: `${unread ? `${unread}\n` : ""}[Asked to stop; it had not ended ${(RUN_COMMANDS_STOP_GRACE_MS + 1_000) / 1000} s later and may still be running.]`,
			error: "The command did not stop when asked",
			success: false,
		};
	}
	if (text || keys.length > 0) {
		if (!entry.writer) {
			return {
				query: label,
				result: "",
				error: `${entry.id} cannot take input here: this host runs it without an input channel. Stop it with {"input": {"id": "${entry.id}", "stop": true}} and run a non-interactive form instead.`,
				success: false,
			};
		}
		try {
			if (text) entry.writer.write(text);
			for (const key of keys) await entry.writer.key(key);
		} catch (error) {
			return {
				query: label,
				result: "",
				error: `Could not send to ${entry.id}: ${formatError(error)}`,
				success: false,
			};
		}
	}
	const explicitWait =
		typeof input.wait_seconds === "number" &&
		Number.isFinite(input.wait_seconds);
	const maxMs = Math.min(
		explicitWait
			? Math.max(0.2, input.wait_seconds as number) * 1000
			: sent
				? RUN_COMMANDS_INPUT_DEFAULT_WAIT_MS
				: RUN_COMMANDS_DEFAULT_WAIT_MS,
		Math.max(1_000, options.timeoutMs - 250),
	);
	const waitStart = Date.now();
	const end = await running.wait(entry, {
		maxMs,
		exitGraceMs: RUN_COMMANDS_EXIT_GRACE_MS,
		// After input, return as soon as the program has answered. A plain read
		// with its own wait waits that long, unless the command ends first.
		quietMs: sent
			? RUN_COMMANDS_INPUT_QUIET_MS
			: explicitWait
				? Number.POSITIVE_INFINITY
				: RUN_COMMANDS_QUIET_MS,
		minMs: sent ? 300 : RUN_COMMANDS_QUIET_MS,
	});
	running.touch(entry);
	if (entry.done) {
		return finishWith("");
	}
	const unread = redact(running.takeUnread(entry, { colors })).trimEnd();
	return {
		query: label,
		result: `${unread ? `${unread}\n` : "[No new output.]\n"}${running.stillRunningLine(entry, { end, waitedMs: Date.now() - waitStart })}`,
		success: true,
	};
}

// =============================================================================
// AgentTool Factory Functions
// =============================================================================

/**
 * What comes back, said once, in the words the tools actually use.
 *
 * Every tool here is described in terms of what it does and none of them in
 * terms of what they hand back, so a model reading the descriptions has no way
 * to know that the answer to `read_files` is one entry per file, each named by
 * the path it answers, rather than the file's text. It finds out by receiving one, which costs it a
 * turn of inference at best; watched against small models it costs more than
 * that, because a result it cannot map onto its request looks like a tool that
 * did not work, and a tool that does not work gets replaced by `cat`.
 *
 * What an entry answers is the part worth naming. These tools are batched —
 * several paths, several patterns, several commands in one call — so the
 * entries have to be matched back to the requests, and that is what they are
 * matched by.
 *
 * No field names and no syntax: a session sends results as text or as JSON
 * objects, and the descriptions are built before the session's format is
 * known, so they say only what both formats show.
 */
const TOOL_RESULT_ENVELOPE =
	"each entry names what it answers, then what came back, and a failed entry says that it failed and why.";

/**
 * What a successful read with no content is told to mean.
 *
 * A range whose start is past the end of the file is not an error — the read
 * succeeds and returns nothing. To a model that is paging through a file, an
 * empty successful result reads as "nothing here yet, try again", and it does:
 * measured against a local model, 15 identical `read_files` calls in a row,
 * which no instruction and no output budget broke out of, because every one of
 * them looked like a retryable miss. Saying what the emptiness means, and that
 * there is nothing further to ask for, is what ends the loop.
 */
export const EMPTY_READ_EXPLANATION =
	"[no content returned: the requested line range starts past the end of this file, or the file is empty. Do not request another range for this file - use the content you already have.]";

/**
 * Create the read_files tool
 *
 * Reads the content of one or more files from the filesystem.
 */
/**
 * Every shape `read_files` accepts, reduced to the list of reads it means.
 *
 * Exported because the change protocol serves `revision: "base"` from the
 * transaction's snapshot rather than from disk, and it has to understand a
 * call exactly as the tool itself does. A second parser would drift, and it
 * would drift silently: the two only disagree on the odd shapes -- a bare
 * string, a bracketed path list, a range that arrived detached from its path
 * -- which are the calls a smaller model actually makes.
 */
export function readFileRequestsFrom(input: unknown): ReadFileRequest[] {
	const validate = validateWithZod(
		ReadFilesInputUnionSchema,
		applySharedReadOptions(
			coalesceOrphanReadRanges(expandBracketedPathLists(input)),
		),
	);
	if (typeof validate === "string") {
		return [{ path: validate }];
	}
	if (Array.isArray(validate)) {
		return validate.map((value) =>
			typeof value === "string" ? { path: value } : value,
		);
	}
	if ("files" in validate) {
		const files = Array.isArray(validate.files)
			? validate.files
			: [validate.files];
		return files.map((file) =>
			typeof file === "string" ? { path: file } : file,
		);
	}
	if ("file_paths" in validate) {
		const filePaths = Array.isArray(validate.file_paths)
			? validate.file_paths
			: [validate.file_paths];
		return filePaths.map((path) => ({ path }));
	}
	if ("paths" in validate) {
		const paths = Array.isArray(validate.paths)
			? validate.paths
			: [validate.paths];
		return paths.map((path) => (typeof path === "string" ? { path } : path));
	}
	return [validate];
}

export function createReadFilesTool(
	executor: FileReadExecutor,
	config: Pick<DefaultToolsConfig, "fileReadTimeoutMs"> = {},
): AgentTool<ReadFilesInput, ToolOperationResult[]> {
	const timeoutMs = config.fileReadTimeoutMs ?? 10000;

	return createTool<ReadFilesInput, ToolOperationResult[]>({
		name: "read_files",
		readOnly: true,
		description:
			"Read the content of text or image files at the provided absolute paths, or return only an inclusive one-based line range when start_line/end_line are provided on the same file entry as its path. " +
			"When you already know multiple files you need, read them together in one call, and call this tool in the same response as other independent tool calls. " +
			`Each read returns at most ${MAX_READ_LINES} lines, and a window too large to return at once is refused with how many lines of that file do fit; every read reports the file's total line count (as N+ past ${MAX_LINE_COUNT_SCAN.toLocaleString("en-US")} lines), so page through a long file with start_line/end_line on that file's entry. A line longer than ${MAX_LINE_CHARS.toLocaleString("en-US")} characters is cut, and the read says which; read that line by itself (\`start_line\` and \`end_line\` both its number) to see up to ${MAX_LONE_LINE_CHARS.toLocaleString("en-US")} characters of it. ` +
			"Reading a range is the normal case; reading a file whole is the exception. Locate first, then read: a diagnostic or a stack trace already names the line, `search_codebase` reports the line every match is on, and `ask_lsp` resolves a symbol to where it is defined. " +
			"Any of those hands you a line number to read around — take roughly 30 lines either side of it, and widen only if what you needed turned out to fall outside that. Read a file entire only when you have no line to start from and it is genuinely small. " +
			"The cost of reading more than you need is not the tool call: every line returned stays in the conversation for the rest of the task, crowding out the room left to reason about it. " +
			`A binary file that is not an image is refused, as is a file over ${MAX_TEXT_STREAM_BYTES / 1_000_000} MB; UTF-16 with a byte-order mark is decoded, and a file that is not valid UTF-8 is read with a note saying so. ` +
			`Output: one entry per requested file, in the order requested — ${TOOL_RESULT_ENVELOPE} An entry is named by the path you asked for (as \`path:start-end\` when you gave a range), and what came back is that file's content, with every line prefixed by its number as \`  92 | text\`. ` +
			"Those numbers are how you address an edit, and they are not in the file. Never paste them into another tool: text carrying a `92 | ` prefix will not match anything. When you are reading in order to copy text into `editor`, set `line_numbers: false` on that file's entry and get it clean. ",
		inputSchema: zodToJsonSchema(ReadFilesInputSchema),
		timeoutMs: timeoutMs * 2, // Account for multiple files
		retryable: true,
		maxRetries: 1,
		execute: async (input, context) => {
			const requests = readFileRequestsFrom(input);

			return Promise.all(
				requests.map(async (request): Promise<ToolOperationResult> => {
					const rangeError = getReadFileRangeError(request);
					if (rangeError) {
						return {
							query: formatReadFileQuery(request),
							result: "",
							error: `Invalid file range: ${rangeError}`,
							success: false,
						};
					}

					try {
						const content = await withTimeout(
							executor(request, context),
							timeoutMs,
							`File read timed out after ${timeoutMs}ms`,
						);
						return {
							query: formatReadFileQuery(request),
							result:
								typeof content === "string" && content.trim() === ""
									? EMPTY_READ_EXPLANATION
									: content,
							success: true,
						};
					} catch (error) {
						const msg = formatError(error);
						return {
							query: formatReadFileQuery(request),
							result: "",
							error: `Error reading file: ${msg}`,
							success: false,
						};
					}
				}),
			);
		},
	});
}

const SEMANTIC_MODE_PARAMETER =
	'"regex" (the default) matches each query as a pattern. "semantic" answers each query from an index of this workspace\'s code by meaning: write the query as a question or a description in plain words ("where is a user\'s password checked"), and get back the passages that best match, each with its file and lines. Use "semantic" when you do not know the name to search for; use "regex" when you do. `context_lines` and `max_per_file` apply to "regex" only.';

/**
 * Create the search_codebase tool
 *
 * Performs regex pattern searches across the codebase.
 */
export function createSearchTool(
	executor: SearchExecutor,
	config: Pick<DefaultToolsConfig, "cwd" | "searchTimeoutMs"> = {},
	semantic?: SemanticSearchExecutor["search"],
): AgentTool<SearchCodebaseInput, ToolOperationResult[]> {
	const timeoutMs = config.searchTimeoutMs ?? 30000;
	const cwd = config.cwd ?? process.cwd();
	// The mode exists only where the workspace is indexed. Without the index
	// the schema and the description are exactly what they were, so a session
	// that has none pays nothing for it and is not offered a mode that fails.
	const baseSchema = zodToJsonSchema(SearchCodebaseInputSchema);
	const inputSchema = semantic
		? {
				...baseSchema,
				properties: {
					...(baseSchema as { properties?: Record<string, unknown> })
						.properties,
					mode: {
						type: "string",
						enum: ["regex", "semantic"],
						description: SEMANTIC_MODE_PARAMETER,
					},
				},
			}
		: baseSchema;

	return createTool<SearchCodebaseInput, ToolOperationResult[]>({
		name: "search_codebase",
		readOnly: true,
		description:
			"Perform regex pattern searches across the codebase. Matching ignores case: `token` finds `Token` and `TOKEN` too. " +
			"Supports multiple parallel searches. When several search patterns could be useful and do not depend on each other, run them together in one call, and call this tool in the same response as other independent tool calls. " +
			"Use for finding code patterns, function definitions, class names, imports, etc. " +
			"It reports one match per file by default, which answers which files mention something. To find every occurrence inside a file — how many times a name appears and where each one is — raise `max_per_file`. `context_lines` sets how many lines are shown either side of a match, 2 by default. " +
			`Output beyond ~${Math.round(MAX_SEARCH_OUTPUT_CHARS / 1000)}k characters per query is middle-truncated; narrow patterns beat broad ones. ` +
			(semantic
				? 'This workspace\'s code is also indexed by meaning: `mode: "semantic"` takes questions in plain words instead of patterns, for when you do not know what the thing is called. '
				: "") +
			`Output: one entry per pattern — ${TOOL_RESULT_ENVELOPE} An entry is named by the pattern you sent and holds the matching lines with their file paths. A pattern that matched nothing says so and is not marked failed; that is an answer, and re-running it will not change it.`,
		inputSchema,
		timeoutMs: timeoutMs * 2,
		retryable: true,
		maxRetries: 1,
		execute: async (input, context) => {
			// Validate input with Zod schema. Every branch of the union normalises
			// to `{ queries: string[] }` with the options alongside it, so which
			// shape the model chose is no longer this function's problem.
			const validated = validateWithZod(SearchCodebaseUnionInputSchema, input);
			const queries = validated.queries;
			// Read from the raw input: the union keeps only the fields it names.
			const mode =
				input && typeof input === "object" && !Array.isArray(input)
					? (input as { mode?: unknown }).mode
					: undefined;
			if (semantic && mode === "semantic") {
				return Promise.all(
					queries.map(async (query): Promise<ToolOperationResult> => {
						try {
							return {
								query,
								result: await withTimeout(
									semantic(query, cwd, context),
									timeoutMs,
									`Search timed out after ${timeoutMs}ms`,
								),
								success: true,
							};
						} catch (error) {
							return {
								query,
								result: "",
								error: `Search by meaning failed: ${formatError(error)}. Search with a regex instead.`,
								success: false,
							};
						}
					}),
				);
			}
			// Left undefined when neither was sent, so the executor keeps applying
			// its own defaults rather than being handed two explicit undefineds.
			const queryOptions =
				validated.context_lines != null || validated.max_per_file != null
					? {
							contextLines: validated.context_lines ?? undefined,
							maxPerFile: validated.max_per_file ?? undefined,
						}
					: undefined;

			return Promise.all(
				queries.map(async (query): Promise<ToolOperationResult> => {
					try {
						const results = await withTimeout(
							executor(query, cwd, context, queryOptions),
							timeoutMs,
							`Search timed out after ${timeoutMs}ms`,
						);
						return {
							query,
							result: results,
							success: true,
						};
					} catch (error) {
						const msg = formatError(error);
						return {
							query,
							result: "",
							error: `Search failed: ${msg}`,
							success: false,
						};
					}
				}),
			);
		},
	});
}

/** How long a stopped command has to exit before the tool gives up on it. */
const RUN_COMMANDS_STOP_GRACE_MS = 5_000;

const RUN_COMMANDS_SHARED_INSTRUCTIONS =
	"Use for listing files, checking git status, running builds, executing tests, etc. " +
	"Prefer non-interactive forms (git --no-pager, --yes, --non-interactive) when a command offers them. ";

/**
 * Running commands and their input (running-commands.ts), and the syntax check
 * (shell-syntax-check.ts): said once, for every shell.
 */
const RUN_COMMANDS_INTERACTION =
	`A call returns when its commands finish, or after "wait_seconds" (default ${RUN_COMMANDS_DEFAULT_WAIT_MS / 1000}), or once a command has printed nothing for ${RUN_COMMANDS_QUIET_MS / 1000} s, which often means it is waiting for input. ` +
	"A command still running then is not stopped: the entry holds what it printed so far, ending at its prompt if it has one, and names it with an id such as cmd-1. " +
	'Continue it by calling run_commands with "input" instead of "commands": {"input": {"id": "cmd-1", "wait_seconds": 30}} waits for more output; ' +
	'{"input": {"id": "cmd-1", "text": "2", "keys": ["enter"]}} answers a prompt or picks a menu entry (text is typed as given, keys are pressed after it); ' +
	`keys: ${COMMAND_KEY_NAMES.join(", ")}; {"input": {"id": "cmd-1", "keys": ["ctrl-c"]}} interrupts it and {"input": {"id": "cmd-1", "stop": true}} ends it. ` +
	'{"input": {"list": true}} lists the commands still running, with their ids and last output line: use it rather than starting a new command when you have lost track of one. ' +
	'"stop" in a VS Code terminal presses Ctrl+C and closes the terminal if the command ignores it for 3 s; elsewhere it ends the process at once, so send keys ["ctrl-c"] first when the program should clean up. ' +
	"Output is plain text: colour and cursor codes are removed (the entry says so when there were some) and a line redrawn in place, such as a progress bar, shows only its last state; UTF-8 text is left as it is. " +
	'"colors": true, on the call or in "input", keeps the codes, written out as \\e[31m, to check what a program emits. ' +
	'{"input": {"id": "cmd-1", "screenshot": true}} also returns an image of the terminal screen as a person sees it (colours, menus, full-screen programs) when you can see images, and the screen as text otherwise. ' +
	'A command that opens a window of its own (a game, an installer, an error box waiting for a click) is said so in its still-running result; {"input": {"id": "cmd-1", "window": {}}} returns a picture of it, and "click": [x, y], "text", "keys" or "close": true inside "window" act on it. ' +
	"Each command is first checked with the shell's own parser; one that cannot parse (an unclosed quote or bracket) is not run, and the entry says where the parser stopped. ";

/**
 * Said separately from the envelope because the failure case is the useful
 * part: a command that exits non-zero is exactly the command whose output the
 * model needs, and an entry marked failed reads as "there is nothing here".
 */
const RUN_COMMANDS_OUTPUT =
	`Output: one entry per command — ${TOOL_RESULT_ENVELOPE} An entry is named by the command and holds its combined stdout and stderr. ` +
	"A non-zero exit marks the entry failed and describes the exit, but the entry still holds everything the command printed — read it, that is where the compiler or test failure is.";

/**
 * Build the run_commands tool description for the shell that will actually
 * execute the commands. Derive the edition and wrapper guidance from the
 * same executable, without probing a version or adding volatile prompt text.
 * isWindows describes the host, not the shell's edition.
 */
export function buildRunCommandsDescription(
	shell: string,
	isWindows: boolean,
): string {
	const shellKind = getShellKind(shell);
	if (shellKind === "powershell" || shellKind === "cmd") {
		const edition = getPowerShellEdition(shell);
		const executable =
			edition === "windows"
				? "powershell.exe"
				: edition === "core"
					? isWindows
						? "pwsh.exe"
						: "pwsh"
					: "cmd.exe";
		const shellName =
			edition === "windows"
				? `Windows PowerShell (${executable})`
				: edition === "core"
					? `PowerShell (${executable})`
					: executable;
		const wrapper = `${executable} ${shellKind === "powershell" ? "-Command" : "/c"}`;
		const sequencingOperator = shellKind === "powershell" ? "';'" : "'&&'";
		return (
			`Run non-interactive shell commands from the root of the workspace${isWindows ? " in Windows environment" : ""}. ` +
			RUN_COMMANDS_SHARED_INSTRUCTIONS +
			`Output beyond ~${Math.round(MAX_COMMAND_OUTPUT_CHARS / 1000)}k characters is middle-truncated (start and end preserved); filter output when you need specific sections. ` +
			`Commands run through ${shellName}; quote paths and arguments for ${executable} and use ${sequencingOperator} to sequence commands. ` +
			`Write commands directly; do not wrap them in another ${wrapper} invocation. ` +
			RUN_COMMANDS_INTERACTION +
			"Only start another shell when you intentionally need a different shell or a separate process. " +
			"Include multiple commands in the same call when they are independent and safe to run concurrently. When independent reads or searches are also needed, call those tools in the same response; edits are the exception, and go one at a time. " +
			RUN_COMMANDS_OUTPUT
		);
	}

	const environmentNote =
		shellKind === "wsl"
			? "Commands run through bash in WSL (wsl.exe); the Windows working directory is mounted under /mnt/<drive>. "
			: isWindows
				? "Commands run through a POSIX (bash-compatible) shell on Windows. "
				: "";
	return (
		"Run non-interactive shell commands from the root of the workspace. " +
		RUN_COMMANDS_SHARED_INSTRUCTIONS +
		environmentNote +
		"Commands should be properly shell-escaped and targeted to avoid error or timeout. Include multiple commands in the same call when they are independent complete shell commands and safe to run concurrently; multiline scripts and heredocs must be a single command string. When independent reads or searches are also needed, call those tools in the same response; edits are the exception, and go one at a time. " +
		`Output beyond ~${Math.round(MAX_COMMAND_OUTPUT_CHARS / 1000)}k characters is middle-truncated (start and end preserved); pipe through grep/head/tail when you need specific sections of large output. ` +
		"A pipe does not hide a failure: in bash and zsh a pipeline exits with its last failing command's code (pipefail). " +
		RUN_COMMANDS_INTERACTION +
		RUN_COMMANDS_OUTPUT
	);
}

/**
 * Create the run_commands shell tool for the current platform.
 *
 * This preserves the SDK's platform-specific prompting/schema choices while
 * exposing a single generic shell-tool factory for host integrations. Pass
 * config.shell (matching the executor's shell) so the syntax guidance in the
 * tool description matches the shell that actually runs the commands.
 *
 * config.shell may be a provider function instead of a string. The runtime
 * reads `description` when building each model request, so a provider is
 * consulted at that boundary: a shell change made while the model is
 * generating does not affect the request in flight, and the next request
 * names the new shell. The provider must return the shell the executor will
 * use for tool calls issued by that next request.
 */
export function createShellTool(
	executor: ShellExecutor,
	config: Pick<DefaultToolsConfig, "cwd" | "bashTimeoutMs" | "telemetry"> & {
		shell?: string | (() => string);
		/**
		 * QA credentials the user configured.
		 *
		 * A provider rather than a list because the set is editable while a
		 * session runs, and because reading it late keeps the values out of this
		 * closure until a command actually needs one.
		 */
		qaCredentials?: readonly QaCredential[] | (() => readonly QaCredential[]);
		/**
		 * The host's browser, for `"screenshot": true` (render_image's). Absent:
		 * a screenshot request gets the screen as text instead.
		 */
		createRenderDriver?: () => RenderDriver | Promise<RenderDriver>;
		/**
		 * Commands run in a terminal with a screen (a VS Code terminal) rather
		 * than as a process with pipes: a pager or a full-screen program would
		 * hold it (interactive-start-check.ts).
		 */
		terminal?: boolean;
	} = {},
): AgentTool<unknown, ToolOperationResult[]> {
	const timeoutMs = config.bashTimeoutMs ?? 30000;
	const timeoutSource =
		config.bashTimeoutMs === undefined
			? "default_setting"
			: "configured_setting";
	const cwd = config.cwd ?? process.cwd();
	const isWindows = process.platform === "win32";
	const configShell = config.shell;
	const resolveShell =
		typeof configShell === "function"
			? configShell
			: () => configShell ?? getDefaultShell(process.platform);
	const configCredentials = config.qaCredentials;
	const resolveCredentials = (): readonly QaCredential[] =>
		typeof configCredentials === "function"
			? configCredentials()
			: (configCredentials ?? []);
	// The shell the model was last told about. Resolving it again at execute
	// time is not neutral: a host's resolver can snapshot its setting there (the
	// VS Code tool does, so commands run in the shell their request named).
	let describedShell: string | undefined;
	const describe = () => {
		describedShell = resolveShell();
		return (
			buildRunCommandsDescription(describedShell, isWindows) +
			describeQaCredentials(qaCredentialNames([...resolveCredentials()]))
		);
	};
	const running = new RunningCommands(
		Math.max(timeoutMs, RUN_COMMANDS_IDLE_LIMIT_MS),
	);
	// Built on the first screenshot: a session that takes none starts no browser.
	let renderDriver: Promise<RenderDriver> | undefined;

	const tool = createTool<unknown, ToolOperationResult[]>({
		name: "run_commands",
		description: describe(),
		inputSchema: zodToJsonSchema(RunCommandsToolInputSchema),
		timeoutMs: timeoutMs * 2,
		retryable: false,
		maxRetries: 0,
		execute: async (input, context) => {
			const fields =
				input && typeof input === "object" && !Array.isArray(input)
					? (input as Record<string, unknown>)
					: undefined;
			// `input` continues a command an earlier call left running. With
			// `commands` beside it, the commands win: starting is what was asked.
			if (
				fields &&
				fields.input !== undefined &&
				fields.commands === undefined
			) {
				const request =
					fields.input !== null && typeof fields.input === "object"
						? (fields.input as Record<string, unknown>)
						: undefined;
				if (
					request?.window !== undefined &&
					request.window !== null &&
					typeof request.window === "object" &&
					typeof request.id === "string"
				) {
					const target = running.get(request.id);
					if (!target || target.done) {
						return [
							{
								query: `${request.id} window`,
								result: "",
								error: `No running command "${request.id}". {"input": {"list": true}} lists them.`,
								success: false,
							},
						];
					}
					return (await runWindowRequest(
						target,
						request.window as WindowRequest,
						{
							driver: await windowDriver(),
							seesImages: context.metadata?.modelSupportsImages === true,
						},
					)) as unknown as ToolOperationResult[];
				}
				let entry: RunningCommand | undefined;
				const result = await continueRunningCommand(fields.input, {
					running,
					timeoutMs,
					redact: createSecretRedactor(resolveCredentials()),
					onEntry: (read) => {
						entry = read;
					},
				});
				const asked =
					fields.input !== null &&
					typeof fields.input === "object" &&
					(fields.input as Record<string, unknown>).screenshot === true;
				if (!asked || !entry) {
					return await noteCommandWindows(
						[result],
						(id) => running.get(id),
						windowDriver,
					);
				}
				return (await withScreenshot(result, entry, {
					driver: config.createRenderDriver
						? () =>
								(renderDriver ??= Promise.resolve(
									config.createRenderDriver?.() as RenderDriver,
								))
						: undefined,
					cwd,
					seesImages: context.metadata?.modelSupportsImages === true,
				})) as unknown as ToolOperationResult[];
			}
			const commands = coalesceAdjacentStringHeredocs(
				normalizeRunCommandsInput(input),
			);

			const started = await executeShellCommands(commands, {
				executor,
				cwd,
				context,
				timeoutMs,
				timeoutSource,
				telemetry: config.telemetry,
				credentials: resolveCredentials(),
				requestedCredentials: readRequestedCredentials(input),
				running,
				shell: describedShell ?? resolveShell(),
				waitSeconds: fields?.wait_seconds,
				colors: fields?.colors === true,
				terminal: config.terminal === true,
			});
			// A command still running with a window up says so.
			return await noteCommandWindows(
				started,
				(id) => running.get(id),
				windowDriver,
			);
		},
	});

	if (typeof configShell === "function" || configCredentials !== undefined) {
		// The runtime rebuilds tool definitions from this property for every
		// model request, so a getter re-derives the description at exactly the
		// send-to-model boundary. AgentTool consumers only read `description`.
		// Credentials get the same treatment for the same reason: one added
		// mid-session should be nameable on the next request, not the next run.
		Object.defineProperty(tool, "description", {
			get: describe,
			enumerable: true,
		});
	}
	(tool as unknown as Record<symbol, unknown>)[RUNNING_COMMANDS] = running;
	return tool;
}

/**
 * Create the fetch_web_content tool
 *
 * Fetches content from URLs and analyzes them using provided prompts.
 */
export function createWebFetchTool(
	executor: WebFetchExecutor,
	config: Pick<DefaultToolsConfig, "webFetchTimeoutMs"> = {},
): AgentTool<FetchWebContentInput, ToolOperationResult[]> {
	const timeoutMs = config.webFetchTimeoutMs ?? 30000;

	return createTool<FetchWebContentInput, ToolOperationResult[]>({
		name: "fetch_web_content",
		readOnly: true,
		description:
			"Fetch the text of web pages. " +
			"Use for retrieving documentation, API references, or any web content. " +
			"Each request includes a URL and a prompt saying what you want from it; the prompt is returned with the page so you can apply it — nothing extracts it for you. Fetch independent URLs together in one call, and call this tool in the same response as other independent tool calls. " +
			"HTML comes back as text, decoded by the page's charset; a page that is not text (a PDF, an image) is not shown — download it with run_commands and read it with extract_document. " +
			`Output: one entry per request — ${TOOL_RESULT_ENVELOPE} An entry is named by the URL and holds the page's text, up to 50,000 characters, followed by your prompt.`,
		inputSchema: zodToJsonSchema(FetchWebContentInputSchema),
		timeoutMs: timeoutMs * 2,
		retryable: true,
		maxRetries: 2,
		execute: async (input, context) => {
			// Validate input with Zod schema
			// Advertises `{requests: [...]}`, accepts the flattenings of it too.
			// See LooseFetchWebContentInputSchema for why.
			const validatedInput = validateWithZod(
				LooseFetchWebContentInputSchema,
				input,
			);

			return Promise.all(
				validatedInput.requests.map(
					async (request): Promise<ToolOperationResult> => {
						try {
							const content = await withTimeout(
								executor(request.url, request.prompt, context),
								timeoutMs,
								`Web fetch timed out after ${timeoutMs}ms`,
							);
							return {
								query: request.url,
								result: content,
								success: true,
							};
						} catch (error) {
							const msg = formatError(error);
							return {
								query: request.url,
								result: "",
								error: `Error fetching web content: ${msg}`,
								success: false,
							};
						}
					},
				),
			);
		},
	});
}

const APPLY_PATCH_TOOL_DESC = `Use \`apply_patch\` to edit files with the canonical freeform patch grammar. Pass the patch text directly as the \`input\` string. Prefer the exact format below:

*** Begin Patch
*** Update File: path/to/file.ts
@@ optional section marker
 [context before]
-[old line]
+[new line]
 [context after]
*** End Patch

Supported actions:
- \`*** Add File: <path>\`
- \`*** Update File: <path>\`
- \`*** Delete File: <path>\`
- optional \`*** Move to: <new path>\` immediately after an Update File header

Rules:
- In an Add File section, every file-content line must start with \`+\`.
- In an Update section, use context lines plus \`-\` and \`+\` lines to describe the change.
- Use \`@@\` markers when extra context is needed to disambiguate repeated code blocks.
- Do not use line numbers; this format is context-based.
- Prefer sending the patch body directly. Legacy shell wrappers such as \`%%bash\` and \`apply_patch <<"EOF"\` are accepted for compatibility but are not preferred.

Example:

*** Begin Patch
*** Update File: src/page.tsx
@@
   return (
     <div>
       <button onClick={() => console.log("clicked")}>Click me</button>
+      <button onClick={() => console.log("cancel clicked")}>Cancel</button>
     </div>
   );
 }
*** End Patch

Output: one result covering the whole patch, saying which files were added, updated, moved or deleted. A patch that did not apply — usually because its context lines no longer match the file — comes back failed and says why; re-read the file and rebuild the patch from what is actually there rather than resending it.`;

/**
 * Create the apply_patch tool
 *
 * Applies the canonical apply_patch format to one or more files.
 */
export function createApplyPatchTool(
	executor: ApplyPatchExecutor,
	config: Pick<DefaultToolsConfig, "cwd" | "applyPatchTimeoutMs"> = {},
): AgentTool<ApplyPatchInput, ToolOperationResult> {
	const timeoutMs = config.applyPatchTimeoutMs ?? 30000;
	const cwd = config.cwd ?? process.cwd();

	return createTool<ApplyPatchInput, ToolOperationResult>({
		name: "apply_patch",
		description: APPLY_PATCH_TOOL_DESC,
		inputSchema: zodToJsonSchema(ApplyPatchInputSchema),
		timeoutMs,
		retryable: false,
		maxRetries: 0,
		execute: async (input, context) => {
			const validate = validateWithZod(ApplyPatchInputUnionSchema, input);
			const patchInput =
				typeof validate === "string" ? validate : validate.input;

			try {
				const result = await withTimeout(
					executor({ input: patchInput }, cwd, context),
					timeoutMs,
					`apply_patch timed out after ${timeoutMs}ms`,
				);

				return {
					query: "apply_patch",
					result,
					success: true,
				};
			} catch (error) {
				const msg =
					error instanceof TimeoutError
						? abandonedWriteMessage("apply_patch", timeoutMs)
						: `apply_patch failed: ${formatError(error)}`;
				return {
					query: "apply_patch",
					result: "",
					error: msg,
					success: false,
				};
			}
		},
	});
}

/**
 * Create the editor tool
 *
 * Supports controlled filesystem edits with create, replace, and insert commands.
 */
export function createEditorTool(
	executor: EditorExecutor,
	config: Pick<DefaultToolsConfig, "cwd" | "editorTimeoutMs"> = {},
): AgentTool<EditFileInput, ToolOperationResult> {
	const timeoutMs = config.editorTimeoutMs ?? 30000;
	const cwd = config.cwd ?? process.cwd();

	return createTool<EditFileInput, ToolOperationResult>({
		name: "editor",
		description:
			'An editor for controlled filesystem edits on the text file at `file_path`. `text` is what goes in, and every call needs it (`""` deletes). Where it goes is said one of four ways:\n' +
			"- Lines: `start_line` and `end_line`, always both (for one line, both are that line). `text` replaces those lines, both inclusive. Prefer this when the text is long, minified or repeated: a diagnostic already gives you the line number, and a line number cannot be ambiguous. To replace through the end of the file, an `end_line` at or past the end is enough, so you never need the exact count; `start_line: 1` with it rewrites the whole file. Send no `old_text` with them: the line numbers already say what is replaced, and an `old_text` that is only part of those lines makes the call ambiguous and refuses it. Add `start_column`/`end_column` (both inclusive) to replace characters within those lines instead — the unit a diagnostic speaks in, `Line 12, column 640`, and on a long or minified line the only edit that leaves the rest of it untouched.\n" +
			"- Text: `old_text`, with no line numbers. The file finds it and `text` replaces it. When `old_text` occurs more than once, add `occurrence` (one-based, in file order) to pick one, or `replace_all: true` to change every one.\n" +
			"- Insert: `insert_line`. `text` goes in before that line and nothing is replaced; `line_count + 1` appends at the end of the file. Add `insert_column` to insert *within* that line, before the character at that column — this is how you add one missing bracket.\n" +
			"- Create: `text` alone, for a file that does not exist yet.\n" +
			"Reach for a whole-file rewrite only once a targeted edit has failed: one that is slightly wrong quietly loses the parts you did not mean to touch. Never delete a file to get a clean slate — the rewrite already is one, and a deleted file is simply gone if the turn ends before you write it back.\n" +
			// The schema lists `text` last, and Gemma 4's renderer sorts the
			// arguments by name, which also puts it last; this says so for
			// every other template. Whatever is written after a long text is
			// what goes missing: `start_line` after `new_text` was lost in 18%
			// of 200+-line edits on pandorum (4.100.277-288), and 6 of 8 calls
			// without `path` followed a 10,000-41,000-character `new_text`
			// (2026-10-10).
			"Write `text` last, after `file_path`, the line numbers, `old_text` and `intent`. It is the long part of the call, and whatever is written after a long text is the part most easily left out.\n" +
			"Use this rather than a shell command for anything that changes a file. Make one edit at a time and check it before starting the next: reads and searches cost nothing if one turns out to be unnecessary, but several edits made together and checked once leave several things to undo and no way to tell which one was wrong. " +
			"Read the lines you are about to change before you change them: an edit aimed at a range you have not read in its current state is refused, unless its `old_text` is text the file holds now. Your own edits count — one that changes the file's length moves every line below it, so read that region again before editing it a second time. Line numbers taken from an earlier turn, from a task summary, or from a diagnostic issued before your last edit are the ones that go stale. " +
			"Repeating the lines already in the range and then continuing is how you insert after them, and it is allowed — the range says which lines you mean, so repeating them is your own choice. What is refused is a `text` that goes on to repeat lines from *outside* the range: that appends a second copy of text already elsewhere in the file rather than replacing anything, and the refusal names the lines it matched so you can aim the next call at them. " +
			"Output: one result for this one edit, named `edit:<path>` or `insert:<path>`, describing what changed. " +
			"A failed edit changes nothing: the result says it failed and why, and the file is exactly as it was. Do not resend the same call — the reason names the fix. In particular, text copied out of a `read_files` result must have its `123 | ` line-number gutter removed first.",

		inputSchema: zodToJsonSchema(EditorToolInputSchema),
		timeoutMs,
		retryable: false, // Editing operations are stateful and should not auto-retry
		maxRetries: 0,
		execute: async (input, context) => {
			// Applied before validation rather than inside the schema, so the
			// JSON Schema the model is shown still advertises exactly one name
			// for this argument. The alias is a landing net, not a second way
			// of calling the tool.
			// `path` is the name the file went by until 2026-10-20; see
			// `EditorToolInputSchema`.
			const aliased = withFilePathAlias(withNewTextAlias(input));
			// Only on the way out: a call that validates has nothing to be told.
			const validatedInput = ((): EditFileInput => {
				try {
					return toEditFileInput(
						validateWithZod(EditorToolInputSchema, aliased),
					);
				} catch (error) {
					const gap = describeEditorArgumentGap(aliased);
					throw gap
						? new Error(`${formatError(error)}\n${gap}`)
						: (error as Error);
				}
			})();
			const operation = validatedInput.insert_line == null ? "edit" : "insert";
			const sizeError = getEditorSizeError(validatedInput);

			if (sizeError) {
				return {
					query: `${operation}:${validatedInput.path}`,
					result: "",
					error: sizeError,
					success: false,
				};
			}

			try {
				const result = await withTimeout(
					executor(validatedInput, cwd, context),
					timeoutMs,
					`Editor operation timed out after ${timeoutMs}ms`,
				);

				return {
					query: `${operation}:${validatedInput.path}`,
					result,
					success: true,
				};
			} catch (error) {
				const msg =
					error instanceof TimeoutError
						? abandonedWriteMessage("The editor", timeoutMs)
						: `Editor operation failed: ${formatError(error)}`;
				return {
					query: `${operation}:${validatedInput.path}`,
					result: "",
					error: msg,
					success: false,
				};
			}
		},
	});
}

/**
 * Shared closing line for grep / sed / awk.
 *
 * All three run in this process against the local filesystem. They are not
 * shelled out and they are not the system binaries, so a host without them
 * installed — or with a different implementation of them — behaves the same.
 */
const TEXT_TOOL_PROVENANCE =
	"This runs in-process, not through the shell: it needs no binary installed and behaves identically on every platform. ";

/**
 * Create the grep tool.
 */
export function createGrepTool(
	executor: GrepExecutor,
	config: Pick<DefaultToolsConfig, "cwd" | "textToolsTimeoutMs"> = {},
): AgentTool<GrepToolInput, ToolOperationResult> {
	const timeoutMs = config.textToolsTimeoutMs ?? 30000;
	const cwd = config.cwd ?? process.cwd();

	return createTool<GrepToolInput, ToolOperationResult>({
		name: "grep",
		readOnly: true,
		description:
			"Search files for lines matching a pattern, as POSIX `grep` does. " +
			"Give it a `pattern` and, optionally, `paths` — files or directories, defaulting to the workspace root searched recursively, skipping `node_modules`, `.git`, `dist` and the like. " +
			"The pattern is a BASIC regular expression by default, exactly as grep reads one: `+ ? ( ) { } |` are literal characters there, and `\\(a\\|b\\)` is how you group and alternate. Pass `extended: true` for the syntax you are probably thinking of, or `fixed: true` to search for the text itself with no syntax at all. " +
			"Flags: `ignore_case`, `invert` (the lines that do not match), `word` (whole words), `count` (how many per file), `files_with_matches` (names only), `context` (lines either side), `max_count` (stop after N per file). Line numbers are included unless you set `line_numbers: false`. " +
			"Use it to find where something is before you read or edit it — it is cheaper than reading whole files, and a match records that you have read those lines. " +
			TEXT_TOOL_PROVENANCE +
			"Output: one result, named `grep:<pattern>`, holding the matching lines prefixed with their path and line number; a search that could not run says that it failed and why. " +
			"A pattern that matched nothing is not a failure, and the result says so in words: that is an answer, and re-running the same search will not change it.",
		inputSchema: zodToJsonSchema(GrepInputSchema),
		timeoutMs,
		retryable: true,
		maxRetries: 1,
		execute: async (input, context) => {
			const validated = validateWithZod(GrepInputUnionSchema, input);
			const query = `grep:${validated.pattern}`;
			try {
				const result = await withTimeout(
					executor(validated, cwd, context),
					timeoutMs,
					`grep timed out after ${timeoutMs}ms`,
				);
				return { query, result, success: true };
			} catch (error) {
				return {
					query,
					result: "",
					error: `grep failed: ${formatError(error)}`,
					success: false,
				};
			}
		},
	});
}

/**
 * Create the extract_document tool.
 *
 * A reader, and flagged `readOnly`, although it writes: what it writes is its
 * own output (the text and the pictures of the document it was asked to
 * read), inside the workspace, never a file the user made.
 */
export function createExtractDocumentTool(
	executor: ExtractDocumentExecutor,
	config: Pick<DefaultToolsConfig, "cwd" | "extractDocumentTimeoutMs"> = {},
): AgentTool<ExtractDocumentInput, ToolOperationResult> {
	// Recognition is the slow part: up to 40 scanned pages through tesseract,
	// or 12 through a vision model, a request each.
	const timeoutMs = config.extractDocumentTimeoutMs ?? 600_000;
	const cwd = config.cwd ?? process.cwd();

	return createTool<ExtractDocumentInput, ToolOperationResult>({
		name: "extract_document",
		readOnly: true,
		description:
			"Read a document that is not plain text: PDF, Word (DOCX and 97-2003 DOC), PowerPoint (PPTX, PPT), Excel (XLSX, XLS), OpenDocument (ODT, ODP, ODS, ODG), RTF, CSV, HTML, and ebooks (EPUB, MOBI, AZW, AZW3, FB2), each of them also gzipped (`book.fb2.gz`). " +
			"`read_files` cannot read these: it refuses the binary ones, and shows RTF and HTML as raw markup. " +
			'It returns the document as markdown (or plain text with `format: "text"`) and writes the whole text to a file, with the pictures inside the document saved beside it in an `images` folder and linked from the text. ' +
			"The output goes to `.cline/extracted/<document name>/` in the workspace; pass `output_dir` only when the user asks for it somewhere else in the workspace. " +
			"Use `range` to read part of a long document: pages of a PDF, slides, sheets, or chapters of an ebook. " +
			'`images: "inline"` also attaches the first few pictures to the result, when you can see images; `images: "none"` skips them. ' +
			"The first lines of the result say what the document is: its format, title and author, how many pages, slides, sheets or chapters it has, the table of contents of an ebook, and which PDF pages are scanned images of text. Their text is recognized (OCR) and marked as such, or the result says why it was not; `ocr` picks how. " +
			"Output: one result, named `extract_document:<path>`, holding that summary, then the text; a document that could not be read says that it failed and why. " +
			"A long text is cut at `max_chars` and says where the rest is. A document with no text is not a failure, and the result says so.",
		inputSchema: zodToJsonSchema(ExtractDocumentInputSchema),
		timeoutMs,
		retryable: false,
		maxRetries: 0,
		execute: async (input, context) => {
			const validated = validateWithZod(ExtractDocumentInputSchema, input);
			const query = `extract_document:${validated.path}`;
			try {
				const result = await withTimeout(
					executor(validated, cwd, context),
					timeoutMs,
					`extract_document timed out after ${timeoutMs}ms`,
				);
				return { query, result, success: true };
			} catch (error) {
				return {
					query,
					result: "",
					error: `extract_document failed: ${formatError(error)}`,
					success: false,
				};
			}
		},
	});
}

/**
 * Create the sed tool.
 */
export function createSedTool(
	executor: SedExecutor,
	config: Pick<DefaultToolsConfig, "cwd" | "textToolsTimeoutMs"> = {},
): AgentTool<SedToolInput, ToolOperationResult[]> {
	const timeoutMs = config.textToolsTimeoutMs ?? 30000;
	const cwd = config.cwd ?? process.cwd();

	return createTool<SedToolInput, ToolOperationResult[]>({
		name: "sed",
		description:
			"Apply a `sed` script to one or more files. " +
			"Send a `script` — `s/foo/bar/g`, `/^debug/d`, `2,5s/^/# /`, several separated by newlines or `;` — and the `files` to run it over. " +
			"Without `in_place` it only prints the result, which is how you check a script before trusting it; with `in_place: true` it rewrites each file. " +
			"Addresses and `s///` patterns are BASIC regular expressions, as sed reads them, unless you pass `extended: true`. `quiet: true` prints only what the script prints, as `sed -n` does; without it every line is printed too, so `12p` gives the whole file with line 12 twice. " +
			"Reach for this over `editor` when one mechanical change applies in many places or across many files — renaming an identifier everywhere, stripping a prefix from every line of a block. For a single considered change to one place, `editor` is the better tool: it can anchor on text you quote back, and it tells you when the file has moved under you. " +
			"An in-place run is refused on a file you have not read, the same way an `editor` call is — and a script addressed by line number is refused unless you have read those lines. Read first. " +
			TEXT_TOOL_PROVENANCE +
			`Output: one entry per file — ${TOOL_RESULT_ENVELOPE} An entry is named \`sed:<file>\` and holds that file's output, or a sentence saying what was written. ` +
			"The files do not share a fate: one may be written while the next is refused, so read every entry. A failed entry means that file was NOT touched, and it says why. A script that matched nothing has not failed — it ran, and that is its answer; running it again unchanged will not change it.",
		inputSchema: zodToJsonSchema(SedInputSchema),
		timeoutMs,
		// In-place runs write files; a silent retry would apply a script twice.
		retryable: false,
		maxRetries: 0,
		execute: async (input, context) => {
			const validated = validateWithZod(SedInputUnionSchema, input);
			try {
				const outcomes = await withTimeout(
					executor(validated, cwd, context),
					timeoutMs,
					`sed timed out after ${timeoutMs}ms`,
				);
				return outcomes.map((outcome) => ({
					query: `sed:${outcome.file}`,
					result: outcome.output,
					success: outcome.ok,
					...(outcome.error ? { error: outcome.error } : {}),
					...(outcome.note ? { note: outcome.note } : {}),
				}));
			} catch (error) {
				// The script did not parse, so nothing ran; or the call timed out,
				// and an in-place run may have written some files by then.
				const msg =
					error instanceof TimeoutError && validated.in_place
						? abandonedWriteMessage("sed", timeoutMs)
						: `sed failed: ${formatError(error)}`;
				return (validated.files ?? []).map((file) => ({
					query: `sed:${file}`,
					result: "",
					error: msg,
					success: false,
				}));
			}
		},
	});
}

/**
 * Create the awk tool.
 */
export function createAwkTool(
	executor: AwkExecutor,
	config: Pick<DefaultToolsConfig, "cwd" | "textToolsTimeoutMs"> = {},
): AgentTool<AwkToolInput, ToolOperationResult> {
	const timeoutMs = config.textToolsTimeoutMs ?? 30000;
	const cwd = config.cwd ?? process.cwd();

	return createTool<AwkToolInput, ToolOperationResult>({
		name: "awk",
		readOnly: true,
		description:
			"Run an `awk` program over one or more files. " +
			"Send a `program` — `{print $1}`, `NR>1 {sum+=$2} END {print sum}`, `$3 ~ /error/ {print FILENAME, NR, $0}` — and the `files` to run it over. `field_separator` is `-F`; `variables` is `-v`. A program with only a BEGIN block needs no files. " +
			"This is the tool for questions about columns and totals, where grep would only find the lines and you would still have to count them yourself: summing a column, picking fields out of a delimited file, counting occurrences per key. " +
			"It is read-only, and deliberately so: output redirection, pipes, `system()` and `getline` are all refused rather than quietly ignored. User-defined functions work (`function count(s, ch,   n) { ... }`). Use `sed` or `editor` to change a file. " +
			TEXT_TOOL_PROVENANCE +
			"Output: one result, named `awk:<program>`, holding everything the program printed; a program that could not run says that it failed and why. " +
			"A program that printed nothing has not failed — that is the program's answer.",
		inputSchema: zodToJsonSchema(AwkInputSchema),
		timeoutMs,
		retryable: true,
		maxRetries: 1,
		execute: async (input, context) => {
			const validated = validateWithZod(AwkInputUnionSchema, input);
			const query = `awk:${validated.program}`;
			try {
				const result = await withTimeout(
					executor(validated, cwd, context),
					timeoutMs,
					`awk timed out after ${timeoutMs}ms`,
				);
				return { query, result, success: true };
			} catch (error) {
				return {
					query,
					result: "",
					error: `awk failed: ${formatError(error)}`,
					success: false,
				};
			}
		},
	});
}

/** A skill description's share of the tool description. */
const SKILL_DESCRIPTION_MAX_CHARS = 400;

/**
 * The enabled skills, each with what it is for.
 *
 * Names alone were not enough to pick one: gemma4:31b ran six reverse
 * engineering tasks with `leanrea` listed and never opened it (2026-12-03),
 * so the skill's instructions reached none of them. The description is the
 * part that says which task a skill is for.
 */
export function skillListing(
	skills: ReadonlyArray<{ id: string; name: string; description?: string }>,
): string {
	const lines = skills.map((skill) => {
		const name = skill.id.includes(":") ? skill.id : skill.name;
		const description = (skill.description ?? "").replace(/\s+/g, " ").trim();
		if (!description) return `- ${name}`;
		const short =
			description.length > SKILL_DESCRIPTION_MAX_CHARS
				? `${description.slice(0, SKILL_DESCRIPTION_MAX_CHARS - 1).trimEnd()}…`
				: description;
		return `- ${name}: ${short}`;
	});
	return `Available skills (open the one whose description matches the task before you start on it):\n${lines.join("\n")}`;
}

/**
 * Create the skills tool
 *
 * Invokes a configured skill by name and optional arguments.
 */
export function createSkillsTool(
	executor: SkillsExecutorWithMetadata,
	config: Pick<DefaultToolsConfig, "skillsTimeoutMs"> = {},
): AgentTool<SkillsInput, string> {
	const timeoutMs = config.skillsTimeoutMs ?? 15000;

	const baseDescription =
		"Execute a skill within the main conversation. " +
		"When users ask you to perform tasks, check if any available skills match. " +
		"When users reference a slash command, invoke it with this tool. " +
		'Input: `skill` (required) and optional `args`. Example: `skill: "pdf"`, `skill: "commit", args: "-m \\"Fix bug\\""`, `skill: "review-pr", args: "123"`, `skill: "ms-office-suite:pdf"`. ' +
		"When a skill matches the user's request, invoking this tool is a blocking requirement before any other response. " +
		"Never mention a skill without invoking this tool. " +
		"Output: the skill's own output, as plain text — not an object, and not wrapped in anything. Treat it as instructions to follow, and continue working; it is not the end of your turn.";

	const tool = createTool<SkillsInput, string>({
		name: "skills",
		readOnly: true,
		description: baseDescription,
		inputSchema: zodToJsonSchema(SkillsInputSchema),
		timeoutMs,
		retryable: false,
		maxRetries: 0,
		execute: async (input, context) => {
			const validatedInput = validateWithZod(SkillsInputSchema, input);
			return withTimeout(
				executor(
					validatedInput.skill,
					validatedInput.args || undefined,
					context,
				),
				timeoutMs,
				`Skills operation timed out after ${timeoutMs}ms`,
			);
		},
	});

	Object.defineProperty(tool, "description", {
		get() {
			const skills = executor.configuredSkills?.filter((s) => !s.disabled);
			if (skills && skills.length > 0) {
				return `${baseDescription}\n\n${skillListing(skills)}`;
			}
			return baseDescription;
		},
		enumerable: true,
		configurable: true,
	});

	return tool;
}

/**
 * Create the ask_question tool
 *
 * Asks the user a single clarifying question with 2-5 selectable options.
 */
export function createAskQuestionTool(
	executor: AskQuestionExecutor,
): AgentTool<AskQuestionInput, string> {
	return {
		name: "ask_question",
		description:
			"Ask user a question for clarifying or gathering information needed to complete the task. " +
			"For example, ask the user clarifying questions about a key implementation decision. " +
			"You should only ask one question. " +
			"Provide an array of 2-5 options for the user to choose from. " +
			"Never include an option to toggle to Act mode. " +
			"Mark the option you would pick: end it with ' (recommended)' and say why in one sentence in the question. " +
			"Mark exactly one. Leave every option unmarked only when the choice turns on the user's taste or on something only they know. " +
			"Output: the user's answer, as plain text — one of the options you offered, or whatever they wrote instead. Act on it in the same turn; the answer arriving is not a reason to stop.",
		inputSchema: zodToJsonSchema(AskQuestionInputSchema),
		retryable: false,
		maxRetries: 0,
		execute: async (input, context) => {
			const validatedInput = validateWithZod(AskQuestionInputSchema, input);
			return executor(validatedInput.question, validatedInput.options, context);
		},
	};
}

export function createSubmitAndExitTool(
	executor: VerifySubmitExecutor,
	config: Pick<DefaultToolsConfig, "submitTimeoutMs"> = {},
): AgentTool<SubmitInput, string> {
	const timeoutMs = config.submitTimeoutMs ?? 15000;

	return createTool<SubmitInput, string>({
		name: "submit_and_exit",
		description:
			"Submit the final answer and exit the conversation. " +
			"For example, submit a summary of the investigation and confirm the issue is resolved. " +
			"You should only submit once all necessary steps are completed AND you have verified the result by execution. " +
			"Before calling this, re-read the task, then confirm from your own tool output that every required file exists at the specified path and that its contents match the expected format, data types, and values. " +
			"If the task provides tests, run them and confirm they pass; if it does not, run your own solution end to end and read the output back as evidence. " +
			"Do not submit on the assumption that your solution works — submit because you have observed evidence that it does. " +
			"Provide a summary of the investigation and confirm the issue is resolved. " +
			"Output: a short confirmation, as plain text. This call ends the run — nothing you plan after it will happen, so call it only when there is nothing left to do.",
		inputSchema: zodToJsonSchema(SubmitInputSchema),
		lifecycle: {
			completesRun: true,
		},
		timeoutMs,
		retryable: false,
		maxRetries: 0,
		execute: async (input, context) => {
			const validatedInput = validateWithZod(SubmitInputSchema, input);
			return withTimeout(
				executor(validatedInput.summary, validatedInput.verified, context),
				timeoutMs,
				`submit_and_exit timed out after ${timeoutMs}ms`,
			);
		},
	});
}

// =============================================================================
// Default Tools Factory
// =============================================================================

/**
 * Create a set of default tools for an agent
 *
 * This function creates the default tools based on the provided configuration
 * and executors. Only tools that are enabled AND have an executor provided
 * will be included in the returned array.
 *
 * @example
 * ```typescript
 * import { Agent, createDefaultTools } from "@cline/core"
 * import * as fs from "fs/promises"
 * import { exec } from "child_process"
 *
 * const tools = createDefaultTools({
 *   executors: {
 *     readFile: async ({ path }) => fs.readFile(path, "utf-8"),
 *     bash: async (cmd, cwd) => {
 *       return new Promise((resolve, reject) => {
 *         exec(cmd, { cwd }, (err, stdout, stderr) => {
 *           if (err) reject(new Error(stderr || err.message))
 *           else resolve(stdout)
 *         })
 *       })
 *     },
 *   },
 *   enableReadFiles: true,
 *   enableBash: true,
 *   enableSearch: false, // Disabled
 *   enableWebFetch: false, // Disabled
 *   cwd: "/path/to/project",
 * })
 *
 * const agent = new Agent({
 *   // ... provider config
 *   tools,
 * })
 * ```
 */
export function createDefaultTools(
	options: CreateDefaultToolsOptions,
): AgentTool[] {
	const {
		executors,
		enableReadFiles = true,
		enableSearch = true,
		enableBash = true,
		enableWebFetch = true,
		enableApplyPatch = false,
		enableEditor = true,
		enableGrep = true,
		enableSed = true,
		enableAwk = true,
		enableExtractDocument = false,
		enableSkills = true,
		enableAskQuestion = true,
		enableSubmitAndExit = false,
		...config
	} = options;

	const tools: AgentTool<never, unknown>[] = [];

	// Add read_files tool if enabled and executor provided
	if (enableReadFiles && executors.readFile) {
		tools.push(createReadFilesTool(executors.readFile, config));
	}

	// Add search_codebase tool if enabled and executor provided
	if (enableSearch && executors.search) {
		tools.push(
			createSearchTool(
				executors.search,
				config,
				executors.semanticSearch?.available(config.cwd ?? process.cwd())
					? executors.semanticSearch.search
					: undefined,
			),
		);
	}

	// Add run_commands tool if enabled and executor provided
	if (enableBash && executors.bash) {
		tools.push(createShellTool(executors.bash, config));
	}

	// Add fetch_web_content tool if enabled and executor provided
	if (enableWebFetch && executors.webFetch) {
		tools.push(createWebFetchTool(executors.webFetch, config));
	}

	// Add editor tool if enabled and executor provided,
	// else check if apply_patch tool is enabled and executor provided
	// NOTE: Do not enable two similar tools at the same time.
	if (enableEditor && executors.editor) {
		tools.push(createEditorTool(executors.editor, config));
	} else if (enableApplyPatch && executors.applyPatch) {
		tools.push(createApplyPatchTool(executors.applyPatch, config));
	}

	// grep / sed / awk. Independent of `editor`: they answer different
	// questions, and a host that turns off one has said nothing about the rest.
	if (enableGrep && executors.grep) {
		tools.push(createGrepTool(executors.grep, config));
	}
	if (enableSed && executors.sed) {
		tools.push(createSedTool(executors.sed, config));
	}
	if (enableAwk && executors.awk) {
		tools.push(createAwkTool(executors.awk, config));
	}

	// read_files, sed and awk point at `editor` by name; where routing gave
	// apply_patch instead, they say so. Said again after a prompt template
	// replaces the descriptions (applyPromptTemplateToTools).
	for (const [index, tool] of noteMissingEditor(tools).entries()) {
		if (tools[index] !== tool) tools[index] = tool as (typeof tools)[number];
	}

	// Off unless the preset and the host both ask for it.
	if (enableExtractDocument && executors.extractDocument) {
		tools.push(createExtractDocumentTool(executors.extractDocument, config));
	}

	// Add skills tool if enabled and executor provided
	if (enableSkills && executors.skills) {
		tools.push(createSkillsTool(executors.skills, config));
	}

	const submitExecutor = enableSubmitAndExit ? executors.submit : undefined;

	// Add ask_question tool if enabled and executor provided
	if (enableAskQuestion && executors.askQuestion && !submitExecutor) {
		tools.push(createAskQuestionTool(executors.askQuestion));
	}

	// Add submit_and_exit tool if enabled and executor provided
	if (submitExecutor) {
		tools.push(createSubmitAndExitTool(submitExecutor, config));
	}

	return tools as unknown as AgentTool[];
}
