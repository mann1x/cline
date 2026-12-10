import type { TurnPhase, TurnState } from "@shared/ExtensionMessage"

/**
 * Continue the run that was going when the window went away.
 *
 * A Reload Window, a VS Code update, or an extension host that crashed used
 * to leave the conversation list on screen and the run gone: the user had to
 * find the conversation, open it and press Resume (pandorum, 2026-12-08).
 * VS Code 1.150 does this for Copilot's agent sessions
 * (`chat.agentHost.resumeSessionsAfterRestart`); this is the same for ours.
 *
 * While a run goes, a marker in the window's workspace state names its task
 * and says whether it is waiting for the user. The run ending in any way the
 * user can see -- finished, failed, cancelled, a question back to the user --
 * clears it. Shutting down does not: `freeze()` is called first in
 * `deactivate`, so the phases the teardown passes through are not mistaken
 * for the run ending. The next activation in that window finds the marker.
 *
 * What happens then follows VS Code's rule: a run that was working continues
 * by itself, exactly as if Resume had been pressed; one waiting for an
 * approval is reopened and left for the user, since the approval it was
 * waiting for did not survive and nothing should be approved by a restart.
 */

/** `restart`: a reload, update or crash (a recent heartbeat). `always`: also after quitting. */
export type ResumeAfterRestart = "off" | "restart" | "always"

export interface RunMarker {
	taskId: string
	/** Waiting for an approval when last seen. */
	waiting: boolean
	/** Last seen running, ms since epoch. */
	heartbeat: number
	/** Automatic resumes of this task in a row; guards against a resume that crashes the host again. */
	resumes: number
}

export const RUN_MARKER_KEY = "cerebriline.interruptedRun"
/** A heartbeat older than this is a quit, not a restart. */
export const RESTART_WINDOW_MS = 10 * 60_000
export const HEARTBEAT_MS = 60_000
/** After this many automatic resumes in a row without the run ending, only reopen. */
export const MAX_AUTOMATIC_RESUMES = 2

export interface MarkerStore {
	get(): RunMarker | undefined
	set(marker: RunMarker | undefined): void
}

/** What a phase says about the run: still going, waiting for an approval, or over. */
export function phaseMeaning(phase: TurnPhase): "running" | "waiting" | "ended" {
	switch (phase) {
		case "streaming":
			return "running"
		case "awaiting_approval":
			return "waiting"
		default:
			// awaiting_followup (a question back, or a turn ended without a
			// completion), completed, error, resumable (cancelled), idle.
			return "ended"
	}
}

export class RunMarkerTracker {
	private frozen = false
	private timer: ReturnType<typeof setInterval> | undefined
	/** The resume count to carry for a task this activation resumed by itself. */
	private resumedTask: { taskId: string; resumes: number } | undefined

	constructor(
		private readonly store: MarkerStore,
		private readonly now: () => number = Date.now,
	) {}

	/** Follow one phase change of the task on screen. */
	onPhase(state: TurnState, taskId: string | undefined): void {
		if (this.frozen) return
		const meaning = phaseMeaning(state.phase)
		if (meaning === "ended" || !taskId) {
			this.clear()
			return
		}
		const resumes = this.resumedTask?.taskId === taskId ? this.resumedTask.resumes : 0
		this.store.set({ taskId, waiting: meaning === "waiting", heartbeat: this.now(), resumes })
		this.startHeartbeat()
	}

	/** This activation resumed `taskId` by itself, for the `resumes`-th time. */
	noteResumed(taskId: string, resumes: number): void {
		this.resumedTask = { taskId, resumes }
	}

	/** Shutting down: keep the marker as it is. */
	freeze(): void {
		this.frozen = true
		this.stopHeartbeat()
	}

	dispose(): void {
		this.stopHeartbeat()
	}

	private clear(): void {
		this.stopHeartbeat()
		this.resumedTask = undefined
		if (this.store.get()) this.store.set(undefined)
	}

	private startHeartbeat(): void {
		if (this.timer) return
		this.timer = setInterval(() => {
			const marker = this.store.get()
			if (!marker || this.frozen) {
				this.stopHeartbeat()
				return
			}
			this.store.set({ ...marker, heartbeat: this.now() })
		}, HEARTBEAT_MS)
		this.timer.unref?.()
	}

	private stopHeartbeat(): void {
		if (this.timer) clearInterval(this.timer)
		this.timer = undefined
	}
}

export type ResumeDecision =
	| { action: "none" }
	| { action: "reopen"; taskId: string; reason: "waiting" | "repeated" }
	| { action: "resume"; taskId: string; resumes: number }

export function decideResume(marker: RunMarker | undefined, mode: ResumeAfterRestart, now: number): ResumeDecision {
	if (!marker?.taskId || mode === "off") return { action: "none" }
	if (mode === "restart" && now - marker.heartbeat > RESTART_WINDOW_MS) return { action: "none" }
	if (marker.waiting) return { action: "reopen", taskId: marker.taskId, reason: "waiting" }
	if (marker.resumes >= MAX_AUTOMATIC_RESUMES) return { action: "reopen", taskId: marker.taskId, reason: "repeated" }
	return { action: "resume", taskId: marker.taskId, resumes: marker.resumes + 1 }
}

/** The parts of the controller this needs: `SdkController` satisfies it. */
export interface ResumableController {
	showTaskWithId(taskId: string): Promise<unknown>
	onTurnPhase(listener: (state: TurnState) => void): () => void
	readonly task?: {
		readonly taskId: string
		handleWebviewAskResponse(response: "yesButtonClicked"): Promise<void>
	}
	readonly mcpHub?: { readonly isConnecting?: boolean }
}

export interface ResumeOptions {
	controller: ResumableController
	store: MarkerStore
	tracker: RunMarkerTracker
	mode: ResumeAfterRestart
	notify: (message: string) => void
	log: (message: string) => void
	now?: () => number
	/** How long to wait for MCP servers and for the task to open. */
	waitMs?: number
	sleep?: (ms: number) => Promise<void>
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** Act on the marker left by the previous activation of this window, once. */
export async function resumeInterruptedRun(options: ResumeOptions): Promise<ResumeDecision> {
	const { controller, store, tracker, notify, log } = options
	const now = options.now ?? Date.now
	const sleep = options.sleep ?? defaultSleep
	const waitMs = options.waitMs ?? 20_000
	const marker = store.get()
	// One shot: whatever happens next, this marker is not acted on twice.
	if (marker) store.set(undefined)
	const decision = decideResume(marker, options.mode, now())
	if (decision.action === "none") return decision

	// MCP servers reconnect after activation; a run resumed before they are
	// back would be missing their tools for its first request.
	const started = now()
	while (controller.mcpHub?.isConnecting && now() - started < waitMs) await sleep(250)

	let phase: TurnPhase | undefined
	const unsubscribe = controller.onTurnPhase((state) => {
		if (controller.task?.taskId === decision.taskId) phase = state.phase
	})
	try {
		try {
			await controller.showTaskWithId(decision.taskId)
		} catch (error) {
			log(`[resume] could not reopen ${decision.taskId}: ${error instanceof Error ? error.message : String(error)}`)
			return { action: "none" }
		}
		// Opening a task finishes asynchronously; it lands on "resumable"
		// (interrupted) or "completed" (the run had in fact finished).
		const opened = now()
		while (phase === undefined && now() - opened < waitMs) await sleep(100)
		if (controller.task?.taskId !== decision.taskId) {
			log(`[resume] ${decision.taskId} is no longer on screen; not resuming`)
			return { action: "none" }
		}
		if (phase !== "resumable") {
			log(`[resume] ${decision.taskId} opened as ${phase ?? "unknown"}; nothing to resume`)
			return { action: "none" }
		}
		if (decision.action === "reopen") {
			notify(
				decision.reason === "waiting"
					? "Cerebriline reopened the conversation that was waiting for your approval when VS Code restarted. Press Resume Task to continue it."
					: "Cerebriline reopened the conversation that was running when VS Code restarted, without continuing it: it was already resumed automatically twice in a row. Press Resume Task to continue it.",
			)
			return decision
		}
		tracker.noteResumed(decision.taskId, decision.resumes)
		log(`[resume] continuing ${decision.taskId} (automatic resume ${decision.resumes})`)
		// What the Resume Task button does. Not awaited: the answer can hold
		// for the whole turn, and its failures are shown in the conversation.
		controller.task.handleWebviewAskResponse("yesButtonClicked").catch((error: unknown) => {
			log(`[resume] resuming ${decision.taskId} failed: ${error instanceof Error ? error.message : String(error)}`)
		})
		notify("Cerebriline continued the conversation that was running when VS Code restarted.")
		return decision
	} finally {
		unsubscribe()
	}
}
