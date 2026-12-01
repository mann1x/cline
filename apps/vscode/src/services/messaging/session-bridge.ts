/**
 * The session bridge: this window's open conversation, reachable from the
 * hub's chat connectors (Telegram, Discord, ...). Messaging gateway plan,
 * phase 2.
 *
 * The window registers with the hub as a `cerebriline-vscode` client, lists
 * its conversation in its client metadata, and serves `session.host`
 * requests for it:
 * - `send`: the message goes in through the panel's own answer path (as if
 *   typed in the chat); the turn's text and tool calls are reported as
 *   progress in the hub's event names, and the reply is the turn's end.
 *   Its approvals are asked through the hub (`approval.request`), so the chat
 *   gets its approve/deny buttons; its questions go to the chat that sent the
 *   message (`ask_question`). Whichever side answers first wins: an approval
 *   answered in the panel withdraws the chat's.
 * - `abort`: the panel's Cancel.
 *
 * It runs only while a hub runs; the window never starts one for it.
 */

import {
	HOSTED_SESSIONS_METADATA_KEY,
	type HostedSession,
	type HubEventEnvelope,
	SESSION_HOST_CAPABILITY,
	type SessionHostSendResult,
	sessionHostProgressFor,
} from "@cline/shared"
import type { ClineMessage, TurnPhase, TurnState } from "@shared/ExtensionMessage"

/** The connector capability that puts a question to a chat. */
const ASK_QUESTION_CAPABILITY = "ask_question"

export interface BridgeSnapshot {
	sessionId?: string
	phase: TurnPhase
	anchorTs?: number
	messages: ClineMessage[]
	workspaceRoot?: string
	mode: string
}

/** What the bridge needs of the panel. */
export interface BridgePanel {
	snapshot(): BridgeSnapshot
	onTurnPhase(listener: (state: TurnState) => void): () => void
	/** Lead and teammate agent events of the open conversation. */
	onAgentEvent(listener: (event: AgentEventLike, teamRole?: "lead" | "teammate") => void): () => void
	/** The panel's answer path: a message, or an approval's buttons. */
	respond(response: "messageResponse" | "yesButtonClicked" | "noButtonClicked", text?: string): Promise<void>
	cancel(): Promise<void>
}

/** What the bridge needs of the hub connection. */
export interface BridgeHub {
	clientId(): string
	command(
		command: string,
		payload: Record<string, unknown>,
		sessionId?: string,
		options?: { timeoutMs?: number | null },
	): Promise<{ payload?: Record<string, unknown> }>
	subscribe(listener: (event: HubEventEnvelope) => void): () => void
}

export type AgentEventLike = Parameters<typeof sessionHostProgressFor>[0]

const WAITING_PHASES = new Set<TurnPhase>(["awaiting_approval", "awaiting_followup"])
const TURN_PHASES = new Set<TurnPhase>(["streaming", "awaiting_approval"])
/** The panel's turn has ended in one of these. */
const ENDED_PHASES = new Set<TurnPhase>(["completed", "error", "resumable", "idle"])

/** The conversation's title: its first task line. */
export function conversationTitle(messages: readonly ClineMessage[]): string | undefined {
	const task = messages.find((message) => message.type === "say" && message.say === "task")
	const line = task?.text?.trim().split(/\r?\n/, 1)[0]?.trim()
	if (!line) {
		return undefined
	}
	return line.length > 80 ? `${line.slice(0, 79)}…` : line
}

function parseJson(text: string | undefined): Record<string, unknown> | undefined {
	if (!text) return undefined
	try {
		const value = JSON.parse(text)
		return value && typeof value === "object" && !Array.isArray(value) ? value : undefined
	} catch {
		return undefined
	}
}

/** The tool an approval ask is about, and its input, as a chat shows them. */
export function describeApprovalAsk(message: ClineMessage): { toolName: string; input: unknown } | undefined {
	if (message.type !== "ask") return undefined
	switch (message.ask) {
		case "command":
			return { toolName: "run_commands", input: { commands: [message.text ?? ""] } }
		case "tool": {
			const parsed = parseJson(message.text)
			const toolName = typeof parsed?.tool === "string" ? parsed.tool : "tool"
			return { toolName, input: parsed ?? message.text }
		}
		case "use_mcp_server": {
			const parsed = parseJson(message.text)
			const name = [parsed?.serverName, parsed?.toolName].filter((part) => typeof part === "string").join("/")
			return { toolName: name || "mcp_tool", input: parsed?.arguments ?? parsed ?? message.text }
		}
		case "browser_action_launch":
			return { toolName: "browser_action", input: { url: message.text } }
		case "use_subagents":
			return { toolName: "use_subagents", input: parseJson(message.text) ?? message.text }
		default:
			return undefined
	}
}

/** The question a `followup` ask puts, with its options. */
export function describeQuestionAsk(message: ClineMessage): { question: string; options: string[] } | undefined {
	if (message.type !== "ask" || message.ask !== "followup") return undefined
	const parsed = parseJson(message.text)
	const question = typeof parsed?.question === "string" ? parsed.question.trim() : (message.text ?? "").trim()
	if (!question) return undefined
	const options = Array.isArray(parsed?.options)
		? parsed.options.filter((option): option is string => typeof option === "string" && option.trim().length > 0)
		: []
	return { question, options }
}

interface ActiveTurn {
	requestId: string
	sessionId: string
	requesterClientId?: string
	finalText?: string
	finishReason?: string
	iterations?: number
	sawWork: boolean
	finish: () => void
}

export class SessionBridge {
	private readonly disposers: Array<() => void> = []
	private turn?: ActiveTurn
	/** The ask (by ts) whose approval or question is out with the chat. */
	private readonly forwarded = new Map<number, { kind: "approval" | "question"; toolCallId?: string; approvalId?: string }>()
	private lastPublished = ""

	constructor(
		private readonly panel: BridgePanel,
		private readonly hub: BridgeHub,
		private readonly log: (message: string) => void = () => {},
	) {}

	start(): void {
		this.disposers.push(this.hub.subscribe((event) => this.onHubEvent(event)))
		this.disposers.push(this.panel.onTurnPhase((state) => this.onPhase(state)))
		this.disposers.push(
			this.panel.onAgentEvent((event, teamRole) => {
				const turn = this.turn
				if (!turn) return
				if (event.type === "done" && teamRole !== "teammate" && !event.parentAgentId) {
					turn.finalText = event.text
					turn.finishReason = event.reason
					turn.iterations = event.iterations
				}
				for (const progress of sessionHostProgressFor(event, teamRole)) {
					turn.sawWork = true
					void this.hub
						.command("capability.progress", { requestId: turn.requestId, payload: progress }, turn.sessionId)
						.catch(() => undefined)
				}
			}),
		)
		void this.publish(true)
	}

	dispose(): void {
		for (const dispose of this.disposers.splice(0)) dispose()
		this.turn?.finish()
	}

	/** The listing, as client metadata. */
	hostedSessions(): HostedSession[] {
		const snapshot = this.panel.snapshot()
		if (!snapshot.sessionId) return []
		return [
			{
				sessionId: snapshot.sessionId,
				status: WAITING_PHASES.has(snapshot.phase) ? "waiting" : snapshot.phase === "streaming" ? "running" : "idle",
				...(conversationTitle(snapshot.messages) ? { title: conversationTitle(snapshot.messages) } : {}),
				...(snapshot.workspaceRoot ? { workspaceRoot: snapshot.workspaceRoot } : {}),
				updatedAt: snapshot.messages.at(-1)?.ts ?? Date.now(),
				mode: snapshot.mode,
			},
		]
	}

	/** Sends the listing when it changed, or always (`force`: a heartbeat, a reconnect). */
	async publish(force = false): Promise<void> {
		const hostedSessions = this.hostedSessions()
		const key = JSON.stringify(hostedSessions.map(({ updatedAt: _updatedAt, ...rest }) => rest))
		if (!force && key === this.lastPublished) return
		this.lastPublished = key
		await this.hub
			.command("client.update", { metadata: { [HOSTED_SESSIONS_METADATA_KEY]: hostedSessions } })
			.catch((error) => this.log(`session bridge: listing not sent: ${error}`))
	}

	private onHubEvent(event: HubEventEnvelope): void {
		const payload = event.payload ?? {}
		if (event.event === "approval.requested") {
			// Our own approval, now with the hub's id: kept to withdraw it.
			for (const entry of this.forwarded.values()) {
				if (entry.toolCallId && entry.toolCallId === payload.toolCallId) {
					entry.approvalId = typeof payload.approvalId === "string" ? payload.approvalId : undefined
				}
			}
			return
		}
		if (
			event.event !== "capability.requested" ||
			payload.capabilityName !== SESSION_HOST_CAPABILITY ||
			payload.targetClientId !== this.hub.clientId()
		) {
			return
		}
		const requestId = typeof payload.requestId === "string" ? payload.requestId : ""
		const request = (payload.payload ?? {}) as Record<string, unknown>
		if (!requestId) return
		void this.serve(requestId, event.sessionId ?? "", request).then(
			(result) => this.reply(requestId, event.sessionId, { ok: true, payload: result }),
			(error) =>
				this.reply(requestId, event.sessionId, {
					ok: false,
					error: error instanceof Error ? error.message : String(error),
				}),
		)
	}

	private async reply(
		requestId: string,
		sessionId: string | undefined,
		outcome: { ok: boolean; payload?: Record<string, unknown>; error?: string },
	): Promise<void> {
		await this.hub
			.command("capability.respond", { requestId, ...outcome }, sessionId)
			.catch((error) => this.log(`session bridge: reply to ${requestId} not sent: ${error}`))
	}

	private async serve(
		requestId: string,
		sessionId: string,
		request: Record<string, unknown>,
	): Promise<Record<string, unknown>> {
		const snapshot = this.panel.snapshot()
		if (!sessionId || snapshot.sessionId !== sessionId) {
			throw new Error("That conversation is no longer open in its VS Code window.")
		}
		if (request.action === "abort") {
			await this.panel.cancel()
			return { applied: true }
		}
		if (request.action !== "send") {
			throw new Error(`Unknown session.host action: ${String(request.action)}`)
		}
		const prompt = typeof request.prompt === "string" ? request.prompt : ""
		if (!prompt.trim()) {
			throw new Error("Nothing to send.")
		}
		if (this.turn || TURN_PHASES.has(snapshot.phase)) {
			// A turn runs: the panel queues it, as a message typed now would be.
			await this.panel.respond("messageResponse", prompt)
			return { queued: true } satisfies SessionHostSendResult
		}
		return await this.runTurn(requestId, sessionId, prompt, request)
	}

	private async runTurn(
		requestId: string,
		sessionId: string,
		prompt: string,
		request: Record<string, unknown>,
	): Promise<Record<string, unknown>> {
		let finish!: () => void
		const ended = new Promise<void>((resolve) => {
			finish = resolve
		})
		const turn: ActiveTurn = {
			requestId,
			sessionId,
			requesterClientId: typeof request.requesterClientId === "string" ? request.requesterClientId : undefined,
			sawWork: false,
			finish,
		}
		this.turn = turn
		try {
			await this.panel.respond("messageResponse", prompt)
			await ended
			const result: SessionHostSendResult = {
				result: {
					text: turn.finalText ?? lastAssistantText(this.panel.snapshot().messages),
					...(turn.finishReason ? { finishReason: turn.finishReason } : {}),
					...(turn.iterations !== undefined ? { iterations: turn.iterations } : {}),
				},
			}
			return result as Record<string, unknown>
		} finally {
			if (this.turn === turn) this.turn = undefined
			void this.publish()
		}
	}

	private onPhase(state: TurnState): void {
		void this.publish()
		this.withdrawAnswered(state)
		const turn = this.turn
		if (!turn) return
		if (state.phase === "streaming") {
			turn.sawWork = true
			return
		}
		const snapshot = this.panel.snapshot()
		const anchor =
			state.anchorTs !== undefined ? snapshot.messages.find((message) => message.ts === state.anchorTs) : undefined
		if (state.phase === "awaiting_approval" && anchor) {
			void this.forwardApproval(turn, anchor)
			return
		}
		if (state.phase === "awaiting_followup") {
			const question = anchor ? describeQuestionAsk(anchor) : undefined
			if (anchor && question && turn.requesterClientId) {
				void this.forwardQuestion(turn, anchor, question)
				return
			}
			// Waiting on the user with nothing a chat can answer: the turn is over.
			if (turn.sawWork) turn.finish()
			return
		}
		if (ENDED_PHASES.has(state.phase) && turn.sawWork) {
			turn.finish()
		}
	}

	/** An approval the panel answered while the chat still had it: taken back. */
	private withdrawAnswered(state: TurnState): void {
		for (const [ts, entry] of this.forwarded) {
			if (ts === state.anchorTs && WAITING_PHASES.has(state.phase)) continue
			this.forwarded.delete(ts)
			if (entry.kind === "approval" && entry.approvalId) {
				void this.hub
					.command("approval.respond", {
						approvalId: entry.approvalId,
						approved: false,
						reason: "Answered in VS Code.",
					})
					.catch(() => undefined)
			}
		}
	}

	private stillWaitingOn(ts: number): boolean {
		const snapshot = this.panel.snapshot()
		return WAITING_PHASES.has(snapshot.phase) && snapshot.anchorTs === ts
	}

	private async forwardApproval(turn: ActiveTurn, ask: ClineMessage): Promise<void> {
		if (this.forwarded.has(ask.ts)) return
		const described = describeApprovalAsk(ask)
		if (!described) return
		const toolCallId = `vscode-${ask.ts}`
		this.forwarded.set(ask.ts, { kind: "approval", toolCallId })
		try {
			const reply = await this.hub.command(
				"approval.request",
				{ sessionId: turn.sessionId, toolCallId, toolName: described.toolName, input: described.input },
				turn.sessionId,
				{ timeoutMs: null },
			)
			if (!this.stillWaitingOn(ask.ts)) return
			this.forwarded.delete(ask.ts)
			const approved = reply.payload?.approved === true
			const reason = typeof reply.payload?.reason === "string" ? reply.payload.reason : undefined
			await this.panel.respond(approved ? "yesButtonClicked" : "noButtonClicked", approved ? undefined : reason)
		} catch (error) {
			this.forwarded.delete(ask.ts)
			this.log(`session bridge: approval not asked in the chat: ${error}`)
		}
	}

	private async forwardQuestion(
		turn: ActiveTurn,
		ask: ClineMessage,
		question: { question: string; options: string[] },
	): Promise<void> {
		if (this.forwarded.has(ask.ts) || !turn.requesterClientId) return
		this.forwarded.set(ask.ts, { kind: "question" })
		try {
			const reply = await this.hub.command(
				"capability.request",
				{
					sessionId: turn.sessionId,
					capabilityName: ASK_QUESTION_CAPABILITY,
					targetClientId: turn.requesterClientId,
					payload: { args: [question.question, question.options] },
				},
				turn.sessionId,
				{ timeoutMs: null },
			)
			if (!this.stillWaitingOn(ask.ts)) return
			this.forwarded.delete(ask.ts)
			const answer = reply.payload?.result
			if (typeof answer === "string" && answer.trim()) {
				await this.panel.respond("messageResponse", answer)
			}
		} catch (error) {
			this.forwarded.delete(ask.ts)
			this.log(`session bridge: question not asked in the chat: ${error}`)
		}
	}
}

/** The last thing the assistant said, when the turn's own end carried no text. */
export function lastAssistantText(messages: readonly ClineMessage[]): string {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index]
		if (!message) continue
		if (message.type === "say" && (message.say === "completion_result" || message.say === "text") && message.text?.trim()) {
			return message.text
		}
		if (message.type === "ask" && message.ask === "completion_result" && message.text?.trim()) {
			return message.text
		}
		if (message.type === "say" && message.say === "user_feedback") break
	}
	return ""
}
