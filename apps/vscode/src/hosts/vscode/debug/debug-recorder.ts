/**
 * What each debug session has said that cannot be asked for afterwards.
 *
 * The debug adapter protocol answers questions about the paused program
 * (`stackTrace`, `variables`) at any time, but two things exist only as events
 * that go past once: the Debug Console output, and why the program stopped.
 * VS Code's API exposes neither to an extension after the fact. So a tracker
 * registered at activation (`debug-support.ts`) hands every adapter event to
 * this recorder, which keeps a bounded tail of output per session and the
 * last `stopped` event, until the session ends.
 *
 * Cheap on the hot path: every DAP message reaches `message`, including the
 * large `variables` responses, and anything that is not an event returns at
 * the first comparison.
 */

/** The parts of a DAP message read here. */
export interface DapMessage {
	type?: string
	event?: string
	body?: Record<string, unknown>
}

/** The parts of a debug session the collector uses: VS Code's `DebugSession` satisfies it. */
export interface DebugSessionLike {
	readonly id: string
	readonly name: string
	readonly type: string
	readonly configuration?: { readonly request?: string }
	customRequest(command: string, args?: unknown): PromiseLike<unknown>
}

export interface StoppedInfo {
	reason: string
	description?: string
	text?: string
	threadId?: number
	allThreadsStopped?: boolean
}

interface SessionRecord {
	session: DebugSessionLike
	lines: string[]
	/** Lines dropped off the front of `lines`. */
	dropped: number
	/** Output after the last line break, not yet a line. */
	partial: string
	stopped?: StoppedInfo
}

const MAX_LINES = 500
const MAX_LINE_CHARS = 400
/** Output categories that are not console text. */
const SKIPPED_CATEGORIES = new Set(["telemetry"])
// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escapes are what this removes
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*(\u0007|\u001b\\)/g

export class DebugEventRecorder {
	private readonly records = new Map<string, SessionRecord>()

	start(session: DebugSessionLike): void {
		if (!this.records.has(session.id)) {
			this.records.set(session.id, { session, lines: [], dropped: 0, partial: "" })
		}
	}

	end(sessionId: string): void {
		this.records.delete(sessionId)
	}

	knows(sessionId: string): boolean {
		return this.records.has(sessionId)
	}

	/** Every session started since activation and not yet ended, oldest first. */
	sessions(): DebugSessionLike[] {
		return [...this.records.values()].map((record) => record.session)
	}

	message(sessionId: string, message: DapMessage): void {
		if (message?.type !== "event") return
		const record = this.records.get(sessionId)
		if (!record) return
		const body = message.body ?? {}
		switch (message.event) {
			case "output": {
				const category = typeof body.category === "string" ? body.category : "console"
				if (SKIPPED_CATEGORIES.has(category) || typeof body.output !== "string") return
				this.append(record, body.output)
				return
			}
			case "stopped":
				record.stopped = {
					reason: typeof body.reason === "string" ? body.reason : "paused",
					description: typeof body.description === "string" ? body.description : undefined,
					text: typeof body.text === "string" ? body.text : undefined,
					threadId: typeof body.threadId === "number" ? body.threadId : undefined,
					allThreadsStopped: body.allThreadsStopped === true,
				}
				return
			case "continued": {
				// One thread continuing leaves the others paused only when the
				// adapter says so; otherwise the whole program is running.
				const threadId = typeof body.threadId === "number" ? body.threadId : undefined
				if (
					body.allThreadsContinued === false &&
					record.stopped?.threadId !== undefined &&
					threadId !== record.stopped.threadId
				) {
					return
				}
				record.stopped = undefined
				return
			}
			case "terminated":
			case "exited":
				record.stopped = undefined
				return
		}
	}

	stopped(sessionId: string): StoppedInfo | undefined {
		return this.records.get(sessionId)?.stopped
	}

	/** The last `count` lines of output, and how many earlier lines are not in them. */
	output(sessionId: string, count: number): { lines: string[]; earlier: number } {
		const record = this.records.get(sessionId)
		if (!record || count <= 0) {
			return { lines: [], earlier: record ? record.dropped + record.lines.length : 0 }
		}
		const all = record.partial ? [...record.lines, record.partial] : record.lines
		const lines = all.slice(-count)
		return { lines, earlier: record.dropped + all.length - lines.length }
	}

	private append(record: SessionRecord, text: string): void {
		const pieces = (record.partial + text.replace(ANSI, "").replace(/\r\n?/g, "\n")).split("\n")
		record.partial = pieces.pop() ?? ""
		for (const piece of pieces) {
			record.lines.push(piece.length > MAX_LINE_CHARS ? `${piece.slice(0, MAX_LINE_CHARS)}…` : piece)
		}
		if (record.partial.length > MAX_LINE_CHARS * 4) {
			record.lines.push(`${record.partial.slice(0, MAX_LINE_CHARS)}…`)
			record.partial = ""
		}
		const excess = record.lines.length - MAX_LINES
		if (excess > 0) {
			record.lines.splice(0, excess)
			record.dropped += excess
		}
	}
}
