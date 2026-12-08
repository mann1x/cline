import { TerminalOutputFailureReason, telemetryService } from "@services/telemetry"
import { EventEmitter } from "events"
import * as vscode from "vscode"
import { stripAnsi } from "@/hosts/vscode/terminal/ansiUtils"
import { getLatestTerminalOutput } from "@/hosts/vscode/terminal/get-latest-output"
import {
	EXIT_CODE_EVENT_TIMEOUT_MS,
	isCompilingOutput,
	MARKERLESS_FIRST_DATA_TIMEOUT,
	MARKERLESS_IDLE_TIMEOUT,
	MARKERLESS_MAX_QUIET_TIME,
	MAX_FULL_OUTPUT_SIZE,
	MAX_UNRETRIEVED_LINES,
	PROCESS_HOT_TIMEOUT_COMPILING,
	PROCESS_HOT_TIMEOUT_NORMAL,
	TRUNCATE_KEEP_LINES,
} from "@/integrations/terminal/constants"
import type {
	ITerminalProcess,
	TerminalCompletionDetails,
	TerminalProcessEvents,
	UnobservedTerminalCommand,
} from "@/integrations/terminal/types"
import type { MarkerlessCompletionCause } from "@/services/telemetry/TelemetryService"
import { Logger } from "@/shared/services/Logger"
import { Osc633EventType, Osc633Parser } from "./osc633Parser"
import { POWERSHELL_EXIT_CODE_PROPERTY } from "./powershell-profile"
import type { PromptCheck } from "./shell-prompt-verdict"
import { classifyShellPrompt, getLastLine, isPowerShellContinuationPrompt, isWindowsShellPrompt } from "./shellPromptHeuristics"
import { shouldFallBackToTerminalSnapshot, terminalSnapshotFallbackMessage } from "./terminal-output-fallback"

/** Outcome of racing one stream read against command-completion signals. */
type StreamReadOutcome =
	| { kind: "data"; data: string }
	| { kind: "streamEnd" }
	| { kind: "executionEnd" }
	| { kind: "idle" }
	| { kind: "terminalClosed" }

/** How long the clipboard snapshot of the terminal may take before it is given up on. */
const TERMINAL_SNAPSHOT_TIMEOUT_MS = 5_000

/**
 * How long the stream and the end event get to close a command whose end
 * marker has already been read from the stream.
 */
const POST_FINISH_GRACE_MS = 2_000

/**
 * How long the shell's own prompt must sit unchanged at the end of a running
 * command's output before the command is taken to have ended.
 */
const PROMPT_RETURN_QUIET_MS = 10_000

const PROMPT_RETURNED_MESSAGE =
	"[VS Code did not report this command's end, but the shell is back at its prompt and has printed nothing for 10 seconds, so the command is treated as finished. Its exit code is unknown. (VS Code loses the end signal for some multi-line and subshell commands: microsoft/vscode#250764, #316556.)]"

const OUTPUT_NOT_DELIVERED_MESSAGE =
	"[The command was started, but VS Code delivered none of its output and never reported its end (a known VS Code fault with multi-line and ( ... ) subshell commands: microsoft/vscode#324392). It may have run to completion. What follows, if anything, is the terminal's visible contents, which can include earlier commands. To get a reliable result, send the command on one line, or put the script in a file and run the file.]"

const INCOMPLETE_INPUT_MESSAGE =
	"[The command was NOT run. The shell read it as unfinished and stopped at its continuation prompt (>>), waiting for more input: a quote, bracket or here-string in the command is not closed. The pending input was cancelled. In PowerShell a backslash does not escape a quote: inside '...' write '' for a quote, inside \"...\" write `\" . For text with many quotes, write it to a file with the editor and read the file in the command.]"

const SHELL_NEVER_STARTED_MESSAGE =
	"[The shell did not start this command within 30 seconds and printed nothing. The usual cause is an unfinished command line (an unclosed quote, bracket or here-string) that left the shell waiting for more input; check the quoting before sending it again. The terminal was set aside and the next command gets a fresh one.]"

/**
 * VscodeTerminalProcess - Manages command execution in VSCode's integrated terminal.
 *
 * This class handles command execution using VSCode's shell integration API.
 * It processes VSCode-specific escape sequences and streams output through events.
 *
 * Implements ITerminalProcess interface for polymorphic usage with CommandExecutor.
 *
 * Events:
 * - 'line': Emitted for each line of output
 * - 'completed': Emitted when the process completes
 * - 'continue': Emitted when continue() is called
 * - 'error': Emitted on process errors
 * - 'unobserved_command': Emitted when command completion cannot be observed
 */
export class VscodeTerminalProcess extends EventEmitter<TerminalProcessEvents> implements ITerminalProcess {
	waitForShellIntegration = true
	private isListening = true
	private buffer = ""
	private fullOutput = ""
	private lastRetrievedIndex = 0
	isHot = false
	private hotTimer: NodeJS.Timeout | null = null
	private exitCode: number | null | undefined = undefined
	/** The real exit code a PowerShell terminal reported (powershell-profile.ts). */
	private reportedExitCode: number | undefined = undefined
	/**
	 * Whether the prompt this command ended at can be told apart: it ended
	 * normally, with the markers, so a shell that prints the exit-code marker
	 * at its prompt printed it here too. Undefined until the command ends.
	 */
	private promptCheck: PromptCheck | undefined = undefined
	private foreignPrompt = false
	private signal: NodeJS.Signals | null = null
	private terminalClosedMidCommand = false
	private unobservedCommand: UnobservedTerminalCommand | undefined
	private ownership: "managed" | "continued" | "detached" = "managed"
	private activeCloseDisposable: vscode.Disposable | undefined
	private activeEndEventDisposable: vscode.Disposable | undefined
	private activeIterator: AsyncIterator<string> | undefined

	async run(terminal: vscode.Terminal, command: string) {
		this.exitCode = undefined
		this.reportedExitCode = undefined
		this.promptCheck = undefined
		this.foreignPrompt = false
		this.signal = null
		this.unobservedCommand = undefined

		// The pty may already be dead (exitStatus is set when the shell process
		// terminates). executeCommand()/sendText() on a dead terminal never
		// produces completion events, so fail fast instead of hanging.
		if (terminal.exitStatus !== undefined) {
			this.exitCode = terminal.exitStatus.code
			this.emit("error", new Error("The terminal's shell process has exited; the command was not run."))
			return
		}

		// The snapshot goes through the clipboard and three workbench commands,
		// none of which is bounded. It is a fallback for a command that already
		// failed to report, so it must not be the thing that holds the command
		// open: pandorum 2026-10-09, a command the shell never started stayed
		// "running" for the full 300 s with nothing logged after it was sent.
		const snapshotWithin = async (): Promise<string> => {
			let timer: NodeJS.Timeout | undefined
			try {
				return await Promise.race([
					getLatestTerminalOutput(),
					new Promise<string>((resolve) => {
						timer = setTimeout(() => {
							Logger.warn(
								`[TerminalProcess] Reading the terminal's contents did not finish within ${TERMINAL_SNAPSHOT_TIMEOUT_MS}ms; continuing without them`,
							)
							resolve("")
						}, TERMINAL_SNAPSHOT_TIMEOUT_MS)
					}),
				])
			} finally {
				if (timer) {
					clearTimeout(timer)
				}
			}
		}

		// When command does not produce any output, we can assume the shell integration API failed and as a fallback return the current terminal contents
		const returnCurrentTerminalContents = async () => {
			try {
				const terminalSnapshot = await snapshotWithin()
				if (terminalSnapshot && terminalSnapshot.trim()) {
					this.emit("line", terminalSnapshotFallbackMessage(terminalSnapshot))
				}
			} catch (error) {
				Logger.error("Error capturing terminal output:", error)
			}
		}

		if (terminal.shellIntegration && terminal.shellIntegration.executeCommand) {
			// Shell integration is available (VS Code 1.93+). The read() stream yields
			// raw terminal data including OSC 633 escape sequences. We use a
			// chunk-boundary-safe parser to strip those sequences and extract the
			// CommandExecuted (C) marker that delimits the start of command output.
			// Text after C is the command's actual output; everything before (prompt,
			// command echo) is naturally excluded by the marker.
			//
			// NOTE: VS Code excludes the CommandFinished (D) marker from read().
			// On normal completion it flushes buffered data and ends the stream
			// before firing onDidEndTerminalShellExecution with the exit code.
			// Starting another execution can force the previous end event before
			// its stream finishes flushing. We use the event for the exit code;
			// D-marker parsing only delimits output segments, not exit codes.
			const execution = terminal.shellIntegration.executeCommand(command)
			const stream = execution.read()
			const parser = new Osc633Parser()
			let didSeeCommandExecuted = false
			let inCommandOutput = false
			let preCommandBuffer = "" // text before C; emitted as fallback if C never arrives
			let didEmitEmptyLine = false

			// Listen for the shell execution end event to capture the exit code and
			// independently signal completion. The event normally follows the stream,
			// but a replacement execution can force the event before the stream ends.
			//
			// onDidEndTerminalShellExecution has been stable API since VS Code 1.93,
			// below our minimum supported version (see package.json engines.vscode), so it is
			// always available here. It fires for every execution on a shell-integrated
			// terminal, but only when shell integration actually reports command
			// completion — a command typed into a remote shell over ssh, for example,
			// has shell integration present but may never trigger this event for that
			// execution. That case is bounded by the exit-code race below, not by
			// feature-detecting the event itself.
			// Whether VS Code saw the shell start this execution. It is the one
			// signal that still arrives when the stream and the end event are both
			// lost (microsoft/vscode#324392), and it never arrives for input the
			// shell did not run, so it tells "ran, unreported" from "never ran".
			let executionStarted = false
			const startEventDisposable = vscode.window.onDidStartTerminalShellExecution((e) => {
				if (e.terminal === terminal && e.execution === execution) {
					executionStarted = true
				}
			})
			const resolveExecutionEnd = Promise.withResolvers<number | undefined>()
			const endEventDisposable = vscode.window.onDidEndTerminalShellExecution((e) => {
				if (e.terminal === terminal && e.execution === execution) {
					resolveExecutionEnd.resolve(e.exitCode)
				}
			})
			this.activeEndEventDisposable = endEventDisposable

			// Track terminal closure so a dying pty can't leave the read loop
			// blocked forever — the read() stream does not necessarily end when
			// the terminal is disposed mid-command.
			let terminalClosed = false
			let resolveTerminalClosed!: () => void
			const terminalClosedPromise = new Promise<void>((resolve) => {
				resolveTerminalClosed = resolve
			})
			const closeDisposable = vscode.window.onDidCloseTerminal((closedTerminal) => {
				if (closedTerminal === terminal) {
					terminalClosed = true
					resolveTerminalClosed()
				}
			})
			this.activeCloseDisposable = closeDisposable

			// The stream is pulled manually (rather than with for-await) so each
			// read can be raced against the markerless-completion timers and
			// terminal closure. When a timer wins the race, the outstanding read
			// is kept and reused on the next iteration — iterator.next() must
			// not be called again while a previous read is still pending.
			const iterator = stream[Symbol.asyncIterator]()
			this.activeIterator = iterator
			let pendingRead: Promise<IteratorResult<string>> | undefined
			const readNext = async (idleTimeoutMs: number | undefined): Promise<StreamReadOutcome> => {
				pendingRead ??= iterator.next()
				let idleTimer: NodeJS.Timeout | undefined
				const racers: Promise<StreamReadOutcome>[] = [
					pendingRead.then(
						(result): StreamReadOutcome =>
							result.done ? { kind: "streamEnd" } : { kind: "data", data: result.value },
					),
					resolveExecutionEnd.promise.then((): StreamReadOutcome => ({ kind: "executionEnd" })),
					terminalClosedPromise.then((): StreamReadOutcome => ({ kind: "terminalClosed" })),
				]
				if (idleTimeoutMs !== undefined) {
					racers.push(
						new Promise<StreamReadOutcome>((resolve) => {
							idleTimer = setTimeout(() => resolve({ kind: "idle" }), idleTimeoutMs)
						}),
					)
				}
				try {
					const outcome = await Promise.race(racers)
					if (outcome.kind === "data" || outcome.kind === "streamEnd") {
						pendingRead = undefined
					}
					return outcome
				} finally {
					if (idleTimer) {
						clearTimeout(idleTimer)
					}
				}
			}

			// Whether the loop completed via the markerless idle fallback: the
			// CommandExecuted (C) marker never arrived, so the stream will never
			// end on its own. This happens when commands are typed into a shell
			// that VS Code's shell integration script isn't running in — most
			// commonly an ssh session started from this terminal, where the
			// remote shell emits no OSC 633 sequences.
			let completedWithoutMarkers = false
			// The shell took the line as unfinished and is at its continuation
			// prompt: nothing ran, and nothing will until the input is cancelled.
			let incompleteInput = false
			// The end marker was read from the stream, which then stayed open.
			let didSeeCommandFinished = false
			// No end of any kind, but the shell's prompt came back and stayed.
			let promptReturned = false
			let interrupted = false
			// The last of everything printed since the command started, to see
			// whether it ends on the shell's prompt.
			let postCommandTail = ""
			let markerlessCause: MarkerlessCompletionCause | undefined
			let markerlessQuietMs = 0
			let receivedAnyData = false

			while (true) {
				// Until the C marker arrives, shell integration may not actually
				// be working, so bound each read with an idle timeout. Once C is
				// seen the markers are trusted to delimit the command — however
				// long and quiet it runs — and only terminal closure can
				// interrupt the read.
				//
				// Two exceptions, both for an end VS Code is known to lose. The end
				// marker already read from the stream means the command is over
				// whatever the stream does next. And the shell's own prompt as the
				// last thing printed, unchanged for a while, means the same with
				// less certainty -- so it waits longer and says so in the result.
				const idleTimeoutMs = !didSeeCommandExecuted
					? receivedAnyData
						? MARKERLESS_IDLE_TIMEOUT
						: MARKERLESS_FIRST_DATA_TIMEOUT
					: didSeeCommandFinished
						? POST_FINISH_GRACE_MS
						: isWindowsShellPrompt(getLastLine(stripAnsi(postCommandTail)))
							? PROMPT_RETURN_QUIET_MS
							: undefined
				const outcome = await readNext(idleTimeoutMs)

				if (outcome.kind === "streamEnd" || outcome.kind === "executionEnd") {
					break
				}
				if (outcome.kind === "terminalClosed") {
					Logger.warn("[TerminalProcess] Terminal closed while a command was running")
					break
				}
				if (outcome.kind === "idle" && didSeeCommandFinished) {
					Logger.log("[TerminalProcess] End marker read, but the stream stayed open; finishing the command")
					break
				}
				if (outcome.kind === "idle" && didSeeCommandExecuted) {
					promptReturned = true
					Logger.log("[TerminalProcess] No end reported, but the shell is back at its prompt; finishing the command")
					break
				}
				if (outcome.kind === "idle") {
					markerlessQuietMs += idleTimeoutMs ?? 0
					// Complete when the terminal has gone quiet on something that
					// looks like a shell prompt, or has been quiet for so long
					// that waiting further would just stall the task. A "strong"
					// prompt match (bash $, root #, PowerShell/CMD path, Python
					// REPL, starship) is trusted after a single idle period. A
					// "weak" match (bare > or %) is also produced by a still-running
					// command — a hung ssh session's continuation prompt, an
					// HTML/XML tag, a progress meter — so it's only trusted once
					// the full quiet timeout has elapsed, same as no match at all.
					const promptCandidate = getLastLine(stripAnsi(preCommandBuffer))
					if (isPowerShellContinuationPrompt(promptCandidate)) {
						incompleteInput = true
						completedWithoutMarkers = true
						markerlessCause = "incomplete_input"
						break
					}
					const promptStrength = classifyShellPrompt(promptCandidate)
					const quietTimeoutReached = markerlessQuietMs >= MARKERLESS_MAX_QUIET_TIME
					if (promptStrength === "strong" || quietTimeoutReached) {
						completedWithoutMarkers = true
						markerlessCause =
							promptStrength === "strong" ? "prompt_quiet" : receivedAnyData ? "max_quiet_time" : "no_data"
						break
					}
					continue
				}

				receivedAnyData = true
				markerlessQuietMs = 0
				let data = outcome.data

				// Ctrl+C detection: if user presses Ctrl+C, treat as command terminated
				if (data.includes("^C") || data.includes("\u0003")) {
					interrupted = true
					if (this.hotTimer) {
						clearTimeout(this.hotTimer)
					}
					this.isHot = false
					break
				}

				const { segments } = parser.parse(data)

				// Walk segments in order, gating text on the [C, D) marker window.
				// Text before C (prompt/echo) is buffered separately as a fallback;
				// if C never arrives (e.g. ssh/nested shells where SI is present
				// but not emitting markers), the buffered text is emitted at the end.
				let chunkOutput = ""
				for (const seg of segments) {
					if (seg.kind === "event") {
						if (seg.event.type === Osc633EventType.CommandExecuted) {
							didSeeCommandExecuted = true
							inCommandOutput = true
							preCommandBuffer = "" // discard pre-C text (was prompt/echo)
						} else if (
							seg.event.type === Osc633EventType.Property &&
							seg.event.key === POWERSHELL_EXIT_CODE_PROPERTY &&
							didSeeCommandExecuted
						) {
							const reported = Number.parseInt(seg.event.value, 10)
							if (!Number.isNaN(reported)) {
								this.reportedExitCode = reported
							}
						} else if (seg.event.type === Osc633EventType.CommandFinished) {
							didSeeCommandFinished = true
							inCommandOutput = false
							if (seg.event.exitCode !== undefined) {
								this.exitCode = seg.event.exitCode
							}
						}
					} else {
						// Text segment
						if (didSeeCommandExecuted) {
							postCommandTail = (postCommandTail + seg.text).slice(-2000)
						}
						if (inCommandOutput) {
							chunkOutput += seg.text
						} else if (!didSeeCommandExecuted) {
							// Pre-C text; buffer for the no-markers fallback.
							preCommandBuffer += seg.text
							// A markerless session (e.g. ssh) can stream indefinitely;
							// cap the buffer to prevent memory exhaustion.
							if (preCommandBuffer.length > MAX_FULL_OUTPUT_SIZE) {
								preCommandBuffer = preCommandBuffer.slice(-MAX_FULL_OUTPUT_SIZE / 2)
							}
						}
						// Post-D text (next prompt) is discarded.
					}
				}

				// Strip remaining ANSI escape sequences (colors, cursor moves, etc.)
				data = stripAnsi(chunkOutput)

				if (!data) {
					continue
				}

				// 2. Set isHot depending on the command
				// Set to hot to stall API requests until terminal is cool again
				this.isHot = true
				if (this.hotTimer) {
					clearTimeout(this.hotTimer)
				}
				// these markers indicate the command is some kind of local dev server recompiling the app, which we want to wait for output of before sending request to cline
				const isCompiling = isCompilingOutput(data)
				this.hotTimer = setTimeout(
					() => {
						this.isHot = false
					},
					isCompiling ? PROCESS_HOT_TIMEOUT_COMPILING : PROCESS_HOT_TIMEOUT_NORMAL,
				)

				// For non-immediately returning commands we want to show loading spinner right away but this wouldn't happen until it emits a line break, so as soon as we get any output we emit "" to let webview know to show spinner
				// This is only done for the sake of unblocking the UI, in case there may be some time before the command emits a full line
				if (!didEmitEmptyLine && !this.fullOutput && data) {
					this.emit("line", "") // empty line to indicate start of command output stream
					didEmitEmptyLine = true
				}

				this.fullOutput += data

				// Cap fullOutput at MAX_FULL_OUTPUT_SIZE to prevent memory exhaustion
				if (this.fullOutput.length > MAX_FULL_OUTPUT_SIZE) {
					// Keep last half of max size
					this.fullOutput = this.fullOutput.slice(-MAX_FULL_OUTPUT_SIZE / 2)
					// Reset lastRetrievedIndex since we truncated the beginning
					this.lastRetrievedIndex = 0
				}

				if (this.isListening) {
					this.emitIfEol(data, chunkOutput)
					this.lastRetrievedIndex = this.fullOutput.length - this.buffer.length
				}
			}

			if (completedWithoutMarkers) {
				Logger.log(
					`[TerminalProcess] Command ended without a completion marker (cause=${markerlessCause}, quiet=${markerlessQuietMs}ms, data=${receivedAnyData}, started=${executionStarted})`,
				)
			}
			if (incompleteInput) {
				// Ctrl+C drops the pending input and returns the shell to its
				// prompt, so the terminal is usable and the next command is not
				// appended to this one.
				try {
					terminal.sendText("\u0003", false)
				} catch (error) {
					Logger.warn("[TerminalProcess] Could not cancel the unfinished input", error)
				}
			}

			closeDisposable.dispose()
			this.activeCloseDisposable = undefined
			// Release the stream iterator. On the markerless/terminal-closed
			// paths a read is still pending; return() lets a well-behaved
			// iterator clean up instead of holding the stream open. Not
			// awaited: a generator blocked on a pending await settles return()
			// only when that await settles, which may be never.
			try {
				iterator.return?.()?.catch?.(() => {})
			} catch {
				// The iterator does not support early termination.
			}
			this.activeIterator = undefined
			this.emitRemainingBufferIfListening()

			// Await the exit code from onDidEndTerminalShellExecution. Race with a
			// timeout in case the stream ended but the event never fires —
			// this happens when shell integration is attached but not reporting
			// completion for this execution (e.g. commands typed into a remote
			// ssh session), not because the API is unavailable.
			let exitCodeEventTimedOut = false
			const eventExitCode = await Promise.race([
				resolveExecutionEnd.promise,
				new Promise<undefined>((resolve) => {
					setTimeout(() => {
						exitCodeEventTimedOut = true
						resolve(undefined)
					}, EXIT_CODE_EVENT_TIMEOUT_MS)
				}),
			])
			endEventDisposable.dispose()
			startEventDisposable.dispose()
			this.activeEndEventDisposable = undefined

			if (exitCodeEventTimedOut) {
				// A lost exit code silently reports the command as successful to the
				// agent (no exitCode means no CommandExitError below) — worth a log
				// since it's otherwise invisible.
				Logger.warn(
					`[TerminalProcess] onDidEndTerminalShellExecution did not fire within ${EXIT_CODE_EVENT_TIMEOUT_MS}ms; exit code unknown`,
				)
			}

			// Prefer the event-captured exit code (reliable source — the D marker
			// is stripped from the read() stream by VS Code). Fall back to the
			// parser-extracted exit code (from the D marker) if the event didn't
			// fire in time.
			if (eventExitCode !== undefined) {
				this.exitCode = eventExitCode
			}
			// VS Code's PowerShell integration says only 0 or 1: it decides
			// whether the command failed. The terminal's own report says which
			// code a failing program returned; 0 there means a cmdlet failed.
			if (this.exitCode !== 0 && this.reportedExitCode !== undefined && this.reportedExitCode !== 0) {
				this.exitCode = this.reportedExitCode
			}

			// If we never saw the CommandExecuted (C) marker (e.g. ssh/nested
			// shells where shell integration is present but not emitting markers),
			// emit the buffered pre-C text as a fallback so the user still gets
			// output.
			if (!didSeeCommandExecuted && preCommandBuffer.trim() && !incompleteInput) {
				const fallbackData = stripAnsi(preCommandBuffer)
				if (fallbackData) {
					this.fullOutput += fallbackData
					if (this.isListening) {
						this.emitIfEol(fallbackData, preCommandBuffer)
						this.emitRemainingBufferIfListening()
					}
				}
			}

			// "No output" is not "no capture". A silent success -- `Copy-Item`,
			// `Set-Content`, `mkdir`, `cd`, `git add` -- prints nothing by design,
			// and shell integration reported that faithfully. Treating it as a
			// failed read substituted the terminal's visible contents, handing the
			// model an *earlier* command's output as this one's, which it then
			// acted on; see `terminal-output-fallback` for the measurement. It is
			// a successful execution that happens to have nothing to say, and is
			// counted as one.
			const captureFailed = shouldFallBackToTerminalSnapshot({
				capturedOutput: Boolean(this.fullOutput.trim()),
				sawCommandExecuted: didSeeCommandExecuted,
				sawExecutionEnd: !exitCodeEventTimedOut,
				terminalClosed,
			})

			// the command process is finished, let's check the output to see if we need to use the terminal capture fallback
			if (!this.fullOutput.trim() && captureFailed && !incompleteInput) {
				// No output captured via shell integration, trying fallback
				telemetryService.captureTerminalOutputFailure(
					terminalClosed ? TerminalOutputFailureReason.TERMINAL_CLOSED : TerminalOutputFailureReason.TIMEOUT,
					"vscode",
				)
				// The clipboard fallback reads the *active* terminal, so it is
				// meaningless once this terminal has closed.
				// (Undefined detail values are omitted from the event; markerlessCause
				// is only set when the markerless fallback completed the command.)
				const fallbackDetails = {
					terminalExecutionMode: "vscodeTerminal" as const,
					markerlessCause,
					terminalClosed: terminalClosed || undefined,
				}
				if (!terminalClosed) {
					await returnCurrentTerminalContents()
					// Check if fallback worked
					const terminalSnapshot = await snapshotWithin()
					if (terminalSnapshot && terminalSnapshot.trim()) {
						telemetryService.captureTerminalExecution(true, "vscode", "clipboard", fallbackDetails)
					} else {
						telemetryService.captureTerminalExecution(false, "vscode", "none", fallbackDetails)
					}
				} else {
					telemetryService.captureTerminalExecution(false, "vscode", "none", fallbackDetails)
				}
			} else {
				// Output was captured — or the C marker proved the stream worked
				// and the command legitimately printed nothing. Distinguish *how*
				// completion was observed: real OSC 633 C/D markers
				// ("shell_integration") vs the idle/prompt heuristic fallback
				// ("markerless_heuristic") when markers never arrived. Folding the
				// latter into "shell_integration" successes would inflate the
				// metric this PR's fixes are evaluated against. A terminal closed
				// mid-command is not a success even though some output was
				// captured — the command was interrupted.
				telemetryService.captureTerminalExecution(
					!terminalClosed,
					"vscode",
					completedWithoutMarkers ? "markerless_heuristic" : "shell_integration",
					{
						exitCode: this.exitCode,
						terminalExecutionMode: "vscodeTerminal",
						markerlessCause,
						terminalClosed: terminalClosed || undefined,
					},
				)
			}

			// for now we don't want this delaying requests since we don't send diagnostics automatically anymore (previous: "even though the command is finished, we still want to consider it 'hot' in case so that api request stalls to let diagnostics catch up")
			// to explain this further, before we would send workspace diagnostics automatically with each request, but now we only send new diagnostics after file edits, so there's no need to wait for a bit after commands run to let diagnostics catch up
			if (this.hotTimer) {
				clearTimeout(this.hotTimer)
			}
			this.isHot = false

			if (terminalClosed) {
				this.terminalClosedMidCommand = true
				this.emit("line", "[The terminal closed while the command was running; output may be incomplete.]")
			} else if (incompleteInput) {
				this.emit("line", INCOMPLETE_INPUT_MESSAGE)
			} else if (promptReturned) {
				this.emit("line", PROMPT_RETURNED_MESSAGE)
			} else if (completedWithoutMarkers && markerlessCause === "no_data") {
				this.emit("line", executionStarted ? OUTPUT_NOT_DELIVERED_MESSAGE : SHELL_NEVER_STARTED_MESSAGE)
			} else if (completedWithoutMarkers) {
				this.emit(
					"line",
					"[Shell integration did not report command completion (this happens e.g. inside ssh or nested shells); output was captured with a timing heuristic, may be incomplete or include the shell prompt, and the command may still be running.]",
				)
			} else if (!this.fullOutput.trim() && !captureFailed) {
				// Said rather than left blank. This is the case that used to be
				// filled with the terminal's visible contents, and an empty result
				// with no explanation invites the same wrong conclusion by a
				// different route -- that something went unrecorded, and the state
				// of the file is anyone's guess.
				this.emit("line", "[The command produced no output. It ran to completion and printed nothing.]")
			}

			// A terminal whose shell isn't emitting completion markers (e.g. it
			// is inside an ssh session) must not be reused for later commands:
			// tell the manager to evict it without conflating this path with the
			// sendText fallback, which has different cleanup semantics.
			// Not after an unfinished input: its markers are fine, the shell just
			// never ran anything, and the cancel above put it back at its prompt.
			if (completedWithoutMarkers && !incompleteInput) {
				this.markCommandUnobserved("markerlessShellIntegration")
			}
			this.promptCheck = {
				checkable:
					didSeeCommandExecuted &&
					!completedWithoutMarkers &&
					!incompleteInput &&
					!promptReturned &&
					!interrupted &&
					!terminalClosed &&
					!exitCodeEventTimedOut,
				shellMarkerSeen: this.reportedExitCode !== undefined,
			}
			this.emit("completed", this.getCompletionDetails())
			this.emit("continue")
		} else {
			// no shell integration detected, we'll fallback to running the command and capturing the terminal's output after some time
			telemetryService.captureTerminalOutputFailure(TerminalOutputFailureReason.NO_SHELL_INTEGRATION, "vscode")
			terminal.sendText(command, true)

			// wait 3 seconds for the command to run
			await new Promise((resolve) => setTimeout(resolve, 3000))

			// For terminals without shell integration, also try to capture terminal content
			await returnCurrentTerminalContents()
			// Check if clipboard fallback worked
			const terminalSnapshot = await snapshotWithin()
			if (terminalSnapshot && terminalSnapshot.trim()) {
				telemetryService.captureTerminalExecution(true, "vscode", "clipboard", {
					terminalExecutionMode: "vscodeTerminal",
				})
			} else {
				telemetryService.captureTerminalExecution(false, "vscode", "none", {
					terminalExecutionMode: "vscodeTerminal",
				})
			}
			// For terminals without shell integration, we can't know when the command completes
			// So we'll just emit the continue event after a delay
			this.markCommandUnobserved("sendText")
			this.emit("completed", this.getCompletionDetails())
			this.emit("continue")
		}
	}

	// Inspired by https://github.com/sindresorhus/execa/blob/main/lib/transform/split.js
	private emitIfEol(chunk: string, raw: string = chunk) {
		// Text as it arrives, for a reader that cannot wait for a newline: a
		// prompt such as "Choose: " never ends its line (running-commands.ts).
		// `raw` keeps the escape sequences, for run_commands' "colors" and
		// "screenshot".
		this.emit("chunk", chunk, raw)
		this.buffer += chunk
		let lineEndIndex: number
		while ((lineEndIndex = this.buffer.indexOf("\n")) !== -1) {
			const line = this.buffer.slice(0, lineEndIndex).trimEnd() // removes trailing \r
			// Remove \r if present (for Windows-style line endings)
			// if (line.endsWith("\r")) {
			// 	line = line.slice(0, -1)
			// }
			this.emit("line", line)
			this.buffer = this.buffer.slice(lineEndIndex + 1)
		}
	}

	private emitRemainingBufferIfListening() {
		if (this.buffer && this.isListening) {
			const remainingBuffer = this.removeLastLineArtifacts(this.buffer)
			if (remainingBuffer) {
				this.emit("line", remainingBuffer)
			}
			this.buffer = ""
			this.lastRetrievedIndex = this.fullOutput.length
		}
	}

	continue() {
		if (this.ownership === "managed") {
			this.ownership = "continued"
		}
		this.emitRemainingBufferIfListening()
		this.isListening = false
		this.removeAllListeners("line")
		this.emit("continue")
	}

	/**
	 * Resolve the awaited promise while the command keeps running ("Proceed
	 * While Running"). Listeners stay attached and 'line' events keep
	 * flowing — unlike continue() — so callers can stream the remaining
	 * output until the command actually completes. Because 'completed' is
	 * only emitted by the read loop when the command genuinely ends, the
	 * terminal stays busy and is not eligible for reuse until then.
	 */
	detach() {
		this.ownership = "detached"
		// Flush any partial line (no trailing newline yet) so it reaches
		// listeners before the awaited promise resolves; otherwise it would be
		// dropped from both the partial output and the log capture if the
		// command exits without further newline-terminated output.
		this.emitRemainingBufferIfListening()
		this.emit("continue")
	}

	/** Who owns the command now: Cerebriline, or the user after continue()/detach(). */
	getOwnership(): UnobservedTerminalCommand["ownership"] {
		return this.ownership
	}

	releaseActiveExecutionResources(): void {
		this.activeCloseDisposable?.dispose()
		this.activeCloseDisposable = undefined
		this.activeEndEventDisposable?.dispose()
		this.activeEndEventDisposable = undefined
		try {
			this.activeIterator?.return?.()?.catch?.(() => {})
		} catch {
			// The iterator does not support early termination.
		}
		this.activeIterator = undefined
	}

	private markCommandUnobserved(source: UnobservedTerminalCommand["source"]): void {
		const command = { source, ownership: this.ownership }
		this.unobservedCommand = command
		this.emit("unobserved_command", command)
	}

	/**
	 * Get output that hasn't been retrieved yet.
	 * Truncates if output is too large to prevent context window overflow.
	 * @returns The unretrieved output (truncated if necessary)
	 */
	getUnretrievedOutput(): string {
		const unretrieved = this.fullOutput.slice(this.lastRetrievedIndex)
		this.lastRetrievedIndex = this.fullOutput.length

		// Truncate if too many lines to prevent context overflow
		const lines = unretrieved.split("\n")
		if (lines.length > MAX_UNRETRIEVED_LINES) {
			const first = lines.slice(0, TRUNCATE_KEEP_LINES)
			const last = lines.slice(-TRUNCATE_KEEP_LINES)
			const skipped = lines.length - first.length - last.length
			return this.removeLastLineArtifacts([...first, `\n... (${skipped} lines truncated) ...\n`, ...last].join("\n"))
		}

		return this.removeLastLineArtifacts(unretrieved)
	}

	getCompletionDetails(): TerminalCompletionDetails {
		return {
			exitCode: this.exitCode,
			signal: this.signal,
			terminalClosed: this.terminalClosedMidCommand,
			unobservedCommand: this.unobservedCommand,
			...(this.foreignPrompt ? { endedAtForeignPrompt: true } : {}),
		}
	}

	/** How the prompt this command ended at can be judged; see promptCheck. */
	getPromptCheck(): PromptCheck | undefined {
		return this.promptCheck
	}

	/**
	 * The terminal manager's verdict: the command ended at a prompt that is not
	 * the shell's, so something it started (a REPL) holds the terminal.
	 */
	markEndedAtForeignPrompt(): void {
		this.foreignPrompt = true
	}

	// some processing to remove artifacts like '%' at the end of the buffer (it seems that since vsode uses % at the beginning of newlines in terminal, it makes its way into the stream)
	// This modification will remove '%', '$', '#', or '>' followed by optional whitespace
	removeLastLineArtifacts(output: string) {
		const lines = output.trimEnd().split("\n")
		if (lines.length > 0) {
			const lastLine = lines[lines.length - 1]
			// Remove prompt characters and trailing whitespace from the last line
			lines[lines.length - 1] = lastLine.replace(/[%$#>]\s*$/, "")
		}
		return lines.join("\n").trimEnd()
	}
}

export type TerminalProcessResultPromise = VscodeTerminalProcess & Promise<void>

// Similar to execa's ResultPromise, this lets us create a mixin of both a TerminalProcess and a Promise: https://github.com/sindresorhus/execa/blob/main/lib/methods/promise.js
export function mergePromise(process: VscodeTerminalProcess, promise: Promise<void>): TerminalProcessResultPromise {
	const nativePromisePrototype = (async () => {})().constructor.prototype
	const descriptors = ["then", "catch", "finally"].map(
		(property) => [property, Reflect.getOwnPropertyDescriptor(nativePromisePrototype, property)] as const,
	)
	for (const [property, descriptor] of descriptors) {
		if (descriptor) {
			const value = descriptor.value.bind(promise)
			Reflect.defineProperty(process, property, { ...descriptor, value })
		}
	}
	return process as TerminalProcessResultPromise
}
