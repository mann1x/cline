import { HOSTED_SESSIONS_METADATA_KEY, type HubEventEnvelope, SESSION_HOST_CAPABILITY } from "@cline/shared"
import type { ClineMessage, TurnPhase, TurnState } from "@shared/ExtensionMessage"
import { describe, expect, it, vi } from "vitest"
import { type AgentEventLike, type BridgePanel, type BridgeSnapshot, describeApprovalAsk, SessionBridge } from "./session-bridge"

function harness() {
	const snapshot: BridgeSnapshot = {
		sessionId: "s1",
		phase: "completed",
		messages: [{ ts: 1, type: "say", say: "task", text: "Fix the tests\nmore" } as ClineMessage],
		workspaceRoot: "C:\\repo",
		mode: "act",
	}
	const phaseListeners = new Set<(state: TurnState) => void>()
	const agentListeners = new Set<(event: AgentEventLike, role?: "lead" | "teammate") => void>()
	const hubListeners = new Set<(event: HubEventEnvelope) => void>()
	const commands: Array<{ command: string; payload: Record<string, unknown>; sessionId?: string }> = []
	const replies = new Map<string, (payload: Record<string, unknown>) => void>()
	const respond = vi.fn(async (_type: string, _text?: string) => {})
	const cancel = vi.fn(async () => {})
	const newTask = vi.fn(async (_prompt: string) => {})
	const panel: BridgePanel = {
		snapshot: () => snapshot,
		onTurnPhase: (listener) => {
			phaseListeners.add(listener)
			return () => phaseListeners.delete(listener)
		},
		onAgentEvent: (listener) => {
			agentListeners.add(listener)
			return () => agentListeners.delete(listener)
		},
		respond,
		cancel,
		newTask,
	}
	const bridge = new SessionBridge(panel as never, {
		clientId: () => "window-1",
		command: async (command, payload, sessionId) => {
			commands.push({ command, payload, sessionId })
			if (command === "approval.request" || command === "capability.request") {
				return await new Promise((resolve) => replies.set(command, (p) => resolve({ payload: p })))
			}
			return { payload: {} }
		},
		subscribe: (listener) => {
			hubListeners.add(listener)
			return () => hubListeners.delete(listener)
		},
	})
	const setPhase = (phase: TurnPhase, anchorTs?: number) => {
		snapshot.phase = phase
		snapshot.anchorTs = anchorTs
		for (const listener of phaseListeners) listener({ phase, anchorTs, seq: 0 })
	}
	const hubEvent = (event: string, payload: Record<string, unknown>, sessionId = "s1") => {
		for (const listener of hubListeners) listener({ version: "v1", event, payload, sessionId } as HubEventEnvelope)
	}
	const request = (requestId: string, payload: Record<string, unknown>, sessionId = "s1") =>
		hubEvent(
			"capability.requested",
			{ requestId, capabilityName: SESSION_HOST_CAPABILITY, targetClientId: "window-1", payload },
			sessionId,
		)
	const agent = (event: AgentEventLike) => {
		for (const listener of agentListeners) listener(event, "lead")
	}
	const of = (command: string) => commands.filter((entry) => entry.command === command)
	const replyTo = (requestId: string) =>
		commands.find((entry) => entry.command === "capability.respond" && entry.payload.requestId === requestId)?.payload
	return {
		bridge,
		panel,
		snapshot,
		setPhase,
		request,
		hubEvent,
		agent,
		commands,
		of,
		replies,
		respond,
		cancel,
		newTask,
		replyTo,
	}
}

describe("SessionBridge", () => {
	it("lists the open conversation in the client metadata", async () => {
		const h = harness()
		h.bridge.start()
		await vi.waitFor(() => expect(h.of("client.update")).toHaveLength(1))
		const listed = h.of("client.update")[0]?.payload.metadata as Record<string, unknown>
		expect(listed[HOSTED_SESSIONS_METADATA_KEY]).toEqual([
			expect.objectContaining({ sessionId: "s1", title: "Fix the tests", status: "idle", workspaceRoot: "C:\\repo" }),
		])
	})

	it("runs a chat message as a panel turn and reports it in hub event names", async () => {
		const h = harness()
		h.bridge.start()
		h.request("req-1", { action: "send", prompt: "run the tests", requesterClientId: "tg" })
		await vi.waitFor(() => expect(h.respond).toHaveBeenCalledWith("messageResponse", "run the tests", undefined))
		h.setPhase("streaming")
		h.agent({ type: "content_start", contentType: "text", text: "Running" })
		h.agent({ type: "content_start", contentType: "text", text: "Sub", parentAgentId: "lead" })
		h.agent({ type: "done", reason: "completed", text: "All 12 pass.", iterations: 3 })
		h.setPhase("completed")
		await vi.waitFor(() => expect(h.of("capability.respond")).toHaveLength(1))
		expect(h.of("capability.progress").map((entry) => entry.payload)).toEqual([
			{ requestId: "req-1", payload: { event: "assistant.delta", payload: { text: "Running" } } },
		])
		expect(h.of("capability.respond")[0]?.payload).toEqual({
			requestId: "req-1",
			ok: true,
			payload: { result: { text: "All 12 pass.", finishReason: "completed", iterations: 3 } },
		})
	})

	it("hands the panel the pictures and files sent with a chat message", async () => {
		const h = harness()
		h.bridge.start()
		h.request("req-1", {
			action: "send",
			prompt: "what is this?",
			requesterClientId: "tg",
			images: ["data:image/png;base64,AAAA"],
			files: ["C:/x/notes.txt", 7],
		})
		await vi.waitFor(() =>
			expect(h.respond).toHaveBeenCalledWith("messageResponse", "what is this?", {
				images: ["data:image/png;base64,AAAA"],
				files: ["C:/x/notes.txt"],
			}),
		)
	})

	it("queues a message sent while a turn runs, and refuses another conversation", async () => {
		const h = harness()
		h.bridge.start()
		h.snapshot.phase = "streaming"
		h.request("req-1", { action: "send", prompt: "also lint" })
		h.request("req-2", { action: "send", prompt: "x" }, "s9")
		await vi.waitFor(() => expect(h.of("capability.respond")).toHaveLength(2))
		const replies = h.of("capability.respond").map((entry) => entry.payload)
		const queued = replies.find((reply) => reply.requestId === "req-1")
		const refused = replies.find((reply) => reply.requestId === "req-2")
		expect(queued).toEqual({ requestId: "req-1", ok: true, payload: { queued: true } })
		expect(refused).toMatchObject({ requestId: "req-2", ok: false })
		expect(String(refused?.error)).toContain("no longer open")
		expect(h.respond).toHaveBeenCalledTimes(1)
	})

	it("asks a turn's approval in the chat and answers the panel with the decision", async () => {
		const h = harness()
		h.bridge.start()
		h.request("req-1", { action: "send", prompt: "go", requesterClientId: "tg" })
		await vi.waitFor(() => expect(h.respond).toHaveBeenCalled())
		h.setPhase("streaming")
		h.snapshot.messages.push({ ts: 50, type: "ask", ask: "command", text: "npm test" } as ClineMessage)
		h.setPhase("awaiting_approval", 50)
		await vi.waitFor(() => expect(h.of("approval.request")).toHaveLength(1))
		expect(h.of("approval.request")[0]?.payload).toMatchObject({
			sessionId: "s1",
			toolCallId: "vscode-50",
			toolName: "run_commands",
			input: { commands: ["npm test"] },
		})
		h.replies.get("approval.request")?.({ approved: true })
		await vi.waitFor(() => expect(h.respond).toHaveBeenLastCalledWith("yesButtonClicked", undefined))
	})

	it("takes the chat's approval back when the panel answers first", async () => {
		const h = harness()
		h.bridge.start()
		h.request("req-1", { action: "send", prompt: "go" })
		await vi.waitFor(() => expect(h.respond).toHaveBeenCalled())
		h.setPhase("streaming")
		h.snapshot.messages.push({
			ts: 60,
			type: "ask",
			ask: "tool",
			text: '{"tool":"editedExistingFile","path":"a.ts"}',
		} as ClineMessage)
		h.setPhase("awaiting_approval", 60)
		await vi.waitFor(() => expect(h.of("approval.request")).toHaveLength(1))
		h.hubEvent("approval.requested", { approvalId: "ap-1", toolCallId: "vscode-60" })
		h.setPhase("streaming")
		await vi.waitFor(() => expect(h.of("approval.respond")).toHaveLength(1))
		expect(h.of("approval.respond")[0]?.payload).toMatchObject({ approvalId: "ap-1", approved: false })
		h.replies.get("approval.request")?.({ approved: false })
		await new Promise((resolve) => setTimeout(resolve, 0))
		expect(h.respond).toHaveBeenCalledTimes(1)
	})

	it("puts a turn's question to the chat that sent the message", async () => {
		const h = harness()
		h.bridge.start()
		h.request("req-1", { action: "send", prompt: "go", requesterClientId: "tg-client" })
		await vi.waitFor(() => expect(h.respond).toHaveBeenCalled())
		h.setPhase("streaming")
		h.snapshot.messages.push({
			ts: 70,
			type: "ask",
			ask: "followup",
			text: JSON.stringify({ question: "Which branch?", options: ["main", "dev"] }),
		} as ClineMessage)
		h.setPhase("awaiting_followup", 70)
		await vi.waitFor(() => expect(h.of("capability.request")).toHaveLength(1))
		expect(h.of("capability.request")[0]?.payload).toEqual({
			sessionId: "s1",
			capabilityName: "ask_question",
			targetClientId: "tg-client",
			payload: { args: ["Which branch?", ["main", "dev"]] },
		})
		h.replies.get("capability.request")?.({ result: "dev" })
		await vi.waitFor(() => expect(h.respond).toHaveBeenLastCalledWith("messageResponse", "dev"))
		expect(h.of("capability.respond")).toHaveLength(0)
	})

	it("takes the chat's question back when the panel answers first", async () => {
		const h = harness()
		h.bridge.start()
		h.request("req-1", { action: "send", prompt: "go", requesterClientId: "tg-client" })
		await vi.waitFor(() => expect(h.respond).toHaveBeenCalled())
		h.setPhase("streaming")
		h.snapshot.messages.push({
			ts: 71,
			type: "ask",
			ask: "followup",
			text: JSON.stringify({ question: "Which branch?", options: ["main", "dev"] }),
		} as ClineMessage)
		h.setPhase("awaiting_followup", 71)
		await vi.waitFor(() => expect(h.of("capability.request")).toHaveLength(1))
		// Answered at the desk: the turn streams again.
		h.setPhase("streaming")
		await vi.waitFor(() => expect(h.of("capability.cancel")).toHaveLength(1))
		expect(h.of("capability.cancel")[0]?.payload).toEqual({
			sessionId: "s1",
			capabilityName: "ask_question",
			targetClientId: "tg-client",
			reason: "Answered in VS Code.",
		})
	})

	it("stops the panel's turn on abort", async () => {
		const h = harness()
		h.bridge.start()
		h.request("req-1", { action: "abort" })
		await vi.waitFor(() => expect(h.of("capability.respond")).toHaveLength(1))
		expect(h.cancel).toHaveBeenCalledTimes(1)
	})
})

describe("describeApprovalAsk", () => {
	it("names the tool of each approval kind", () => {
		const ask = (kind: string, text: string) => ({ ts: 1, type: "ask", ask: kind, text }) as ClineMessage
		expect(describeApprovalAsk(ask("tool", '{"tool":"newFileCreated","path":"x"}'))?.toolName).toBe("newFileCreated")
		expect(describeApprovalAsk(ask("use_mcp_server", '{"serverName":"gh","toolName":"search"}'))?.toolName).toBe("gh/search")
		expect(describeApprovalAsk(ask("completion_result", "done"))).toBeUndefined()
	})

	it("follows a turn typed at the desk: watch, then attach, with nothing lost in between", async () => {
		const h = harness()
		h.bridge.start()
		h.request("w1", { action: "watch", requesterClientId: "discord-1" })
		await Promise.resolve()
		expect(h.replyTo("w1")).toBeUndefined()
		// Typed at the desk.
		h.snapshot.messages.push({ ts: 2, type: "say", say: "user_feedback", text: "run the tests" } as ClineMessage)
		h.setPhase("streaming")
		await vi.waitFor(() => expect(h.replyTo("w1")).toBeDefined())
		const started = h.replyTo("w1")?.payload as Record<string, unknown>
		expect(started).toEqual(expect.objectContaining({ started: true, sessionId: "s1", prompt: "run the tests" }))
		// Output before the chat attached is kept, an approval is held back.
		h.agent({ type: "content_start", contentType: "text", text: "Running" } as AgentEventLike)
		h.snapshot.messages.push({ ts: 3, type: "ask", ask: "command", text: "npm test" } as ClineMessage)
		h.setPhase("awaiting_approval", 3)
		expect(h.of("capability.progress")).toHaveLength(0)
		expect(h.of("approval.request")).toHaveLength(0)
		h.request("a1", { action: "attach", turnId: started.turnId })
		await vi.waitFor(() => expect(h.of("approval.request")).toHaveLength(1))
		expect(h.of("capability.progress")[0]?.payload).toEqual({
			requestId: "a1",
			payload: { event: "assistant.delta", payload: { text: "Running" } },
		})
		h.replies.get("approval.request")?.({ approved: true })
		await vi.waitFor(() => expect(h.respond).toHaveBeenCalledWith("yesButtonClicked", undefined))
		h.agent({ type: "done", text: "All green", reason: "completed", iterations: 2 } as AgentEventLike)
		h.setPhase("completed")
		await vi.waitFor(() => expect(h.replyTo("a1")).toBeDefined())
		expect(h.replyTo("a1")).toEqual(
			expect.objectContaining({
				ok: true,
				payload: { result: { text: "All green", finishReason: "completed", iterations: 2 } },
			}),
		)
	})

	it("tells a watcher when the window moved to another conversation, and a replaced one", async () => {
		const h = harness()
		h.bridge.start()
		h.request("w1", { action: "watch" })
		await Promise.resolve()
		h.request("w2", { action: "watch" })
		await vi.waitFor(() => expect(h.replyTo("w1")).toBeDefined())
		expect(h.replyTo("w1")?.payload).toEqual({ replaced: true })
		h.snapshot.sessionId = "s2"
		h.setPhase("idle")
		await vi.waitFor(() => expect(h.replyTo("w2")).toBeDefined())
		expect(h.replyTo("w2")?.payload).toEqual({ closed: true, sessionId: "s2" })
	})

	it("starts a fresh conversation in the window and replies with its id", async () => {
		const h = harness()
		h.bridge.start()
		h.newTask.mockImplementation(async () => {
			h.snapshot.sessionId = undefined
			setTimeout(() => {
				h.snapshot.sessionId = "s9"
				h.setPhase("streaming")
			}, 20)
		})
		h.request("f1", { action: "start", fresh: true, prompt: "hello", requesterClientId: "discord-1" }, "new")
		await vi.waitFor(() => expect(h.replyTo("f1")).toBeDefined())
		const reply = h.replyTo("f1")?.payload as Record<string, unknown>
		expect(h.newTask).toHaveBeenCalledWith("hello", undefined)
		expect(reply.sessionId).toBe("s9")
		// Attaching follows it to its end.
		h.request("a1", { action: "attach", turnId: reply.turnId }, "s9")
		h.agent({ type: "done", text: "Hi", reason: "completed", iterations: 1 } as AgentEventLike)
		h.setPhase("completed")
		await vi.waitFor(() => expect(h.replyTo("a1")).toBeDefined())
		expect((h.replyTo("a1")?.payload as { result: { text: string } }).result.text).toBe("Hi")
	})

	it("refuses a fresh conversation while a task runs in the window", async () => {
		const h = harness()
		h.bridge.start()
		h.snapshot.phase = "streaming"
		h.request("f1", { action: "start", fresh: true, prompt: "hello" }, "new")
		await vi.waitFor(() => expect(h.replyTo("f1")).toBeDefined())
		expect(h.replyTo("f1")).toEqual(
			expect.objectContaining({ ok: false, error: expect.stringContaining("A task is running") }),
		)
		expect(h.newTask).not.toHaveBeenCalled()
	})

	it("joins a turn already running at the desk when the chat starts watching, with its pending approval", async () => {
		const h = harness()
		h.bridge.start()
		h.snapshot.messages.push({ ts: 2, type: "say", say: "user_feedback", text: "read instructions.txt" } as ClineMessage)
		h.snapshot.messages.push({ ts: 3, type: "ask", ask: "command", text: "python rc_oracle.py run quick" } as ClineMessage)
		h.snapshot.phase = "awaiting_approval"
		h.snapshot.anchorTs = 3
		h.request("w1", { action: "watch" })
		await vi.waitFor(() => expect(h.replyTo("w1")).toBeDefined())
		const joined = h.replyTo("w1")?.payload as Record<string, unknown>
		expect(joined).toEqual(expect.objectContaining({ started: true, joined: true, prompt: "read instructions.txt" }))
		h.request("a1", { action: "attach", turnId: joined.turnId })
		await vi.waitFor(() => expect(h.of("approval.request")).toHaveLength(1))
		expect(h.of("approval.request")[0]?.payload).toEqual(expect.objectContaining({ toolName: "run_commands" }))
	})

	it("does not join the end-of-task ask, which a chat cannot answer, nor one ask twice", async () => {
		// pandorum, 2026-12-01: a finished task was joined, ended at once and
		// joined again, posting its last reply every 1.5 s.
		const h = harness()
		h.bridge.start()
		h.snapshot.messages.push({ ts: 3, type: "ask", ask: "completion_result", text: "done" } as ClineMessage)
		h.snapshot.phase = "awaiting_followup"
		h.snapshot.anchorTs = 3
		h.request("w1", { action: "watch" })
		await new Promise((resolve) => setTimeout(resolve, 20))
		expect(h.replyTo("w1")).toBeUndefined()
		// An approval is joined once; a second watch on it waits.
		h.snapshot.messages.push({ ts: 4, type: "ask", ask: "command", text: "ls" } as ClineMessage)
		h.snapshot.phase = "awaiting_approval"
		h.snapshot.anchorTs = 4
		h.request("w2", { action: "watch" })
		await vi.waitFor(() => expect(h.replyTo("w2")?.payload).toEqual(expect.objectContaining({ joined: true })))
		const first = h.replyTo("w2")?.payload as Record<string, unknown>
		h.request("a2", { action: "attach", turnId: first.turnId })
		await vi.waitFor(() => expect(h.of("approval.request")).toHaveLength(1))
	})

	it("lists its recent conversations as closed and opens one on request", async () => {
		const h = harness()
		const recent = [
			{ sessionId: "s1", title: "open one" },
			{ sessionId: "old", title: "Fix the build", updatedAt: 5 },
		]
		const open = vi.fn(async (id: string) => {
			h.snapshot.sessionId = id
		})
		Object.assign(h.panel, { recent: () => recent, open })
		h.bridge.start()
		const listed = h.bridge.hostedSessions()
		expect(listed.map((entry) => [entry.sessionId, entry.status])).toEqual([
			["s1", "idle"],
			["old", "closed"],
		])
		h.request("o1", { action: "open" }, "old")
		await vi.waitFor(() => expect(h.replyTo("o1")).toBeDefined())
		expect(open).toHaveBeenCalledWith("old")
		expect(h.replyTo("o1")?.payload).toEqual({ opened: true })
		// Not in the history: refused.
		h.request("o2", { action: "open" }, "nowhere")
		await vi.waitFor(() => expect(h.replyTo("o2")).toBeDefined())
		expect(h.replyTo("o2")?.ok).toBe(false)
	})

	it("lists a real time for the conversation's last change", async () => {
		const h = harness()
		h.snapshot.messages[0] = { ...h.snapshot.messages[0], ts: 42 } as ClineMessage
		const before = Date.now()
		expect(h.bridge.hostedSessions()[0]?.updatedAt).toBeGreaterThanOrEqual(before - 1000)
	})
})
