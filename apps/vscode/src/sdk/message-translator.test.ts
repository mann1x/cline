import type { CoreSessionEvent } from "@cline/core"
import { MAX_COMMAND_OUTPUT_CHARS } from "@cline/core"
import type { Message as SdkMessage } from "@cline/llms"
import { readGenerationNoticeCapability } from "@cline/llms"
import type { AgentEvent, MessageWithMetadata } from "@cline/shared"
import { COMMAND_OUTPUT_STRING } from "@shared/combineCommandSequences"
import type {
	ClineAskUseMcpServer,
	ClineMessage,
	ClineSaySubagentStatus,
	ClineSayTool,
	SubagentStatusItem,
} from "@shared/ExtensionMessage"
import { Logger } from "@shared/services/Logger"
import * as fs from "fs"
import * as os from "os"
import * as path from "path"
import { describe, expect, it, vi } from "vitest"
import { getDesktopDir } from "@/utils/path"
import {
	applySubagentCompactions,
	applySubagentIterationCap,
	buildToolApprovalAskMessage,
	configuredAgentUsage,
	editAnswer,
	extractToolOutputImages,
	extractToolOutputText,
	historyItemToSessionFields,
	MessageTranslatorState,
	sdkMessagesToClineMessages,
	spawnBatchMembers,
	spawnTaskText,
	summarizeSubagentUsageByProvider,
	toolAnswer,
	translateSessionEvent,
} from "./message-translator"

// ---------------------------------------------------------------------------
// MessageTranslatorState
// ---------------------------------------------------------------------------

describe("MessageTranslatorState", () => {
	it("generates unique timestamps", () => {
		const state = new MessageTranslatorState()
		const ts1 = state.nextTs()
		const ts2 = state.nextTs()
		expect(ts2).toBeGreaterThan(ts1)
	})

	it("tracks streaming text timestamps", () => {
		const state = new MessageTranslatorState()
		const ts1 = state.getStreamingTextTs()
		const ts2 = state.getStreamingTextTs()
		// Same ts while streaming
		expect(ts2).toBe(ts1)
	})

	it("clears streaming text and returns the ts", () => {
		const state = new MessageTranslatorState()
		const ts = state.getStreamingTextTs()
		const cleared = state.clearStreamingText()
		expect(cleared).toBe(ts)

		// Next call should get a new ts
		const newTs = state.getStreamingTextTs()
		expect(newTs).toBeGreaterThan(ts)
	})

	it("clearStreamingText without prior get returns a new ts", () => {
		const state = new MessageTranslatorState()
		const ts = state.clearStreamingText()
		expect(typeof ts).toBe("number")
	})

	it("tracks streaming reasoning timestamps", () => {
		const state = new MessageTranslatorState()
		const ts1 = state.getStreamingReasoningTs()
		const ts2 = state.getStreamingReasoningTs()
		expect(ts2).toBe(ts1)

		const cleared = state.clearStreamingReasoning()
		expect(cleared).toBe(ts1)

		const newTs = state.getStreamingReasoningTs()
		expect(newTs).toBeGreaterThan(ts1)
	})

	it("tracks streaming tool timestamps", () => {
		const state = new MessageTranslatorState()
		const ts1 = state.getStreamingToolTs()
		const ts2 = state.getStreamingToolTs()
		expect(ts2).toBe(ts1)

		const cleared = state.clearStreamingTool()
		expect(cleared).toBe(ts1)

		const newTs = state.getStreamingToolTs()
		expect(newTs).toBeGreaterThan(ts1)
	})

	it("reset clears all streaming state", () => {
		const state = new MessageTranslatorState()
		const textTs = state.getStreamingTextTs()
		const reasoningTs = state.getStreamingReasoningTs()
		const toolTs = state.getStreamingToolTs()

		state.reset()

		// After reset, new streaming ts should be different
		const newTextTs = state.getStreamingTextTs()
		const newReasoningTs = state.getStreamingReasoningTs()
		const newToolTs = state.getStreamingToolTs()

		expect(newTextTs).toBeGreaterThan(textTs)
		expect(newReasoningTs).toBeGreaterThan(reasoningTs)
		expect(newToolTs).toBeGreaterThan(toolTs)
	})

	it("reset clears stale approved tool prompt rows", () => {
		const state = new MessageTranslatorState()
		state.recordApprovedToolMessageTs("approved-call", 42)

		state.reset()

		expect(state.consumeApprovedToolMessageTs("approved-call")).toBeUndefined()
	})

	it("reset() (per-iteration) does NOT clear attemptCompletionSeen — it is turn-scoped", () => {
		// The agent can call the completion tool in one iteration and the loop then emits another
		// `iteration_start` → state.reset() before the turn's `done` event. The completion signal
		// is turn-scoped and must survive per-iteration resets; otherwise the turn-end phase
		// resolves to awaiting_followup instead of completed and the footer shows no
		// "Start New Task" button despite the green "Task Completed" box.
		const state = new MessageTranslatorState()
		state.setAttemptCompletionSeen()
		expect(state.wasAttemptCompletionSeen()).toBe(true)

		state.reset() // simulates the next iteration_start mid-turn

		expect(state.wasAttemptCompletionSeen()).toBe(true)
	})

	it("clearTurnOutcome() clears attemptCompletionSeen for a genuinely new turn/task", () => {
		const state = new MessageTranslatorState()
		state.setAttemptCompletionSeen()
		state.clearTurnOutcome()
		expect(state.wasAttemptCompletionSeen()).toBe(false)
	})
})

// ---------------------------------------------------------------------------
// translateSessionEvent — chunk events
// ---------------------------------------------------------------------------

describe("translateSessionEvent — chunk events", () => {
	it("ignores agent stream chunks (raw model output not displayed)", () => {
		// Chunk events contain raw model output which may include JSON,
		// tool call fragments, etc. The structured agent_event system
		// (content_start/update/end) is used for displayable content.
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "chunk",
			payload: {
				sessionId: "session-1",
				stream: "agent",
				chunk: '{"type":"iteration_start",...}',
				ts: Date.now(),
			},
		}

		const result = translateSessionEvent(event, state)
		expect(result.messages).toHaveLength(0)
		expect(result.sessionEnded).toBe(false)
		expect(result.turnComplete).toBe(false)
	})

	// 127 of these per pandorum run, warned as unhandled. It is not unhandled:
	// it carries the session snapshot the host projects elsewhere, and there is
	// nothing in it to draw. A warning that is always wrong trains the reader
	// to ignore the ones that are not.
	it("passes over a session snapshot without warning", () => {
		const warn = vi.spyOn(Logger, "warn").mockImplementation(() => undefined)
		const state = new MessageTranslatorState()
		const event = {
			type: "session_snapshot",
			payload: { sessionId: "session-1" },
		} as unknown as CoreSessionEvent

		const result = translateSessionEvent(event, state)

		expect(result.messages).toHaveLength(0)
		expect(warn).not.toHaveBeenCalled()
		warn.mockRestore()
	})

	it("ignores stdout/stderr chunks", () => {
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "chunk",
			payload: {
				sessionId: "session-1",
				stream: "stdout",
				chunk: "some output",
				ts: Date.now(),
			},
		}

		const result = translateSessionEvent(event, state)
		expect(result.messages).toHaveLength(0)
	})
})

// ---------------------------------------------------------------------------
// translateSessionEvent — pending prompts
// ---------------------------------------------------------------------------

describe("translateSessionEvent — pending prompts", () => {
	it("renders a submitted queued prompt as user feedback", () => {
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "pending_prompt_submitted",
			payload: {
				sessionId: "session-1",
				id: "pending-1",
				prompt: "please just finish",
				delivery: "queue",
				attachmentCount: 2,
				userImages: ["image.png"],
				userFiles: ["notes.txt"],
			},
		}

		const result = translateSessionEvent(event, state)

		expect(result.messages).toEqual([
			expect.objectContaining({
				type: "say",
				say: "user_feedback",
				text: "please just finish",
				images: ["image.png"],
				files: ["notes.txt"],
				partial: false,
			}),
		])
	})

	it("renders a note the runtime queued as a note, not as the user's message", () => {
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "pending_prompt_submitted",
			payload: {
				sessionId: "session-1",
				id: "pending-2",
				prompt: "While your agents were running, the agent system reported agents stuck for a long time.",
				delivery: "steer",
				attachmentCount: 0,
				origin: "harness",
			},
		}

		const result = translateSessionEvent(event, state)

		expect(result.messages).toEqual([
			expect.objectContaining({
				type: "say",
				say: "info",
				text: "Note from Cerebriline to the model:\n\nWhile your agents were running, the agent system reported agents stuck for a long time.",
			}),
		])
	})

	it("strips runtime-generated mode notices from the queued prompt echo", () => {
		// The webview shows what the user typed; the <mode_notice> element the
		// mode coordinator stamps onto outbound prompts is model-facing context
		// and must never render as user text.
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "pending_prompt_submitted",
			payload: {
				sessionId: "session-1",
				id: "pending-1",
				prompt: "<mode_notice>The user switched from plan mode to act mode before sending this message.</mode_notice>\nplease just finish",
				delivery: "queue",
				attachmentCount: 0,
			},
		}

		const result = translateSessionEvent(event, state)

		expect(result.messages).toEqual([
			expect.objectContaining({
				say: "user_feedback",
				text: "please just finish",
			}),
		])
	})

	it("does not echo a synthetic resumption prompt that was auto-queued behind a settling abort", () => {
		// A bare Resume that races the abort settling is auto-queued by the
		// runtime; when it drains, the submitted-prompt echo must not leak the
		// synthetic [TASK RESUMPTION] text as a visible user bubble (it is
		// hidden from every other transcript surface, and a visible bubble
		// would shift edit/regenerate ordinal mapping).
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "pending_prompt_submitted",
			payload: {
				sessionId: "session-1",
				id: "pending-1",
				prompt: "[TASK RESUMPTION] Please continue where you left off.",
				delivery: "queue",
				attachmentCount: 0,
			},
		}

		const result = translateSessionEvent(event, state)

		expect(result.messages).toEqual([])
	})

	it("still renders attachments carried by a synthetic resumption prompt, without the synthetic text", () => {
		// Attachment-only follow-ups ride on the synthetic prompt; the user's
		// images/files are real content and must stay visible (matching
		// isSyntheticSdkUserMessage, which counts such messages as visible).
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "pending_prompt_submitted",
			payload: {
				sessionId: "session-1",
				id: "pending-1",
				prompt: '<user_input mode="act">[TASK RESUMPTION] Please continue where you left off.</user_input>',
				delivery: "queue",
				attachmentCount: 1,
				userImages: ["image.png"],
			},
		}

		const result = translateSessionEvent(event, state)

		expect(result.messages).toEqual([
			expect.objectContaining({
				say: "user_feedback",
				text: "",
				images: ["image.png"],
			}),
		])
	})
})

// ---------------------------------------------------------------------------
// translateSessionEvent — agent_event (content_start)
// ---------------------------------------------------------------------------

describe("translateSessionEvent — agent_event content_start", () => {
	it("stamps the call id on the rows of the calls that put tasks on the board, and only those", () => {
		const row = (toolName: string, toolCallId: string, input: unknown) => {
			const state = new MessageTranslatorState()
			const start = translateSessionEvent(
				{
					type: "agent_event",
					payload: {
						sessionId: "session-1",
						event: { type: "content_start", contentType: "tool", toolName, toolCallId, input } as AgentEvent,
					},
				},
				state,
			)
			const end = translateSessionEvent(
				{
					type: "agent_event",
					payload: {
						sessionId: "session-1",
						event: { type: "content_end", contentType: "tool", toolName, toolCallId, output: "ok" } as AgentEvent,
					},
				},
				state,
			)
			return [start.messages[0], end.messages[0]].map((message) => JSON.parse(message?.text ?? "{}"))
		}
		for (const parsed of row("task_plan", "plan-call", { tasks: [{ title: "A" }] })) {
			expect(parsed.callId).toBe("plan-call")
		}
		for (const parsed of row("grep", "grep-call", { pattern: "x" })) {
			expect(parsed.callId).toBeUndefined()
		}
	})

	it("reuses the approved tool prompt row for the matching tool lifecycle", () => {
		const state = new MessageTranslatorState()
		const approvedMessageTs = 42
		state.recordApprovedToolMessageTs("approved-call", approvedMessageTs)

		const startResult = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "content_start",
						contentType: "tool",
						toolName: "editor",
						toolCallId: "approved-call",
						input: {
							path: "/src/app.ts",
							old_text: "return false",
							new_text: "return true",
						},
					} as AgentEvent,
				},
			},
			state,
		)

		expect(startResult.messages).toHaveLength(1)
		expect(startResult.messages[0]).toMatchObject({
			ts: approvedMessageTs,
			type: "say",
			say: "tool",
			partial: true,
		})

		const endResult = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "content_end",
						contentType: "tool",
						toolName: "editor",
						toolCallId: "approved-call",
					} as AgentEvent,
				},
			},
			state,
		)

		expect(endResult.messages).toHaveLength(1)
		expect(endResult.messages[0]).toMatchObject({
			ts: approvedMessageTs,
			type: "say",
			say: "tool",
			partial: false,
		})
		expect(JSON.parse(endResult.messages[0].text ?? "{}")).toMatchObject({
			tool: "editedExistingFile",
			path: "/src/app.ts",
		})
	})

	it("reuses the approved command prompt row for the matching command lifecycle", () => {
		const state = new MessageTranslatorState()
		const approvedMessageTs = state.nextTs()
		state.recordApprovedToolMessageTs("command-call", approvedMessageTs)

		const startResult = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "content_start",
						contentType: "tool",
						toolName: "execute_command",
						toolCallId: "command-call",
						input: { command: "npm test" },
					} as AgentEvent,
				},
			},
			state,
		)

		expect(startResult.messages[0]).toMatchObject({
			ts: approvedMessageTs,
			type: "say",
			say: "command",
			partial: true,
		})

		const endResult = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "content_end",
						contentType: "tool",
						toolName: "execute_command",
						toolCallId: "command-call",
						output: [{ result: "passed", success: true }],
					} as AgentEvent,
				},
			},
			state,
		)

		expect(endResult.messages[0]).toMatchObject({
			ts: approvedMessageTs,
			type: "say",
			say: "command",
			partial: false,
			commandCompleted: true,
		})
	})

	it("reuses the approved MCP prompt row for the matching MCP tool lifecycle", () => {
		const state = new MessageTranslatorState()
		const approvedMessageTs = state.nextTs()
		state.recordApprovedToolMessageTs("mcp-call", approvedMessageTs)

		const startResult = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "content_start",
						contentType: "tool",
						toolName: "notion__notion-get-users",
						toolCallId: "mcp-call",
						input: { user_id: "self" },
					} as AgentEvent,
				},
			},
			state,
		)

		expect(startResult.messages[0]).toMatchObject({
			ts: approvedMessageTs,
			type: "say",
			say: "use_mcp_server",
			partial: true,
		})

		const endResult = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "content_end",
						contentType: "tool",
						toolName: "notion__notion-get-users",
						toolCallId: "mcp-call",
						output: "ok",
					} as AgentEvent,
				},
			},
			state,
		)

		expect(endResult.messages[0]).toMatchObject({
			ts: approvedMessageTs,
			type: "say",
			say: "use_mcp_server",
			partial: false,
		})
	})

	it("consumes an approved prompt row only once", () => {
		const state = new MessageTranslatorState()
		const approvedMessageTs = state.nextTs()
		state.recordApprovedToolMessageTs("approved-call", approvedMessageTs)

		const firstStart = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "content_start",
						contentType: "tool",
						toolName: "editor",
						toolCallId: "approved-call",
						input: { path: "/src/app.ts", old_text: "a", new_text: "b" },
					} as AgentEvent,
				},
			},
			state,
		)
		translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "content_end",
						contentType: "tool",
						toolName: "editor",
						toolCallId: "approved-call",
					} as AgentEvent,
				},
			},
			state,
		)

		const secondStart = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "content_start",
						contentType: "tool",
						toolName: "editor",
						toolCallId: "approved-call",
						input: { path: "/src/app.ts", old_text: "b", new_text: "c" },
					} as AgentEvent,
				},
			},
			state,
		)

		expect(firstStart.messages[0].ts).toBe(approvedMessageTs)
		expect(secondStart.messages[0].ts).not.toBe(approvedMessageTs)
	})

	it("translates text content_start to partial text message", () => {
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "session-1",
				event: {
					type: "content_start",
					contentType: "text",
					text: "Hello",
				} as AgentEvent,
			},
		}

		const result = translateSessionEvent(event, state)
		expect(result.messages).toHaveLength(1)
		expect(result.messages[0].say).toBe("text")
		expect(result.messages[0].text).toBe("Hello")
		expect(result.messages[0].partial).toBe(true)
	})

	it("translates reasoning content_start to partial reasoning message", () => {
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "session-1",
				event: {
					type: "content_start",
					contentType: "reasoning",
					reasoning: "Let me think...",
				} as AgentEvent,
			},
		}

		const result = translateSessionEvent(event, state)
		expect(result.messages).toHaveLength(1)
		expect(result.messages[0].say).toBe("reasoning")
		expect(result.messages[0].text).toBe("Let me think...")
		expect(result.messages[0].reasoning).toBe("Let me think...")
		expect(result.messages[0].partial).toBe(true)
	})

	it("translates tool content_start to partial tool message", () => {
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "session-1",
				event: {
					type: "content_start",
					contentType: "tool",
					toolName: "read_files",
					toolCallId: "call-1",
					input: { path: "/src/index.ts" },
				} as AgentEvent,
			},
		}

		const result = translateSessionEvent(event, state)
		expect(result.messages).toHaveLength(1)
		expect(result.messages[0].say).toBe("tool")
		expect(result.messages[0].partial).toBe(true)
		// sdkToolToClineSayTool converts "read_files" → "readFile" and
		// the text is JSON.stringify(ClineSayTool)
		expect(result.messages[0].text).toContain("readFile")
		expect(result.messages[0].text).toContain("/src/index.ts")
	})
})

// ---------------------------------------------------------------------------
// translateSessionEvent — agent_event (content_end)
// ---------------------------------------------------------------------------

describe("translateSessionEvent — tools with nothing but arguments", () => {
	function toolRow(toolName: string, input: Record<string, unknown>) {
		const state = new MessageTranslatorState()
		const result = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "content_start",
						contentType: "tool",
						toolName,
						toolCallId: "call-1",
						input,
					} as AgentEvent,
				},
			},
			state,
		)
		return JSON.parse(result.messages[0].text ?? "{}")
	}

	// The row was a bare "Cerebriline used `plan`:" header over nothing: the tool
	// names no file and runs no command, so the generic lookup found neither a
	// path nor content and rendered an empty body.
	it("shows the plan a plan call states", () => {
		const row = toolRow("plan", {
			changes: [
				{ where: "drawSprite", what: "clamp y to the canvas", why: "the miner falls through the floor" },
				{ where: "tick", what: "stop the loop at 0 lives", why: "the game never ends" },
			],
		})

		expect(row.content).toContain("1. clamp y to the canvas")
		expect(row.content).toContain("where: drawSprite")
		expect(row.content).toContain("2. stop the loop at 0 lives")
	})

	it("shows what a plan call marked done", () => {
		const row = toolRow("plan", { done: 2, note: "applied cleanly" })

		expect(row.content).toBe("Marked #2 as landed — applied cleanly")
	})

	// Not only `plan`: a header over an empty body says less than the tool's
	// name alone did, whatever the tool is.
	it("falls back to the arguments for any tool that names no file", () => {
		const row = toolRow("some_future_tool", { mode: "strict", attempts: 3 })

		expect(row.content).toContain("mode: strict")
		expect(row.content).toContain("attempts: 3")
	})

	it("leaves a tool that names a file alone", () => {
		const row = toolRow("check_file", { paths: ["/src/app.ts"] })

		expect(row.path).toBe("/src/app.ts")
		expect(row.content).toBeUndefined()
	})

	// `sed` names its files under `files`, not `paths` or `path`, so the row
	// named no file at all and fell through to dumping the arguments — with the
	// script buried in a code block whose language rendered as "undefined".
	// Observed on pandorum, 4.100.105.
	it("names the file a sed call rewrites, and shows the script", () => {
		const row = toolRow("sed", {
			files: ["c:\\Users\\manni\\source\\repos\\test\\manic_miner.html"],
			in_place: true,
			script: "s/});})$/});}/",
		})

		expect(row.path).toBe("c:\\Users\\manni\\source\\repos\\test\\manic_miner.html")
		expect(row.content).toBe("sed -i s/});})$/});}/")
	})

	it("says how many more files a multi-file call touched", () => {
		const row = toolRow("grep", { files: ["a.ts", "b.ts", "c.ts"], pattern: "needle" })

		expect(row.path).toBe("a.ts (+2 more)")
		expect(row.content).toBe("grep needle")
	})

	it("does not claim in-place for a read-only sed", () => {
		const row = toolRow("sed", { files: ["a.txt"], script: "s/x/y/" })

		expect(row.content).toBe("sed s/x/y/")
	})

	// pandorum 1795111674339_2nrat: `90p` without quiet printed line 90 twice,
	// and the row said only `sed 90p`, so nothing on the card showed why.
	it("shows quiet as -n and extended as -E, the way the command line reads", () => {
		expect(toolRow("sed", { files: ["a.txt"], script: "90p", quiet: true }).content).toBe("sed -n 90p")
		expect(toolRow("sed", { files: ["a.txt"], script: "90p" }).content).toBe("sed 90p")
		expect(toolRow("sed", { files: ["a.txt"], script: "s/a+/b/", extended: true, in_place: true }).content).toBe(
			"sed -i -E s/a+/b/",
		)
	})

	// pandorum 1795114580141_gajc9: the model wrote end_line beside the list.
	// The tool read 460-490 (core hands it to the files); the card said "460+",
	// so the editor's refusal of 460-522 that followed looked wrong.
	it("shows a read's range as the tool reads it, end_line beside the list included", () => {
		const row = toolRow("read_files", { end_line: 490, files: [{ path: "manic_miner.html", start_line: 460 }] })

		expect(row.path).toBe("manic_miner.html")
		expect(row.readLineStart).toBe(460)
		expect(row.readLineEnd).toBe(490)
	})

	it("keeps a range on the entry over one beside the list, as the tool does", () => {
		const row = toolRow("read_files", { end_line: 490, files: [{ path: "a.ts", start_line: 10, end_line: 20 }] })

		expect(row.readLineStart).toBe(10)
		expect(row.readLineEnd).toBe(20)
	})

	it("shows an awk program", () => {
		const row = toolRow("awk", { files: ["data.csv"], program: "{ print $2 }" })

		expect(row.path).toBe("data.csv")
		expect(row.content).toBe("awk { print $2 }")
	})
})

describe("translateSessionEvent — agent_event content_end", () => {
	it("translates text content_end to complete text message", () => {
		const state = new MessageTranslatorState()
		// First, start streaming
		const startEvent: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "session-1",
				event: {
					type: "content_start",
					contentType: "text",
					text: "Hello",
				} as AgentEvent,
			},
		}
		translateSessionEvent(startEvent, state)

		// Then end it
		const endEvent: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "session-1",
				event: {
					type: "content_end",
					contentType: "text",
					text: "Hello world",
				} as AgentEvent,
			},
		}

		const result = translateSessionEvent(endEvent, state)
		expect(result.messages).toHaveLength(1)
		expect(result.messages[0].say).toBe("text")
		expect(result.messages[0].text).toBe("Hello world")
		expect(result.messages[0].partial).toBe(false)
	})

	it("translates generated media content_end to the shared media payload", () => {
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "session-1",
				event: {
					type: "content_end",
					contentType: "media",
					media: {
						id: "generated-1",
						modality: "image",
						mediaType: "image/png",
						source: { type: "base64", data: "aGVsbG8=" },
					},
				} as AgentEvent,
			},
		}

		const result = translateSessionEvent(event, state)
		expect(result.messages).toEqual([
			expect.objectContaining({
				type: "say",
				say: "text",
				text: "",
				media: [
					{
						id: "generated-1",
						modality: "image",
						mediaType: "image/png",
						source: { type: "base64", data: "aGVsbG8=" },
					},
				],
				partial: false,
			}),
		])
	})

	it("translates tool content_end with error", () => {
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "session-1",
				event: {
					type: "content_end",
					contentType: "tool",
					toolName: "read_files",
					toolCallId: "call-1",
					error: "Command not found",
				} as AgentEvent,
			},
		}

		const result = translateSessionEvent(event, state)
		// Error produces two messages: the tool message + an error message
		expect(result.messages).toHaveLength(2)
		expect(result.messages[0].say).toBe("tool")
		expect(result.messages[0].partial).toBe(false)
		expect(result.messages[1].say).toBe("error")
		expect(result.messages[1].text).toBe("Command not found")
		expect(result.messages[1].partial).toBe(false)
	})

	it("translates tool content_end with output", () => {
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "session-1",
				event: {
					type: "content_end",
					contentType: "tool",
					toolName: "read_files",
					toolCallId: "call-1",
					output: "file contents here",
				} as AgentEvent,
			},
		}

		const result = translateSessionEvent(event, state)
		expect(result.messages).toHaveLength(1)
		// Tool content_end produces a ClineSayTool JSON with the tool name
		expect(result.messages[0].say).toBe("tool")
		expect(result.messages[0].text).toContain("readFile")
		expect(result.messages[0].partial).toBe(false)
	})

	it("content_end preserves tool input from content_start (S6-24 fix)", () => {
		const state = new MessageTranslatorState()
		const expectedDiff = "------- SEARCH\nconsole.log('world')\n=======\nconsole.log('hello')\n+++++++ REPLACE"

		// 1. content_start with editor tool input
		const startEvent: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "session-1",
				event: {
					type: "content_start",
					contentType: "tool",
					toolName: "editor",
					toolCallId: "call-1",
					input: {
						path: "/src/app.ts",
						new_text: "console.log('hello')",
						old_text: "console.log('world')",
					},
				} as AgentEvent,
			},
		}
		const startResult = translateSessionEvent(startEvent, state)
		expect(startResult.messages).toHaveLength(1)
		const startTool = JSON.parse(startResult.messages[0].text!)
		expect(startTool.tool).toBe("editedExistingFile")
		expect(startTool.path).toBe("/src/app.ts")
		// S6-48: when both old_text and new_text are provided, content is a search/replace diff
		expect(startTool.content).toBe(expectedDiff)

		// 2. content_end — should preserve the input from content_start
		const endEvent: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "session-1",
				event: {
					type: "content_end",
					contentType: "tool",
					toolName: "editor",
					toolCallId: "call-1",
				} as AgentEvent,
			},
		}
		const endResult = translateSessionEvent(endEvent, state)
		expect(endResult.messages).toHaveLength(1)
		expect(endResult.messages[0].partial).toBe(false)
		const endTool = JSON.parse(endResult.messages[0].text!)
		// The finalized message should have the same content as the partial
		expect(endTool.tool).toBe("editedExistingFile")
		expect(endTool.path).toBe("/src/app.ts")
		expect(endTool.content).toBe(expectedDiff)
	})

	it("content_end for newFileCreated preserves content from content_start (S6-24)", () => {
		const state = new MessageTranslatorState()

		// content_start with editor tool (no old_text → newFileCreated)
		translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "s1",
					event: {
						type: "content_start",
						contentType: "tool",
						toolName: "editor",
						toolCallId: "c1",
						input: { path: "/new-file.ts", new_text: "export const x = 1" },
					} as AgentEvent,
				},
			},
			state,
		)

		// content_end
		const endResult = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "s1",
					event: {
						type: "content_end",
						contentType: "tool",
						toolName: "editor",
						toolCallId: "c1",
					} as AgentEvent,
				},
			},
			state,
		)

		const endTool = JSON.parse(endResult.messages[0].text!)
		expect(endTool.tool).toBe("newFileCreated")
		expect(endTool.path).toBe("/new-file.ts")
		expect(endTool.content).toBe("export const x = 1")
	})

	it("content_end for read_files preserves path from content_start (S6-24)", () => {
		const state = new MessageTranslatorState()

		// content_start
		translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "s1",
					event: {
						type: "content_start",
						contentType: "tool",
						toolName: "read_files",
						toolCallId: "c1",
						input: { files: [{ path: "/src/config.ts" }] },
					} as AgentEvent,
				},
			},
			state,
		)

		// content_end (no input)
		const endResult = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "s1",
					event: {
						type: "content_end",
						contentType: "tool",
						toolName: "read_files",
						toolCallId: "c1",
					} as AgentEvent,
				},
			},
			state,
		)

		const endTool = JSON.parse(endResult.messages[0].text!)
		expect(endTool.tool).toBe("readFile")
		expect(endTool.path).toBe("/src/config.ts")
	})

	it("content_end for read_files emits one tool message per file when multiple files are read", () => {
		const state = new MessageTranslatorState()

		translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "s1",
					event: {
						type: "content_start",
						contentType: "tool",
						toolName: "read_files",
						toolCallId: "c1",
						input: {
							files: [{ path: "/src/README.md" }, { path: "/src/package.json" }],
						},
					} as AgentEvent,
				},
			},
			state,
		)

		const endResult = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "s1",
					event: {
						type: "content_end",
						contentType: "tool",
						toolName: "read_files",
						toolCallId: "c1",
					} as AgentEvent,
				},
			},
			state,
		)

		expect(endResult.messages).toHaveLength(2)
		const first = JSON.parse(endResult.messages[0].text!)
		const second = JSON.parse(endResult.messages[1].text!)
		expect(first.tool).toBe("readFile")
		expect(second.tool).toBe("readFile")
		expect(first.path).toBe("/src/README.md")
		expect(second.path).toBe("/src/package.json")
	})

	it("content_end for read_files carries the requested line range into the readFile payload", () => {
		const state = new MessageTranslatorState()

		translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "s1",
					event: {
						type: "content_start",
						contentType: "tool",
						toolName: "read_files",
						toolCallId: "c1",
						input: { files: [{ path: "/src/big-file.ts", start_line: 100, end_line: 200 }] },
					} as AgentEvent,
				},
			},
			state,
		)

		const endResult = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "s1",
					event: {
						type: "content_end",
						contentType: "tool",
						toolName: "read_files",
						toolCallId: "c1",
					} as AgentEvent,
				},
			},
			state,
		)

		const endTool = JSON.parse(endResult.messages[0].text!)
		expect(endTool.tool).toBe("readFile")
		expect(endTool.path).toBe("/src/big-file.ts")
		expect(endTool.readLineStart).toBe(100)
		expect(endTool.readLineEnd).toBe(200)
	})

	it("content_end for read_files treats a start_line-only read as open-ended and defaults a missing start_line to 1", () => {
		const state = new MessageTranslatorState()

		translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "s1",
					event: {
						type: "content_start",
						contentType: "tool",
						toolName: "read_files",
						toolCallId: "c1",
						input: {
							files: [
								{ path: "/src/paged.ts", start_line: 500, end_line: null },
								{ path: "/src/head.ts", end_line: 50 },
								{ path: "/src/whole.ts" },
							],
						},
					} as AgentEvent,
				},
			},
			state,
		)

		const endResult = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "s1",
					event: {
						type: "content_end",
						contentType: "tool",
						toolName: "read_files",
						toolCallId: "c1",
					} as AgentEvent,
				},
			},
			state,
		)

		expect(endResult.messages).toHaveLength(3)
		const [paged, head, whole] = endResult.messages.map((m) => JSON.parse(m.text!))
		expect(paged.readLineStart).toBe(500)
		expect(paged.readLineEnd).toBeUndefined()
		expect(head.readLineStart).toBe(1)
		expect(head.readLineEnd).toBe(50)
		expect(whole.readLineStart).toBeUndefined()
		expect(whole.readLineEnd).toBeUndefined()
	})

	it("content_end without prior content_start still works (graceful fallback)", () => {
		const state = new MessageTranslatorState()

		// content_end with no prior content_start — stored input is undefined
		const endResult = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "s1",
					event: {
						type: "content_end",
						contentType: "tool",
						toolName: "editor",
						toolCallId: "c1",
					} as AgentEvent,
				},
			},
			state,
		)

		// Should still produce a message, just with empty fields. Not a creation:
		// a card with no path names no file, and "wants to create a new file"
		// with nothing after the colon is the shape a mis-parsed call took.
		expect(endResult.messages).toHaveLength(1)
		const endTool = JSON.parse(endResult.messages[0].text!)
		expect(endTool.tool).toBe("editedExistingFile")
		expect(endTool.path).toBe("")
	})
})

// ---------------------------------------------------------------------------
// translateSessionEvent — agent_event (done)
// ---------------------------------------------------------------------------

// A teammate's events reach the host as `agent_event`s with `teamRole:
// "teammate"` and no parentAgentId. Only parentAgentId was filtered, so a
// teammate's streamed text and tool rows rendered as the lead's, and its
// `done` ended the lead's turn. The CLI filters on teamRole and keeps usage
// for the session totals; so does this.
describe("translateSessionEvent — a teammate's events", () => {
	const teammate = (event: AgentEvent): CoreSessionEvent => ({
		type: "agent_event",
		payload: { sessionId: "session-1", teamRole: "teammate", teamAgentId: "w", event },
	})

	it("do not render in the lead's chat and do not end its turn", () => {
		const state = new MessageTranslatorState()
		const events = [
			{ type: "content_start", contentType: "text", text: "teammate says hi" },
			{ type: "content_start", contentType: "tool", toolName: "read_files", toolCallId: "t1", input: { files: [] } },
			{ type: "content_end", contentType: "tool", toolName: "read_files", toolCallId: "t1", output: "x" },
			{ type: "done", reason: "completed", text: "teammate done", iterations: 1 },
			{ type: "error", error: new Error("teammate failed"), recoverable: false, iteration: 1 },
		] as AgentEvent[]
		for (const event of events) {
			const result = translateSessionEvent(teammate(event), state)
			expect(result.messages).toEqual([])
			expect(result.turnComplete).toBe(false)
			expect(result.toolError).toBeUndefined()
			expect(result.toolSuccess).toBeUndefined()
		}
	})

	it("still count toward the task's usage, without a row of their own", () => {
		const state = new MessageTranslatorState()
		const result = translateSessionEvent(
			teammate({
				type: "usage",
				inputTokens: 100,
				outputTokens: 20,
				totalInputTokens: 100,
				totalOutputTokens: 20,
			} as AgentEvent),
			state,
		)
		expect(result.messages).toEqual([])
		expect(result.usage).toMatchObject({ tokensIn: 100, tokensOut: 20 })
	})
})

// swarm czbnh: a compaction's calls were never counted anywhere. The lead's
// are the task's to pay for, but a request row would be read as the window.
describe("translateSessionEvent — a compaction's usage", () => {
	it("is a usage record on the lead's connection, not a request row", () => {
		const state = new MessageTranslatorState()
		const result = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "usage",
						auxiliary: true,
						inputTokens: 31_000,
						outputTokens: 900,
						cacheReadTokens: 30_000,
						totalInputTokens: 31_000,
						totalOutputTokens: 900,
					} as AgentEvent,
				},
			},
			state,
		)
		expect(result.messages).toHaveLength(1)
		expect(result.messages[0]).toMatchObject({ type: "say", say: "subagent_usage" })
		expect(JSON.parse(result.messages[0].text ?? "{}")).toMatchObject({
			source: "compaction",
			tokensIn: 1_000,
			tokensOut: 900,
			cacheReads: 30_000,
		})
		expect(result.messages.some((message) => message.say === "api_req_started")).toBe(false)
	})
})

// A background round (4.100.201) closes its spawn_agent call at once, so
// "hide everything while a spawn is open" no longer covers its agents: 50
// agents' text, reasoning and tool rows rendered in the lead's chat, their
// reasoning interleaved in one row (pandorum, 2026-09-26). Core now stamps a
// sub-agent's events with its parentAgentId; this pins the filter on it with
// no spawn open.
describe("translateSessionEvent — a background agent's events", () => {
	const worker = (event: AgentEvent): CoreSessionEvent => ({
		type: "agent_event",
		payload: {
			sessionId: "session-1",
			event: { ...event, agentId: "agent_worker", parentAgentId: "agent_lead" } as AgentEvent,
		},
	})

	it("do not render in the lead's chat when no spawn_agent call is open", () => {
		const state = new MessageTranslatorState()
		expect(state.hasRunningSpawnAgents()).toBe(false)
		const events = [
			{ type: "content_start", contentType: "reasoning", reasoning: "the loop bound" },
			{ type: "content_start", contentType: "text", text: "Let me check line 90" },
			{ type: "content_start", contentType: "tool", toolName: "editor", toolCallId: "t1", input: { path: "a" } },
			{ type: "content_end", contentType: "tool", toolName: "editor", toolCallId: "t1", output: "x" },
			{ type: "done", reason: "completed", text: "worker done", iterations: 1 },
		] as AgentEvent[]
		for (const event of events) {
			const result = translateSessionEvent(worker(event), state)
			expect(result.messages).toEqual([])
			expect(result.turnComplete).toBe(false)
		}
	})
})

// Generation notices: the engine plants a line into the model's own output,
// and the transcript keeps it -- removing it makes the engine re-read the
// answer from that point every turn. The chat hides it, and nothing else.
describe("translateSessionEvent — generation notices", () => {
	const lead = (event: AgentEvent): CoreSessionEvent => ({
		type: "agent_event",
		payload: { sessionId: "session-1", event },
	})

	it("hides a planted line from the rows, while it streams and when it ends", () => {
		readGenerationNoticeCapability({ generation_notice: { version: 1, marker: "[notice]" } })
		const state = new MessageTranslatorState()
		const partial = translateSessionEvent(
			lead({ type: "content_start", contentType: "reasoning", reasoning: "weighing it\n[not" } as AgentEvent),
			state,
		)
		expect(partial.messages[0]?.text).toBe("weighing it")
		const ended = translateSessionEvent(
			lead({
				type: "content_end",
				contentType: "reasoning",
				reasoning: "weighing it\n[notice] 80% of the thinking room is used.\ndone weighing",
			} as AgentEvent),
			state,
		)
		expect(ended.messages[0]?.text).toBe("weighing it\ndone weighing")
		const text = translateSessionEvent(
			lead({
				type: "content_end",
				contentType: "text",
				text: "The fix is in.\n[notice] a message is waiting.",
			} as AgentEvent),
			state,
		)
		expect(text.messages[0]?.text).toBe("The fix is in.")
	})
})

describe("translateSessionEvent — agent_event done", () => {
	it("translates done event to ask completion_result with empty text (no green rectangle)", () => {
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "session-1",
				event: {
					type: "done",
					reason: "completed",
					text: "Task completed successfully",
					iterations: 1,
				} as AgentEvent,
			},
		}

		// done emits no transcript message and only signals turnComplete; the authoritative UI
		// mode comes from TurnState set by the session-event coordinator.
		const result = translateSessionEvent(event, state)
		expect(result.messages).toHaveLength(0)
		expect(result.turnComplete).toBe(true)
	})

	it("done emits no synthetic ask even when attempt_completion was seen (green box from content_end)", () => {
		const state = new MessageTranslatorState()

		// Simulate attempt_completion being called (content_start)
		translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "content_start",
						contentType: "tool",
						toolName: "attempt_completion",
						input: { result: "All done!" },
					} as AgentEvent,
				},
			},
			state,
		)

		// Simulate content_end for attempt_completion
		const endResult = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "content_end",
						contentType: "tool",
						toolName: "attempt_completion",
					} as AgentEvent,
				},
			},
			state,
		)

		// content_end emits say:"completion_result" (the green box) but never ask:"completion_result";
		// UI mode is TurnState-driven, so no terminal ask is needed.
		const sayMessages = endResult.messages.filter((m) => m.type === "say" && m.say === "completion_result")
		const askMessages = endResult.messages.filter((m) => m.type === "ask" && m.ask === "completion_result")
		expect(sayMessages).toHaveLength(1)
		expect(askMessages).toHaveLength(0)

		// The done event emits NO message now (the green box already rendered at content_end);
		// it only signals turnComplete. The webview reads phase=completed from TurnState.
		const doneResult = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "done",
						reason: "completed",
						text: "All done!",
						iterations: 1,
					} as AgentEvent,
				},
			},
			state,
		)
		expect(doneResult.messages).toHaveLength(0)
		expect(doneResult.turnComplete).toBe(true)
	})

	it("recognizes the SDK completion tool submit_and_exit (summary field) → completion_result + completed phase", () => {
		// The SDK's built-in completion tool is `submit_and_exit` with a `summary` input field
		// (see sdk/packages/core/.../tools/constants.ts + definitions.ts); the VSCode extra tool
		// `attempt_completion` uses `result`. The translator recognizes both names and either
		// field so completion renders the green "Task Completed" box and sets the completed phase.
		const state = new MessageTranslatorState()

		const startResult = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "content_start",
						contentType: "tool",
						toolName: "submit_and_exit",
						input: { summary: "All done — issue resolved." },
					} as AgentEvent,
				},
			},
			state,
		)

		// content_start emits a partial say:"completion_result" with the summary text.
		const startSay = startResult.messages.find((m) => m.type === "say" && m.say === "completion_result")
		expect(startSay?.text).toBe("All done — issue resolved.")
		expect(state.wasAttemptCompletionSeen()).toBe(true)

		const endResult = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "content_end",
						contentType: "tool",
						toolName: "submit_and_exit",
					} as AgentEvent,
				},
			},
			state,
		)

		// content_end finalizes the green "Task Completed" box (non-partial completion_result).
		const finalSay = endResult.messages.find((m) => m.type === "say" && m.say === "completion_result")
		expect(finalSay?.partial).toBe(false)
		expect(finalSay?.text).toBe("All done — issue resolved.")
	})
})

// ---------------------------------------------------------------------------
// translateSessionEvent — inferred turn-final completion retag
// ---------------------------------------------------------------------------

describe("translateSessionEvent — inferred turn-final completion", () => {
	const agentEvent = (event: Partial<AgentEvent> & { type: string }): CoreSessionEvent =>
		({
			type: "agent_event",
			payload: { sessionId: "session-1", event: event as AgentEvent },
		}) as CoreSessionEvent

	const endText = (state: MessageTranslatorState, text: string) =>
		translateSessionEvent(agentEvent({ type: "content_end", contentType: "text", text }), state)

	const done = (state: MessageTranslatorState, reason: "completed" | "aborted" | "error" = "completed") =>
		translateSessionEvent(agentEvent({ type: "done", reason, text: "", iterations: 1 }), state)

	it("retags the turn-final text to plan_completion_result in plan mode", () => {
		const state = new MessageTranslatorState(undefined, undefined, () => "plan")
		const textResult = endText(state, "Here is the plan.")

		const doneResult = done(state)

		expect(doneResult.messages).toHaveLength(1)
		expect(doneResult.messages[0]).toMatchObject({
			ts: textResult.messages[0].ts,
			type: "say",
			say: "plan_completion_result",
			text: "Here is the plan.",
			partial: false,
		})
	})

	it("does not retag when the turn ends on a tool call after the text", () => {
		const state = new MessageTranslatorState()
		endText(state, "Wrapping up now.")

		// The translator is tool-agnostic: any tool whose lifecycle.completesRun
		// ends the run after its result (a host extraTool, or yolo's
		// submit_and_exit) leaves the trailing text as a non-final say.
		translateSessionEvent(
			agentEvent({ type: "content_start", contentType: "tool", toolName: "completing_extra_tool", input: {} }),
			state,
		)
		translateSessionEvent(
			agentEvent({ type: "content_end", contentType: "tool", toolName: "completing_extra_tool", output: "ok" }),
			state,
		)

		expect(done(state).messages).toHaveLength(0)
	})

	it("does not retag an aborted or errored turn", () => {
		const state = new MessageTranslatorState()
		endText(state, "Halfway through...")
		expect(done(state, "aborted").messages).toHaveLength(0)

		// The abort cleared the candidate — a later stray done must not resurrect it.
		expect(done(state).messages).toHaveLength(0)

		endText(state, "Almost there...")
		const errorResult = translateSessionEvent(
			agentEvent({ type: "error", error: new Error("boom"), recoverable: false }),
			state,
		)
		expect(errorResult.messages.some((m) => m.say === "completion_result")).toBe(false)
		expect(done(state).messages.filter((m) => m.say === "completion_result")).toHaveLength(0)
	})

	it("retags only the last finalized text of the turn (text → tool → text)", () => {
		const state = new MessageTranslatorState()
		endText(state, "Let me check the file first.")
		translateSessionEvent(
			agentEvent({
				type: "content_start",
				contentType: "tool",
				toolName: "read_files",
				toolCallId: "call-1",
				input: { path: "/a.ts" },
			}),
			state,
		)
		translateSessionEvent(
			agentEvent({
				type: "content_end",
				contentType: "tool",
				toolName: "read_files",
				toolCallId: "call-1",
				output: "contents",
			}),
			state,
		)
		const finalText = endText(state, "All done — the file looks good.")

		const doneResult = done(state)
		expect(doneResult.messages).toHaveLength(1)
		expect(doneResult.messages[0]).toMatchObject({
			ts: finalText.messages[0].ts,
			say: "completion_result",
			text: "All done — the file looks good.",
		})
	})

	it("does not retag when the completion tool already rendered the green box", () => {
		const state = new MessageTranslatorState()
		endText(state, "Wrapping up.")
		translateSessionEvent(
			agentEvent({
				type: "content_start",
				contentType: "tool",
				toolName: "attempt_completion",
				input: { result: "Done!" },
			}),
			state,
		)
		translateSessionEvent(agentEvent({ type: "content_end", contentType: "tool", toolName: "attempt_completion" }), state)

		expect(done(state).messages).toHaveLength(0)
	})

	it("clearTurnOutcome drops a stale candidate from the previous turn", () => {
		const state = new MessageTranslatorState()
		endText(state, "Previous turn's answer.")
		state.clearTurnOutcome() // new user turn begins

		expect(done(state).messages).toHaveLength(0)
	})
})

// ---------------------------------------------------------------------------
// translateSessionEvent — agent_event (error)
// ---------------------------------------------------------------------------

describe("translateSessionEvent — agent_event error", () => {
	it("translates error event to api_req_started + api_req_failed messages", () => {
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "session-1",
				event: {
					type: "error",
					error: { message: "API rate limit exceeded" },
				} as AgentEvent,
			},
		}

		const result = translateSessionEvent(event, state)
		expect(result.messages).toHaveLength(2)
		// First message: api_req_started with streamingFailedMessage
		expect(result.messages[0].say).toBe("api_req_started")
		const apiReqInfo = JSON.parse(result.messages[0].text!)
		expect(apiReqInfo.streamingFailedMessage).toBe("API rate limit exceeded")
		expect(result.messages[0].partial).toBe(false)
		// Second message: ask api_req_failed
		expect(result.messages[1].type).toBe("ask")
		expect(result.messages[1].ask).toBe("api_req_failed")
		expect(result.messages[1].text).toBe("API rate limit exceeded")
		expect(result.messages[1].partial).toBe(false)
		expect(result.turnComplete).toBe(true)
	})

	it("appends region-switch guidance when Vertex rejects a model on the global endpoint", () => {
		const state = new MessageTranslatorState(undefined, () => "vertex")
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "session-1",
				event: {
					type: "error",
					error: { message: "model not available in region: global" },
				} as AgentEvent,
			},
		}

		const result = translateSessionEvent(event, state)
		expect(result.messages[1].ask).toBe("api_req_failed")
		expect(result.messages[1].text).toContain("model not available in region: global")
		expect(result.messages[1].text).toContain("does not support the Vertex AI global endpoint")
		expect(result.messages[1].text).toContain("us-east5")
	})

	it("appends the same guidance for Google's Publisher Model not-found body on the global location", () => {
		const state = new MessageTranslatorState(undefined, () => "vertex")
		const message =
			"Publisher Model `projects/test-project/locations/global/publishers/anthropic/models/claude-fable-5` was not found or your project does not have access to it."
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "session-1",
				event: {
					type: "error",
					error: { message },
				} as AgentEvent,
			},
		}

		const result = translateSessionEvent(event, state)
		expect(result.messages[1].text).toContain(message)
		expect(result.messages[1].text).toContain("does not support the Vertex AI global endpoint")
	})

	it("leaves region errors from other providers untouched", () => {
		const state = new MessageTranslatorState(undefined, () => "bedrock")
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "session-1",
				event: {
					type: "error",
					error: { message: "model not available in region: global" },
				} as AgentEvent,
			},
		}

		const result = translateSessionEvent(event, state)
		expect(result.messages[1].text).toBe("model not available in region: global")
	})

	it("leaves unrelated Vertex errors untouched", () => {
		const state = new MessageTranslatorState(undefined, () => "vertex")
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "session-1",
				event: {
					type: "error",
					error: { message: "Quota exceeded for metric: generate_requests" },
				} as AgentEvent,
			},
		}

		const result = translateSessionEvent(event, state)
		expect(result.messages[1].text).toBe("Quota exceeded for metric: generate_requests")
	})

	it("treats a recoverable error as an in-run notice, not a failed turn", () => {
		// The MistakeTracker emits one of these for every recorded mistake and the
		// run carries straight on. Ending the turn on it put the footer into
		// Retry / Start New Task — and cleared `isRunning` — over a task that was
		// still working, with nothing on the continuing run to undo either.
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "session-1",
				event: {
					type: "error",
					error: new Error(`1 tool call(s) failed: [task_progress] {"error":"unavailable tool"}`),
					recoverable: true,
					iteration: 4,
				} as unknown as AgentEvent,
			},
		}

		const result = translateSessionEvent(event, state)

		// Still visible, and still red — but as a say, so no ask owns the footer.
		expect(result.messages).toHaveLength(1)
		expect(result.messages[0].type).toBe("say")
		expect(result.messages[0].say).toBe("error")
		expect(result.messages[0].text).toContain("1 tool call(s) failed: [task_progress]")
		expect(result.messages.some((message) => message.ask === "api_req_failed")).toBe(false)
		expect(result.turnComplete).toBe(false)
		expect(state.wasErrorSeen()).toBe(false)
	})

	it("still retags the plan completion when a recoverable mistake happened mid-turn", () => {
		// Regression: a plan-mode turn whose blocked run_commands call fed the
		// MistakeTracker used to end in the error phase with the plan text left
		// as a plain say, so the plan→act toggle never auto-continued.
		const state = new MessageTranslatorState(undefined, undefined, () => "plan")
		const agentEvent = (event: Partial<AgentEvent> & { type: string }): CoreSessionEvent =>
			({
				type: "agent_event",
				payload: { sessionId: "session-1", event: event as AgentEvent },
			}) as CoreSessionEvent

		// Mid-turn recoverable mistake (blocked tool call was the only tool).
		translateSessionEvent(
			agentEvent({ type: "error", error: new Error("1 tool call(s) failed: [run_commands]"), recoverable: true }),
			state,
		)
		// The model recovers and presents the plan, then the turn completes.
		const textResult = translateSessionEvent(
			agentEvent({ type: "content_end", contentType: "text", text: "Here is the plan." }),
			state,
		)
		const doneResult = translateSessionEvent(
			agentEvent({ type: "done", reason: "completed", text: "", iterations: 2 }),
			state,
		)

		expect(state.wasErrorSeen()).toBe(false)
		expect(doneResult.messages).toContainEqual({
			ts: textResult.messages[0].ts,
			type: "say",
			say: "plan_completion_result",
			text: "Here is the plan.",
			partial: false,
		})
	})

	it("records the error outcome when the turn terminates with done(reason:'error')", () => {
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "session-1",
				event: {
					type: "done",
					reason: "error",
					text: "stream failed before assistant output",
					iterations: 1,
				} as AgentEvent,
			},
		}

		const result = translateSessionEvent(event, state)
		expect(result.turnComplete).toBe(true)
		expect(state.wasErrorSeen()).toBe(true)
	})

	it("records the error outcome when a run stops without finishing", () => {
		// A mistake-limit stop ends the run — the footer has to offer a way out.
		// Measured live: `AgentRuntimeAbortError: mistake_limit_reached` arrived as
		// done(reason:"aborted"), which set nothing, so the turn resolved to
		// "awaiting_followup" and the task sat with no Retry and no Start New Task.
		for (const reason of ["aborted", "mistake_limit", "max_iterations"]) {
			const state = new MessageTranslatorState()
			translateSessionEvent(
				{
					type: "agent_event",
					payload: {
						sessionId: "session-1",
						event: { type: "done", reason, text: "", iterations: 4 } as unknown as AgentEvent,
					},
				},
				state,
			)
			expect(state.wasErrorSeen(), `reason ${reason}`).toBe(true)
		}
	})

	it("does not record an error outcome for a successful done event", () => {
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "session-1",
				event: {
					type: "done",
					reason: "completed",
					text: "",
					iterations: 1,
				} as AgentEvent,
			},
		}

		translateSessionEvent(event, state)
		expect(state.wasErrorSeen()).toBe(false)
	})

	it("forgets a mid-turn error once the turn completes", () => {
		// A recovered provider hiccup used to poison the turn's final phase:
		// `errorSeen` is sticky for the whole turn, so a 438-message turn that
		// ended cleanly still resolved to Retry / Start New Task with the
		// composer disabled — the user could not reply to a task that had just
		// succeeded. The terminal reason is the authority on the outcome.
		const state = new MessageTranslatorState()
		state.setErrorSeen()

		translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "done",
						reason: "completed",
						text: "",
						iterations: 12,
					} as AgentEvent,
				},
			},
			state,
		)

		expect(state.wasErrorSeen()).toBe(false)
	})

	it("keeps a mid-turn error when the turn itself ends in one", () => {
		const state = new MessageTranslatorState()
		state.setErrorSeen()

		translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "done",
						reason: "error",
						text: "stream failed",
						iterations: 3,
					} as AgentEvent,
				},
			},
			state,
		)

		expect(state.wasErrorSeen()).toBe(true)
	})

	it("reshapes insufficient_credits error into ClineError-compatible format", () => {
		const state = new MessageTranslatorState()
		const errorJson = JSON.stringify({
			code: "insufficient_credits",
			current_balance: -0.14,
			message: "Not enough credits available",
		})
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "session-1",
				event: {
					type: "error",
					error: { message: errorJson },
				} as AgentEvent,
			},
		}

		const result = translateSessionEvent(event, state)
		expect(result.messages).toHaveLength(2)

		// The api_req_failed text should be structured JSON that ClineError.parse() can handle
		const failedText = result.messages[1].text!
		const parsed = JSON.parse(failedText)
		expect(parsed.code).toBe("insufficient_credits")
		expect(parsed.providerId).toBe("cline")
		expect(parsed.details.current_balance).toBe(-0.14)
		expect(parsed.details.message).toBe("Not enough credits available")
	})

	it("preserves the active provider when reshaping insufficient_credits errors", () => {
		const state = new MessageTranslatorState(undefined, () => "zai")
		const errorJson = JSON.stringify({
			code: "insufficient_credits",
			current_balance: 0,
			message: "账户余额不足，请充值后重试",
		})
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "session-1",
				event: {
					type: "error",
					error: { message: errorJson },
				} as AgentEvent,
			},
		}

		const result = translateSessionEvent(event, state)
		const parsed = JSON.parse(result.messages[1].text!)
		expect(parsed.code).toBe("insufficient_credits")
		expect(parsed.providerId).toBe("zai")
		expect(parsed.details.current_balance).toBe(0)
	})

	it("reshapes SPEND_LIMIT_EXCEEDED error into ClineError-compatible format", () => {
		const state = new MessageTranslatorState()
		const errorJson = JSON.stringify({
			code: "SPEND_LIMIT_EXCEEDED",
			limit_scope: "user",
			budget_period: "daily",
			limit_usd: 20.0,
			spent_usd: 20.5,
			resets_at: "2026-05-01T00:00:00Z",
			message: "Your daily spend limit of $20.00 has been reached.",
		})
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "session-1",
				event: {
					type: "error",
					error: { message: errorJson },
				} as AgentEvent,
			},
		}

		const result = translateSessionEvent(event, state)
		expect(result.messages).toHaveLength(2)

		const failedText = result.messages[1].text!
		const parsed = JSON.parse(failedText)
		expect(parsed.code).toBe("SPEND_LIMIT_EXCEEDED")
		expect(parsed.providerId).toBe("cline")
		expect(parsed.details.budget_period).toBe("daily")
		expect(parsed.details.limit_usd).toBe(20.0)
	})

	it("reshapes plain-text insufficient credits error into ClineError-compatible format", () => {
		const state = new MessageTranslatorState()
		// The SDK often extracts human-readable text from the API response,
		// losing the structured JSON. This tests that plain-text balance errors
		// are still detected and reshaped.
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "session-1",
				event: {
					type: "error",
					error: {
						message: "Insufficient balance. Your Cline Credits balance is $-0.14",
					},
				} as AgentEvent,
			},
		}

		const result = translateSessionEvent(event, state)
		expect(result.messages).toHaveLength(2)

		const failedText = result.messages[1].text!
		const parsed = JSON.parse(failedText)
		expect(parsed.code).toBe("insufficient_credits")
		expect(parsed.providerId).toBe("cline")
		expect(parsed.details.current_balance).toBe(-0.14)
		expect(parsed.details.message).toContain("Insufficient balance")
	})

	it("reshapes plain-text 'Not enough credits' error into ClineError-compatible format", () => {
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "session-1",
				event: {
					type: "error",
					error: { message: "Not enough credits available" },
				} as AgentEvent,
			},
		}

		const result = translateSessionEvent(event, state)
		expect(result.messages).toHaveLength(2)

		const failedText = result.messages[1].text!
		const parsed = JSON.parse(failedText)
		expect(parsed.code).toBe("insufficient_credits")
		expect(parsed.providerId).toBe("cline")
		expect(parsed.details.current_balance).toBe(0)
	})

	it("reshapes plain-text spend limit error into ClineError-compatible format", () => {
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "session-1",
				event: {
					type: "error",
					error: {
						message: "Your daily spend limit of $20.00 has been reached.",
					},
				} as AgentEvent,
			},
		}

		const result = translateSessionEvent(event, state)
		expect(result.messages).toHaveLength(2)

		const failedText = result.messages[1].text!
		const parsed = JSON.parse(failedText)
		expect(parsed.code).toBe("SPEND_LIMIT_EXCEEDED")
		expect(parsed.providerId).toBe("cline")
	})

	it("preserves ClinePass period limit errors for specialized webview rendering", () => {
		const state = new MessageTranslatorState(undefined, () => "cline-pass")
		const message = "You have reached your weekly Clinepass limit. The limit resets in 7d, please try again later."
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "session-1",
				event: {
					type: "error",
					error: { message },
				} as AgentEvent,
			},
		}

		const result = translateSessionEvent(event, state)
		expect(result.messages).toHaveLength(2)
		expect(result.messages[1].text).toBe(message)
	})

	it("rewrites Anthropic bare 'model: <id>' 404 into an actionable message", () => {
		const state = new MessageTranslatorState(undefined, () => "anthropic")
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "session-1",
				event: {
					type: "error",
					error: { message: "model: claude-3-haiku-20240307" },
				} as AgentEvent,
			},
		}

		const result = translateSessionEvent(event, state)
		expect(result.messages).toHaveLength(2)

		const failedText = result.messages[1].text!
		expect(failedText).toContain("claude-3-haiku-20240307")
		expect(failedText).toContain("was not found")
		expect(failedText).toContain("API Configuration settings")
	})

	it("rewrites a 'model not found' message into an actionable message", () => {
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "session-1",
				event: {
					type: "error",
					error: { message: "The model `gpt-foo` does not exist" },
				} as AgentEvent,
			},
		}

		const result = translateSessionEvent(event, state)
		expect(result.messages).toHaveLength(2)

		const failedText = result.messages[1].text!
		expect(failedText).toContain("gpt-foo")
		expect(failedText).toContain("API Configuration settings")
	})

	it("does not rewrite an unrelated error that merely mentions a model", () => {
		const state = new MessageTranslatorState()
		const rawMessage = "The requested feature model is not available in your plan"
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "session-1",
				event: {
					type: "error",
					error: { message: rawMessage },
				} as AgentEvent,
			},
		}

		const result = translateSessionEvent(event, state)
		const failedText = result.messages[1].text!
		expect(failedText).toBe(rawMessage)
		expect(failedText).not.toContain("API Configuration settings")
	})

	it("leaves an auth error mentioning a model untouched", () => {
		const state = new MessageTranslatorState()
		const rawMessage = "Invalid API key for model gpt-4"
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "session-1",
				event: {
					type: "error",
					error: { message: rawMessage },
				} as AgentEvent,
			},
		}

		const result = translateSessionEvent(event, state)
		const failedText = result.messages[1].text!
		expect(failedText).toBe(rawMessage)
		expect(failedText).not.toContain("API Configuration settings")
	})
})

// ---------------------------------------------------------------------------
// translateSessionEvent — ended event
// ---------------------------------------------------------------------------

describe("translateSessionEvent — ended event", () => {
	it("marks session as ended and turn as complete", () => {
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "ended",
			payload: {
				sessionId: "session-1",
				reason: "completed",
				ts: Date.now(),
			},
		}

		const result = translateSessionEvent(event, state)
		expect(result.messages).toHaveLength(0)
		expect(result.sessionEnded).toBe(true)
		expect(result.turnComplete).toBe(true)
	})
})

// ---------------------------------------------------------------------------
// translateSessionEvent — hook events
// ---------------------------------------------------------------------------

describe("translateSessionEvent — hook events", () => {
	it("translates tool_call hook to hook_status message", () => {
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "hook",
			payload: {
				sessionId: "session-1",
				hookEventName: "tool_call",
				toolName: "write_to_file",
			},
		}

		const result = translateSessionEvent(event, state)
		expect(result.messages).toHaveLength(1)
		expect(result.messages[0].say).toBe("hook_status")
		expect(result.messages[0].text).toContain("write_to_file")
	})

	it("translates tool_result hook to hook_status message", () => {
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "hook",
			payload: {
				sessionId: "session-1",
				hookEventName: "tool_result",
				toolName: "read_files",
			},
		}

		const result = translateSessionEvent(event, state)
		expect(result.messages).toHaveLength(1)
		expect(result.messages[0].text).toContain("completed")
	})
})

// ---------------------------------------------------------------------------
// translateSessionEvent — status event
// ---------------------------------------------------------------------------

describe("translateSessionEvent — status event", () => {
	it("produces no messages for status events", () => {
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "status",
			payload: {
				sessionId: "session-1",
				status: "running",
			},
		}

		const result = translateSessionEvent(event, state)
		expect(result.messages).toHaveLength(0)
		expect(result.sessionEnded).toBe(false)
		expect(result.turnComplete).toBe(false)
	})
})

// ---------------------------------------------------------------------------
// translateSessionEvent — streaming flow
// ---------------------------------------------------------------------------

describe("translateSessionEvent — full streaming flow", () => {
	it("handles a complete text streaming flow", () => {
		const state = new MessageTranslatorState()

		// 1. Start streaming text
		const startResult = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "s1",
					event: {
						type: "content_start",
						contentType: "text",
						text: "Hello",
					} as AgentEvent,
				},
			},
			state,
		)
		expect(startResult.messages).toHaveLength(1)
		expect(startResult.messages[0].partial).toBe(true)
		expect(startResult.messages[0].text).toBe("Hello")

		// 2. End streaming text
		const endResult = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "s1",
					event: {
						type: "content_end",
						contentType: "text",
						text: "Hello world!",
					} as AgentEvent,
				},
			},
			state,
		)
		expect(endResult.messages).toHaveLength(1)
		expect(endResult.messages[0].partial).toBe(false)
		expect(endResult.messages[0].text).toBe("Hello world!")

		// 3. Done — the turn ended cleanly on a text response, so the final text row is
		// retagged in place (same ts) to say:"completion_result" for the green
		// "Task Completed" box (act mode is the default when no mode source is provided).
		const doneResult = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "s1",
					event: {
						type: "done",
						reason: "completed",
						text: "Done",
						iterations: 1,
					} as AgentEvent,
				},
			},
			state,
		)
		expect(doneResult.messages).toHaveLength(1)
		expect(doneResult.messages[0]).toMatchObject({
			ts: endResult.messages[0].ts,
			type: "say",
			say: "completion_result",
			text: "Hello world!",
			partial: false,
		})
		expect(doneResult.turnComplete).toBe(true)
	})

	it("handles text → tool → text flow", () => {
		const state = new MessageTranslatorState()

		// 1. Text start
		const textStart = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "s1",
					event: {
						type: "content_start",
						contentType: "text",
						text: "Let me read that file",
					} as AgentEvent,
				},
			},
			state,
		)
		expect(textStart.messages[0].say).toBe("text")

		// 2. Text end
		translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "s1",
					event: {
						type: "content_end",
						contentType: "text",
						text: "Let me read that file",
					} as AgentEvent,
				},
			},
			state,
		)

		// 3. Tool start
		const toolStart = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "s1",
					event: {
						type: "content_start",
						contentType: "tool",
						toolName: "read_files",
						toolCallId: "call-1",
						input: { path: "/src/main.ts" },
					} as AgentEvent,
				},
			},
			state,
		)
		expect(toolStart.messages[0].say).toBe("tool")
		expect(toolStart.messages[0].partial).toBe(true)

		// 4. Tool end
		const toolEnd = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "s1",
					event: {
						type: "content_end",
						contentType: "tool",
						toolName: "read_files",
						toolCallId: "call-1",
						output: "file contents",
					} as AgentEvent,
				},
			},
			state,
		)
		expect(toolEnd.messages[0].say).toBe("tool")
		expect(toolEnd.messages[0].partial).toBe(false)

		// 5. Second text start (after tool)
		const text2Start = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "s1",
					event: {
						type: "content_start",
						contentType: "text",
						text: "Here's what I found:",
					} as AgentEvent,
				},
			},
			state,
		)
		expect(text2Start.messages[0].say).toBe("text")
	})
})

// ---------------------------------------------------------------------------
// translateSessionEvent — notice event
// ---------------------------------------------------------------------------

describe("translateSessionEvent — agent_event notice", () => {
	it("translates notice event to info message", () => {
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "session-1",
				event: {
					type: "notice",
					message: "Retrying API request...",
				} as AgentEvent,
			},
		}

		const result = translateSessionEvent(event, state)
		expect(result.messages).toHaveLength(1)
		expect(result.messages[0].say).toBe("info")
		expect(result.messages[0].text).toBe("Retrying API request...")
		expect(result.messages[0].partial).toBe(false)
	})

	function noticeEvent(message: string, metadata?: Record<string, unknown>): CoreSessionEvent {
		return {
			type: "agent_event",
			payload: {
				sessionId: "session-1",
				event: {
					type: "notice",
					noticeType: "status",
					displayRole: "status",
					message,
					metadata,
				} as AgentEvent,
			},
		}
	}

	it("translates compaction status notices into a divider row updated in place", () => {
		const state = new MessageTranslatorState()

		const started = translateSessionEvent(
			noticeEvent("auto-compacting", { kind: "auto_compaction", phase: "started" }),
			state,
		).messages
		expect(started).toHaveLength(1)
		expect(started[0].say).toBe("compaction")
		expect(JSON.parse(started[0].text ?? "{}")).toMatchObject({ status: "started", mode: "auto" })

		const completed = translateSessionEvent(
			noticeEvent("auto-compacted", {
				kind: "auto_compaction",
				phase: "completed",
				tokensBefore: 120_000,
				tokensAfter: 40_000,
				messagesBefore: 80,
				messagesAfter: 12,
			}),
			state,
		).messages
		expect(completed).toHaveLength(1)
		expect(completed[0].say).toBe("compaction")
		// Same ts: the webview replaces the "started" spinner row in place.
		expect(completed[0].ts).toBe(started[0].ts)
		expect(JSON.parse(completed[0].text ?? "{}")).toMatchObject({
			status: "completed",
			mode: "auto",
			tokensBefore: 120_000,
			tokensAfter: 40_000,
			messagesBefore: 80,
			messagesAfter: 12,
		})
	})

	it("renders overflow-recovery compaction as a compaction row, not two raw slugs", () => {
		// The exact notices the core emits (compaction.test.ts:3307-3318). The
		// parser accepted only the auto and manual kinds, so both of these fell
		// through to the generic info row and the user read
		// "overflow-recovery-compacting" and "overflow-recovery-compacted" as bare
		// text -- with the token and message counts, already in the metadata,
		// discarded.
		const state = new MessageTranslatorState()

		const started = translateSessionEvent(
			noticeEvent("overflow-recovery-compacting", {
				kind: "overflow_recovery_compaction",
				reason: "overflow_recovery_compaction",
				phase: "started",
			}),
			state,
		).messages
		expect(started).toHaveLength(1)
		expect(started[0].say).toBe("compaction")
		expect(JSON.parse(started[0].text ?? "{}")).toMatchObject({ status: "started", mode: "overflow" })

		const completed = translateSessionEvent(
			noticeEvent("overflow-recovery-compacted", {
				kind: "overflow_recovery_compaction",
				phase: "completed",
				tokensBefore: 45_783,
				tokensAfter: 12_300,
				messagesBefore: 120,
				messagesAfter: 18,
			}),
			state,
		).messages
		expect(completed).toHaveLength(1)
		expect(completed[0].say).toBe("compaction")
		expect(completed[0].ts).toBe(started[0].ts)
		expect(JSON.parse(completed[0].text ?? "{}")).toMatchObject({
			status: "completed",
			mode: "overflow",
			tokensBefore: 45_783,
			tokensAfter: 12_300,
			messagesBefore: 120,
			messagesAfter: 18,
		})
	})

	it("renders the output-limit retry with the numbers the notice already carried", () => {
		const state = new MessageTranslatorState()
		const result = translateSessionEvent(
			noticeEvent("output limit reached before the turn finished — retrying", {
				kind: "max_tokens_turn_recovery",
				reason: "max_tokens_turn_recovery",
				phase: "started",
				iteration: 7,
				attempt: 1,
				maxAttempts: 2,
				outputCapSource: "remaining-context",
				capTokens: 16_000,
				compacting: true,
			}),
			state,
		)

		expect(result.messages).toHaveLength(1)
		expect(result.messages[0].say).toBe("output_limit_retry")
		expect(JSON.parse(result.messages[0].text ?? "{}")).toEqual({
			attempt: 1,
			maxAttempts: 2,
			capTokens: 16_000,
			capSource: "remaining-context",
			compacting: true,
		})
	})

	it("drops an output cap source it cannot name rather than showing the placeholder", () => {
		// The runtime writes "unknown" when no report came back. Passing it
		// through would put the word itself in front of the reader.
		const state = new MessageTranslatorState()
		const result = translateSessionEvent(
			noticeEvent("output limit reached before the turn finished — retrying", {
				kind: "max_tokens_turn_recovery",
				phase: "started",
				attempt: 2,
				maxAttempts: 2,
				outputCapSource: "unknown",
				compacting: false,
			}),
			state,
		)

		expect(result.messages).toHaveLength(1)
		expect(result.messages[0].say).toBe("output_limit_retry")
		const info = JSON.parse(result.messages[0].text ?? "{}")
		expect(info.capSource).toBeUndefined()
		expect(info).toMatchObject({ attempt: 2, maxAttempts: 2, compacting: false })
	})

	// Between the hand-over and the delivery the panel had nothing at all, and
	// on 2026-09-13 that was twenty minutes of one collapsed grey line while the
	// expert made twelve tool calls. The progress row fills it -- one row,
	// rewritten, which the delivery then takes over so the header never adds the
	// same turn's spend twice.
	it("rewrites one progress row while the expert works, and lets the delivery take it over", () => {
		const state = new MessageTranslatorState()
		const progress = (toolCalls: number, lastTool: string, inputTokens: number) =>
			translateSessionEvent(
				noticeEvent(`The expert is working: ${toolCalls} tool calls so far.`, {
					kind: "expert_progress",
					index: 2,
					of: 3,
					toolCalls,
					lastTool,
					usage: {
						inputTokens,
						outputTokens: 400,
						generateTokens: 400,
						generateMs: 8_000,
						wallMs: 90_000,
						requests: 1,
					},
				}),
				state,
			)

		const first = progress(1, "read_files", 31_054)
		const second = progress(2, "grep", 37_241)

		expect(first.messages).toHaveLength(1)
		expect(second.messages).toHaveLength(1)
		// Same row: the webview replaces by ts, so the second overwrites the first.
		expect(second.messages[0].ts).toBe(first.messages[0].ts)
		expect(JSON.parse(second.messages[0].text ?? "{}")).toMatchObject({
			phase: "working",
			index: 2,
			of: 3,
			toolCalls: 2,
			lastTool: "grep",
			usage: { tokensIn: 37_241 },
		})

		const delivery = translateSessionEvent(
			noticeEvent("fixed line 90", {
				kind: "expert_reply",
				changed: ["manic_miner.html"],
				usage: {
					inputTokens: 37_241,
					outputTokens: 900,
					generateTokens: 900,
					generateMs: 20_000,
					wallMs: 120_000,
					requests: 1,
				},
			}),
			state,
		)

		expect(delivery.messages[0].ts).toBe(first.messages[0].ts)
		expect(JSON.parse(delivery.messages[0].text ?? "{}")).toMatchObject({ phase: "reply" })

		// And the next escalation starts a fresh progress row rather than
		// reusing the one the delivery consumed.
		const later = progress(1, "read_files", 100)
		expect(later.messages[0].ts).not.toBe(first.messages[0].ts)
	})

	// Chris's .213 escalation hit a usage limit after 70 minutes, and the
	// working row spun on: no event ever reached the chat.
	it("ends the progress row with the failure, carrying its spend and the limit", () => {
		const state = new MessageTranslatorState()
		const working = translateSessionEvent(
			noticeEvent("The expert is working: 33 tool calls so far.", {
				kind: "expert_progress",
				index: 1,
				of: 3,
				toolCalls: 33,
				usage: {
					inputTokens: 3_200_000,
					outputTokens: 114_300,
					generateTokens: 1,
					generateMs: 1,
					wallMs: 1,
					requests: 30,
				},
			}),
			state,
		)
		const failed = translateSessionEvent(
			noticeEvent("The expert stopped: its account reached its usage limit.", {
				kind: "escalation_failed",
				index: 1,
				of: 3,
				reason: "you have reached your session usage limit",
				changed: ["lib/d4/constants.ts"],
				limitReached: true,
				usage: {
					inputTokens: 3_200_000,
					outputTokens: 114_300,
					generateTokens: 1,
					generateMs: 1,
					wallMs: 1,
					requests: 30,
				},
			}),
			state,
		)

		expect(failed.messages[0].ts).toBe(working.messages[0].ts)
		expect(JSON.parse(failed.messages[0].text ?? "{}")).toMatchObject({
			phase: "failed",
			text: "you have reached your session usage limit",
			changed: ["lib/d4/constants.ts"],
			limitReached: true,
			usage: { tokensIn: 3_200_000, tokensOut: 114_300 },
		})
	})

	// The expert's own words. Each finished block is a row of its own: they are
	// a transcript, and one that overwrote itself would only ever show its last
	// line -- unlike the progress row above it, which is a live measurement and
	// should.
	it("gives the expert's thinking and messages a row each, never the progress row", () => {
		const state = new MessageTranslatorState()
		const working = translateSessionEvent(
			noticeEvent("The expert is working: 1 tool call so far.", {
				kind: "expert_progress",
				index: 1,
				of: 3,
				toolCalls: 1,
				usage: { inputTokens: 100, outputTokens: 10, generateTokens: 10, generateMs: 1, wallMs: 1, requests: 1 },
			}),
			state,
		)
		const thinking = translateSessionEvent(
			noticeEvent("x".repeat(52_776), { kind: "expert_thinking", index: 1, of: 3 }),
			state,
		)
		const said = translateSessionEvent(noticeEvent("Found it — line 90.", { kind: "expert_message", index: 1, of: 3 }), state)

		expect(JSON.parse(thinking.messages[0].text ?? "{}")).toMatchObject({
			phase: "expert_thinking",
			index: 1,
			of: 3,
		})
		expect(JSON.parse(said.messages[0].text ?? "{}")).toMatchObject({ phase: "expert_message" })
		// Three rows, three ids.
		const ids = [working.messages[0].ts, thinking.messages[0].ts, said.messages[0].ts]
		expect(new Set(ids).size).toBe(3)
		// And the transcript carries no spend, so nothing is counted twice.
		expect(JSON.parse(thinking.messages[0].text ?? "{}").usage).toBeUndefined()
		expect(JSON.parse(said.messages[0].text ?? "{}").usage).toBeUndefined()

		// The delivery still takes over the progress row, not the last transcript row.
		const delivery = translateSessionEvent(
			noticeEvent("fixed line 90", {
				kind: "expert_reply",
				usage: { inputTokens: 100, outputTokens: 40, generateTokens: 40, generateMs: 1, wallMs: 1, requests: 1 },
			}),
			state,
		)
		expect(delivery.messages[0].ts).toBe(working.messages[0].ts)
	})

	// The exchange with the expert, as four notices that become one row type.
	// Keyed on `kind` rather than on the message text, which is written for a
	// human and will be reworded.
	it("renders the hand-over from the brief the notice carried, not from its headline", () => {
		const state = new MessageTranslatorState()
		const result = translateSessionEvent(
			noticeEvent("Escalation 1 of 3: the task has been handed to the expert.\n\n== ESCALATION ==\n\nfix it", {
				kind: "escalation_started",
				index: 1,
				of: 3,
				brief: "== ESCALATION ==\n\nfix it",
			}),
			state,
		)

		expect(result.messages).toHaveLength(1)
		expect(result.messages[0].say).toBe("escalation")
		expect(JSON.parse(result.messages[0].text ?? "{}")).toEqual({
			phase: "started",
			index: 1,
			of: 3,
			text: "== ESCALATION ==\n\nfix it",
		})
	})

	// The delivery carries what it cost. The task header's expert figures are
	// summed from exactly these rows, so a delivery that arrives without its
	// usage is a bill that never appears anywhere.
	it("carries the expert's spend on the delivery", () => {
		const state = new MessageTranslatorState()
		const result = translateSessionEvent(
			noticeEvent("I clamped the row index.", {
				kind: "expert_reply",
				changed: ["/work/src/game.js"],
				usage: {
					inputTokens: 40_000,
					outputTokens: 2_000,
					generateTokens: 2_000,
					generateMs: 80_000,
					wallMs: 95_000,
					requests: 1,
				},
			}),
			state,
		)

		expect(result.messages[0].say).toBe("escalation")
		const info = JSON.parse(result.messages[0].text ?? "{}")
		expect(info.phase).toBe("reply")
		expect(info.changed).toEqual(["/work/src/game.js"])
		expect(info.usage).toEqual({
			tokensIn: 40_000,
			tokensOut: 2_000,
			generateTokens: 2_000,
			generateMs: 80_000,
			wallMs: 95_000,
			requests: 1,
		})
	})

	// A provider that reported no usage at all. Zeroes here would become a
	// zero-token expert on the header, which is a claim rather than a gap.
	it("omits the usage when the notice carried none", () => {
		const state = new MessageTranslatorState()
		const result = translateSessionEvent(noticeEvent("done", { kind: "expert_reply" }), state)

		expect(JSON.parse(result.messages[0].text ?? "{}").usage).toBeUndefined()
	})

	it("renders the end of an exchange, saying whether the expert was held", () => {
		const state = new MessageTranslatorState()
		const result = translateSessionEvent(
			noticeEvent("The expert conversation is on hold.", { kind: "escalation_ended", held: true }),
			state,
		)

		expect(JSON.parse(result.messages[0].text ?? "{}")).toEqual({
			phase: "ended",
			text: "The expert conversation is on hold.",
			held: true,
		})
	})

	it("suppresses known-internal status notices instead of rendering raw slugs", () => {
		const state = new MessageTranslatorState()
		const result = translateSessionEvent(
			noticeEvent("compaction-budget-adjusted", { kind: "compaction_budget_emergency", actionCount: 1 }),
			state,
		)
		expect(result.messages).toHaveLength(0)
	})

	/**
	 * The fixed-price breakdown, from the turn that measured it to the row that
	 * shows it.
	 *
	 * The core emits it before the request; the usage that pays for the request
	 * arrives after. They have to meet on one `api_req_started`, because that
	 * is the only row the context bar reads.
	 */
	it("carries the fixed-price breakdown from its notice onto the next request row", () => {
		const state = new MessageTranslatorState()
		const notice = translateSessionEvent(
			noticeEvent("context-breakdown", {
				kind: "context_breakdown",
				systemPromptTokens: 1_607,
				builtinToolSchemaTokens: 9_054,
				mcpToolSchemaTokens: 12_400,
				toolCount: 41,
				mcpToolCount: 28,
			}),
			state,
		)
		// A measurement, not a transcript row.
		expect(notice.messages).toHaveLength(0)

		const usage = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "usage",
						inputTokens: 30_000,
						outputTokens: 120,
						totalInputTokens: 30_000,
						totalOutputTokens: 120,
					} as AgentEvent,
				},
			},
			state,
		)

		expect(JSON.parse(usage.messages[0].text ?? "{}").contextBreakdown).toEqual({
			systemPromptTokens: 1_607,
			builtinToolSchemaTokens: 9_054,
			mcpToolSchemaTokens: 12_400,
			toolCount: 41,
			mcpToolCount: 28,
		})
	})

	// Where the conversation compacts, for the bar's marker: core's own figure,
	// which moves with the room held back for the reply.
	it("carries the compaction point and the reply reserve with the breakdown", () => {
		const state = new MessageTranslatorState()
		translateSessionEvent(
			noticeEvent("context-breakdown", {
				kind: "context_breakdown",
				systemPromptTokens: 1_607,
				builtinToolSchemaTokens: 9_054,
				mcpToolSchemaTokens: 12_400,
				toolCount: 41,
				mcpToolCount: 28,
				compactAtTokens: 64_000,
				replyReserveTokens: 64_000,
				contextWindowTokens: 512_000,
			}),
			state,
		)
		const usage = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "usage",
						inputTokens: 60_000,
						outputTokens: 120,
						totalInputTokens: 60_000,
						totalOutputTokens: 120,
					} as AgentEvent,
				},
			},
			state,
		)
		expect(JSON.parse(usage.messages[0].text ?? "{}").contextBreakdown).toMatchObject({
			compactAtTokens: 64_000,
			replyReserveTokens: 64_000,
			// The session's window, which the bar measures against rather than the
			// settings panel's selected model (pandorum, 2026-09-30).
			contextWindowTokens: 512_000,
		})
	})

	// A breakdown missing a part would colour the bar with slices that do not
	// add up to the overhead, which is a wrong picture rather than no picture.
	it("ignores a breakdown notice that is missing a part", () => {
		const state = new MessageTranslatorState()
		translateSessionEvent(
			noticeEvent("context-breakdown", {
				kind: "context_breakdown",
				systemPromptTokens: 1_607,
				toolCount: 41,
			}),
			state,
		)
		const usage = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: { type: "usage", inputTokens: 10, outputTokens: 1 } as AgentEvent,
				},
			},
			state,
		)
		expect(JSON.parse(usage.messages[0].text ?? "{}").contextBreakdown).toBeUndefined()
	})

	it("renders an unrecognized status notice as an info row rather than dropping it", () => {
		// Only the known-internal set is suppressed; a status notice added to the
		// SDK later should surface (even as a raw slug) instead of vanishing.
		const state = new MessageTranslatorState()
		const result = translateSessionEvent(noticeEvent("some-future-status", { kind: "something_new" }), state)
		expect(result.messages).toHaveLength(1)
		expect(result.messages[0].say).toBe("info")
		expect(result.messages[0].text).toBe("some-future-status")
	})

	it("finalizes a dangling compaction divider as failed when the turn errors", () => {
		const state = new MessageTranslatorState()
		const started = translateSessionEvent(
			noticeEvent("auto-compacting", { kind: "auto_compaction", phase: "started" }),
			state,
		).messages

		const errored = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: { type: "error", error: new Error("boom"), recoverable: false } as unknown as AgentEvent,
				},
			},
			state,
		).messages

		const divider = errored.find((message) => message.say === "compaction")
		expect(divider).toBeDefined()
		expect(divider?.ts).toBe(started[0].ts)
		expect(JSON.parse(divider?.text ?? "{}")).toMatchObject({ status: "failed" })
	})

	it("leaves the compaction divider open for a recoverable in-run notice", () => {
		// A mistake notice arriving while a compaction is in flight used to close the
		// divider as "failed" — the compaction was still running and went on to finish.
		const state = new MessageTranslatorState()
		translateSessionEvent(noticeEvent("auto-compacting", { kind: "auto_compaction", phase: "started" }), state)

		const notice = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "error",
						error: new Error("1 tool call(s) failed: [editor] boom"),
						recoverable: true,
						iteration: 2,
					} as unknown as AgentEvent,
				},
			},
			state,
		).messages

		expect(notice.some((message) => message.say === "compaction")).toBe(false)
	})

	it("finalizes a dangling compaction divider as cancelled when the turn ends", () => {
		const state = new MessageTranslatorState()
		const started = translateSessionEvent(
			noticeEvent("auto-compacting", { kind: "auto_compaction", phase: "started" }),
			state,
		).messages

		const done = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: { type: "done", reason: "aborted" } as unknown as AgentEvent,
				},
			},
			state,
		).messages

		const divider = done.find((message) => message.say === "compaction")
		expect(divider).toBeDefined()
		expect(divider?.ts).toBe(started[0].ts)
		expect(JSON.parse(divider?.text ?? "{}")).toMatchObject({ status: "cancelled" })
	})
})

// ---------------------------------------------------------------------------
// translateSessionEvent — content_update
// ---------------------------------------------------------------------------

describe("translateSessionEvent — agent_event content_update", () => {
	const translate = (state: MessageTranslatorState, event: AgentEvent) =>
		translateSessionEvent({ type: "agent_event", payload: { sessionId: "session-1", event } }, state).messages
	const start = (state: MessageTranslatorState, toolName = "run_commands", toolCallId?: string) =>
		translate(state, { type: "content_start", contentType: "tool", toolName, toolCallId, input: { commands: ["build"] } })[0]
	const update = (state: MessageTranslatorState, value: unknown, toolName?: string, toolCallId?: string) =>
		translate(state, { type: "content_update", contentType: "tool", toolName, toolCallId, update: value })

	it.each(["run_commands", "execute_command"])("streams %s stdout and stderr into the existing row", (toolName) => {
		const state = new MessageTranslatorState()
		state.recordApprovedToolMessageTs("call-1", 42)
		const [initial] = translate(state, {
			type: "content_start",
			contentType: "tool",
			toolName,
			toolCallId: "call-1",
			input: { commands: ["build"] },
		})
		expect(initial.ts).toBe(42)
		expect(update(state, { stream: "stdout", chunk: "building\n" }, toolName)).toEqual([
			{ ...initial, text: `build\n${COMMAND_OUTPUT_STRING}\nbuilding\n` },
		])
		// The SDK permits omitted toolName; use the active tool's context.
		expect(update(state, { stream: "stderr", chunk: "warning\n" })).toEqual([
			{ ...initial, text: `build\n${COMMAND_OUTPUT_STRING}\nbuilding\nwarning\n` },
		])
		const [completed] = translate(state, {
			type: "content_end",
			contentType: "tool",
			toolName,
			output: [{ result: "final output", success: true }],
		})
		expect(completed).toEqual({
			...initial,
			text: `build\n${COMMAND_OUTPUT_STRING}\nfinal output`,
			partial: false,
			commandCompleted: true,
		})
		expect(update(state, { chunk: "late output" }, toolName)).toEqual([])
	})

	it("describes a call to a running command instead of showing an empty box", () => {
		// pandorum, 2026-12-07: three waits on cmd-15 showed empty command cards.
		const state = new MessageTranslatorState()
		translate(state, {
			type: "content_start",
			contentType: "tool",
			toolName: "run_commands",
			toolCallId: "call-1",
			input: { commands: ["& 'extract.ps1'"], wait_seconds: 120 },
		})
		translate(state, {
			type: "content_end",
			contentType: "tool",
			toolName: "run_commands",
			output: [{ result: "[Still running as cmd-15 after 5.1 s; it has printed nothing yet.]", success: true }],
		})
		const call = (input: Record<string, unknown>, toolCallId: string) =>
			translate(state, {
				type: "content_start",
				contentType: "tool",
				toolName: "run_commands",
				toolCallId,
				input: { input },
			})[0].text
		expect(call({ id: "cmd-15", wait_seconds: 60 }, "call-2")).toBe(
			`Wait up to 60 s for more output from cmd-15 (& 'extract.ps1')\n${COMMAND_OUTPUT_STRING}`,
		)
		expect(call({ id: "cmd-15", stop: true }, "call-3")).toBe(`Stop cmd-15 (& 'extract.ps1')\n${COMMAND_OUTPUT_STRING}`)
		expect(call({ id: "cmd-9", text: "y", keys: ["enter"] }, "call-4")).toBe(
			`Type "y", then press enter in cmd-9\n${COMMAND_OUTPUT_STRING}`,
		)
		expect(call({ list: true }, "call-5")).toBe(`List the commands still running\n${COMMAND_OUTPUT_STRING}`)
		expect(buildToolApprovalAskMessage("run_commands", { input: { id: "cmd-2" } }, 1).text).toBe(
			"Wait up to 30 s for more output from cmd-2",
		)
	})

	it("uses the active command name when completion omits it", () => {
		const state = new MessageTranslatorState()
		const initial = start(state, "run_commands", "call-1")

		expect(
			translate(state, {
				type: "content_end",
				contentType: "tool",
				toolCallId: "call-1",
				output: [{ result: "final output", success: true }],
			}),
		).toEqual([
			{
				...initial,
				text: `build\n${COMMAND_OUTPUT_STRING}\nfinal output`,
				partial: false,
				commandCompleted: true,
			},
		])
	})

	it.each(["completion", "reset"])("clears accumulated command output after %s", (boundary) => {
		const state = new MessageTranslatorState()
		start(state)
		update(state, { chunk: "old output" })
		if (boundary === "reset") state.reset()
		else translate(state, { type: "content_end", contentType: "tool", toolName: "run_commands", error: "failed" })
		const initial = start(state)
		expect(update(state, { chunk: "new output" })).toEqual([
			{ ...initial, text: `build\n${COMMAND_OUTPUT_STRING}\nnew output` },
		])
	})

	it("ignores output from an interleaved same-named tool call", () => {
		const state = new MessageTranslatorState()
		const initial = start(state, "run_commands", "active-call")

		expect(update(state, { chunk: "other output" }, "run_commands", "other-call")).toEqual([])
		expect(update(state, { chunk: "active output" }, "run_commands", "active-call")).toEqual([
			{ ...initial, text: `build\n${COMMAND_OUTPUT_STRING}\nactive output` },
		])
		// Older producers may omit the id; preserve the existing active-tool fallback.
		expect(update(state, { chunk: " without id" }, "run_commands")).toEqual([
			{ ...initial, text: `build\n${COMMAND_OUTPUT_STRING}\nactive output without id` },
		])
	})

	it.each([
		["run_commands", "run_commands", undefined],
		["run_commands", "run_commands", "The user denied this operation."],
		["execute_command", "execute_command", undefined],
		["execute_command", "execute_command", "The user denied this operation."],
		["run_commands", "execute_command", undefined],
		["read_files", "run_commands", undefined],
		// Upstream tracks one active command and drops the older call's completion.
		// This fork keeps a row per call (a batch runs its calls together), so the
		// older call finishes on its own row; what must hold is that it never
		// takes the row of the command still running.
	] as const)("keeps a %s completion off the row of a running %s (error: %s)", (staleToolName, activeToolName, error) => {
		const state = new MessageTranslatorState()
		const older = start(state, staleToolName, "older-call")
		const active = start(state, activeToolName, "active-call")
		expect(older.ts).not.toBe(active.ts)

		const finished = translate(state, {
			type: "content_end",
			contentType: "tool",
			toolName: staleToolName,
			toolCallId: "older-call",
			output: [{ result: "older output", success: true }],
			error,
		})
		expect(finished.some((message) => message.ts === active.ts)).toBe(false)
		expect(update(state, { chunk: "active output" }, activeToolName, "active-call")).toEqual([
			{ ...active, text: `build\n${COMMAND_OUTPUT_STRING}\nactive output` },
		])
		expect(
			translate(state, {
				type: "content_end",
				contentType: "tool",
				toolName: activeToolName,
				toolCallId: "active-call",
				output: [{ result: "active final", success: true }],
			}),
		).toEqual([
			{
				...active,
				text: `build\n${COMMAND_OUTPUT_STRING}\nactive final`,
				partial: false,
				commandCompleted: true,
			},
		])
	})

	it("bounds accumulated output while preserving its head and latest tail", () => {
		const state = new MessageTranslatorState()
		start(state)
		update(state, { chunk: `head\n${"x".repeat(MAX_COMMAND_OUTPUT_CHARS)}` })
		const [message] = update(state, { chunk: `${"y".repeat(MAX_COMMAND_OUTPUT_CHARS)}\ntail` })
		expect(message.text).toContain(`${COMMAND_OUTPUT_STRING}\nhead\n`)
		expect(message.text).toContain("output truncated")
		expect(message.text?.endsWith("\ntail")).toBe(true)
		// The shared helper keeps the capped head/tail plus a short truncation notice.
		expect(message.text!.length).toBeLessThan(MAX_COMMAND_OUTPUT_CHARS + 500)

		const lastChunk = "\nlatest"
		const [laterMessage] = update(state, { chunk: lastChunk })
		const totalChars = 2 * MAX_COMMAND_OUTPUT_CHARS + "head\n".length + "\ntail".length + lastChunk.length
		expect(laterMessage.text).toContain(`output truncated: ${totalChars} chars total`)
		expect(laterMessage.text?.endsWith(lastChunk)).toBe(true)
	})

	it("ignores malformed, empty, metadata-only, and unrelated tool updates", () => {
		const state = new MessageTranslatorState()
		start(state)
		for (const value of [undefined, null, [], "output", {}, { chunk: 1 }, { chunk: "", detachable: true }]) {
			expect(update(state, value)).toEqual([])
		}
		expect(update(state, { chunk: "unrelated" }, "read_files")).toEqual([])
		expect(update(new MessageTranslatorState(), { chunk: "no active command" }, "run_commands")).toEqual([])
	})

	it("ignores unstructured command progress", () => {
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "session-1",
				event: {
					type: "content_update",
					contentType: "tool",
					toolName: "execute_command",
					toolCallId: "call-1",
					update: "Running npm install...",
				} as AgentEvent,
			},
		}

		// Command output is carried by structured updates with a string chunk.
		const result = translateSessionEvent(event, state)
		expect(result.messages).toHaveLength(0)
	})
})

describe("translateSessionEvent — a tool that reported its progress", () => {
	const send = (state: MessageTranslatorState, event: Record<string, unknown>) =>
		translateSessionEvent(
			{
				type: "agent_event",
				payload: { sessionId: "session-1", event: event as unknown as AgentEvent },
			} as CoreSessionEvent,
			state,
		).messages
	const rowOf = (messages: { say?: string; text?: string; partial?: boolean }[]) =>
		JSON.parse(messages.find((message) => message.say === "tool" && !message.partial)?.text ?? "{}")

	it("keeps what it came to on its finished row", () => {
		const state = new MessageTranslatorState()
		send(state, {
			type: "content_start",
			contentType: "tool",
			toolName: "library_check",
			toolCallId: "import-1",
			input: { paths: ["m:/Books/a.epub", "m:/Books/b.epub"] },
		})
		send(state, {
			type: "content_update",
			contentType: "tool",
			toolName: "library_check",
			toolCallId: "import-1",
			update: { status: "Checking 2 files: 1 of 2 done", cancellable: "library-import" },
		})
		const report = "Checking 2 files ended: 1 of 2 done, 1 failed\nb.epub failed: no reader"
		const end = send(state, {
			type: "content_end",
			contentType: "tool",
			toolName: "library_check",
			toolCallId: "import-1",
			output: report,
		})
		expect(rowOf(end).report).toBe(report)
	})

	it("keeps a cancelled import's report, which arrives as its error", () => {
		const state = new MessageTranslatorState()
		send(state, {
			type: "content_start",
			contentType: "tool",
			toolName: "library_add",
			toolCallId: "import-2",
			input: { paths: ["a.pdf"] },
		})
		send(state, {
			type: "content_update",
			contentType: "tool",
			toolName: "library_add",
			toolCallId: "import-2",
			update: { status: "Adding 1 file", cancellable: "library-import" },
		})
		const end = send(state, {
			type: "content_end",
			contentType: "tool",
			toolName: "library_add",
			toolCallId: "import-2",
			error: "Cancelled by the user.\na.pdf: not read",
		})
		expect(rowOf(end).report).toBe("Cancelled by the user.\na.pdf: not read")
	})

	// Until 2026-11-14 such a row showed nothing; it now shows the answer as
	// what the tool answered, not as a progress report.
	it("shows a tool that reported nothing with its answer, as a result", () => {
		const state = new MessageTranslatorState()
		send(state, {
			type: "content_start",
			contentType: "tool",
			toolName: "library_check",
			toolCallId: "quiet-1",
			input: { paths: ["a.md"] },
		})
		const end = send(state, {
			type: "content_end",
			contentType: "tool",
			toolName: "library_check",
			toolCallId: "quiet-1",
			output: "a.md: not in the Library.",
		})
		expect(rowOf(end)).toMatchObject({ report: "a.md: not in the Library.", answered: true })
	})
})

// ---------------------------------------------------------------------------
// translateSessionEvent — agent_event (usage)
// ---------------------------------------------------------------------------

describe("translateSessionEvent — agent_event usage", () => {
	it("splits SDK inclusive input tokens into classic disjoint usage buckets", () => {
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "session-1",
				event: {
					type: "usage",
					inputTokens: 24481,
					outputTokens: 261,
					cacheReadTokens: 24478,
					cacheWriteTokens: 0,
					cost: 0.0112674,
					totalInputTokens: 24481,
					totalOutputTokens: 261,
					totalCacheReadTokens: 24478,
					totalCacheWriteTokens: 0,
					totalCost: 0.0112674,
				} as AgentEvent,
			},
		}

		const result = translateSessionEvent(event, state)
		expect(result.messages).toHaveLength(1)
		expect(result.messages[0].say).toBe("api_req_started")
		expect(JSON.parse(result.messages[0].text ?? "{}")).toMatchObject({
			tokensIn: 3,
			tokensOut: 261,
			cacheReads: 24478,
			cacheWrites: 0,
			cost: 0.0112674,
		})
		expect(result.usage).toEqual({
			tokensIn: 3,
			tokensOut: 261,
			cacheReads: 24478,
			cacheWrites: 0,
			totalCost: 0.0112674,
		})
	})

	// Written to the row whatever the display setting says: the setting decides
	// what is shown, and recording only while it is on would mean switching it
	// on showed an empty history (mann1x/cline#64).
	it("writes the request's timings and reasoning tokens onto the row", () => {
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "session-1",
				event: {
					type: "usage",
					inputTokens: 900,
					outputTokens: 120,
					cacheReadTokens: 0,
					cacheWriteTokens: 0,
					cost: 0,
					reasoningTokens: 64,
					timings: {
						requestMs: 17_300,
						firstTokenMs: 1200,
						engine: "ollama",
						generateTokens: 120,
						generatePerSecond: 77.1,
					},
					totalInputTokens: 900,
					totalOutputTokens: 120,
					totalCost: 0,
				} as AgentEvent,
			},
		}

		const result = translateSessionEvent(event, state)
		expect(JSON.parse(result.messages[0].text ?? "{}")).toMatchObject({
			reasoningTokens: 64,
			timings: { requestMs: 17_300, engine: "ollama", generatePerSecond: 77.1 },
		})
	})

	it("leaves the row exactly as it was for a provider that reports no timings", () => {
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "session-1",
				event: {
					type: "usage",
					inputTokens: 900,
					outputTokens: 120,
					cacheReadTokens: 0,
					cacheWriteTokens: 0,
					cost: 0.01,
					totalInputTokens: 900,
					totalOutputTokens: 120,
					totalCost: 0.01,
				} as AgentEvent,
			},
		}

		const row = JSON.parse(translateSessionEvent(event, state).messages[0].text ?? "{}")
		expect(Object.hasOwn(row, "timings")).toBe(false)
		expect(Object.hasOwn(row, "reasoningTokens")).toBe(false)
	})
})

// ---------------------------------------------------------------------------
// historyItemToSessionFields
// ---------------------------------------------------------------------------

describe("historyItemToSessionFields", () => {
	it("maps HistoryItem to session fields", () => {
		const result = historyItemToSessionFields({
			id: "task-123",
			task: "Fix the bug",
			ts: 1700000000000,
			tokensIn: 500,
			tokensOut: 250,
			totalCost: 0.05,
			modelId: "claude-sonnet-4-6",
		})

		expect(result.sessionId).toBe("task-123")
		expect(result.prompt).toBe("Fix the bug")
		expect(result.usage.tokensIn).toBe(500)
		expect(result.usage.tokensOut).toBe(250)
		expect(result.usage.totalCost).toBe(0.05)
		expect(result.modelId).toBe("claude-sonnet-4-6")
		expect(result.startedAt).toBe(new Date(1700000000000).toISOString())
	})

	it("handles missing optional fields", () => {
		const result = historyItemToSessionFields({
			id: "task-456",
			task: "Simple task",
			ts: 1700000000000,
			tokensIn: 0,
			tokensOut: 0,
			totalCost: 0,
		})

		expect(result.sessionId).toBe("task-456")
		expect(result.modelId).toBeUndefined()
	})
})

describe("translateSessionEvent — text streaming", () => {
	it("accumulates text deltas for smooth streaming instead of rendering each one alone", () => {
		const state = new MessageTranslatorState()

		// First delta
		const chunk1 = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "s1",
					event: {
						type: "content_start",
						contentType: "text",
						text: "Hello ",
					} as AgentEvent,
				},
			},
			state,
		)
		expect(chunk1.messages).toHaveLength(1)
		expect(chunk1.messages[0].text).toBe("Hello ")
		expect(chunk1.messages[0].partial).toBe(true)
		const streamingTs = chunk1.messages[0].ts

		// Second delta. The message must carry the whole text so far, not just
		// this chunk -- rendering the delta alone gives a "flip book".
		const chunk2 = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "s1",
					event: {
						type: "content_start",
						contentType: "text",
						text: "world",
					} as AgentEvent,
				},
			},
			state,
		)
		expect(chunk2.messages).toHaveLength(1)
		expect(chunk2.messages[0].text).toBe("Hello world")
		expect(chunk2.messages[0].partial).toBe(true)
		// Same timestamp — webview updates in-place
		expect(chunk2.messages[0].ts).toBe(streamingTs)

		// Third chunk: more text
		const chunk3 = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "s1",
					event: {
						type: "content_start",
						contentType: "text",
						text: "!",
					} as AgentEvent,
				},
			},
			state,
		)
		expect(chunk3.messages).toHaveLength(1)
		expect(chunk3.messages[0].text).toBe("Hello world!")
		expect(chunk3.messages[0].ts).toBe(streamingTs)

		// content_end finalizes
		const end = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "s1",
					event: {
						type: "content_end",
						contentType: "text",
						text: "Hello world!",
					} as AgentEvent,
				},
			},
			state,
		)
		expect(end.messages).toHaveLength(1)
		expect(end.messages[0].text).toBe("Hello world!")
		expect(end.messages[0].partial).toBe(false)
		expect(end.messages[0].ts).toBe(streamingTs)
	})

	it("accumulates reasoning deltas into text for webview rendering", () => {
		const state = new MessageTranslatorState()

		const chunk1 = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "s1",
					event: {
						type: "content_start",
						contentType: "reasoning",
						reasoning: "Thinking ",
					} as AgentEvent,
				},
			},
			state,
		)
		const streamingTs = chunk1.messages[0].ts
		expect(chunk1.messages[0].text).toBe("Thinking ")
		expect(chunk1.messages[0].reasoning).toBe("Thinking ")

		const chunk2 = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "s1",
					event: {
						type: "content_start",
						contentType: "reasoning",
						reasoning: "through it",
					} as AgentEvent,
				},
			},
			state,
		)
		expect(chunk2.messages[0].ts).toBe(streamingTs)
		expect(chunk2.messages[0].text).toBe("Thinking through it")
		expect(chunk2.messages[0].reasoning).toBe("Thinking through it")

		const end = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "s1",
					event: {
						type: "content_end",
						contentType: "reasoning",
						reasoning: "Thinking through it",
					} as AgentEvent,
				},
			},
			state,
		)
		expect(end.messages[0].ts).toBe(streamingTs)
		expect(end.messages[0].text).toBe("Thinking through it")
		expect(end.messages[0].partial).toBe(false)
	})

	it("starts a new block from empty after the previous one ended", () => {
		const state = new MessageTranslatorState()
		const send = (event: Record<string, unknown>) =>
			translateSessionEvent(
				{
					type: "agent_event",
					payload: { sessionId: "s1", event: event as unknown as AgentEvent },
				},
				state,
			)

		send({ type: "content_start", contentType: "text", text: "first" })
		send({ type: "content_end", contentType: "text", text: "first" })
		const next = send({ type: "content_start", contentType: "text", text: "second" })

		// Client-side accumulation only works if it is reset at content_end;
		// otherwise every block after the first opens with the one before it.
		expect(next.messages[0].text).toBe("second")
	})

	it("ignores a stale accumulated field from an older core", () => {
		const state = new MessageTranslatorState()

		const result = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "s1",
					event: {
						type: "content_start",
						contentType: "text",
						text: "Hello",
						accumulated: "something else entirely",
					} as AgentEvent,
				},
			},
			state,
		)
		expect(result.messages[0].text).toBe("Hello")
	})

	it("renders a single delta as itself", () => {
		const state = new MessageTranslatorState()

		const result = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "s1",
					event: {
						type: "content_start",
						contentType: "text",
						text: "Hello",
					} as AgentEvent,
				},
			},
			state,
		)
		expect(result.messages).toHaveLength(1)
		expect(result.messages[0].text).toBe("Hello")
	})

	it("all streaming chunks share the same timestamp for in-place updates", () => {
		const state = new MessageTranslatorState()
		const timestamps: number[] = []

		for (let i = 0; i < 5; i++) {
			const result = translateSessionEvent(
				{
					type: "agent_event",
					payload: {
						sessionId: "s1",
						event: {
							type: "content_start",
							contentType: "text",
							text: `chunk${i}`,
						} as AgentEvent,
					},
				},
				state,
			)
			timestamps.push(result.messages[0].ts)
		}

		// All timestamps should be identical
		expect(new Set(timestamps).size).toBe(1)
	})

	// ---------------------------------------------------------------------------
	// extractToolOutputText
	// ---------------------------------------------------------------------------

	describe("extractToolOutputText", () => {
		it("returns empty string for null/undefined", () => {
			expect(extractToolOutputText(null)).toBe("")
			expect(extractToolOutputText(undefined)).toBe("")
		})

		it("returns string output as-is", () => {
			expect(extractToolOutputText("hello world\nline 2")).toBe("hello world\nline 2")
		})

		it("returns empty string for empty string", () => {
			expect(extractToolOutputText("")).toBe("")
		})

		it("extracts result text from ToolOperationResult array (single command)", () => {
			const output = [{ query: "ls -la", result: "file1\nfile2\nfile3", success: true }]
			expect(extractToolOutputText(output)).toBe("file1\nfile2\nfile3")
		})

		it("extracts result text from ToolOperationResult array (multiple commands)", () => {
			const output = [
				{ query: "echo hello", result: "hello", success: true },
				{ query: "echo world", result: "world", success: true },
			]
			expect(extractToolOutputText(output)).toBe("hello\nworld")
		})

		it("extracts error text from failed ToolOperationResult", () => {
			const output = [
				{
					query: "bad-command",
					result: "",
					error: "Command failed: not found",
					success: false,
				},
			]
			expect(extractToolOutputText(output)).toBe("Command failed: not found")
		})

		it("extracts mixed success and error results", () => {
			const output = [
				{ query: "echo ok", result: "ok", success: true },
				{
					query: "fail",
					result: "",
					error: "Command failed: exit 1",
					success: false,
				},
			]
			expect(extractToolOutputText(output)).toBe("ok\nCommand failed: exit 1")
		})

		it("handles array of plain strings", () => {
			expect(extractToolOutputText(["line 1", "line 2"])).toBe("line 1\nline 2")
		})

		it("falls back to JSON.stringify for unknown structured output", () => {
			expect(extractToolOutputText({ foo: "bar" })).toBe('{"foo":"bar"}')
		})

		it("falls back to JSON.stringify for empty array", () => {
			expect(extractToolOutputText([])).toBe("[]")
		})

		it("skips ToolOperationResult entries with empty result and no error", () => {
			const output = [
				{ query: "noop", result: "", success: true },
				{ query: "echo hi", result: "hi", success: true },
			]
			expect(extractToolOutputText(output)).toBe("hi")
		})

		it("returns empty string for a silent command instead of the JSON envelope", () => {
			const output = [{ query: "git add -A", result: "", success: true }]
			expect(extractToolOutputText(output)).toBe("")
		})

		it("preserves an untyped result object with an empty result", () => {
			const output = [{ result: "", details: "done" }]
			expect(extractToolOutputText(output)).toBe('[{"result":"","details":"done"}]')
		})
	})

	// ---------------------------------------------------------------------------
	// command content_end — output formatting
	// ---------------------------------------------------------------------------

	// A batch's tools run in parallel, so every start arrives before the first
	// end. With one streaming slot the second start took the first call's row
	// and input: pandorum (2026-09-30) showed a read card with no paths and a
	// command card with only its output.
	describe("translateSessionEvent — overlapping tool calls", () => {
		const toolEvent = (event: Record<string, unknown>): CoreSessionEvent => ({
			type: "agent_event",
			payload: { sessionId: "s1", event: { contentType: "tool", ...event } as AgentEvent },
		})

		it("keeps each call's own input and row", () => {
			const state = new MessageTranslatorState()
			const startCommand = translateSessionEvent(
				toolEvent({
					type: "content_start",
					toolName: "run_commands",
					toolCallId: "c1",
					input: { commands: ["./run_game manic_miner.html"] },
				}),
				state,
			)
			const startRead = translateSessionEvent(
				toolEvent({
					type: "content_start",
					toolName: "read_files",
					toolCallId: "c2",
					input: { files: [{ path: "manic_miner.html" }] },
				}),
				state,
			)
			const endCommand = translateSessionEvent(
				toolEvent({
					type: "content_end",
					toolName: "run_commands",
					toolCallId: "c1",
					output: [{ query: "./run_game manic_miner.html", result: '{"ok":false}', success: true }],
				}),
				state,
			)
			const endRead = translateSessionEvent(
				toolEvent({
					type: "content_end",
					toolName: "read_files",
					toolCallId: "c2",
					output: [{ query: "manic_miner.html", result: "<html>", success: true }],
				}),
				state,
			)

			const command = endCommand.messages.find((message) => message.say === "command")
			expect(command?.text?.startsWith("./run_game manic_miner.html")).toBe(true)
			expect(command?.ts).toBe(startCommand.messages.at(-1)?.ts)
			const read = endRead.messages.find((message) => message.say === "tool")
			expect(read?.text).toContain("manic_miner.html")
			expect(read?.ts).toBe(startRead.messages.at(-1)?.ts)
			expect(read?.ts).not.toBe(command?.ts)
		})
	})

	describe("translateSessionEvent — command content_end output formatting", () => {
		it("formats ToolOperationResult[] as raw text, not JSON", () => {
			const state = new MessageTranslatorState()
			const startEvent: CoreSessionEvent = {
				type: "agent_event",
				payload: {
					sessionId: "s1",
					event: {
						type: "content_start",
						contentType: "tool",
						toolName: "run_commands",
						toolCallId: "c1",
						input: { commands: ["ls -la"] },
					} as AgentEvent,
				},
			}
			translateSessionEvent(startEvent, state)

			const endEvent: CoreSessionEvent = {
				type: "agent_event",
				payload: {
					sessionId: "s1",
					event: {
						type: "content_end",
						contentType: "tool",
						toolName: "run_commands",
						toolCallId: "c1",
						output: [
							{
								query: "ls -la",
								result: "total 42\nfile1\nfile2",
								success: true,
							},
						],
					} as AgentEvent,
				},
			}
			const result = translateSessionEvent(endEvent, state)
			expect(result.messages).toHaveLength(1)
			const msg = result.messages[0]
			expect(msg.say).toBe("command")
			expect(msg.text).toContain("ls -la")
			expect(msg.text).toContain("Output:")
			expect(msg.text).toContain("total 42")
			// Should NOT contain JSON artifacts
			expect(msg.text).not.toContain('"query"')
			expect(msg.text).not.toContain('"success"')
		})

		it("formats string output directly", () => {
			const state = new MessageTranslatorState()
			translateSessionEvent(
				{
					type: "agent_event",
					payload: {
						sessionId: "s1",
						event: {
							type: "content_start",
							contentType: "tool",
							toolName: "run_commands",
							toolCallId: "c2",
							input: { commands: ["echo hello"] },
						} as AgentEvent,
					},
				},
				state,
			)

			const result = translateSessionEvent(
				{
					type: "agent_event",
					payload: {
						sessionId: "s1",
						event: {
							type: "content_end",
							contentType: "tool",
							toolName: "run_commands",
							toolCallId: "c2",
							output: "hello\n",
						} as AgentEvent,
					},
				},
				state,
			)

			const msg = result.messages[0]
			expect(msg.text).toContain("echo hello")
			expect(msg.text).toContain("Output:")
			expect(msg.text).toContain("hello")
		})

		it("formats error output", () => {
			const state = new MessageTranslatorState()
			translateSessionEvent(
				{
					type: "agent_event",
					payload: {
						sessionId: "s1",
						event: {
							type: "content_start",
							contentType: "tool",
							toolName: "run_commands",
							toolCallId: "c3",
							input: { commands: ["bad-cmd"] },
						} as AgentEvent,
					},
				},
				state,
			)

			const result = translateSessionEvent(
				{
					type: "agent_event",
					payload: {
						sessionId: "s1",
						event: {
							type: "content_end",
							contentType: "tool",
							toolName: "run_commands",
							toolCallId: "c3",
							error: "command not found",
						} as AgentEvent,
					},
				},
				state,
			)

			const msg = result.messages[0]
			expect(msg.text).toContain("Error: command not found")
		})
	})
})

// ---------------------------------------------------------------------------
// ENG-1867: run_commands with bare array input renders command text
// ---------------------------------------------------------------------------

describe("translateSessionEvent — run_commands bare array/string input (ENG-1867)", () => {
	it("content_start with bare array input shows command text", () => {
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "s1",
				event: {
					type: "content_start",
					contentType: "tool",
					toolName: "run_commands",
					toolCallId: "c1",
					input: ["biome check --write src/"],
				} as AgentEvent,
			},
		}
		const result = translateSessionEvent(event, state)
		expect(result.messages).toHaveLength(1)
		const msg = result.messages[0]
		expect(msg.say).toBe("command")
		// The running command row carries the "Output:" marker so ChatRow renders it as executing.
		expect(msg.text).toBe("biome check --write src/\nOutput:")
		expect(msg.partial).toBe(true)
	})

	it("content_start with multi-element bare array joins with &&", () => {
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "s1",
				event: {
					type: "content_start",
					contentType: "tool",
					toolName: "run_commands",
					toolCallId: "c1",
					input: ["npm install", "npm run build"],
				} as AgentEvent,
			},
		}
		const result = translateSessionEvent(event, state)
		// The running command row carries the "Output:" marker so ChatRow renders it as executing.
		expect(result.messages[0].text).toBe("npm install && npm run build\nOutput:")
	})

	it("content_start with bare string input shows command text", () => {
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "s1",
				event: {
					type: "content_start",
					contentType: "tool",
					toolName: "execute_command",
					toolCallId: "c1",
					input: "ls -la",
				} as AgentEvent,
			},
		}
		const result = translateSessionEvent(event, state)
		expect(result.messages[0].say).toBe("command")
		// The running command row carries the "Output:" marker so ChatRow renders it as executing.
		expect(result.messages[0].text).toBe("ls -la\nOutput:")
	})

	it("content_end preserves bare array input from content_start", () => {
		const state = new MessageTranslatorState()
		// content_start with bare array
		translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "s1",
					event: {
						type: "content_start",
						contentType: "tool",
						toolName: "run_commands",
						toolCallId: "c1",
						input: ["biome check --write src/"],
					} as AgentEvent,
				},
			},
			state,
		)
		// content_end
		const endResult = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "s1",
					event: {
						type: "content_end",
						contentType: "tool",
						toolName: "run_commands",
						toolCallId: "c1",
						output: "Checked 2 files in 108ms. No fixes applied.",
					} as AgentEvent,
				},
			},
			state,
		)
		expect(endResult.messages).toHaveLength(1)
		const msg = endResult.messages[0]
		expect(msg.say).toBe("command")
		expect(msg.text).toContain("biome check --write src/")
		expect(msg.text).toContain("Output:")
		expect(msg.text).toContain("Checked 2 files")
		expect(msg.partial).toBe(false)
	})

	it("content_end with bare string input from content_start preserves command", () => {
		const state = new MessageTranslatorState()
		translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "s1",
					event: {
						type: "content_start",
						contentType: "tool",
						toolName: "execute_command",
						toolCallId: "c1",
						input: "echo hello",
					} as AgentEvent,
				},
			},
			state,
		)
		const endResult = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "s1",
					event: {
						type: "content_end",
						contentType: "tool",
						toolName: "execute_command",
						toolCallId: "c1",
						output: "hello\n",
					} as AgentEvent,
				},
			},
			state,
		)
		const msg = endResult.messages[0]
		expect(msg.text).toContain("echo hello")
		expect(msg.text).toContain("hello")
	})

	it("wrapped object input { commands: [...] } still works (regression)", () => {
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "s1",
				event: {
					type: "content_start",
					contentType: "tool",
					toolName: "run_commands",
					toolCallId: "c1",
					input: { commands: ["npm test"] },
				} as AgentEvent,
			},
		}
		const result = translateSessionEvent(event, state)
		// The running command row carries the "Output:" marker so ChatRow renders it as executing.
		expect(result.messages[0].text).toBe("npm test\nOutput:")
	})

	it("structured command array input renders command and args, not [object Object]", () => {
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "s1",
				event: {
					type: "content_start",
					contentType: "tool",
					toolName: "run_commands",
					toolCallId: "c1",
					input: { commands: [{ command: "ls", args: ["-la", "/tmp"] }] },
				} as AgentEvent,
			},
		}
		const result = translateSessionEvent(event, state)
		expect(result.messages[0].text).toBe("ls -la /tmp\nOutput:")
		expect(result.messages[0].text).not.toContain("[object Object]")
	})

	it("direct structured command input renders command and args, not [object Object]", () => {
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "s1",
				event: {
					type: "content_start",
					contentType: "tool",
					toolName: "run_commands",
					toolCallId: "c1",
					input: { command: "ls", args: ["-la", "/tmp"] },
				} as AgentEvent,
			},
		}
		const result = translateSessionEvent(event, state)
		expect(result.messages[0].text).toBe("ls -la /tmp\nOutput:")
		expect(result.messages[0].text).not.toContain("[object Object]")
	})
})

// ---------------------------------------------------------------------------
// S6-39: fetch_web_content renders URL (SDK input: { requests: [{ url, prompt }] })
// S6-40: skills tool renders skill name (SDK input: { skill: "name" })
// ---------------------------------------------------------------------------

describe("sdkToolToClineSayTool — fetch_web_content and skills (S6-39, S6-40)", () => {
	it("S6-39: fetch_web_content extracts URL from SDK requests array", () => {
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "s1",
				event: {
					type: "content_start",
					contentType: "tool",
					toolName: "fetch_web_content",
					toolCallId: "c1",
					input: {
						requests: [{ url: "https://example.com/docs", prompt: "Summarize" }],
					},
				} as AgentEvent,
			},
		}
		const result = translateSessionEvent(event, state)
		const tool = JSON.parse(result.messages[0].text!)
		expect(tool.tool).toBe("webFetch")
		expect(tool.path).toBe("https://example.com/docs")
	})

	it("S6-39: content_end preserves URL from content_start", () => {
		const state = new MessageTranslatorState()
		translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "s1",
					event: {
						type: "content_start",
						contentType: "tool",
						toolName: "fetch_web_content",
						toolCallId: "c1",
						input: {
							requests: [{ url: "https://example.com", prompt: "Read" }],
						},
					} as AgentEvent,
				},
			},
			state,
		)
		const endResult = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "s1",
					event: {
						type: "content_end",
						contentType: "tool",
						toolName: "fetch_web_content",
						toolCallId: "c1",
					} as AgentEvent,
				},
			},
			state,
		)
		const endTool = JSON.parse(endResult.messages[0].text!)
		expect(endTool.tool).toBe("webFetch")
		expect(endTool.path).toBe("https://example.com")
	})

	it("S6-39: classic web_fetch with flat url field still works", () => {
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "s1",
				event: {
					type: "content_start",
					contentType: "tool",
					toolName: "web_fetch",
					toolCallId: "c1",
					input: { url: "https://classic.com", prompt: "Read" },
				} as AgentEvent,
			},
		}
		const tool = JSON.parse(translateSessionEvent(event, state).messages[0].text!)
		expect(tool.tool).toBe("webFetch")
		expect(tool.path).toBe("https://classic.com")
	})

	it("S6-39: multiple requests extracts first URL", () => {
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "s1",
				event: {
					type: "content_start",
					contentType: "tool",
					toolName: "fetch_web_content",
					toolCallId: "c1",
					input: {
						requests: [
							{ url: "https://first.com", prompt: "p1" },
							{ url: "https://second.com", prompt: "p2" },
						],
					},
				} as AgentEvent,
			},
		}
		const tool = JSON.parse(translateSessionEvent(event, state).messages[0].text!)
		expect(tool.path).toBe("https://first.com")
	})

	it("S6-40: skills tool extracts name from SDK 'skill' field", () => {
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "s1",
				event: {
					type: "content_start",
					contentType: "tool",
					toolName: "skills",
					toolCallId: "c1",
					input: { skill: "commit", args: null },
				} as AgentEvent,
			},
		}
		const result = translateSessionEvent(event, state)
		const tool = JSON.parse(result.messages[0].text!)
		expect(tool.tool).toBe("useSkill")
		expect(tool.path).toBe("commit")
	})

	it("S6-40: skills content_end preserves skill name from content_start", () => {
		const state = new MessageTranslatorState()
		translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "s1",
					event: {
						type: "content_start",
						contentType: "tool",
						toolName: "skills",
						toolCallId: "c1",
						input: { skill: "review-pr", args: "123" },
					} as AgentEvent,
				},
			},
			state,
		)
		const endResult = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "s1",
					event: {
						type: "content_end",
						contentType: "tool",
						toolName: "skills",
						toolCallId: "c1",
					} as AgentEvent,
				},
			},
			state,
		)
		const endTool = JSON.parse(endResult.messages[0].text!)
		expect(endTool.tool).toBe("useSkill")
		expect(endTool.path).toBe("review-pr")
	})

	it("S6-40: classic use_skill with skill_name field still works", () => {
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "s1",
				event: {
					type: "content_start",
					contentType: "tool",
					toolName: "use_skill",
					toolCallId: "c1",
					input: { skill_name: "kanban" },
				} as AgentEvent,
			},
		}
		const tool = JSON.parse(translateSessionEvent(event, state).messages[0].text!)
		expect(tool.tool).toBe("useSkill")
		expect(tool.path).toBe("kanban")
	})
})

// ---------------------------------------------------------------------------
// S6-47: search_codebase renders query and path correctly
// ---------------------------------------------------------------------------

describe("sdkToolToClineSayTool — search_codebase (S6-47)", () => {
	it("S6-47: search_codebase with { queries: ['TODO', 'FIXME'] } extracts regex", () => {
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "s1",
				event: {
					type: "content_start",
					contentType: "tool",
					toolName: "search_codebase",
					toolCallId: "c1",
					input: { queries: ["TODO", "FIXME"] },
				} as AgentEvent,
			},
		}
		const result = translateSessionEvent(event, state)
		const tool = JSON.parse(result.messages[0].text!)
		expect(tool.tool).toBe("searchFiles")
		expect(tool.regex).toBe("TODO, FIXME")
	})

	it("S6-47: search_codebase with stringified JSON input extracts regex", () => {
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "s1",
				event: {
					type: "content_start",
					contentType: "tool",
					toolName: "search_codebase",
					toolCallId: "c1",
					input: JSON.stringify({ queries: ["TODO"] }),
				} as AgentEvent,
			},
		}
		const result = translateSessionEvent(event, state)
		const tool = JSON.parse(result.messages[0].text!)
		expect(tool.tool).toBe("searchFiles")
		expect(tool.regex).toBe("TODO")
	})

	it("S6-47: search_codebase with bare array input extracts regex", () => {
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "s1",
				event: {
					type: "content_start",
					contentType: "tool",
					toolName: "search_codebase",
					toolCallId: "c1",
					input: ["TODO", "FIXME"],
				} as AgentEvent,
			},
		}
		const result = translateSessionEvent(event, state)
		const tool = JSON.parse(result.messages[0].text!)
		expect(tool.tool).toBe("searchFiles")
		expect(tool.regex).toBe("TODO, FIXME")
	})

	it("S6-47: search_codebase with bare string input extracts regex", () => {
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "s1",
				event: {
					type: "content_start",
					contentType: "tool",
					toolName: "search_codebase",
					toolCallId: "c1",
					input: "TODO",
				} as AgentEvent,
			},
		}
		const result = translateSessionEvent(event, state)
		const tool = JSON.parse(result.messages[0].text!)
		expect(tool.tool).toBe("searchFiles")
		expect(tool.regex).toBe("TODO")
	})

	it("S6-47: search_codebase with { queries: 'single' } (string, not array) extracts regex", () => {
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "s1",
				event: {
					type: "content_start",
					contentType: "tool",
					toolName: "search_codebase",
					toolCallId: "c1",
					input: { queries: "TODO" },
				} as AgentEvent,
			},
		}
		const result = translateSessionEvent(event, state)
		const tool = JSON.parse(result.messages[0].text!)
		expect(tool.tool).toBe("searchFiles")
		expect(tool.regex).toBe("TODO")
	})

	it("S6-47: content_end preserves search queries from content_start", () => {
		const state = new MessageTranslatorState()
		// content_start
		translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "s1",
					event: {
						type: "content_start",
						contentType: "tool",
						toolName: "search_codebase",
						toolCallId: "c1",
						input: { queries: ["TODO", "FIXME"] },
					} as AgentEvent,
				},
			},
			state,
		)
		// content_end (no input — S6-24 pattern)
		const endResult = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "s1",
					event: {
						type: "content_end",
						contentType: "tool",
						toolName: "search_codebase",
						toolCallId: "c1",
					} as AgentEvent,
				},
			},
			state,
		)
		const endTool = JSON.parse(endResult.messages[0].text!)
		expect(endTool.tool).toBe("searchFiles")
		expect(endTool.regex).toBe("TODO, FIXME")
	})

	it("S6-47: content_end preserves bare array input from content_start", () => {
		const state = new MessageTranslatorState()
		translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "s1",
					event: {
						type: "content_start",
						contentType: "tool",
						toolName: "search_codebase",
						toolCallId: "c1",
						input: ["searchPattern"],
					} as AgentEvent,
				},
			},
			state,
		)
		const endResult = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "s1",
					event: {
						type: "content_end",
						contentType: "tool",
						toolName: "search_codebase",
						toolCallId: "c1",
					} as AgentEvent,
				},
			},
			state,
		)
		const endTool = JSON.parse(endResult.messages[0].text!)
		expect(endTool.tool).toBe("searchFiles")
		expect(endTool.regex).toBe("searchPattern")
	})

	it("S6-47: search_codebase path is undefined when SDK has no path param", () => {
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "s1",
				event: {
					type: "content_start",
					contentType: "tool",
					toolName: "search_codebase",
					toolCallId: "c1",
					input: { queries: ["TODO"] },
				} as AgentEvent,
			},
		}
		const result = translateSessionEvent(event, state)
		const tool = JSON.parse(result.messages[0].text!)
		expect(tool.tool).toBe("searchFiles")
		// Path should be undefined since SDK search_codebase has no path parameter
		expect(tool.path).toBeUndefined()
	})
})

// ---------------------------------------------------------------------------
// S6-48: Editor diff rendering — search/replace format for old_text+new_text
// ---------------------------------------------------------------------------

describe("sdkToolToClineSayTool — editor diff rendering (S6-48)", () => {
	it("S6-48: editor with old_text and new_text builds search/replace diff in content", () => {
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "session-1",
				event: {
					type: "content_start",
					contentType: "tool",
					toolName: "editor",
					toolCallId: "call-1",
					input: {
						path: "/src/app.ts",
						old_text: "console.log('world')",
						new_text: "console.log('hello')",
					},
				} as AgentEvent,
			},
		}
		const result = translateSessionEvent(event, state)
		const tool = JSON.parse(result.messages[0].text!)
		expect(tool.tool).toBe("editedExistingFile")
		expect(tool.path).toBe("/src/app.ts")
		expect(tool.content).toBe("------- SEARCH\nconsole.log('world')\n=======\nconsole.log('hello')\n+++++++ REPLACE")
	})

	it("labels a line-range replace as an edit, not a new file", () => {
		// You cannot replace line 92 of a file that does not exist. The predicate
		// knew about old_text and insert_line but not start_line, so a session
		// that leaned on line-range edits showed "Cerebriline wants to create a new
		// file" on nearly every card.
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "session-1",
				event: {
					type: "content_start",
					contentType: "tool",
					toolName: "editor",
					toolCallId: "call-1",
					input: {
						path: "/src/app.ts",
						start_line: 92,
						end_line: 92,
						new_text: "const x = 1",
					},
				} as AgentEvent,
			},
		}
		const result = translateSessionEvent(event, state)
		const tool = JSON.parse(result.messages[0].text!)
		expect(tool.tool).toBe("editedExistingFile")
		expect(tool.path).toBe("/src/app.ts")
	})

	/**
	 * pandorum 2026-10-18, session 1792300402681_dvrls: `editor` with
	 * `start_line: 90, start_column: 382, end_column: 382, new_text: ""` drew
	 * "wants to edit this file (LINE 90):" over an empty card -- a deletion
	 * inside a line sends no text, and the card had only `new_text` to show.
	 */
	describe("a line-range edit shows the line it changes", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "range-edit-"))
		const file = path.join(dir, "game.js")
		fs.writeFileSync(file, "line one\nif(a){b();}}\nline three\n")

		it("draws the approval card from the file, before the edit runs", () => {
			const ask = buildToolApprovalAskMessage(
				"editor",
				{ path: "game.js", start_line: 2, start_column: 12, end_column: 12, new_text: "" },
				1,
				dir,
			)
			const tool = JSON.parse(ask.text!) as ClineSayTool
			expect(tool.tool).toBe("editedExistingFile")
			expect(tool.editMode).toBe("LINE 2, COLUMN 12")
			expect(tool.content).toBe("------- SEARCH\nif(a){b();}}\n=======\nif(a){b();}\n+++++++ REPLACE")
			expect(tool.startLineNumbers).toEqual([2])
		})

		// pandorum 2026-10-18, session 1792344361668_0oqxv: the same deletion
		// with `old_text: "}"` alongside the columns matched neither the range
		// form nor the search form, and three cards drew nothing.
		it("draws a column range that also carries old_text", () => {
			const ask = buildToolApprovalAskMessage(
				"editor",
				{ path: "game.js", start_line: 2, start_column: 12, end_column: 12, old_text: "}", new_text: "" },
				1,
				dir,
			)
			const tool = JSON.parse(ask.text!) as ClineSayTool
			expect(tool.editMode).toBe("LINE 2, COLUMN 12")
			expect(tool.content).toBe("------- SEARCH\nif(a){b();}}\n=======\nif(a){b();}\n+++++++ REPLACE")
		})

		it("draws a text deletion as the text it deletes", () => {
			const ask = buildToolApprovalAskMessage("editor", { path: "game.js", old_text: "b();", new_text: "" }, 1, dir)
			const tool = JSON.parse(ask.text!) as ClineSayTool
			expect(tool.editMode).toBe("SEARCH/REPLACE")
			expect(tool.content).toBe("------- SEARCH\nb();\n=======\n+++++++ REPLACE")
		})

		it("draws an insert at a column as the line before and after", () => {
			const ask = buildToolApprovalAskMessage(
				"editor",
				{ path: "game.js", insert_line: 2, insert_column: 6, new_text: "X" },
				1,
				dir,
			)
			const tool = JSON.parse(ask.text!) as ClineSayTool
			expect(tool.editMode).toBe("INSERT at 2, COLUMN 6")
			expect(tool.content).toBe("------- SEARCH\nif(a){b();}}\n=======\nif(a)X{b();}}\n+++++++ REPLACE")
			expect(tool.startLineNumbers).toEqual([2])
		})

		it("replaces whole lines when no column is given", () => {
			const ask = buildToolApprovalAskMessage(
				"editor",
				{ path: "game.js", start_line: 1, end_line: 2, new_text: "one" },
				1,
				dir,
			)
			const tool = JSON.parse(ask.text!) as ClineSayTool
			expect(tool.editMode).toBe("LINES 1-2")
			expect(tool.content).toBe("------- SEARCH\nline one\nif(a){b();}}\n=======\none\n+++++++ REPLACE")
		})

		it("draws the finished card from the editor's diff, not the edited file", () => {
			const state = new MessageTranslatorState()
			const input = { path: file, start_line: 97, start_column: 1, end_column: 1, new_text: "" }
			translateSessionEvent(
				{
					type: "agent_event",
					payload: {
						sessionId: "s",
						event: {
							type: "content_start",
							contentType: "tool",
							toolName: "editor",
							toolCallId: "c",
							input,
						} as AgentEvent,
					},
				},
				state,
			)
			const end = translateSessionEvent(
				{
					type: "agent_event",
					payload: {
						sessionId: "s",
						event: {
							type: "content_end",
							contentType: "tool",
							toolName: "editor",
							toolCallId: "c",
							output: {
								query: "edit:game.js",
								success: true,
								result: "Replaced line 97, columns 1-1 in game.js\n```diff\n-97: }\n+97: \n```\n",
							},
						} as AgentEvent,
					},
				},
				state,
			)
			const tool = JSON.parse(end.messages[0].text!) as ClineSayTool
			expect(tool.content).toBe("------- SEARCH\n}\n=======\n\n+++++++ REPLACE")
			expect(tool.startLineNumbers).toEqual([97])
		})

		// The editor leaves out the lines between two changed runs; one block
		// would draw lines 4 and 7 as if they were next to each other.
		it("draws one block per changed run of the editor's diff", () => {
			const state = new MessageTranslatorState()
			const input = { path: file, start_line: 2, end_line: 9, new_text: "x" }
			const event = (type: "content_start" | "content_end", extra: object) =>
				translateSessionEvent(
					{
						type: "agent_event",
						payload: {
							sessionId: "s",
							event: {
								type,
								contentType: "tool",
								toolName: "editor",
								toolCallId: "c",
								input,
								...extra,
							} as AgentEvent,
						},
					},
					state,
				)
			event("content_start", {})
			const end = event("content_end", {
				output: {
					query: "edit:game.js",
					success: true,
					result: "Replaced lines 2-9 in game.js\n```diff\n-4: \n  ... 2 unchanged lines ...\n-7: it})};\n+7: it});\n```\n",
				},
			})
			const tool = JSON.parse(end.messages[0].text!) as ClineSayTool
			expect(tool.content).toBe(
				"------- SEARCH\n\n=======\n+++++++ REPLACE\n------- SEARCH\nit})};\n=======\nit});\n+++++++ REPLACE",
			)
			expect(tool.startLineNumbers).toEqual([4, 7])
		})

		it("keeps new_text alone when neither the file nor a result can say more", () => {
			const ask = buildToolApprovalAskMessage("editor", { path: "missing.js", start_line: 3, new_text: "x" }, 1, dir)
			const tool = JSON.parse(ask.text!) as ClineSayTool
			expect(tool.content).toBe("x")
		})
	})

	it("S6-48: editor with only new_text keeps raw new_text in content", () => {
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "session-1",
				event: {
					type: "content_start",
					contentType: "tool",
					toolName: "editor",
					toolCallId: "call-2",
					input: { path: "/src/new-file.ts", new_text: "export const x = 1" },
				} as AgentEvent,
			},
		}
		const result = translateSessionEvent(event, state)
		const tool = JSON.parse(result.messages[0].text!)
		expect(tool.tool).toBe("newFileCreated")
		expect(tool.content).toBe("export const x = 1")
	})

	// Reported: "every time v9-agentic is using 'Cerebriline wants to create a
	// new file:', something goes wrong and the thinking or output of the model
	// ends up in the tool output and the tool fails." It never chose to create a
	// file. Both create cards across two pandorum sessions were `editor` calls
	// whose `path` had been swallowed by a mis-parse, and the card rendered
	// 21,769 and 84,739 characters of `new_text` as the file being created.
	// A call that names no file creates none.
	it("does not call a pathless editor call a new-file creation", () => {
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "session-1",
				event: {
					type: "content_start",
					contentType: "tool",
					toolName: "editor",
					toolCallId: "call-pathless",
					input: { end_line: 133, new_text: "<script>…</script>" },
				} as AgentEvent,
			},
		}

		const result = translateSessionEvent(event, state)

		expect(JSON.parse(result.messages[0].text!).tool).not.toBe("newFileCreated")
	})

	// `start_line` was already understood to mean an edit; `end_line` says the
	// same thing and was simply missed. You cannot end-line a file that does not
	// exist yet.
	it("treats an end_line range as an edit", () => {
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "session-1",
				event: {
					type: "content_start",
					contentType: "tool",
					toolName: "editor",
					toolCallId: "call-endline",
					input: { path: "/src/existing.ts", end_line: 133, new_text: "// replaced" },
				} as AgentEvent,
			},
		}

		const result = translateSessionEvent(event, state)

		expect(JSON.parse(result.messages[0].text!).tool).toBe("editedExistingFile")
	})

	it("editor with insert_line is an edit of an existing file, not a new-file creation", () => {
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "session-1",
				event: {
					type: "content_start",
					contentType: "tool",
					toolName: "editor",
					toolCallId: "call-insert",
					// A prepend/insert: new_text present, no old_text, but insert_line set.
					// The SDK editor executor requires the file to already exist for insert,
					// so this must map to editedExistingFile (not newFileCreated).
					input: { path: "/src/existing.ts", new_text: "// prepended", insert_line: 1 },
				} as AgentEvent,
			},
		}
		const result = translateSessionEvent(event, state)
		const tool = JSON.parse(result.messages[0].text!)
		expect(tool.tool).toBe("editedExistingFile")
		expect(tool.path).toBe("/src/existing.ts")
	})

	it("S6-48: editor with old_str/new_str also builds search/replace diff", () => {
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "session-1",
				event: {
					type: "content_start",
					contentType: "tool",
					toolName: "editor",
					toolCallId: "call-3",
					input: {
						path: "/src/file.ts",
						old_str: "return false",
						new_str: "return true",
					},
				} as AgentEvent,
			},
		}
		const result = translateSessionEvent(event, state)
		const tool = JSON.parse(result.messages[0].text!)
		expect(tool.tool).toBe("editedExistingFile")
		expect(tool.content).toBe("------- SEARCH\nreturn false\n=======\nreturn true\n+++++++ REPLACE")
	})

	it("S6-48: multiline old_text/new_text preserved in search/replace diff", () => {
		const state = new MessageTranslatorState()
		const oldText = "function foo() {\n\treturn 1\n}"
		const newText = "function foo() {\n\treturn 2\n}"
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "session-1",
				event: {
					type: "content_start",
					contentType: "tool",
					toolName: "editor",
					toolCallId: "call-4",
					input: { path: "/src/file.ts", old_text: oldText, new_text: newText },
				} as AgentEvent,
			},
		}
		const result = translateSessionEvent(event, state)
		const tool = JSON.parse(result.messages[0].text!)
		expect(tool.content).toBe(`------- SEARCH\n${oldText}\n=======\n${newText}\n+++++++ REPLACE`)
		expect(tool.content).toContain("------- SEARCH")
		expect(tool.content).toContain("+++++++ REPLACE")
	})

	// ---------------------------------------------------------------------------
	// S6-48: apply_patch tool — content populated from SDK input field
	// ---------------------------------------------------------------------------

	describe("sdkToolToClineSayTool — apply_patch content (S6-48)", () => {
		it("S6-48: apply_patch with SDK { input: '...' } populates both content and diff", () => {
			const state = new MessageTranslatorState()
			const patchContent = "*** Begin Patch\n*** Update File: src/file.ts\n@@\n-old\n+new\n*** End Patch"
			const event: CoreSessionEvent = {
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "content_start",
						contentType: "tool",
						toolName: "apply_patch",
						toolCallId: "call-1",
						input: { input: patchContent },
					} as AgentEvent,
				},
			}
			const result = translateSessionEvent(event, state)
			const tool = JSON.parse(result.messages[0].text!)
			expect(tool.tool).toBe("editedExistingFile")
			expect(tool.content).toBe(patchContent)
			expect(tool.diff).toBe(patchContent)
		})

		it("S6-48: apply_patch with classic { patch: '...' } populates both content and diff", () => {
			const state = new MessageTranslatorState()
			const patchContent = "*** Begin Patch\n*** Update File: src/file.ts\n@@\n-old\n+new\n*** End Patch"
			const event: CoreSessionEvent = {
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "content_start",
						contentType: "tool",
						toolName: "apply_patch",
						toolCallId: "call-2",
						input: { patch: patchContent },
					} as AgentEvent,
				},
			}
			const result = translateSessionEvent(event, state)
			const tool = JSON.parse(result.messages[0].text!)
			expect(tool.tool).toBe("editedExistingFile")
			expect(tool.content).toBe(patchContent)
			expect(tool.diff).toBe(patchContent)
		})

		it("S6-48: apply_patch prefers 'patch' field over 'input' field", () => {
			const state = new MessageTranslatorState()
			const event: CoreSessionEvent = {
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "content_start",
						contentType: "tool",
						toolName: "apply_patch",
						toolCallId: "call-3",
						input: { patch: "the-patch-content", input: "the-input-content" },
					} as AgentEvent,
				},
			}
			const result = translateSessionEvent(event, state)
			const tool = JSON.parse(result.messages[0].text!)
			expect(tool.content).toBe("the-patch-content")
			expect(tool.diff).toBe("the-patch-content")
		})
	})
})

describe("apply_patch multi-file split (cline#9904)", () => {
	const startEvent = (patch: string, callId: string): CoreSessionEvent => ({
		type: "agent_event",
		payload: {
			sessionId: "session-1",
			event: {
				type: "content_start",
				contentType: "tool",
				toolName: "apply_patch",
				toolCallId: callId,
				input: { input: patch },
			} as AgentEvent,
		},
	})

	const endEvent = (callId: string): CoreSessionEvent => ({
		type: "agent_event",
		payload: {
			sessionId: "session-1",
			event: {
				type: "content_end",
				contentType: "tool",
				toolName: "apply_patch",
				toolCallId: callId,
			} as AgentEvent,
		},
	})

	const TWO_FILE = [
		"*** Begin Patch",
		"*** Update File: src/a.ts",
		"@@",
		"-const a = 1",
		"+const a = 2",
		"*** Add File: src/b.ts",
		"+export const b = 3",
		"*** End Patch",
	].join("\n")

	const DELETE_UPDATE = [
		"*** Begin Patch",
		"*** Delete File: src/gone.ts",
		"*** Update File: src/keep.ts",
		"@@",
		"-old",
		"+new",
		"*** End Patch",
	].join("\n")

	const SINGLE_FILE = ["*** Begin Patch", "*** Update File: src/file.ts", "@@", "-old", "+new", "*** End Patch"].join("\n")

	it("content_start streams a single whole-patch preview row for a multi-file patch", () => {
		const state = new MessageTranslatorState()
		const result = translateSessionEvent(startEvent(TWO_FILE, "call-1"), state)

		// Streaming preview is intentionally one row (the whole patch); the per-file
		// split happens only at content_end so the finalized ids match (cline#9904).
		expect(result.messages).toHaveLength(1)
		expect(result.messages[0].partial).toBe(true)
		const tool = JSON.parse(result.messages[0].text!)
		expect(tool.tool).toBe("editedExistingFile")
		expect(tool.content).toBe(TWO_FILE)
	})

	it("content_end finalizes one per-file message for a multi-file patch", () => {
		const state = new MessageTranslatorState()
		translateSessionEvent(startEvent(TWO_FILE, "call-1"), state)
		const result = translateSessionEvent(endEvent("call-1"), state)

		expect(result.messages).toHaveLength(2)
		expect(result.messages[0].partial).toBe(false)
		expect(result.messages[1].partial).toBe(false)
		const a = JSON.parse(result.messages[0].text!)
		const b = JSON.parse(result.messages[1].text!)
		expect(a.tool).toBe("editedExistingFile")
		expect(a.path).toBe("src/a.ts")
		expect(b.tool).toBe("newFileCreated")
		expect(b.path).toBe("src/b.ts")
		expect(a.content).not.toContain("src/b.ts")
		expect(b.content).not.toContain("src/a.ts")
	})

	it("reconciles start→end by ts: N rows, none left partial (cline#9904 orphan guard)", () => {
		const state = new MessageTranslatorState()
		const startResult = translateSessionEvent(startEvent(TWO_FILE, "call-1"), state)
		const endResult = translateSessionEvent(endEvent("call-1"), state)

		// Merge both batches by ts the way MessageStateHandler.addMessages does:
		// a later message with an existing ts replaces the earlier one.
		const byTs = new Map<number, (typeof startResult.messages)[number]>()
		for (const message of [...startResult.messages, ...endResult.messages]) {
			byTs.set(message.ts, message)
		}
		const survivors = [...byTs.values()]

		// Exactly one row per file, and no orphaned streaming (partial) row survives.
		expect(survivors).toHaveLength(2)
		expect(survivors.every((m) => m.partial === false)).toBe(true)
		const paths = survivors.map((m) => JSON.parse(m.text!).path).sort()
		expect(paths).toEqual(["src/a.ts", "src/b.ts"])
	})

	const bareStartEvent = (patch: string, callId: string): CoreSessionEvent => ({
		type: "agent_event",
		payload: {
			sessionId: "session-1",
			event: {
				type: "content_start",
				contentType: "tool",
				toolName: "apply_patch",
				toolCallId: callId,
				input: patch,
			} as AgentEvent,
		},
	})

	it("reconciles start→end by ts for a bare-string multi-file patch (no { input } wrapper)", () => {
		const state = new MessageTranslatorState()
		const startResult = translateSessionEvent(bareStartEvent(TWO_FILE, "call-1"), state)

		expect(startResult.messages).toHaveLength(1)
		expect(startResult.messages[0].partial).toBe(true)
		expect(JSON.parse(startResult.messages[0].text!).content).toBe(TWO_FILE)

		const endResult = translateSessionEvent(endEvent("call-1"), state)

		const byTs = new Map<number, (typeof startResult.messages)[number]>()
		for (const message of [...startResult.messages, ...endResult.messages]) {
			byTs.set(message.ts, message)
		}
		const survivors = [...byTs.values()]

		expect(survivors).toHaveLength(2)
		expect(survivors.every((m) => m.partial === false)).toBe(true)
		const paths = survivors.map((m) => JSON.parse(m.text!).path).sort()
		expect(paths).toEqual(["src/a.ts", "src/b.ts"])
	})

	it("each per-file sub-patch keeps the Begin/End Patch wrapper", () => {
		const state = new MessageTranslatorState()
		translateSessionEvent(startEvent(TWO_FILE, "call-1"), state)
		const result = translateSessionEvent(endEvent("call-1"), state)
		for (const message of result.messages) {
			const tool = JSON.parse(message.text!)
			expect(tool.content.startsWith("*** Begin Patch")).toBe(true)
			expect(tool.content.trimEnd().endsWith("*** End Patch")).toBe(true)
		}
	})

	it("maps delete and update actions to fileDeleted and editedExistingFile", () => {
		const state = new MessageTranslatorState()
		translateSessionEvent(startEvent(DELETE_UPDATE, "call-1"), state)
		const result = translateSessionEvent(endEvent("call-1"), state)

		expect(result.messages).toHaveLength(2)
		const del = JSON.parse(result.messages[0].text!)
		const upd = JSON.parse(result.messages[1].text!)
		expect(del.tool).toBe("fileDeleted")
		expect(del.path).toBe("src/gone.ts")
		expect(upd.tool).toBe("editedExistingFile")
		expect(upd.path).toBe("src/keep.ts")
		expect(upd.content).not.toContain("src/gone.ts")
	})

	it("leaves a single-file patch as one message at content_end (S6-48 unchanged)", () => {
		const state = new MessageTranslatorState()
		translateSessionEvent(startEvent(SINGLE_FILE, "call-1"), state)
		const result = translateSessionEvent(endEvent("call-1"), state)

		expect(result.messages).toHaveLength(1)
		const tool = JSON.parse(result.messages[0].text!)
		expect(tool.tool).toBe("editedExistingFile")
		expect(tool.content).toBe(SINGLE_FILE)
		expect(tool.diff).toBe(SINGLE_FILE)
	})
})

// ---------------------------------------------------------------------------
// MCP tool handling — say="use_mcp_server" + say="mcp_server_response"
// ---------------------------------------------------------------------------

describe("MCP tool rendering (serverName__toolName convention)", () => {
	it("content_start for MCP tool emits say='use_mcp_server' with ClineAskUseMcpServer payload", () => {
		const state = new MessageTranslatorState()
		const event: CoreSessionEvent = {
			type: "agent_event",
			payload: {
				sessionId: "s1",
				event: {
					type: "content_start",
					contentType: "tool",
					toolName: "notion__notion-get-users",
					toolCallId: "c1",
					input: { user_id: "self" },
				} as AgentEvent,
			},
		}
		const result = translateSessionEvent(event, state)
		expect(result.messages).toHaveLength(1)
		const msg = result.messages[0]
		expect(msg.type).toBe("say")
		expect(msg.say).toBe("use_mcp_server")
		expect(msg.partial).toBe(true)
		const payload = JSON.parse(msg.text!) as ClineAskUseMcpServer
		expect(payload.type).toBe("use_mcp_tool")
		expect(payload.serverName).toBe("notion")
		expect(payload.toolName).toBe("notion-get-users")
		expect(payload.arguments).toContain('"user_id"')
	})

	it("content_end for MCP tool emits finalized use_mcp_server + mcp_server_response", () => {
		const state = new MessageTranslatorState()
		// content_start to set up state
		translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "s1",
					event: {
						type: "content_start",
						contentType: "tool",
						toolName: "notion__notion-get-users",
						toolCallId: "c1",
						input: { user_id: "self" },
					} as AgentEvent,
				},
			},
			state,
		)
		// content_end with output
		const result = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "s1",
					event: {
						type: "content_end",
						contentType: "tool",
						toolName: "notion__notion-get-users",
						toolCallId: "c1",
						output: "User: Max (self)",
					} as AgentEvent,
				},
			},
			state,
		)
		expect(result.messages).toHaveLength(2)
		expect(result.messages[0].say).toBe("use_mcp_server")
		expect(result.messages[0].partial).toBe(false)
		expect(result.messages[1].say).toBe("mcp_server_response")
		expect(result.messages[1].text).toBe("User: Max (self)")
	})

	it("content_end for MCP tool preserves an untyped object with an empty result", () => {
		const state = new MessageTranslatorState()
		translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "s1",
					event: {
						type: "content_start",
						contentType: "tool",
						toolName: "example__status",
						toolCallId: "c-empty-result",
						input: {},
					} as AgentEvent,
				},
			},
			state,
		)

		const result = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "s1",
					event: {
						type: "content_end",
						contentType: "tool",
						toolName: "example__status",
						toolCallId: "c-empty-result",
						output: [{ result: "", details: "done" }],
					} as AgentEvent,
				},
			},
			state,
		)

		expect(result.messages).toHaveLength(2)
		expect(result.messages[1].say).toBe("mcp_server_response")
		expect(result.messages[1].text).toBe('[{"result":"","details":"done"}]')
	})

	it("content_end for MCP tool with error shows error in response", () => {
		const state = new MessageTranslatorState()
		translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "s1",
					event: {
						type: "content_start",
						contentType: "tool",
						toolName: "github__search-repos",
						toolCallId: "c2",
						input: { query: "cline" },
					} as AgentEvent,
				},
			},
			state,
		)
		const result = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "s1",
					event: {
						type: "content_end",
						contentType: "tool",
						toolName: "github__search-repos",
						toolCallId: "c2",
						error: "Auth failed",
					} as AgentEvent,
				},
			},
			state,
		)
		expect(result.messages).toHaveLength(2)
		expect(result.messages[1].say).toBe("mcp_server_response")
		expect(result.messages[1].text).toBe("Error: Auth failed")
	})

	it("MCP tool with empty input omits arguments", () => {
		const state = new MessageTranslatorState()
		const result = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "s1",
					event: {
						type: "content_start",
						contentType: "tool",
						toolName: "notion__list-databases",
						toolCallId: "c3",
						input: {},
					} as AgentEvent,
				},
			},
			state,
		)
		const payload = JSON.parse(result.messages[0].text!) as ClineAskUseMcpServer
		expect(payload.serverName).toBe("notion")
		expect(payload.toolName).toBe("list-databases")
		expect(payload.arguments).toBeUndefined()
	})

	it("non-MCP tool (no __ separator) still emits say='tool'", () => {
		const state = new MessageTranslatorState()
		const result = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "s1",
					event: {
						type: "content_start",
						contentType: "tool",
						toolName: "read_files",
						toolCallId: "c4",
						input: { files: [{ path: "/tmp/test.ts" }] },
					} as AgentEvent,
				},
			},
			state,
		)
		expect(result.messages[0].say).toBe("tool")
	})

	it("tool starting with __ (empty server) is not MCP", () => {
		const state = new MessageTranslatorState()
		const result = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "s1",
					event: {
						type: "content_start",
						contentType: "tool",
						toolName: "__orphan",
						toolCallId: "c5",
						input: {},
					} as AgentEvent,
				},
			},
			state,
		)
		expect(result.messages[0].say).toBe("tool")
	})

	it("content_end with no output omits mcp_server_response", () => {
		const state = new MessageTranslatorState()
		translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "s1",
					event: {
						type: "content_start",
						contentType: "tool",
						toolName: "notion__update-page",
						toolCallId: "c6",
						input: { page_id: "123" },
					} as AgentEvent,
				},
			},
			state,
		)
		const result = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "s1",
					event: {
						type: "content_end",
						contentType: "tool",
						toolName: "notion__update-page",
						toolCallId: "c6",
					} as AgentEvent,
				},
			},
			state,
		)
		expect(result.messages).toHaveLength(1)
		expect(result.messages[0].say).toBe("use_mcp_server")
		expect(result.messages[0].partial).toBe(false)
	})
})

// ---------------------------------------------------------------------------
// browser screenshots
// ---------------------------------------------------------------------------

/**
 * #53: a generated image, for a model that reads no images. The model is sent
 * text alone, so the image is not in the tool's output -- the tool shows it
 * on its row through an update instead, and the row must carry it.
 */
describe("a generated image the model could not be sent", () => {
	const PNG = "iVBORw0KGgoAAAANSUhEUg"
	const send = (state: MessageTranslatorState, event: Record<string, unknown>) =>
		translateSessionEvent(
			{ type: "agent_event", payload: { sessionId: "session-1", event: event as unknown as AgentEvent } },
			state,
		).messages

	it("is shown under the tool's row even though the output is text only", () => {
		const state = new MessageTranslatorState()
		send(state, {
			type: "content_start",
			contentType: "tool",
			toolName: "generate_image",
			toolCallId: "img-1",
			input: { prompt: "a rocket icon" },
		})
		send(state, {
			type: "content_update",
			contentType: "tool",
			toolName: "generate_image",
			toolCallId: "img-1",
			update: { displayImages: [{ type: "image", data: PNG, mediaType: "image/png" }] },
		})
		const messages = send(state, {
			type: "content_end",
			contentType: "tool",
			toolName: "generate_image",
			toolCallId: "img-1",
			output: "Generated and saved to `.cline/generated-images/a-rocket-icon.png`.\n\nYou cannot see images",
		})

		const row = messages.find((message) => message.images && message.images.length > 0)
		expect(row?.images).toEqual([`data:image/png;base64,${PNG}`])
		expect(row?.text).toContain("Generated and saved")
		expect(row?.text).not.toContain(PNG)
	})

	it("belongs to its own call only", () => {
		const state = new MessageTranslatorState()
		send(state, {
			type: "content_update",
			contentType: "tool",
			toolName: "generate_image",
			toolCallId: "img-1",
			update: { displayImages: [{ type: "image", data: PNG, mediaType: "image/png" }] },
		})
		send(state, {
			type: "content_start",
			contentType: "tool",
			toolName: "read_files",
			toolCallId: "other",
			input: { path: "a.ts" },
		})
		const messages = send(state, {
			type: "content_end",
			contentType: "tool",
			toolName: "read_files",
			toolCallId: "other",
			output: "text",
		})
		expect(messages.some((message) => (message.images?.length ?? 0) > 0)).toBe(false)
	})
})

describe("a running tool's status", () => {
	const send = (state: MessageTranslatorState, event: Record<string, unknown>) =>
		translateSessionEvent(
			{ type: "agent_event", payload: { sessionId: "session-1", event: event as unknown as AgentEvent } },
			state,
		).messages

	it("is shown on the tool's own partial row, and is gone when the tool ends", () => {
		const state = new MessageTranslatorState()
		const started = send(state, {
			type: "content_start",
			contentType: "tool",
			toolName: "generate_video",
			toolCallId: "vid-1",
			input: { prompt: "a lighthouse at dusk" },
		})
		const updated = send(state, {
			type: "content_update",
			contentType: "tool",
			toolName: "generate_video",
			toolCallId: "vid-1",
			update: { status: "Rendering the clip: 45%." },
		})
		expect(updated).toHaveLength(1)
		expect(updated[0]).toMatchObject({ ts: started[0]?.ts, say: "tool", partial: true })
		expect(JSON.parse(updated[0]?.text ?? "{}")).toMatchObject({
			tool: "generate_video",
			status: "Rendering the clip: 45%.",
		})

		const ended = send(state, {
			type: "content_end",
			contentType: "tool",
			toolName: "generate_video",
			toolCallId: "vid-1",
			output: "Generated and saved to `clip.mp4` (mp4, 2 KB).",
		})
		expect(ended.some((message) => (message.text ?? "").includes("Rendering the clip"))).toBe(false)
		// A late update for a call that has ended has no row to go on.
		expect(
			send(state, {
				type: "content_update",
				contentType: "tool",
				toolName: "generate_video",
				toolCallId: "vid-1",
				update: { status: "Rendering the clip: 80%." },
			}),
		).toHaveLength(0)
	})

	it("does not forward updates that carry no status", () => {
		const state = new MessageTranslatorState()
		send(state, {
			type: "content_start",
			contentType: "tool",
			toolName: "generate_image",
			toolCallId: "img-1",
			input: { prompt: "x" },
		})
		expect(
			send(state, {
				type: "content_update",
				contentType: "tool",
				toolName: "generate_image",
				toolCallId: "img-1",
				update: { stream: "stdout", chunk: "noise" },
			}),
		).toHaveLength(0)
	})
})

describe("browser screenshots reach the transcript", () => {
	const PNG = "iVBORw0KGgoAAAANSUhEUg"

	function browserCall(output: unknown): ClineMessage[] {
		const state = new MessageTranslatorState()
		translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "content_start",
						contentType: "tool",
						toolName: "browser",
						toolCallId: "browser-call",
						input: { action: "open", url: "file:///game.html" },
					} as AgentEvent,
				},
			},
			state,
		)
		return translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "content_end",
						contentType: "tool",
						toolName: "browser",
						toolCallId: "browser-call",
						output,
					} as AgentEvent,
				},
			},
			state,
		).messages
	}

	it("emits a screenshot row under the tool row", () => {
		const messages = browserCall([
			{ type: "text", text: "open: file:///game.html\n\nConsole: nothing." },
			{ type: "image", data: PNG, mediaType: "image/png" },
		])

		expect(messages.map((message) => message.say)).toEqual(["tool", "browser_screenshot"])
		const shot = messages[1]
		expect(shot.images).toEqual([`data:image/png;base64,${PNG}`])
		// The console text is the caption; the base64 must not leak into it.
		expect(shot.text).toContain("Console: nothing.")
		expect(shot.text).not.toContain(PNG)
	})

	it("emits no screenshot row when the tool returned only text", () => {
		const messages = browserCall([{ type: "text", text: "Browser closed." }])
		expect(messages.map((message) => message.say)).toEqual(["tool"])
	})

	it("reads the console text instead of dumping the whole payload as JSON", () => {
		// Before this, an array of content blocks matched no known shape and fell
		// through to JSON.stringify — putting the entire base64 image in the row.
		const text = extractToolOutputText([
			{ type: "text", text: "Console (1 message(s), 1 of them errors):" },
			{ type: "image", data: PNG, mediaType: "image/png" },
		])
		expect(text).toBe("Console (1 message(s), 1 of them errors):")
	})

	describe("extractToolOutputImages", () => {
		it("returns data URLs for image blocks", () => {
			expect(extractToolOutputImages([{ type: "image", data: PNG, mediaType: "image/jpeg" }])).toEqual([
				`data:image/jpeg;base64,${PNG}`,
			])
		})

		it("defaults the media type to png", () => {
			expect(extractToolOutputImages([{ type: "image", data: PNG }])).toEqual([`data:image/png;base64,${PNG}`])
		})

		it("passes an already-formed data URL through untouched", () => {
			const url = `data:image/png;base64,${PNG}`
			expect(extractToolOutputImages([{ type: "image", data: url }])).toEqual([url])
		})

		it("returns nothing for output that carries no images", () => {
			expect(extractToolOutputImages("plain string")).toEqual([])
			expect(extractToolOutputImages([{ type: "text", text: "hi" }])).toEqual([])
			expect(extractToolOutputImages(undefined)).toEqual([])
		})
	})
})

// ---------------------------------------------------------------------------
// Display-path relativization — tool paths shown in the chat view render
// relative to the task's cwd instead of as full absolute paths.
// ---------------------------------------------------------------------------

describe("tool display paths are relativized to the cwd", () => {
	const CWD = "/home/user/project"
	const stateWithCwd = () => new MessageTranslatorState(undefined, undefined, undefined, () => CWD)

	const toolEvent = (
		type: "content_start" | "content_end",
		toolName: string,
		input?: unknown,
		callId = "call-1",
	): CoreSessionEvent => ({
		type: "agent_event",
		payload: {
			sessionId: "s1",
			event: { type, contentType: "tool", toolName, toolCallId: callId, input } as AgentEvent,
		},
	})

	const parseTool = (text: string | undefined) => JSON.parse(text ?? "{}") as ClineSayTool

	it("renders a readFile path inside the cwd as relative, keeping the absolute click-to-open target", () => {
		const state = stateWithCwd()
		const result = translateSessionEvent(toolEvent("content_start", "read_files", { path: `${CWD}/src/index.ts` }), state)
		const tool = parseTool(result.messages[0].text)
		expect(tool.tool).toBe("readFile")
		expect(tool.path).toBe("src/index.ts")
		// The webview's readFile card opens `content` in the editor on click.
		expect(tool.content).toBe(`${CWD}/src/index.ts`)
	})

	it("keeps paths outside the cwd absolute", () => {
		const state = stateWithCwd()
		const result = translateSessionEvent(toolEvent("content_start", "read_files", { path: "/etc/hosts" }), state)
		expect(parseTool(result.messages[0].text).path).toBe("/etc/hosts")
	})

	it("treats an in-cwd entry named with a '..' prefix as inside the cwd", () => {
		const state = stateWithCwd()
		const result = translateSessionEvent(toolEvent("content_start", "read_files", { path: `${CWD}/..config/x.ts` }), state)
		expect(parseTool(result.messages[0].text).path).toBe("..config/x.ts")
	})

	it("keeps paths absolute when the cwd is the no-workspace Desktop fallback", () => {
		// With no workspace open, getWorkspaceRoot() falls back to the Desktop;
		// classic getReadablePath keeps full absolute paths in that case.
		const desktop = getDesktopDir()
		const state = new MessageTranslatorState(undefined, undefined, undefined, () => desktop)
		const absolutePath = `${desktop}/project/file.ts`
		const result = translateSessionEvent(toolEvent("content_start", "read_files", { path: absolutePath }), state)
		expect(parseTool(result.messages[0].text).path).toBe(absolutePath.replace(/\\/g, "/"))
	})

	it("relativizes '*** Move to:' destinations in apply_patch payloads", () => {
		const state = stateWithCwd()
		const patch = [
			"*** Begin Patch",
			`*** Update File: ${CWD}/src/old.ts`,
			`*** Move to: ${CWD}/src/new.ts`,
			"@@",
			"-old",
			"+new",
			"*** End Patch",
		].join("\n")
		const result = translateSessionEvent(toolEvent("content_start", "apply_patch", { patch }), state)
		const tool = parseTool(result.messages[0].text)
		expect(tool.content).toContain("*** Update File: src/old.ts")
		expect(tool.content).toContain("*** Move to: src/new.ts")
		expect(tool.content).not.toContain(CWD)
	})

	it("names the workspace folder for a listing with no path, and carries its glob", () => {
		const shown = (input: Record<string, unknown>) =>
			parseTool(translateSessionEvent(toolEvent("content_start", "list_files", input), stateWithCwd()).messages[0].text)
		expect(shown({}).path).toBe("project")
		expect(shown({ path: "." }).path).toBe("project")
		expect(shown({ path: "src" }).path).toBe("src")
		const glob = shown({ pattern: "**/*.html" })
		expect(glob.path).toBe("project")
		expect(glob.filePattern).toBe("**/*.html")
	})

	it("renders the cwd itself as its basename", () => {
		const state = stateWithCwd()
		const result = translateSessionEvent(toolEvent("content_start", "list_files", { path: CWD }), state)
		expect(parseTool(result.messages[0].text).path).toBe("project")
	})

	it("relativizes editor and delete_file paths", () => {
		const editState = stateWithCwd()
		const editResult = translateSessionEvent(
			toolEvent("content_start", "editor", { path: `${CWD}/a/b.ts`, old_text: "x", new_text: "y" }),
			editState,
		)
		const editTool = parseTool(editResult.messages[0].text)
		expect(editTool.tool).toBe("editedExistingFile")
		expect(editTool.path).toBe("a/b.ts")

		const deleteState = stateWithCwd()
		const deleteResult = translateSessionEvent(
			toolEvent("content_start", "delete_file", { path: `${CWD}/a/b.ts` }),
			deleteState,
		)
		expect(parseTool(deleteResult.messages[0].text).path).toBe("a/b.ts")
	})

	it("rewrites apply_patch file markers so the diff view shows relative paths", () => {
		const state = stateWithCwd()
		const patch = `*** Begin Patch\n*** Update File: ${CWD}/src/app.ts\n@@\n-old\n+new\n*** End Patch`
		const result = translateSessionEvent(toolEvent("content_start", "apply_patch", { patch }), state)
		const tool = parseTool(result.messages[0].text)
		expect(tool.content).toContain("*** Update File: src/app.ts")
		expect(tool.content).not.toContain(`*** Update File: ${CWD}`)
	})

	it("splits multi-file apply_patch into rows with relativized paths and markers", () => {
		const state = stateWithCwd()
		const patch = [
			"*** Begin Patch",
			`*** Update File: ${CWD}/src/a.ts`,
			`*** Move to: ${CWD}/src/a-renamed.ts`,
			"@@",
			"-old",
			"+new",
			`*** Add File: ${CWD}/src/b.ts`,
			"+added",
			"*** End Patch",
		].join("\n")
		translateSessionEvent(toolEvent("content_start", "apply_patch", { patch }), state)
		const result = translateSessionEvent(toolEvent("content_end", "apply_patch"), state)

		expect(result.messages).toHaveLength(2)
		const first = parseTool(result.messages[0].text)
		const second = parseTool(result.messages[1].text)
		expect(first.path).toBe("src/a.ts")
		expect(first.content).toContain("*** Update File: src/a.ts")
		expect(first.content).toContain("*** Move to: src/a-renamed.ts")
		expect(second.path).toBe("src/b.ts")
		expect(second.content).toContain("*** Add File: src/b.ts")
	})

	it("relativizes each row of a multi-file read_files finalize", () => {
		const state = stateWithCwd()
		const input = { files: [{ path: `${CWD}/src/a.ts` }, { path: "/outside/b.ts" }] }
		translateSessionEvent(toolEvent("content_start", "read_files", input), state)
		const result = translateSessionEvent(toolEvent("content_end", "read_files"), state)

		expect(result.messages).toHaveLength(2)
		const first = parseTool(result.messages[0].text)
		const second = parseTool(result.messages[1].text)
		expect(first.path).toBe("src/a.ts")
		expect(first.content).toBe(`${CWD}/src/a.ts`)
		expect(second.path).toBe("/outside/b.ts")
	})

	it("does not touch web url / search query / skill-name pseudo-paths", () => {
		const state = stateWithCwd()
		const result = translateSessionEvent(toolEvent("content_start", "web_fetch", { url: "https://example.com/a/b" }), state)
		expect(parseTool(result.messages[0].text).path).toBe("https://example.com/a/b")
	})

	it("leaves paths untouched when no cwd source is configured", () => {
		const state = new MessageTranslatorState()
		const result = translateSessionEvent(
			toolEvent("content_start", "read_files", { path: "/home/user/project/src/index.ts" }),
			state,
		)
		expect(parseTool(result.messages[0].text).path).toBe("/home/user/project/src/index.ts")
	})

	it("relativizes the path in tool-approval ask messages", () => {
		const message = buildToolApprovalAskMessage("editor", { path: `${CWD}/src/index.ts`, content: "x" }, 1, CWD)
		expect(parseTool(message.text).path).toBe("src/index.ts")
	})

	// A reopened opencoti task labelled every timing line "llama.cpp": the
	// rebuilt request row carried no provider, so the label fell back to the
	// format the timings came in.
	it("stamps a reopened request row with the provider and model that answered it", () => {
		const messages: SdkMessage[] = [
			{ role: "user", content: '<user_input mode="act">hi</user_input>' } as SdkMessage,
			{
				role: "assistant",
				content: [{ type: "text", text: "Hello." }],
				modelInfo: { id: "gemma-4-20b", provider: "opencoti" },
				metrics: {
					inputTokens: 16074,
					outputTokens: 163,
					timings: { engine: "llamacpp", promptTokens: 16074, promptMs: 3633, requestMs: 4717 },
				},
			} as SdkMessage,
		]
		const row = sdkMessagesToClineMessages(messages).find((m) => m.say === "api_req_started")
		const info = JSON.parse(row?.text ?? "{}")
		expect(info.providerId).toBe("opencoti")
		expect(info.modelId).toBe("gemma-4-20b")
		expect(info.timings.engine).toBe("llamacpp")
	})

	it("reconstructs hook status chips from injected hook context and keeps the completion retag", () => {
		const messages: SdkMessage[] = [
			{ role: "user", content: '<user_input mode="act">read the readme</user_input>' } as SdkMessage,
			{
				role: "assistant",
				content: [
					{ type: "text", text: "I'll read it." },
					{ type: "tool_use", id: "t1", name: "read_files", input: { path: "README.md" } },
				],
			} as SdkMessage,
			{ role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "hello" }] } as SdkMessage,
			{
				role: "user",
				content: [
					{
						type: "text",
						text: '<hook_context source="PreToolUse" tool_name="read_files" tool_call_id="t1">\nNOTE\n</hook_context>\n\n<hook_context source="PostToolUse" tool_name="read_files" tool_call_id="t1">\nNOTE2\n</hook_context>',
					},
				],
				metadata: { displayRole: "system", userRunSpan: 0 },
			} as SdkMessage,
			{ role: "assistant", content: [{ type: "text", text: "The readme says hello." }] } as SdkMessage,
		]

		const clineMessages = sdkMessagesToClineMessages(messages)

		const hookRows = clineMessages.filter((m) => m.say === "hook_status").map((m) => JSON.parse(m.text ?? "{}"))
		expect(hookRows).toEqual([
			{ hookName: "PreToolUse", toolName: "read_files", status: "completed" },
			{ hookName: "PostToolUse", toolName: "read_files", status: "completed" },
		])

		// The injected context never renders as a user bubble.
		expect(clineMessages.some((m) => m.text?.includes("<hook_context"))).toBe(false)

		// The hidden injection is not a turn boundary: the final text keeps the
		// inferred completion retag.
		expect(clineMessages.some((m) => m.say === "completion_result" || m.ask === "completion_result")).toBe(true)
	})

	// Reported: "I only see system messages and nudges when I reopen the
	// conversation ... I see them in blue when I resume a conv". Blue is the
	// user bubble. A turn that earns more than one reminder gets them joined
	// into a single message, which equals no constant and starts with no prefix,
	// so the text list these used to be recognised by cannot catch it. The
	// runtime stamps them instead.
	it("keeps a joined runtime reminder out of the replayed transcript", () => {
		const messages: SdkMessage[] = [
			{ role: "user", content: [{ type: "text", text: "fix the game" }] } as SdkMessage,
			{ role: "assistant", content: [{ type: "text", text: "I will now fix it." }] } as SdkMessage,
			{
				role: "user",
				content: [
					{
						type: "text",
						text:
							"You changed this file and have not checked it since: `manic_miner.html`.\n\n" +
							"**[SYSTEM] Your last message contained no tool calls, so the run was about to end.",
					},
				],
				metadata: { displayRole: "system", userRunSpan: 0 },
			} as SdkMessage,
			{ role: "assistant", content: [{ type: "text", text: "done" }] } as SdkMessage,
		]

		const clineMessages = sdkMessagesToClineMessages(messages)

		expect(clineMessages.some((m) => m.say === "user_feedback")).toBe(false)
		expect(clineMessages.some((m) => m.text?.includes("[SYSTEM]"))).toBe(false)
		expect(clineMessages.some((m) => m.text?.includes("have not checked it since"))).toBe(false)
		// The user's own first message is still the task.
		expect(clineMessages.find((m) => m.say === "task")?.text).toBe("fix the game")

		// And the stamp is what does it: the identical message without it is the
		// blue bubble that was reported. This half is why the fix belongs in the
		// runtime rather than in another text pattern here.
		const unstamped = messages.map((message, index) =>
			index === 2 ? ({ ...message, metadata: { userRunSpan: 0 } } as SdkMessage) : message,
		)
		expect(sdkMessagesToClineMessages(unstamped).some((m) => m.say === "user_feedback")).toBe(true)
	})

	// Reported after a run that ended on "Model reached the maximum output token
	// limit before completing the turn": the panel showed nothing at all about
	// the three turns that had been generated and thrown away. The live row
	// comes from a status notice, and notices are events -- nothing persists
	// them, so a reopened task is rebuilt from the messages alone and the only
	// trace there is the reminder, which is (correctly) never a user bubble.
	it("replays a discarded turn as its output-limit row", () => {
		const messages: SdkMessage[] = [
			{ role: "user", content: [{ type: "text", text: "rewrite the file" }] } as SdkMessage,
			{ role: "assistant", content: [{ type: "text", text: "planning" }] } as SdkMessage,
			{
				role: "user",
				content: [
					{
						type: "text",
						text: "[SYSTEM] Your last reply hit the per-turn output limit before you finished, so it was discarded",
					},
				],
				metadata: {
					displayRole: "system",
					userRunSpan: 0,
					noticeKind: "max_tokens_turn_recovery",
					attempt: 1,
					maxAttempts: 2,
					capTokens: 32_000,
					capSource: "default",
					compacting: false,
				},
			} as SdkMessage,
			{ role: "assistant", content: [{ type: "text", text: "done" }] } as SdkMessage,
		]

		const clineMessages = sdkMessagesToClineMessages(messages)

		const row = clineMessages.find((m) => m.say === "output_limit_retry")
		expect(row).toBeDefined()
		expect(JSON.parse(row?.text ?? "{}")).toEqual({
			attempt: 1,
			maxAttempts: 2,
			capTokens: 32_000,
			capSource: "default",
			compacting: false,
		})

		// The row replaces the reminder; it does not resurrect it as a bubble.
		expect(clineMessages.some((m) => m.say === "user_feedback")).toBe(false)
		expect(clineMessages.some((m) => m.text?.includes("[SYSTEM]"))).toBe(false)
	})

	it("relativizes persisted-history tool paths via options.cwd", () => {
		const messages: SdkMessage[] = [
			{
				role: "assistant",
				content: [{ type: "tool_use", id: "t1", name: "read_files", input: { path: `${CWD}/src/index.ts` } }],
			} as SdkMessage,
		]
		const clineMessages = sdkMessagesToClineMessages(messages, undefined, { cwd: CWD })
		const toolMessage = clineMessages.find((m) => m.say === "tool")
		expect(toolMessage).toBeDefined()
		expect(parseTool(toolMessage?.text).path).toBe("src/index.ts")
	})

	it("rehydrates generated images from persisted SDK history", () => {
		const messages: SdkMessage[] = [
			{
				role: "assistant",
				content: [{ type: "image", data: "aGVsbG8=", mediaType: "image/webp" }],
			} as SdkMessage,
		]

		const clineMessages = sdkMessagesToClineMessages(messages)
		const imageMessage = clineMessages.find((message) => message.media?.length)
		expect(imageMessage).toEqual(
			expect.objectContaining({
				type: "say",
				say: "text",
				media: [
					expect.objectContaining({
						modality: "image",
						mediaType: "image/webp",
						source: { type: "base64", data: "aGVsbG8=" },
					}),
				],
			}),
		)
	})

	it("renders provider model activities through the persisted local-tool path", () => {
		const messages: MessageWithMetadata[] = [
			{
				role: "assistant",
				content: "Bun 1.3.14 is current.",
				metadata: {
					modelToolActivities: [
						{
							toolCallId: "search-1",
							toolName: "web_search",
							execution: "provider",
							input: { query: "latest Bun release" },
							output: "Bun 1.3.14",
						},
					],
				},
			},
		]

		const clineMessages = sdkMessagesToClineMessages(messages)
		const toolMessage = clineMessages.find((message) => message.say === "tool")

		expect(toolMessage).toBeDefined()
		expect(parseTool(toolMessage?.text)).toMatchObject({
			tool: "webSearch",
		})
		expect(clineMessages).toContainEqual(
			expect.objectContaining({
				type: "say",
				text: "Bun 1.3.14 is current.",
			}),
		)
	})
})

// ---------------------------------------------------------------------------
// summarizeSubagentUsageByProvider
// ---------------------------------------------------------------------------

describe("summarizeSubagentUsageByProvider", () => {
	const item = (overrides: Record<string, unknown>) =>
		({
			index: 1,
			prompt: "do the thing",
			status: "completed",
			toolCalls: 0,
			inputTokens: 0,
			outputTokens: 0,
			totalCost: 0,
			contextTokens: 0,
			contextWindow: 0,
			contextUsagePercentage: 0,
			...overrides,
		}) as never

	// A batch is not necessarily one model's work, and summing a mixed one
	// attributes billed tokens to whichever provider happened to be named.
	it("emits one record per connection", () => {
		const usage = summarizeSubagentUsageByProvider([
			item({ inputTokens: 100, outputTokens: 10, totalCost: 0, providerId: "ollama", modelId: "qwen3" }),
			item({ inputTokens: 200, outputTokens: 20, totalCost: 0.5, providerId: "anthropic", modelId: "sonnet" }),
			item({ inputTokens: 50, outputTokens: 5, totalCost: 0, providerId: "ollama", modelId: "qwen3" }),
		])

		expect(usage).toHaveLength(2)
		expect(usage[0]).toMatchObject({ providerId: "ollama", tokensIn: 150, tokensOut: 15, cost: 0 })
		expect(usage[1]).toMatchObject({ providerId: "anthropic", tokensIn: 200, tokensOut: 20, cost: 0.5 })
	})

	// Two models on one provider are two lines in the bill, so they are two
	// records here.
	it("separates two models on the same provider", () => {
		const usage = summarizeSubagentUsageByProvider([
			item({ inputTokens: 10, providerId: "ollama", modelId: "qwen3" }),
			item({ inputTokens: 20, providerId: "ollama", modelId: "gemma4" }),
		])

		expect(usage).toHaveLength(2)
	})

	// An older sub-agent, or one whose output carried no model, still spent
	// tokens: dropping it would understate the task rather than leave a gap.
	it("keeps usage that names no connection", () => {
		const usage = summarizeSubagentUsageByProvider([item({ inputTokens: 7, outputTokens: 3 })])

		expect(usage).toHaveLength(1)
		expect(usage[0]).toMatchObject({ tokensIn: 7, tokensOut: 3 })
		expect(usage[0].providerId).toBeUndefined()
	})
})

// ---------------------------------------------------------------------------
// spawn_agent identity
// ---------------------------------------------------------------------------

describe("spawn_agent names", () => {
	const spawn = (state: MessageTranslatorState, toolCallId: string, input: Record<string, unknown>) =>
		translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "content_start",
						contentType: "tool",
						toolName: "spawn_agent",
						toolCallId,
						input,
					} as AgentEvent,
				},
			},
			state,
		)

	// Anonymous sub-agents were told apart only by the prompt quoted back at
	// them, which is exactly what stops working when two of them are doing
	// similar work at once.
	it("carries the lead's name onto the status item", () => {
		const state = new MessageTranslatorState()
		spawn(state, "call-1", { systemPrompt: "you test", task: "run the suite", name: "tests" })

		expect(state.getSpawnAgentItems()[0]).toMatchObject({ index: 1, agentName: "tests" })
	})

	it("leaves the name off when the model did not give one", () => {
		const state = new MessageTranslatorState()
		spawn(state, "call-1", { systemPrompt: "you test", task: "run the suite" })
		spawn(state, "call-2", { systemPrompt: "you doc", task: "write docs", name: "   " })

		expect(state.getSpawnAgentItems()[0].agentName).toBeUndefined()
		expect(state.getSpawnAgentItems()[1].agentName).toBeUndefined()
	})

	// The approval row and the status row render the same sub-agents, so a
	// name that only reached one of them would change on approval.
	it("puts the names on the approval payload, positionally", () => {
		const state = new MessageTranslatorState()
		spawn(state, "call-1", { systemPrompt: "a", task: "first" })
		const result = spawn(state, "call-2", { systemPrompt: "b", task: "second", name: "docs" })

		const payload = JSON.parse(result.messages[0].text ?? "{}")
		expect(payload.prompts).toEqual(["first", "second"])
		// `null`, not a hole: this crosses the wire as JSON.
		expect(payload.names).toEqual([null, "docs"])
	})

	// An all-undefined array in every transcript that never names an agent
	// buys nothing and has to be tolerated by the reader anyway.
	it("omits the names entirely when no sub-agent was named", () => {
		const state = new MessageTranslatorState()
		const result = spawn(state, "call-1", { systemPrompt: "a", task: "first" })

		expect(JSON.parse(result.messages[0].text ?? "{}").names).toBeUndefined()
	})
})

// ---------------------------------------------------------------------------
// configured agents in the rich row
// ---------------------------------------------------------------------------

/**
 * Measured on pandorum 2026-09-22. One turn spawned three configured agents
 * together -- `subagent_game_logic_reviewer`, `subagent_js_syntactic` and
 * `subagent_html_structure_checker` -- and the chat showed three bare
 * "Cerebriline used `subagent_js_syntactic`:" headers: no name, no colour, no
 * prompt, and nothing to say that three agents were running at once.
 *
 * The rich row existed the whole time. It was gated on the tool being
 * `spawn_agent` exactly, and a configured agent arrives as `subagent_<name>`.
 */
describe("a configured agent is a sub-agent", () => {
	const spawnConfigured = (
		state: MessageTranslatorState,
		toolName: string,
		toolCallId: string,
		input: Record<string, unknown>,
	) =>
		translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "content_start",
						contentType: "tool",
						toolName,
						toolCallId,
						input,
					} as AgentEvent,
				},
			},
			state,
		)

	it("registers it instead of leaving it to the generic tool row", () => {
		const state = new MessageTranslatorState()
		const result = spawnConfigured(state, "subagent_js_syntactic", "call-1", {
			prompt: "fix the braces on line 90",
		})

		expect(state.getSpawnAgentItems()).toHaveLength(1)
		// The row it now renders, rather than say:"tool".
		expect(result.messages[0]).toMatchObject({ say: "use_subagents" })
	})

	// `prompt` on a configured agent, `task` on spawn_agent. The row shows one
	// thing either way, so the translator has to read both.
	it("takes the prompt from the field that tool actually uses", () => {
		const state = new MessageTranslatorState()
		spawnConfigured(state, "subagent_js_syntactic", "call-1", {
			prompt: "fix the braces on line 90",
		})

		expect(state.getSpawnAgentItems()[0].prompt).toBe("fix the braces on line 90")
	})

	// The name is the point of the row. `subagent_js_syntactic` is how it was
	// called; "js-syntactic" is what it is.
	it("names it from the tool that runs it", () => {
		const state = new MessageTranslatorState()
		spawnConfigured(state, "subagent_html_structure_checker", "call-1", { prompt: "check the DOM" })

		expect(state.getSpawnAgentItems()[0].agentName).toBe("html-structure-checker")
	})

	// An explicit name still wins -- the tool name is the fallback, not an
	// override.
	it("prefers a name the call carried", () => {
		const state = new MessageTranslatorState()
		spawnConfigured(state, "subagent_js_syntactic", "call-1", { prompt: "x", name: "brace-fixer" })

		expect(state.getSpawnAgentItems()[0].agentName).toBe("brace-fixer")
	})

	// Three in one batch is the reported case, and one row has to hold all
	// three or the batch reads as three unrelated tool calls.
	it("aggregates a batch into one row", () => {
		const state = new MessageTranslatorState()
		spawnConfigured(state, "subagent_game_logic_reviewer", "call-1", { prompt: "review the logic" })
		spawnConfigured(state, "subagent_js_syntactic", "call-2", { prompt: "fix the braces" })
		const result = spawnConfigured(state, "subagent_html_structure_checker", "call-3", {
			prompt: "check the DOM",
		})

		const payload = JSON.parse(result.messages[0].text ?? "{}")
		expect(payload.prompts).toEqual(["review the logic", "fix the braces", "check the DOM"])
		expect(payload.names).toEqual(["game-logic-reviewer", "js-syntactic", "html-structure-checker"])
	})

	// Which node took it. Two nodes can carry the same model on two endpoints,
	// so the model alone does not answer "where did this run".
	it("records the node the agent was placed on", () => {
		const state = new MessageTranslatorState()
		spawnConfigured(state, "subagent_js_syntactic", "call-1", { prompt: "fix the braces" })

		translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "content_end",
						contentType: "tool",
						toolName: "subagent_js_syntactic",
						toolCallId: "call-1",
						output: {
							text: "done",
							nodeId: "node-mucvow61",
							nodeLabel: "Node3",
							model: { id: "ornith-27b_tb:iq4_xs-128k", provider: "ollama" },
						},
					} as AgentEvent,
				},
			},
			state,
		)

		expect(state.getSpawnAgentItems()[0]).toMatchObject({
			nodeId: "node-mucvow61",
			// The name the settings panel uses. The id alone is a storage key
			// shown nowhere in the UI, so the row named a node the reader had
			// no way to look up -- "on node-mucuczcm", reported as exactly that.
			nodeLabel: "Node3",
			providerId: "ollama",
			status: "completed",
		})
	})
})

describe("a sub-agent's placement, while it runs", () => {
	const update = (state: MessageTranslatorState, payload: Record<string, unknown>) =>
		translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "content_update",
						contentType: "tool",
						toolName: "subagent_js_syntactic",
						toolCallId: "call-1",
						update: payload,
					} as AgentEvent,
				},
			},
			state,
		)

	// Every agent was registered as running at spawn and the node arrived
	// with its result, so seventy-five agents on three nodes read as
	// seventy-five at work on no node at all.
	it("is queued until placed, then names its node and speed", () => {
		const state = new MessageTranslatorState()
		translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "content_start",
						contentType: "tool",
						toolName: "subagent_js_syntactic",
						toolCallId: "call-1",
						input: { prompt: "fix the braces" },
					} as AgentEvent,
				},
			},
			state,
		)

		update(state, { queued: true })
		expect(state.getSpawnAgentItems()[0]?.status).toBe("pending")

		update(state, { queued: false, nodeId: "node-mucvow61", nodeLabel: "Node3" })
		update(state, { latestOutput: "…", genTps: 21.5 })
		expect(state.getSpawnAgentItems()[0]).toMatchObject({
			status: "running",
			nodeId: "node-mucvow61",
			nodeLabel: "Node3",
			genTps: 21.5,
		})

		// Placed, and then held by the server: queued again until it answers.
		update(state, { waiting: { kind: "refusal", where: "the server", detail: "admission queued" } })
		expect(state.getSpawnAgentItems()[0]?.status).toBe("pending")
		update(state, { waiting: null })
		expect(state.getSpawnAgentItems()[0]?.status).toBe("running")
	})

	// #77: the last tool stayed on the row while the agent went back to thinking.
	it("stops naming a tool once the agent reports it ended", () => {
		const state = new MessageTranslatorState()
		translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "content_start",
						contentType: "tool",
						toolName: "subagent_js_syntactic",
						toolCallId: "call-1",
						input: { prompt: "fix the braces" },
					} as AgentEvent,
				},
			},
			state,
		)

		update(state, { latestToolCall: "editor", toolCalls: 1 })
		expect(state.getSpawnAgentItems()[0]?.latestToolCall).toBe("editor")
		update(state, { latestToolCall: null })
		expect(state.getSpawnAgentItems()[0]?.latestToolCall).toBeUndefined()
		expect(state.getSpawnAgentItems()[0]?.toolCalls).toBe(1)
	})

	// #78: the model was named only by the final result, so while an agent ran
	// nothing said which provider or model it was on.
	it("names its provider and model while it runs", () => {
		const state = new MessageTranslatorState()
		translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "content_start",
						contentType: "tool",
						toolName: "subagent_js_syntactic",
						toolCallId: "call-1",
						input: { prompt: "fix the braces" },
					} as AgentEvent,
				},
			},
			state,
		)

		update(state, { queued: false, nodeLabel: "Node3" })
		update(state, { providerId: "opencoti", modelId: "v9-agentic" })
		expect(state.getSpawnAgentItems()[0]).toMatchObject({
			status: "running",
			providerId: "opencoti",
			modelId: "v9-agentic",
		})
	})
})

describe("a spawn_agent batch", () => {
	const send = (state: MessageTranslatorState, event: Record<string, unknown>) =>
		translateSessionEvent(
			{ type: "agent_event", payload: { sessionId: "session-1", event: event as unknown as AgentEvent } },
			state,
		)

	// One call, several agents: each needs its own row, because the stop, the
	// node and the speed are all per agent.
	it("gives every member its own row, updated and finished on its own", () => {
		const state = new MessageTranslatorState()
		send(state, {
			type: "content_start",
			contentType: "tool",
			toolName: "spawn_agent",
			toolCallId: "call-1",
			input: {
				instructions: "review",
				agents: [
					{ name: "one", task: "lines 1-50" },
					{ task: "lines 51-100", type: "js_syntactic" },
				],
			},
		})
		expect(state.getSpawnAgentItems().map((item) => [item.agentName, item.prompt])).toEqual([
			["one", "lines 1-50"],
			["js_syntactic", "lines 51-100"],
		])

		send(state, {
			type: "content_update",
			contentType: "tool",
			toolName: "spawn_agent",
			toolCallId: "call-1",
			update: { member: 1, queued: false, nodeLabel: "Node2", genTps: 40 },
		})
		const [first, second] = state.getSpawnAgentItems()
		expect(first?.nodeLabel).toBeUndefined()
		expect(second).toMatchObject({ nodeLabel: "Node2", genTps: 40 })

		send(state, {
			type: "content_end",
			contentType: "tool",
			toolName: "spawn_agent",
			toolCallId: "call-1",
			output: {
				results: [
					{ name: "one", text: "all good", usage: { inputTokens: 5, outputTokens: 2 }, nodeLabel: "Node1" },
					{ name: "js_syntactic", error: "No configured agent named js_syntactic" },
				],
				usage: { inputTokens: 5, outputTokens: 2 },
			},
		})
		expect(state.getSpawnAgentItems().map((item) => [item.status, item.nodeLabel])).toEqual([
			["completed", "Node1"],
			["failed", "Node2"],
		])
		expect(state.getSpawnAgentItems()[0]?.result).toBe("all good")
	})

	// A swarm experiment reproduces from each agent's realized seed and
	// temperature: they belong on that agent's row, and the row is what the
	// task history keeps.
	it("puts each member's realized sampler on its own row and in the saved status", () => {
		const state = new MessageTranslatorState()
		send(state, {
			type: "content_start",
			contentType: "tool",
			toolName: "spawn_agent",
			toolCallId: "call-s",
			input: { seed: "random", temperature: "random", agents: [{ task: "a" }, { task: "b" }] },
		})
		const drawn = [
			{ seed: 11, seedRandom: true, temperature: 0.702, temperatureBase: 0.7, temperatureRange: 2 },
			{ seed: 22, seedRandom: true, temperature: 0.691, temperatureBase: 0.7, temperatureRange: 2 },
		]
		const messages = drawn.flatMap(
			(sampling, member) =>
				send(state, {
					type: "content_update",
					contentType: "tool",
					toolName: "spawn_agent",
					toolCallId: "call-s",
					update: { member, sampling: { ...sampling, junk: "dropped" } },
				}).messages,
		)
		expect(state.getSpawnAgentItems().map((item) => item.sampling)).toEqual(drawn)
		const saved = messages.filter((message) => message.say === "subagent").pop()
		expect(JSON.parse(saved?.text ?? "{}").items.map((item: { sampling?: unknown }) => item.sampling)).toEqual(drawn)

		// An agent whose model stated no temperature: the note is kept, and it
		// is an info line, not a warning.
		send(state, {
			type: "content_update",
			contentType: "tool",
			toolName: "spawn_agent",
			toolCallId: "call-s",
			update: {
				member: 1,
				sampling: { temperatureRange: 2, note: "model temperature unknown; kept the model's sampler" },
				activity: { text: "model temperature unknown; kept the model's sampler" },
			},
		})
		const second = state.getSpawnAgentItems()[1]
		expect(second?.sampling).toEqual({
			temperatureRange: 2,
			note: "model temperature unknown; kept the model's sampler",
		})
		expect(second?.activity?.at(-1)).toMatchObject({ text: "model temperature unknown; kept the model's sampler" })
		expect(second?.activity?.at(-1)?.severity).toBeUndefined()

		// The final result carries the same values, and they survive it.
		send(state, {
			type: "content_end",
			contentType: "tool",
			toolName: "spawn_agent",
			toolCallId: "call-s",
			output: {
				results: [
					{ name: "agent-1", text: "ok", sampling: drawn[0] },
					{ name: "agent-2", text: "ok", sampling: drawn[1] },
				],
			},
		})
		expect(state.getSpawnAgentItems().map((item) => item.sampling)).toEqual(drawn)
	})

	// The result the model gets is sized to fit the tool-result cap: an index
	// of every agent and not every report. Each row keeps the full report its
	// own `finished` update brought, and the index settles its status.
	it("finishes every row from the batch index, keeping each full report", () => {
		const state = new MessageTranslatorState()
		send(state, {
			type: "content_start",
			contentType: "tool",
			toolName: "spawn_agent",
			toolCallId: "call-2",
			input: {
				agents: [
					{ name: "one", task: "a" },
					{ name: "two", task: "b" },
					{ name: "three", task: "c" },
				],
			},
		})
		send(state, {
			type: "content_update",
			contentType: "tool",
			toolName: "spawn_agent",
			toolCallId: "call-2",
			update: { member: 0, finished: { name: "one", text: "the full report of one", finishReason: "completed" } },
		})
		send(state, {
			type: "content_end",
			contentType: "tool",
			toolName: "spawn_agent",
			toolCallId: "call-2",
			output: {
				summary: { total: 3, completed: 1, errored: 1, cancelled: 1 },
				agents: [
					{ name: "one", status: "completed", line: "the full report…" },
					{ name: "two", status: "errored", failureClass: "infra", error: "server is shutting down" },
					"three|cancelled",
				],
				reports: [{ name: "one", text: "the full report of one" }],
				usage: { inputTokens: 1, outputTokens: 1 },
			},
		})
		const items = state.getSpawnAgentItems()
		expect(items.map((item) => item.status)).toEqual(["completed", "failed", "failed"])
		expect(items[0]?.result).toBe("the full report of one")
		expect(items[1]?.error).toBe("server is shutting down")
		expect(items[2]?.error).toBe("Agent cancelled")
	})
})

describe("a sub-agent's activity", () => {
	const update = (state: MessageTranslatorState, payload: Record<string, unknown>) =>
		translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "content_update",
						contentType: "tool",
						toolName: "subagent_js_syntactic",
						toolCallId: "call-1",
						update: payload,
					} as AgentEvent,
				},
			},
			state,
		)

	it("keeps what it did and what went wrong, a repeated line once", () => {
		const state = new MessageTranslatorState()
		translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "content_start",
						contentType: "tool",
						toolName: "subagent_js_syntactic",
						toolCallId: "call-1",
						input: { prompt: "fix the braces" },
					} as AgentEvent,
				},
			},
			state,
		)
		update(state, { queued: false, nodeLabel: "Node1" })
		update(state, { latestToolCall: "read_files a.html" })
		update(state, { latestToolCall: "read_files a.html" })
		update(state, { activity: { text: "Pool 5 shared only 4 of its 5,627 tokens", severity: "warn" } })
		update(state, { activity: { text: "Pool 5 shared only 4 of its 5,627 tokens", severity: "warn" } })

		expect(state.getSpawnAgentItems()[0]?.activity?.map((entry) => [entry.text, entry.severity])).toEqual([
			["Placed on Node1", undefined],
			["read_files a.html", undefined],
			["Pool 5 shared only 4 of its 5,627 tokens", "warn"],
		])
	})
})

describe("a batch member that ends before the call", () => {
	const send = (state: MessageTranslatorState, event: Record<string, unknown>) =>
		translateSessionEvent(
			{ type: "agent_event", payload: { sessionId: "session-1", event: event as unknown as AgentEvent } },
			state,
		)

	// pandorum 2026-09-24: sixteen rows "running" while the server processed
	// one; most of them had finished and sat there showing their output.
	it("finishes its own row while the others run", () => {
		const state = new MessageTranslatorState()
		send(state, {
			type: "content_start",
			contentType: "tool",
			toolName: "spawn_agent",
			toolCallId: "call-1",
			input: {
				agents: [
					{ name: "one", task: "a" },
					{ name: "two", task: "b" },
					{ name: "three", task: "c" },
				],
			},
		})
		const update = (payload: Record<string, unknown>) =>
			send(state, {
				type: "content_update",
				contentType: "tool",
				toolName: "spawn_agent",
				toolCallId: "call-1",
				update: payload,
			})

		update({ member: 0, finished: { name: "one", text: "all good", usage: { inputTokens: 5, outputTokens: 2 } } })
		update({ member: 2, finished: { name: "three", error: "stopped" } })

		expect(state.getSpawnAgentItems().map((item) => item.status)).toEqual(["completed", "running", "failed"])
		expect(state.getSpawnAgentItems()[0]).toMatchObject({ result: "all good", outputTokens: 2 })
		expect(state.getSpawnAgentItems()[2]?.error).toBe("stopped")
	})
})

describe("an agent at its iteration cap, and the lead's check", () => {
	const send = (state: MessageTranslatorState, event: Record<string, unknown>) =>
		translateSessionEvent(
			{ type: "agent_event", payload: { sessionId: "session-1", event: event as unknown as AgentEvent } },
			state,
		)
	const start = (state: MessageTranslatorState, input: Record<string, unknown>) =>
		send(state, {
			type: "content_start",
			contentType: "tool",
			toolName: "spawn_agent",
			toolCallId: "call-1",
			input,
		})
	const update = (state: MessageTranslatorState, payload: Record<string, unknown>) =>
		send(state, {
			type: "content_update",
			contentType: "tool",
			toolName: "spawn_agent",
			toolCallId: "call-1",
			update: payload,
		})

	it("marks the row awaiting the lead at the cap, and clears it on resume", () => {
		const state = new MessageTranslatorState()
		start(state, { name: "fixer", task: "fix it" })
		update(state, { awaitingLead: { iterations: 4, maxIterations: 4 } })
		const [waiting] = state.getSpawnAgentItems()
		expect(waiting?.awaitingLead).toEqual({ iterations: 4, maxIterations: 4 })
		expect(waiting?.status).toBe("running")
		expect(waiting?.activity?.at(-1)?.text).toBe("Awaiting lead (iteration cap 4)")

		update(state, { awaitingLead: null })
		expect(state.getSpawnAgentItems()[0]?.awaitingLead).toBeUndefined()
		expect(state.getSpawnAgentItems()[0]?.activity?.at(-1)?.text).toBe("Resumed by the lead")
	})

	it("marks the row looping when the loop guard stopped it, and says so in its activity", () => {
		const state = new MessageTranslatorState()
		start(state, { name: "braces-8", task: "fix braces" })
		update(state, {
			awaitingLead: {
				iterations: 12,
				maxIterations: 30,
				reason: "looping",
				detail: "repeated-call loop guard stopped the run at iteration 12",
			},
		})
		const [waiting] = state.getSpawnAgentItems()
		expect(waiting?.awaitingLead).toEqual({
			iterations: 12,
			maxIterations: 30,
			reason: "looping",
			detail: "repeated-call loop guard stopped the run at iteration 12",
		})
		expect(waiting?.activity?.at(-1)?.text).toBe("Looping: stopped by the loop guard, awaiting lead")
	})

	it("marks the row struggling when the struggle supervisor stopped it, and keeps that after its report", () => {
		const state = new MessageTranslatorState()
		start(state, { name: "worker-3", task: "port the parser" })
		update(state, {
			awaitingLead: {
				iterations: 18,
				maxIterations: 40,
				reason: "struggling",
				detail: "Stopped by the struggle supervisor (no_progress): 6 iterations after the nudge.",
			},
		})
		const [waiting] = state.getSpawnAgentItems()
		expect(waiting?.awaitingLead?.reason).toBe("struggling")
		expect(waiting?.awaitingLead?.detail).toContain("struggle supervisor")
		expect(waiting?.activity?.at(-1)?.text).toBe("Struggling: stopped by the struggle supervisor, awaiting lead")
		update(state, { state: "awaiting_lead", stopReason: "supervisor", iterations: 18, maxIterations: 40 })
		expect(state.getSpawnAgentItems()[0]?.awaitingLead?.reason).toBe("struggling")
	})

	it("keeps a supervisor stop as the row's stop reason", () => {
		const entry = { name: "w", task: "t", status: "failed", contextTokens: 0 } as never
		applySubagentIterationCap(entry, { stopReason: "supervisor" })
		expect((entry as { stopReason?: string }).stopReason).toBe("supervisor")
	})

	it("keeps the check's verdict, the cap and the stop reason from the report", () => {
		const state = new MessageTranslatorState()
		start(state, {
			agents: [
				{ name: "one", task: "a" },
				{ name: "two", task: "b" },
			],
		})
		update(state, {
			member: 0,
			finished: {
				name: "one",
				text: "done",
				iterations: 7,
				maxIterations: 10,
				oracle: {
					status: "fail",
					command: "node t.js",
					expect: "ok",
					must: "match",
					exitCode: 1,
					output: "TypeError: x",
					runs: 3,
				},
			},
		})
		update(state, {
			member: 1,
			finished: { name: "two", text: "half", iterations: 4, maxIterations: 4, stopReason: "iteration_cap" },
		})
		const [one, two] = state.getSpawnAgentItems()
		expect(one).toMatchObject({
			status: "completed",
			maxIterations: 10,
			oracle: { status: "fail", exitCode: 1, output: "TypeError: x", command: "node t.js" },
		})
		expect(two).toMatchObject({ status: "completed", stopReason: "iteration_cap", maxIterations: 4 })
	})

	// A round that returned with an agent still waiting: it is not a failure,
	// and its row says what it is waiting for.
	it("does not fail an agent the batch index lists as awaiting the lead", () => {
		const state = new MessageTranslatorState()
		start(state, { agents: [{ name: "one", task: "a" }] })
		send(state, {
			type: "content_end",
			contentType: "tool",
			toolName: "spawn_agent",
			toolCallId: "call-1",
			output: {
				agents: [{ name: "one", status: "awaiting_lead", iterations: 4, maxIterations: 4, agentId: "a1" }],
				results: [
					{
						name: "one",
						text: "half",
						iterations: 4,
						maxIterations: 4,
						state: "awaiting_lead",
						stopReason: "iteration_cap",
					},
				],
			},
		})
		const [one] = state.getSpawnAgentItems()
		expect(one?.status).toBe("completed")
		expect(one?.error).toBeUndefined()
		expect(one?.awaitingLead).toEqual({ iterations: 4, maxIterations: 4 })
	})

	// Lead-agent-control spec, A: a round the lead did not wait for. Its
	// agents' rows keep following them after the call returned and the lead
	// moved on to its next iteration.
	const statusOf = (messages: ClineMessage[]) => {
		const row = messages.filter((message) => message.say === "subagent").at(-1)
		return row
			? { ts: row.ts, partial: row.partial, status: JSON.parse(row.text ?? "{}") as ClineSaySubagentStatus }
			: undefined
	}

	it("keeps a background round's rows running, and finishes them when their agents do", () => {
		const state = new MessageTranslatorState()
		start(state, {
			agents: [
				{ name: "one", task: "a" },
				{ name: "two", task: "b" },
			],
			wait: false,
		})
		const returned = statusOf(
			send(state, {
				type: "content_end",
				contentType: "tool",
				toolName: "spawn_agent",
				toolCallId: "call-1",
				output: {
					background: true,
					round: "r1",
					agents: [
						{ id: "r1-1", name: "one" },
						{ id: "r1-2", name: "two" },
					],
					note: "Round r1 runs in the background.",
				},
			}).messages,
		)
		expect(returned?.partial).toBe(true)
		expect(returned?.status.items.map((item) => item.status)).toEqual(["running", "running"])
		expect(returned?.status.items[0]?.activity?.at(-1)?.text).toBe("Running in the background as round r1")
		// The lead works on beside them: its own events are not held back.
		expect(state.hasRunningSpawnAgents()).toBe(false)

		send(state, { type: "iteration_start", iteration: 2 })
		const first = statusOf(update(state, { member: 0, finished: { name: "one", text: "one done" } }).messages)
		expect(first?.ts).toBe(returned?.ts)
		expect(first?.partial).toBe(true)
		expect(first?.status.items[0]).toMatchObject({ status: "completed", result: "one done" })

		const last = statusOf(update(state, { member: 1, finished: { name: "two", error: "stopped" } }).messages)
		expect(last?.ts).toBe(returned?.ts)
		expect(last?.partial).toBe(false)
		expect(last?.status.status).toBe("failed")
		// Done: nothing is kept for it any more.
		expect(update(state, { member: 1, latestOutput: "x" }).messages).toEqual([])
	})

	it("finishes a row left awaiting the lead when its agent ends after the call", () => {
		const state = new MessageTranslatorState()
		start(state, { agents: [{ name: "one", task: "a" }] })
		const returned = statusOf(
			send(state, {
				type: "content_end",
				contentType: "tool",
				toolName: "spawn_agent",
				toolCallId: "call-1",
				output: {
					agents: [{ name: "one", status: "awaiting_lead", iterations: 4, maxIterations: 4 }],
					results: [{ name: "one", text: "half", iterations: 4, maxIterations: 4, state: "awaiting_lead" }],
				},
			}).messages,
		)
		send(state, { type: "iteration_start", iteration: 2 })
		update(state, { member: 0, awaitingLead: null })
		const late = statusOf(update(state, { member: 0, finished: { name: "one", text: "all of it", iterations: 9 } }).messages)
		expect(late?.ts).toBe(returned?.ts)
		expect(late?.status.items[0]).toMatchObject({ status: "completed", result: "all of it" })
		expect(late?.status.items[0]?.awaitingLead).toBeUndefined()
	})
})

// ---------------------------------------------------------------------------
// A round's rows after its call: reruns, and a task reopened
// ---------------------------------------------------------------------------

describe("a round's rows after its call", () => {
	const send = (state: MessageTranslatorState, event: Record<string, unknown>) =>
		translateSessionEvent(
			{ type: "agent_event", payload: { sessionId: "session-1", event: event as unknown as AgentEvent } },
			state,
		).messages
	const rowOf = (messages: ClineMessage[]) => {
		const row = messages.filter((message) => message.say === "subagent").at(-1)
		return row
			? { ts: row.ts, partial: row.partial, status: JSON.parse(row.text ?? "{}") as ClineSaySubagentStatus }
			: undefined
	}
	/** A blocking batch of two that returned: one done, one failed. */
	const endedBatch = (state: MessageTranslatorState) => {
		send(state, {
			type: "content_start",
			contentType: "tool",
			toolName: "spawn_agent",
			toolCallId: "call-1",
			input: {
				agents: [
					{ name: "one", task: "a" },
					{ name: "two", task: "b" },
				],
			},
		})
		return rowOf(
			send(state, {
				type: "content_end",
				contentType: "tool",
				toolName: "spawn_agent",
				toolCallId: "call-1",
				output: {
					results: [
						{ name: "one", text: "one done" },
						{ name: "two", error: "Tool editor failed" },
					],
				},
			}),
		)
	}
	const viaControl = (state: MessageTranslatorState, update: Record<string, unknown>) =>
		send(state, {
			type: "content_update",
			contentType: "tool",
			toolName: "retry_failed",
			toolCallId: "ctl-1",
			update: { ...update, roundRow: { toolCallId: "call-1", member: 1 } },
		})

	// retry_failed in a later iteration: the batch's call is long gone, the
	// control call carries the rerun's updates, and the agent's own row --
	// not the control call's -- follows it: running again, then its new end.
	it("follows a rerun on the ended agent's own row, running again and then its new end", () => {
		const state = new MessageTranslatorState()
		const ended = endedBatch(state)
		expect(ended?.status.items.map((item) => item.status)).toEqual(["completed", "failed"])
		send(state, { type: "iteration_start", iteration: 2 })
		send(state, { type: "iteration_start", iteration: 3 })

		const again = rowOf(viaControl(state, { rerun: { attempt: 2 } }))
		expect(again?.ts).toBe(ended?.ts)
		expect(again?.partial).toBe(true)
		expect(again?.status.items[1]).toMatchObject({ status: "running" })
		expect(again?.status.items[1]?.error).toBeUndefined()
		expect(again?.status.items[1]?.activity?.at(-1)?.text).toBe("Run again by the lead (attempt 2)")
		expect(again?.status.items[0]?.status).toBe("completed")

		const working = rowOf(viaControl(state, { latestOutput: "fixing the brace" }))
		expect(working?.status.items[1]?.latestOutput).toBe("fixing the brace")

		const done = rowOf(viaControl(state, { finished: { name: "two", text: "fixed it" } }))
		expect(done?.ts).toBe(ended?.ts)
		expect(done?.partial).toBe(false)
		expect(done?.status.items[1]).toMatchObject({ status: "completed", result: "fixed it" })
	})

	it("says nothing for an ended row's stray update that is not a rerun", () => {
		const state = new MessageTranslatorState()
		endedBatch(state)
		send(state, { type: "iteration_start", iteration: 2 })
		expect(viaControl(state, { latestOutput: "late" })).toEqual([])
	})

	// A task reopened after the window reloaded: its rows come from the
	// transcript, which says what the call returned -- "running in the
	// background" -- and the round registry says how its agents ended.
	const reopened = (): SdkMessage[] => [
		{ role: "user", content: '<user_input mode="act">fan out</user_input>' } as SdkMessage,
		{
			role: "assistant",
			content: [
				{
					type: "tool_use",
					id: "call-1",
					name: "spawn_agent",
					input: {
						agents: [
							{ name: "one", task: "a" },
							{ name: "two", task: "b" },
						],
						wait: false,
					},
				},
			],
		} as SdkMessage,
		{
			role: "user",
			content: [
				{
					type: "tool_result",
					tool_use_id: "call-1",
					content: { background: true, round: "r1", agents: [{ id: "r1-1" }, { id: "r1-2" }] },
				},
			],
		} as unknown as SdkMessage,
		{ role: "assistant", content: [{ type: "text", text: "They are running." }] } as SdkMessage,
	]
	const rounds = [
		{
			id: "r1",
			toolCallId: "call-1",
			rowed: true,
			agents: [
				{ index: 0, name: "one", state: "done", stopReason: "completed" },
				{
					index: 1,
					name: "two",
					state: "cancelled",
					stopReason: "interrupted",
					stopDetail: "The session ended while it ran.",
				},
			],
		},
	]

	it("draws a reopened task's round rows as the round registry says they ended", () => {
		const plain = rowOf(sdkMessagesToClineMessages(reopened()))
		expect(plain?.status.items.map((item) => item.status)).toEqual(["running", "running"])

		const messages = sdkMessagesToClineMessages(reopened(), undefined, { rounds: rounds as never })
		const row = rowOf(messages)
		expect(row?.partial).toBe(false)
		expect(row?.status.items.map((item) => item.status)).toEqual(["completed", "failed"])
		expect(row?.status.items[1]?.error).toBe("interrupted: The session ended while it ran.")
		expect(messages.filter((message) => message.say === "subagent")).toHaveLength(1)
	})

	it("draws an agent waiting on the server as queued, not running", () => {
		// pandorum 2026-09-26: seven swarm agents waiting for a window on a
		// full server were drawn as running after the task was redrawn.
		const waiting = [
			{
				...rounds[0],
				agents: [
					{ index: 0, name: "one", state: "waiting_infra" },
					{ index: 1, name: "two", state: "running" },
				],
			},
		]
		const row = rowOf(sdkMessagesToClineMessages(reopened(), undefined, { rounds: waiting as never }))
		expect(row?.status.items.map((item) => item.status)).toEqual(["pending", "running"])
	})

	it("hands the reopened rows to the live translator, so a rerun after the reload follows them", () => {
		let kept: ReturnType<MessageTranslatorState["exportParkedSpawnGroups"]> = []
		const messages = sdkMessagesToClineMessages(reopened(), undefined, {
			rounds: rounds as never,
			onSpawnRows: (groups) => {
				kept = groups
			},
		})
		const row = rowOf(messages)
		expect(kept.map((group) => group.ts)).toEqual([row?.ts])

		const live = new MessageTranslatorState()
		live.adoptParkedSpawnGroups(kept)
		const again = rowOf(viaControl(live, { rerun: { attempt: 2 } }))
		expect(again?.ts).toBe(row?.ts)
		expect(again?.status.items[1]).toMatchObject({ status: "running" })
		expect(again?.status.items[1]?.error).toBeUndefined()
	})
})

// ---------------------------------------------------------------------------
// configuredAgentUsage
// ---------------------------------------------------------------------------

describe("configuredAgentUsage", () => {
	// A configured agent arrives as `subagent_<name>`, so none of the
	// spawn_agent accounting runs for it and its tokens were reaching no
	// total at all -- while being the delegation most likely to sit on a
	// provider of its own, because its file can name one.
	it("reads the tokens and the connection out of the tool output", () => {
		expect(
			configuredAgentUsage({
				text: "done",
				usage: { inputTokens: 900, outputTokens: 120 },
				model: { id: "qwen3", provider: "ollama" },
			}),
		).toEqual({
			source: "subagents",
			tokensIn: 900,
			tokensOut: 120,
			cacheWrites: 0,
			cacheReads: 0,
			cost: 0,
			providerId: "ollama",
			modelId: "qwen3",
		})
	})

	// A tool that happens to be named this way but returns something else
	// should contribute nothing, rather than a row of zeroes in the breakdown.
	it("returns nothing for output that is not an agent result", () => {
		expect(configuredAgentUsage(undefined)).toBeUndefined()
		expect(configuredAgentUsage("done")).toBeUndefined()
		expect(configuredAgentUsage({ text: "done" })).toBeUndefined()
		expect(configuredAgentUsage({ usage: { inputTokens: 0, outputTokens: 0 } })).toBeUndefined()
	})

	// Older results, and any host that does not report one, still spent tokens.
	it("keeps the tokens when the output names no model", () => {
		expect(configuredAgentUsage({ usage: { inputTokens: 5, outputTokens: 1 } })).toMatchObject({
			tokensIn: 5,
			tokensOut: 1,
		})
	})
})

/**
 * The tools the chat rendered as nothing at all.
 *
 * `sdkToolToClineSayTool` passes an unmapped tool name straight through, and
 * `ChatRow`'s tool switch ended in `default: return <InvisibleSpacer />`. These
 * names are in neither the switch nor `LOW_STAKES_TOOLS`, so they were not
 * grouped either — they arrived at that default and vanished.
 *
 * Measured on pandorum session 1789122866533_br1d0: 21 of the run's 69 tool
 * calls left no trace in the chat. `ChatRow` now renders whatever arrives, so
 * what these tests protect is the other half — that a row has something to say.
 */
describe("tools with no bespoke row still reach the chat with something to show", () => {
	const sayToolFor = (toolName: string, input: unknown) => {
		const state = new MessageTranslatorState()
		const result = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "s1",
					event: {
						type: "content_start",
						contentType: "tool",
						toolName,
						toolCallId: "c1",
						input,
					} as AgentEvent,
				},
			},
			state,
		)
		return JSON.parse(result.messages[0].text!)
	}

	it("keeps the raw tool name so the row can label itself", () => {
		expect(sayToolFor("restore_file", { path: "/w/game.html" }).tool).toBe("restore_file")
		expect(sayToolFor("run_check", {}).tool).toBe("run_check")
		expect(sayToolFor("ask_lsp", { path: "/w/game.html" }).tool).toBe("ask_lsp")
	})

	it("names the file a restore put back", () => {
		expect(sayToolFor("restore_file", { path: "/w/game.html" }).path).toBe("/w/game.html")
	})

	// The row header was the constant "put this file back as the transaction
	// found it", written before `restore_file` could go anywhere but the base.
	// Measured on pandorum session 1789378195473_62r4h, where the one call in
	// the run asked for `#3` and the transcript said it went to the base.
	it("names the revision a restore went back to", () => {
		expect(sayToolFor("restore_file", { path: "/w/game.html", revision: "#3" }).headline).toBe(
			"Cerebriline put this file back to revision #3:",
		)
	})

	it("says an undo is an undo, not a return to the base", () => {
		expect(sayToolFor("restore_file", { path: "/w/game.html", revision: "last" }).headline).toBe(
			"Cerebriline undid its last change to this file:",
		)
	})

	it("keeps the old sentence when the call asked for the base, or asked for nothing", () => {
		const expected = "Cerebriline put this file back as the transaction found it:"
		expect(sayToolFor("restore_file", { path: "/w/game.html" }).headline).toBe(expected)
		expect(sayToolFor("restore_file", { path: "/w/game.html", revision: "original" }).headline).toBe(expected)
	})

	// pandorum, 2026-10-21: two restores refused with "has no earlier version
	// held", and both rows said the file had been put back.
	it("says a restore did not happen once its result says so", () => {
		const finished = (output: string) => {
			const state = new MessageTranslatorState()
			const send = (event: Record<string, unknown>) =>
				translateSessionEvent(
					{ type: "agent_event", payload: { sessionId: "s1", event: event as unknown as AgentEvent } },
					state,
				)
			const input = { path: "/w/game.html", revision: "last" }
			send({ type: "content_start", contentType: "tool", toolName: "restore_file", toolCallId: "c1", input })
			const end = send({ type: "content_end", contentType: "tool", toolName: "restore_file", toolCallId: "c1", output })
			return JSON.parse(end.messages.at(-1)?.text ?? "{}") as { headline?: string; content?: string }
		}

		const refused = finished(
			"`game.html` has no earlier version held: nothing has written to it in this session, so there is nothing to put back.",
		)
		expect(refused.headline).toBe("Cerebriline did not put this file back:")
		expect(refused.content).toContain("has no earlier version held")

		const restored = finished("`game.html` is back to revision #2: 40 lines, undoing 3 changed lines.\n\n#1 ...")
		expect(restored.headline).toBe("Cerebriline undid its last change to this file:")
	})

	// `find` searches the history and writes nothing, so the constant header
	// asserted a restore that never happened.
	it("does not claim a restore when the call only searched the history", () => {
		expect(sayToolFor("restore_file", { path: "/w/game.html", find: "setupLevel" }).headline).toBe(
			"Cerebriline searched this file's earlier versions:",
		)
	})

	// `check_file` takes an array, so the singular `path` lookup found nothing
	// and the row named no file at all — six of that session's calls were on one.
	it("names the file check_file was given, which it passes as an array", () => {
		expect(sayToolFor("check_file", { paths: ["/w/game.html"] }).path).toBe("/w/game.html")
	})

	it("says how many when check_file is given several", () => {
		expect(sayToolFor("check_file", { paths: ["/w/a.html", "/w/b.html", "/w/c.html"] }).path).toBe("/w/a.html (+2 more)")
	})

	// The lead's agent tools: the generic row printed their raw arguments.
	it("says which agents or round the lead checked on", () => {
		expect(sayToolFor("agents_status", {})).toMatchObject({
			headline: "Cerebriline checked on its agents:",
			path: "every round",
		})
		expect(sayToolFor("agents_status", { round_id: "r3" }).path).toBe("round r3")
		expect(sayToolFor("agents_status", { agent_ids: ["r3-1", "r3-2"] }).path).toBe("r3-1, r3-2")
	})

	it("says what the lead did to which agent", () => {
		expect(sayToolFor("requeue_agent", { agent_id: "r3-2", reason: "slow" })).toMatchObject({
			headline: "Cerebriline requeued an agent (slow):",
			path: "r3-2",
		})
		expect(sayToolFor("restart_agent", { agent_id: "r3-2", instructions: "Use X." })).toMatchObject({
			headline: "Cerebriline restarted an agent:",
			path: "r3-2",
			content: "Use X.",
		})
		expect(sayToolFor("resume_agent", { agent_id: "r3-2", extra_iterations: 20 }).headline).toBe(
			"Cerebriline gave an agent 20 more iterations:",
		)
		expect(sayToolFor("retry_failed", { round_id: "r3" }).path).toBe("round r3")
		expect(sayToolFor("stop_agents", {})).toMatchObject({
			headline: "Cerebriline stopped its agents:",
			path: "every running agent",
		})
		expect(sayToolFor("message_agents", { text: "Skip it.", agents: ["a"] })).toMatchObject({
			headline: "Cerebriline sent its agents a message:",
			path: "a",
			content: "Skip it.",
		})
	})

	it("says which rounds the lead waited for", () => {
		expect(sayToolFor("await_agents", {})).toMatchObject({
			headline: "Cerebriline waited for its agents:",
			path: "every running round",
		})
		expect(sayToolFor("await_agents", { round_ids: ["r2", "r3"] }).path).toBe("rounds r2, r3")
		expect(sayToolFor("await_agents", { round_id: "r3" }).path).toBe("round r3")
	})
})

// ---------------------------------------------------------------------------
// A turn that produced nothing visible
// ---------------------------------------------------------------------------

describe("translateSessionEvent — empty turns", () => {
	const agentEvent = (event: AgentEvent, state: MessageTranslatorState) =>
		translateSessionEvent({ type: "agent_event", payload: { sessionId: "s", event } }, state)

	const endIteration = (state: MessageTranslatorState) => agentEvent({ type: "iteration_end" } as AgentEvent, state)

	const emptyTurnRows = (state: MessageTranslatorState) => endIteration(state).messages.filter((m) => m.say === "empty_turn")

	it("marks a turn that produced neither prose nor a tool call", () => {
		// Previously this turn left no row at all, so the gap between two
		// request rows was indistinguishable from the model still working.
		const state = new MessageTranslatorState()
		const rows = emptyTurnRows(state)

		expect(rows).toHaveLength(1)
		expect(JSON.parse(rows[0].text ?? "{}")).toEqual({ reasoningChars: 0 })
	})

	it("says how much the turn reasoned before producing nothing", () => {
		// Reasoning does not make a turn non-empty -- thinking at length and
		// then saying nothing and calling nothing is the case worth seeing --
		// but it is what separates that from a turn that produced literally
		// nothing, so the count rides along.
		const state = new MessageTranslatorState()
		agentEvent({ type: "content_end", contentType: "reasoning", reasoning: "  weighing it up  " } as AgentEvent, state)

		const rows = emptyTurnRows(state)
		expect(rows).toHaveLength(1)
		expect(JSON.parse(rows[0].text ?? "{}").reasoningChars).toBe("weighing it up".length)
	})

	it("stays quiet when the turn said something", () => {
		const state = new MessageTranslatorState()
		agentEvent({ type: "content_end", contentType: "text", text: "here is the plan" } as AgentEvent, state)

		expect(emptyTurnRows(state)).toHaveLength(0)
	})

	it("stays quiet when the turn called a tool", () => {
		// The 22-token turn that started this: no prose at all, one tool call.
		// It is not an empty turn -- the tool row is its trace.
		const state = new MessageTranslatorState()
		agentEvent({ type: "content_end", contentType: "tool", toolName: "read_files", toolCallId: "c1" } as AgentEvent, state)

		expect(emptyTurnRows(state)).toHaveLength(0)
	})

	it("does not carry one iteration's output into the next", () => {
		// `iteration_start` resets the counters. Without that, one talkative
		// turn would suppress the row for every silent turn after it.
		const state = new MessageTranslatorState()
		agentEvent({ type: "content_end", contentType: "text", text: "here is the plan" } as AgentEvent, state)
		expect(emptyTurnRows(state)).toHaveLength(0)

		agentEvent({ type: "iteration_start" } as AgentEvent, state)
		expect(emptyTurnRows(state)).toHaveLength(1)
	})

	it("counts a denied tool call as something the turn did", () => {
		// A call the user refused still leaves a row on screen, so the turn is
		// not empty. Counted before the denial branch for that reason.
		const state = new MessageTranslatorState()
		state.recordDeniedToolApproval("c1", "read_files", "user denied")
		agentEvent({ type: "content_end", contentType: "tool", toolName: "read_files", toolCallId: "c1" } as AgentEvent, state)

		expect(emptyTurnRows(state)).toHaveLength(0)
	})
})

// ---------------------------------------------------------------------------
// A checklist sent out of habit
// ---------------------------------------------------------------------------

// The checklist is gone (4.100.292): core reads a habitual `task_progress`
// onto the board, which reaches the panel as `task_graph`. No checklist row
// is drawn from the tool input any more.
describe("translateSessionEvent — a task_progress on a tool call", () => {
	it("draws no checklist row", () => {
		const state = new MessageTranslatorState()
		for (const event of [
			{
				type: "content_start",
				contentType: "tool",
				toolName: "editor",
				toolCallId: "call-1",
				input: { path: "a.py", task_progress: "- [x] Read the file\n- [ ] Fix the loop" },
			},
			{ type: "content_end", contentType: "tool", toolName: "editor", toolCallId: "call-1" },
		]) {
			const result = translateSessionEvent(
				{ type: "agent_event", payload: { sessionId: "session-1", event: event as AgentEvent } },
				state,
			)
			expect(result.messages.some((message) => message.say === ("task_progress" as ClineMessage["say"]))).toBe(false)
		}
	})
})

describe("spawnBatchMembers", () => {
	it("reads `prompt` as the task where `task` is missing, as the tool does", () => {
		// 2026-11-30: the card showed `{name, prompt}` as a task the tool refused.
		expect(spawnTaskText({ name: "probe", prompt: "list tools" })).toBe("list tools")
		expect(spawnTaskText({ task: "the task", prompt: "other" })).toBe("the task")
		expect(spawnTaskText({ name: "probe" })).toBeUndefined()
		expect(
			spawnBatchMembers({
				agents: [
					{ name: "a", prompt: "one" },
					{ name: "b", task: "two" },
				],
			}),
		).toEqual([
			{ name: "a", task: "one" },
			{ name: "b", task: "two" },
		])
	})

	it("reads agents sent as text, with the call's other fields run on after the list", () => {
		// pandorum 2026-09-23 (5rybo): `agents` arrived as this string, twice.
		const members = spawnBatchMembers({
			agents: '[{"name": "CV-1", "task": "a"}, {"type": "code-verifier", "task": "b"}], "merge": true',
		})
		expect(members).toEqual([
			{ name: "CV-1", task: "a" },
			{ name: "code-verifier", task: "b" },
		])
	})

	it("gives a swarm of one task, a stated number of times, a row per agent", () => {
		expect(spawnBatchMembers({ merge: true, count: 3, task: "t", name: "CV" })).toEqual([
			{ name: "CV-1", task: "t" },
			{ name: "CV-2", task: "t" },
			{ name: "CV-3", task: "t" },
		])
	})

	it("gives an entry with a count a row per agent, named as the tool names them", () => {
		expect(
			spawnBatchMembers({
				agents: [
					{ type: "code-verifier", task: "a", count: 2 },
					{ name: "solo", task: "b" },
				],
			}),
		).toEqual([
			{ name: "code-verifier-1", task: "a" },
			{ name: "code-verifier-2", task: "a" },
			{ name: "solo", task: "b" },
		])
	})

	it("names same-named entries apart, as the tool renames them", () => {
		expect(
			spawnBatchMembers({
				agents: [
					{ name: "review", task: "a" },
					{ name: "review", task: "b" },
					{ name: "solo", task: "c" },
				],
			}),
		).toEqual([
			{ name: "review-1", task: "a" },
			{ name: "review-2", task: "b" },
			{ name: "solo", task: "c" },
		])
	})

	it('leaves count: "max" and a lone agent to one row', () => {
		expect(spawnBatchMembers({ merge: true, count: "max", task: "t" })).toBeUndefined()
		expect(spawnBatchMembers({ task: "t" })).toBeUndefined()
	})
})

describe("a sub-agent's compaction count", () => {
	const send = (state: MessageTranslatorState, event: Record<string, unknown>) =>
		translateSessionEvent(
			{ type: "agent_event", payload: { sessionId: "session-1", event: event as unknown as AgentEvent } },
			state,
		).messages
	const counted = {
		compactions: 3,
		compactionsByCause: { auto: 1, pressure: 2 },
		lastCompaction: { cause: "pressure", tokensBefore: 60000, tokensAfter: 21000 },
	}

	it("lands on the agent's row beside its tool count", () => {
		const state = new MessageTranslatorState()
		send(state, {
			type: "content_start",
			contentType: "tool",
			toolName: "spawn_agent",
			toolCallId: "call-1",
			input: { task: "look" },
		})
		const messages = send(state, {
			type: "content_update",
			contentType: "tool",
			toolName: "spawn_agent",
			toolCallId: "call-1",
			update: { toolCalls: 4, ...counted },
		})
		expect(state.getSpawnAgentItems()[0]).toMatchObject({ toolCalls: 4, ...counted })
		const status = JSON.parse(messages.find((message) => message.say === "subagent")?.text ?? "{}")
		expect(status.compactions).toBe(3)
	})

	it("lands on a batch member's own row, and a configured agent's", () => {
		const state = new MessageTranslatorState()
		send(state, {
			type: "content_start",
			contentType: "tool",
			toolName: "spawn_agent",
			toolCallId: "call-2",
			input: {
				agents: [
					{ name: "one", task: "a" },
					{ name: "two", task: "b" },
				],
			},
		})
		send(state, {
			type: "content_update",
			contentType: "tool",
			toolName: "spawn_agent",
			toolCallId: "call-2",
			update: { member: 1, ...counted },
		})
		const [first, second] = state.getSpawnAgentItems()
		expect(first?.compactions).toBeUndefined()
		expect(second).toMatchObject(counted)

		const configured = new MessageTranslatorState()
		send(configured, {
			type: "content_start",
			contentType: "tool",
			toolName: "subagent_reviewer",
			toolCallId: "call-3",
			input: { task: "review" },
		})
		send(configured, {
			type: "content_update",
			contentType: "tool",
			toolName: "subagent_reviewer",
			toolCallId: "call-3",
			update: counted,
		})
		expect(configured.getSpawnAgentItems()[0]).toMatchObject(counted)
	})

	// The row is a saved say:"subagent" message: what it carries is what a
	// reopened task shows.
	it("is kept in the finished status message the task history saves", () => {
		const state = new MessageTranslatorState()
		send(state, {
			type: "content_start",
			contentType: "tool",
			toolName: "spawn_agent",
			toolCallId: "call-4",
			input: { task: "look" },
		})
		send(state, {
			type: "content_update",
			contentType: "tool",
			toolName: "spawn_agent",
			toolCallId: "call-4",
			update: counted,
		})
		const messages = send(state, {
			type: "content_end",
			contentType: "tool",
			toolName: "spawn_agent",
			toolCallId: "call-4",
			output: { text: "done", usage: { inputTokens: 1, outputTokens: 1 } },
		})
		const saved = messages.find((message) => message.say === "subagent" && message.partial === false)
		const reloaded = JSON.parse(JSON.parse(JSON.stringify(saved)).text)
		expect(reloaded.items[0]).toMatchObject({ status: "completed", ...counted })
	})

	it("ignores a cause it does not know", () => {
		const entry = { compactions: 0 } as SubagentStatusItem
		applySubagentCompactions(entry, {
			compactionsByCause: { auto: 1, bogus: 4 },
			lastCompaction: { cause: "bogus" },
		})
		expect(entry.compactionsByCause).toEqual({ auto: 1 })
		expect(entry.lastCompaction).toBeUndefined()
	})
})

describe("the teammates' row", () => {
	const progress = (teammates: unknown[]) =>
		({
			type: "team_progress",
			payload: { sessionId: "session-1", teamName: "team", lifecycle: {}, summary: {}, teammates },
		}) as unknown as CoreSessionEvent
	const helper = (overrides: Record<string, unknown> = {}) => ({
		agentId: "helper",
		role: "teammate",
		description: "reviews code",
		status: "running",
		activity: {
			toolCalls: 12,
			compactions: 2,
			compactionsByCause: { auto: 1, pressure: 1 },
			lastCompaction: { cause: "pressure", tokensBefore: 60000, tokensAfter: 20000 },
		},
		taskActivity: { toolCalls: 3, compactions: 1, compactionsByCause: { pressure: 1 } },
		...overrides,
	})
	const statusOf = (message: ClineMessage | undefined) => JSON.parse(message?.text ?? "{}")

	it("shows each teammate's life count, with its current task's beside it", () => {
		const state = new MessageTranslatorState()
		const [row] = translateSessionEvent(progress([helper()]), state).messages
		expect(row).toMatchObject({ type: "say", say: "subagent", partial: true })
		const status = statusOf(row)
		expect(status).toMatchObject({ kind: "team", status: "running", toolCalls: 12, compactions: 2 })
		expect(status.items[0]).toMatchObject({
			agentName: "helper",
			prompt: "reviews code",
			status: "running",
			toolCalls: 12,
			compactions: 2,
			compactionsByCause: { auto: 1, pressure: 1 },
			lastCompaction: { cause: "pressure", tokensBefore: 60000, tokensAfter: 20000 },
			lastTask: { toolCalls: 3, compactions: 1, compactionsByCause: { pressure: 1 } },
		})
		// Clear of the sub-agents' indexes, which the strip keys agents by.
		expect(status.items[0].index).toBeGreaterThan(1000)
	})

	it("shows the seed and temperature a teammate was spawned with", () => {
		const state = new MessageTranslatorState()
		const sampling = { seed: 2847193, seedRandom: true, temperature: 0.713, temperatureBase: 0.7, temperatureRange: 2 }
		const [row] = translateSessionEvent(progress([helper({ sampling })]), state).messages
		expect(statusOf(row).items[0].sampling).toEqual(sampling)
	})

	// Its stop and restart in the working-agents strip, as a sub-agent's.
	it("carries a running teammate's stop id, and none once it is idle", () => {
		const state = new MessageTranslatorState()
		const cancelId = "session-1::teammate:helper"
		const [running] = translateSessionEvent(progress([helper({ cancelId })]), state).messages
		expect(statusOf(running).items[0].cancelId).toBe(cancelId)
		const [idle] = translateSessionEvent(progress([helper({ status: "idle" })]), state).messages
		expect(statusOf(idle).items[0].cancelId).toBeUndefined()
	})

	it("says nothing when nothing it shows has changed", () => {
		const state = new MessageTranslatorState()
		translateSessionEvent(progress([helper()]), state)
		expect(translateSessionEvent(progress([helper()]), state).messages).toEqual([])
		const [updated] = translateSessionEvent(
			progress([helper({ activity: { toolCalls: 13, compactions: 2 } })]),
			state,
		).messages
		expect(statusOf(updated).items[0].toolCalls).toBe(13)
	})

	// One row updated in place while a teammate works; once all are idle, the
	// next change opens a new row where the conversation is.
	it("keeps its row while a teammate runs, and starts a new one after", () => {
		const state = new MessageTranslatorState()
		const [first] = translateSessionEvent(progress([helper()]), state).messages
		state.reset()
		const [second] = translateSessionEvent(progress([helper({ status: "idle" })]), state).messages
		expect(second?.ts).toBe(first?.ts)
		expect(second?.partial).toBe(false)
		expect(statusOf(second).items[0].status).toBe("completed")
		state.reset()
		const [third] = translateSessionEvent(
			progress([helper({ status: "idle", activity: { toolCalls: 20, compactions: 3 } })]),
			state,
		).messages
		expect(third?.ts).not.toBe(first?.ts)
		expect(statusOf(third).items[0].index).toBe(statusOf(first).items[0].index)
	})

	it("draws nothing for a team with no teammates", () => {
		expect(translateSessionEvent(progress([]), new MessageTranslatorState()).messages).toEqual([])
	})
})

describe("persisted display-only errors", () => {
	it("restores a failed task with error recovery UI, not completion UI", () => {
		const messages: MessageWithMetadata[] = [
			{ role: "user", content: "hi" },
			{ role: "assistant", content: "API key expired.", metadata: { displayOnly: true, displayRole: "error" } },
		]
		const rendered = sdkMessagesToClineMessages(messages)
		expect(rendered.at(-1)).toMatchObject({ type: "ask", ask: "api_req_failed" })
		expect(rendered.at(-1)?.text).toContain("API key expired")
		expect(rendered.some((message) => message.say === "completion_result" || message.ask === "completion_result")).toBe(false)
	})
})

// Session 1792839340096_0rlyv: three of four edits refused, every card the same.
describe("an edit's card carries what the editor answered", () => {
	const refusal =
		"Editor operation failed: No replacement performed: text not found in c:\\repo\\manic_miner.html. The first 287 character(s) do match, on line 93, and diverge there."
	const endEdit = (output: unknown, error?: string) => {
		const state = new MessageTranslatorState()
		const input = { file_path: "/src/app.ts", old_text: "return false", new_text: "return true" }
		translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "s",
					event: {
						type: "content_start",
						contentType: "tool",
						toolName: "editor",
						toolCallId: "c1",
						input,
					} as AgentEvent,
				},
			},
			state,
		)
		const end = translateSessionEvent(
			{
				type: "agent_event",
				payload: {
					sessionId: "s",
					event: {
						type: "content_end",
						contentType: "tool",
						toolName: "editor",
						toolCallId: "c1",
						output,
						error,
					} as AgentEvent,
				},
			},
			state,
		)
		return JSON.parse(end.messages[0].text ?? "{}")
	}

	it("marks a refused edit as failed, with the editor's own words", () => {
		const tool = endEdit([{ query: "edit:/src/app.ts", result: "", error: refusal, success: false }])
		expect(tool).toMatchObject({ tool: "editedExistingFile", failed: true, report: refusal })
	})

	it("keeps an applied edit's result, not failed", () => {
		const tool = endEdit([
			{ query: "edit:/src/app.ts", result: "Edited /src/app.ts\n-1: return false\n+1: return true", success: true },
		])
		expect(tool.failed).toBeUndefined()
		expect(tool.report).toBe("Edited /src/app.ts\n-1: return false\n+1: return true")
	})

	it("reads a saved session's answer, which is the result's JSON", () => {
		const saved = JSON.stringify({ query: "edit:/src/app.ts", result: "", error: refusal })
		expect(editAnswer(saved)).toEqual({ text: refusal, failed: true })
		const rendered = sdkMessagesToClineMessages([
			{
				role: "assistant",
				content: [
					{
						type: "tool_use",
						id: "c1",
						name: "editor",
						input: { file_path: "/src/app.ts", old_text: "a", new_text: "b" },
					},
				],
			},
			{ role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: saved }] },
		] as unknown as Parameters<typeof sdkMessagesToClineMessages>[0])
		const card = rendered.find((message) => message.say === "tool")
		expect(JSON.parse(card?.text ?? "{}")).toMatchObject({ tool: "editedExistingFile", failed: true, report: refusal })
	})

	it("says nothing on a card the tool has not answered yet", () => {
		expect(endEdit(undefined).report).toBeUndefined()
	})
})

// Asked for 2026-11-14: a grep row showed the pattern and nothing it found.
describe("a tool's generic row carries what the tool answered", () => {
	const end = (toolName: string, input: unknown, output: unknown, error?: string) => {
		const state = new MessageTranslatorState()
		const event = (type: string, extra: Record<string, unknown>) =>
			translateSessionEvent(
				{
					type: "agent_event",
					payload: {
						sessionId: "s",
						event: { type, contentType: "tool", toolName, toolCallId: "g1", ...extra } as AgentEvent,
					},
				},
				state,
			)
		event("content_start", { input })
		return JSON.parse(event("content_end", { output, error }).messages[0].text ?? "{}")
	}
	const grep = { pattern: "currentLevel\\s*[+-]", files: ["manic_miner.html"] }

	it("keeps the matches a grep found", () => {
		const tool = end("grep", grep, [
			{ query: "grep:manic_miner.html", result: "manic_miner.html:82: currentLevel = 1;", success: true },
		])
		expect(tool).toMatchObject({ tool: "grep", answered: true, report: "manic_miner.html:82: currentLevel = 1;" })
		expect(tool.failed).toBeUndefined()
	})

	it("marks a failed awk as failed, with its own words", () => {
		const error = 'awk failed: Unterminated string: a `"` has no closing quote.'
		const tool = end("awk", { program: '{print "', files: ["a.txt"] }, [
			{ query: "awk:a.txt", result: "", error, success: false },
		])
		expect(tool).toMatchObject({ tool: "awk", failed: true, report: error })
	})

	it("clips an answer too long to keep on a row", () => {
		const tool = end("grep", grep, [{ query: "grep", result: "x".repeat(25_000), success: true }])
		expect(tool.report.length).toBeLessThan(20_100)
		expect(tool.report).toContain("5,000 more characters, not shown here.")
	})

	it("keeps what check_file found", () => {
		const tool = end("check_file", { paths: ["manic_miner.html"] }, [
			{ query: "check:manic_miner.html", result: "manic_miner.html: 2 problems\n  line 90: ';' expected", success: true },
		])
		expect(tool).toMatchObject({
			tool: "check_file",
			answered: true,
			report: "manic_miner.html: 2 problems\n  line 90: ';' expected",
		})
	})

	it("puts a tool's note after its result: sed saying why a line came out twice", () => {
		const tool = end("sed", { files: ["a.txt"], script: "2p" }, [
			{ query: "sed:a.txt", result: "a\nb\nb\nc\n", success: true, note: "Line 2 appears twice in this output" },
		])
		expect(tool.report).toBe("a\nb\nb\nc\n\nLine 2 appears twice in this output")
	})

	it("reads text content and its error flag from an MCP-shaped result", () => {
		expect(toolAnswer({ content: [{ type: "text", text: "no server for .ts" }], isError: true })).toEqual({
			text: "no server for .ts",
			failed: true,
		})
	})

	it("keeps the browser's words and drops its screenshot", () => {
		const tool = end("browser", { action: "open", url: "http://localhost/" }, [
			{ type: "text", text: "Loaded http://localhost/ (200)" },
			{ type: "image", data: "iVBORw0KGgo".repeat(500), mediaType: "image/png" },
		])
		expect(tool.report).toBe("Loaded http://localhost/ (200)")
	})

	it("shows nothing for an answer that is only an image", () => {
		const tool = end("generate_image", { prompt: "a cave" }, { type: "image", data: "iVBORw0KGgo".repeat(500) })
		expect(tool.report).toBeUndefined()
		expect(tool.answered).toBeUndefined()
	})

	it("leaves a row the webview draws for itself alone", () => {
		const tool = end("read_files", { files: [{ path: "a.txt" }] }, [{ query: "a.txt", result: "1 | hello", success: true }])
		expect(tool.report).toBeUndefined()
	})

	it("shows it again when the task is reopened", () => {
		const saved = JSON.stringify([{ query: "sed:a.txt", result: "a.txt: 2 lines changed", success: true }])
		const rendered = sdkMessagesToClineMessages([
			{
				role: "assistant",
				content: [
					{ type: "tool_use", id: "s1", name: "sed", input: { script: "s/a/b/", files: ["a.txt"], in_place: true } },
				],
			},
			{ role: "user", content: [{ type: "tool_result", tool_use_id: "s1", content: saved }] },
		] as unknown as Parameters<typeof sdkMessagesToClineMessages>[0])
		const card = rendered.find((message) => message.say === "tool")
		expect(JSON.parse(card?.text ?? "{}")).toMatchObject({ tool: "sed", report: "a.txt: 2 lines changed" })
	})
})
