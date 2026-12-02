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
 * - `start`: like `send`, but replies as soon as the turn has begun, with its
 *   id; `fresh` begins a new conversation in the window. `attach` then
 *   reports the turn, from its start (what happened before the attach was
 *   kept), and replies at its end.
 * - `watch`: waits for a turn begun in the panel itself (typed at the desk)
 *   and replies when one begins, with its prompt; the chat then `attach`es.
 *   This is how a chat bound to the conversation follows it while the user
 *   is away from the desk. One watcher per window; a newer one replaces it.
 *
 * It runs only while a hub runs; the window never starts one for it.
 */

import {
	HOSTED_SESSIONS_METADATA_KEY,
	type HostedSession,
	type HubEventEnvelope,
	SESSION_HOST_CAPABILITY,
	type SessionHostProgress,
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
/** Pictures (data URLs) and files (paths) sent from a chat with a message. */
export interface BridgeMedia {
	images?: string[]
	files?: string[]
}

function mediaOf(request: Record<string, unknown>): BridgeMedia | undefined {
	const strings = (value: unknown) =>
		Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.length > 0) : []
	const images = strings(request.images)
	const files = strings(request.files)
	if (images.length === 0 && files.length === 0) return undefined
	return { ...(images.length ? { images } : {}), ...(files.length ? { files } : {}) }
}

export interface BridgePanel {
	snapshot(): BridgeSnapshot
	onTurnPhase(listener: (state: TurnState) => void): () => void
	/** Lead and teammate agent events of the open conversation. */
	onAgentEvent(listener: (event: AgentEventLike, teamRole?: "lead" | "teammate") => void): () => void
	/** The panel's answer path: a message, or an approval's buttons. */
	respond(
		response: "messageResponse" | "yesButtonClicked" | "noButtonClicked",
		text?: string,
		media?: BridgeMedia,
	): Promise<void>
	cancel(): Promise<void>
	/** Clears the open conversation and begins a new one with `prompt` (not awaited to its end). */
	newTask(prompt: string, media?: BridgeMedia): Promise<void>
	/** The window's recent conversations, newest first (its task history). */
	recent?(): Array<{ sessionId: string; title?: string; updatedAt?: number; workspaceRoot?: string }>
	/** Shows a conversation from the history in the panel. */
	open?(sessionId: string): Promise<void>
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
	turnId: string
	/** The request reporting the turn; unset until a chat attaches. */
	requestId?: string
	sessionId: string
	requesterClientId?: string
	/** Progress from before the attach, sent when it comes. */
	buffered: SessionHostProgress[]
	/** An approval or question phase reached before the attach. */
	deferred?: TurnState
	finalText?: string
	finishReason?: string
	iterations?: number
	sawWork: boolean
	done: boolean
	ended: Promise<void>
	finish: () => void
}

interface Watcher {
	sessionId: string
	requesterClientId?: string
	resolve: (result: Record<string, unknown>) => void
}

/** Progress kept for a turn nobody reports yet; past it, the oldest go. */
const MAX_BUFFERED = 2000
/** How long a fresh conversation may take to get its id. */
/** How many recent conversations a window lists besides the open one. */
const RECENT_LISTED = 10
const FRESH_START_MS = 60_000

/** What the user said last: a desk turn's prompt, as the chat shows it. */
export function lastUserText(messages: readonly ClineMessage[]): string {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index]
		if (message?.type === "say" && (message.say === "user_feedback" || message.say === "task") && message.text?.trim()) {
			return message.text
		}
	}
	return ""
}

export class SessionBridge {
	private readonly disposers: Array<() => void> = []
	private turn?: ActiveTurn
	/** The last turn that ended, for an attach that comes after its end. */
	private lastTurn?: ActiveTurn
	private watcher?: Watcher
	/** The waiting ask a watcher was last handed: never handed twice. */
	private joinedAnchor?: number
	private turnCount = 0
	/** The ask (by ts) whose approval or question is out with the chat. */
	private readonly forwarded = new Map<
		number,
		{ kind: "approval" | "question"; toolCallId?: string; approvalId?: string; sessionId?: string; askedClientId?: string }
	>()
	private lastPublished = ""
	/** When the conversation last changed, for the listing's age. */
	private lastActivity = Date.now()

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
					this.emit(turn, progress)
				}
			}),
		)
		void this.publish(true)
	}

	dispose(): void {
		for (const dispose of this.disposers.splice(0)) dispose()
		this.turn?.finish()
		this.watcher?.resolve({ closed: true })
		this.watcher = undefined
	}

	private newTurn(sessionId: string, requesterClientId?: string, requestId?: string): ActiveTurn {
		let finish!: () => void
		const ended = new Promise<void>((resolve) => {
			finish = resolve
		})
		const turn: ActiveTurn = {
			turnId: `turn-${Date.now()}-${++this.turnCount}`,
			sessionId,
			buffered: [],
			sawWork: false,
			done: false,
			ended,
			finish: () => {
				if (turn.done) return
				turn.done = true
				this.lastTurn = turn
				// Nobody reports it: nothing waits for its end to clear it.
				if (!turn.requestId && this.turn === turn) this.turn = undefined
				finish()
			},
			...(requesterClientId ? { requesterClientId } : {}),
			...(requestId ? { requestId } : {}),
		}
		return turn
	}

	private emit(turn: ActiveTurn, progress: SessionHostProgress): void {
		if (!turn.requestId) {
			if (turn.buffered.length >= MAX_BUFFERED) turn.buffered.shift()
			turn.buffered.push(progress)
			return
		}
		void this.hub
			.command("capability.progress", { requestId: turn.requestId, payload: progress }, turn.sessionId)
			.catch(() => undefined)
	}

	/** The turn's end, as `send` and `attach` reply with it. */
	private turnResult(turn: ActiveTurn): Record<string, unknown> {
		const result: SessionHostSendResult = {
			result: {
				text: turn.finalText ?? lastAssistantText(this.panel.snapshot().messages),
				...(turn.finishReason ? { finishReason: turn.finishReason } : {}),
				...(turn.iterations !== undefined ? { iterations: turn.iterations } : {}),
			},
		}
		return result as Record<string, unknown>
	}

	/** A watcher whose conversation is no longer the open one is told so. */
	private checkWatcher(): void {
		const watcher = this.watcher
		if (!watcher) return
		const open = this.panel.snapshot().sessionId
		if (open && open !== watcher.sessionId) {
			this.watcher = undefined
			watcher.resolve({ closed: true, sessionId: open })
		}
	}

	/** The listing, as client metadata. */
	hostedSessions(): HostedSession[] {
		const snapshot = this.panel.snapshot()
		const closed: HostedSession[] = (this.panel.recent?.() ?? [])
			.filter((entry) => entry.sessionId !== snapshot.sessionId)
			.slice(0, RECENT_LISTED)
			.map((entry) => ({
				sessionId: entry.sessionId,
				status: "closed" as const,
				...(entry.title ? { title: entry.title } : {}),
				...(entry.workspaceRoot ? { workspaceRoot: entry.workspaceRoot } : {}),
				...(entry.updatedAt ? { updatedAt: entry.updatedAt } : {}),
			}))
		if (!snapshot.sessionId) return closed
		return [
			{
				sessionId: snapshot.sessionId,
				status: WAITING_PHASES.has(snapshot.phase) ? "waiting" : snapshot.phase === "streaming" ? "running" : "idle",
				...(conversationTitle(snapshot.messages) ? { title: conversationTitle(snapshot.messages) } : {}),
				...(snapshot.workspaceRoot ? { workspaceRoot: snapshot.workspaceRoot } : {}),
				// A message's ts is not always epoch milliseconds (the SDK panel
				// numbers some); the listing shows its age, so take a real time.
				updatedAt: this.lastActivity,
				mode: snapshot.mode,
			},
			...closed,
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
		const requesterClientId = typeof request.requesterClientId === "string" ? request.requesterClientId : undefined
		const prompt = typeof request.prompt === "string" ? request.prompt : ""
		const media = mediaOf(request)
		if (request.action === "start" && request.fresh === true) {
			return await this.startFresh(prompt, requesterClientId, media)
		}
		if (request.action === "open") {
			return await this.openConversation(sessionId)
		}
		if (!sessionId || snapshot.sessionId !== sessionId) {
			throw new Error("That conversation is no longer open in its VS Code window.")
		}
		switch (request.action) {
			case "abort":
				await this.panel.cancel()
				return { applied: true }
			case "watch":
				return await new Promise<Record<string, unknown>>((resolve) => {
					this.watcher?.resolve({ replaced: true })
					this.watcher = { sessionId, resolve, ...(requesterClientId ? { requesterClientId } : {}) }
					// A turn already under way when the chat binds: it gets that one now.
					this.joinRunningTurn()
				})
			case "attach":
				return await this.attach(requestId, typeof request.turnId === "string" ? request.turnId : "")
			case "send":
			case "start":
				break
			default:
				throw new Error(`Unknown session.host action: ${String(request.action)}`)
		}
		if (!prompt.trim()) {
			throw new Error("Nothing to send.")
		}
		if (this.turn || TURN_PHASES.has(snapshot.phase)) {
			// A turn runs: the panel queues it, as a message typed now would be.
			await this.panel.respond("messageResponse", prompt, media)
			return { queued: true } satisfies SessionHostSendResult
		}
		if (request.action === "start") {
			const turn = this.newTurn(sessionId, requesterClientId)
			this.turn = turn
			await this.panel.respond("messageResponse", prompt, media)
			return { sessionId, turnId: turn.turnId }
		}
		return await this.runTurn(requestId, sessionId, prompt, request)
	}

	/** A recent conversation shown in the panel again; replies once it is open. */
	private async openConversation(sessionId: string): Promise<Record<string, unknown>> {
		const snapshot = this.panel.snapshot()
		if (snapshot.sessionId === sessionId) return { opened: true }
		if (!this.panel.open || !this.panel.recent?.().some((entry) => entry.sessionId === sessionId)) {
			throw new Error("That conversation is not in this VS Code window's history.")
		}
		if (this.turn || TURN_PHASES.has(snapshot.phase) || WAITING_PHASES.has(snapshot.phase)) {
			throw new Error("A task is running in that VS Code window. Wait for it, or stop it there, then try again.")
		}
		await this.panel.open(sessionId)
		const deadline = Date.now() + FRESH_START_MS
		while (this.panel.snapshot().sessionId !== sessionId) {
			if (Date.now() > deadline) {
				throw new Error("The conversation did not open in the VS Code window.")
			}
			await new Promise((resolve) => setTimeout(resolve, 100))
		}
		void this.publish()
		return { opened: true }
	}

	/** A new conversation in this window, begun with `prompt`; replies with its id. */
	private async startFresh(prompt: string, requesterClientId?: string, media?: BridgeMedia): Promise<Record<string, unknown>> {
		if (!prompt.trim()) {
			throw new Error("Nothing to send.")
		}
		const snapshot = this.panel.snapshot()
		if (this.turn || TURN_PHASES.has(snapshot.phase) || WAITING_PHASES.has(snapshot.phase)) {
			throw new Error("A task is running in that VS Code window. Wait for it, or stop it there, then start again.")
		}
		const before = snapshot.sessionId
		const turn = this.newTurn("", requesterClientId)
		this.turn = turn
		try {
			await this.panel.newTask(prompt, media)
			const deadline = Date.now() + FRESH_START_MS
			for (;;) {
				const open = this.panel.snapshot().sessionId
				if (open && open !== before) {
					turn.sessionId = open
					break
				}
				if (Date.now() > deadline) {
					throw new Error("The new conversation did not start in the VS Code window.")
				}
				await new Promise((resolve) => setTimeout(resolve, 100))
			}
		} catch (error) {
			if (this.turn === turn) this.turn = undefined
			throw error
		}
		void this.publish()
		return { sessionId: turn.sessionId, turnId: turn.turnId }
	}

	/** Reports a started turn from its beginning; replies at its end. */
	private async attach(requestId: string, turnId: string): Promise<Record<string, unknown>> {
		const turn = [this.turn, this.lastTurn].find((candidate) => candidate?.turnId === turnId)
		if (!turn) {
			throw new Error("That turn is no longer running in the VS Code window.")
		}
		turn.requestId = requestId
		for (const progress of turn.buffered.splice(0)) {
			this.emit(turn, progress)
		}
		const deferred = turn.deferred
		turn.deferred = undefined
		const now = this.panel.snapshot()
		// Still waiting on it: the desk may have answered in the meantime.
		if (deferred && !turn.done && now.phase === deferred.phase && now.anchorTs === deferred.anchorTs) {
			this.onPhase(deferred)
		}
		try {
			await turn.ended
			return this.turnResult(turn)
		} finally {
			if (this.turn === turn) this.turn = undefined
			void this.publish()
		}
	}

	private async runTurn(
		requestId: string,
		sessionId: string,
		prompt: string,
		request: Record<string, unknown>,
	): Promise<Record<string, unknown>> {
		const turn = this.newTurn(
			sessionId,
			typeof request.requesterClientId === "string" ? request.requesterClientId : undefined,
			requestId,
		)
		this.turn = turn
		try {
			await this.panel.respond("messageResponse", prompt, mediaOf(request))
			await turn.ended
			return this.turnResult(turn)
		} finally {
			if (this.turn === turn) this.turn = undefined
			void this.publish()
		}
	}

	private onPhase(state: TurnState): void {
		this.lastActivity = Date.now()
		void this.publish()
		this.withdrawAnswered(state)
		this.checkWatcher()
		let turn = this.turn
		if (!turn && state.phase === "streaming" && this.watcher) {
			// Typed at the desk, with a chat following: it gets this turn.
			turn = this.startWatchedTurn()
		}
		if (!turn) return
		if (state.phase === "streaming") {
			turn.sawWork = true
			return
		}
		if (!turn.requestId && WAITING_PHASES.has(state.phase)) {
			// Asked before the chat attached: asked again when it does.
			turn.deferred = state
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

	/**
	 * Hands the watcher a turn that is already running: one begun at the desk
	 * before the chat bound (its output from now on, and the approval or
	 * question it waits on), or one a previous watcher never attached to.
	 */
	private joinRunningTurn(): void {
		const watcher = this.watcher
		if (!watcher) return
		const snapshot = this.panel.snapshot()
		if (snapshot.sessionId !== watcher.sessionId) return
		const existing = this.turn
		if (existing) {
			if (existing.requestId || existing.done) return
			this.watcher = undefined
			watcher.resolve({
				started: true,
				sessionId: existing.sessionId,
				turnId: existing.turnId,
				prompt: lastUserText(snapshot.messages),
				joined: true,
			})
			return
		}
		if (!TURN_PHASES.has(snapshot.phase) && !WAITING_PHASES.has(snapshot.phase)) return
		if (WAITING_PHASES.has(snapshot.phase)) {
			// Only an ask a chat can answer, and only once: the end-of-task
			// question was joined, ended at once and joined again (pandorum,
			// 2026-12-01: the last reply posted every 1.5 s).
			if (snapshot.anchorTs === undefined || snapshot.anchorTs === this.joinedAnchor) return
			const anchor = snapshot.messages.find((message) => message.ts === snapshot.anchorTs)
			const answerable =
				snapshot.phase === "awaiting_approval"
					? anchor !== undefined
					: anchor !== undefined && !!describeQuestionAsk(anchor)
			if (!answerable) return
			this.joinedAnchor = snapshot.anchorTs
		}
		const turn = this.startWatchedTurn({ joined: true })
		if (turn && WAITING_PHASES.has(snapshot.phase)) {
			turn.deferred = { phase: snapshot.phase, anchorTs: snapshot.anchorTs, seq: 0 } as TurnState
		}
	}

	private startWatchedTurn(extra: Record<string, unknown> = {}): ActiveTurn | undefined {
		const watcher = this.watcher
		const snapshot = this.panel.snapshot()
		if (!watcher || !snapshot.sessionId || snapshot.sessionId !== watcher.sessionId) return undefined
		this.watcher = undefined
		const turn = this.newTurn(snapshot.sessionId, watcher.requesterClientId)
		turn.sawWork = true
		this.turn = turn
		watcher.resolve({
			started: true,
			sessionId: turn.sessionId,
			turnId: turn.turnId,
			prompt: lastUserText(snapshot.messages),
			...extra,
		})
		return turn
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
			if (entry.kind === "question" && entry.sessionId && entry.askedClientId) {
				// The chat's copy of the question is taken back: its card says so.
				void this.hub
					.command(
						"capability.cancel",
						{
							sessionId: entry.sessionId,
							capabilityName: ASK_QUESTION_CAPABILITY,
							targetClientId: entry.askedClientId,
							reason: "Answered in VS Code.",
						},
						entry.sessionId,
					)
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
		this.forwarded.set(ask.ts, { kind: "question", sessionId: turn.sessionId, askedClientId: turn.requesterClientId })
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
