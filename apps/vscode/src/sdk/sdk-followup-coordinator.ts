import { CLINE_ACCOUNT_AUTH_ERROR_MESSAGE } from "@shared/ClineAccount"
import type { ClineMessage, TurnPhase } from "@shared/ExtensionMessage"
import type { Mode } from "@shared/storage/types"
import type { ClineAskResponse } from "@shared/WebviewMessage"
import type { StateManager } from "@/core/storage/StateManager"
import { Logger } from "@/shared/services/Logger"
import type { SdkInteractionCoordinator } from "./sdk-interaction-coordinator"
import type { SdkMessageCoordinator } from "./sdk-message-coordinator"
import type { SdkSessionConfigBuilder } from "./sdk-session-config-builder"
import type { SdkSessionLifecycle } from "./sdk-session-lifecycle"
import type { SdkTaskHistory } from "./sdk-task-history"
import { prepareTaskResumeStartInput } from "./sdk-task-resume"
import type { SdkSessionHost } from "./session-host"
import type { TaskProxy } from "./task-proxy"
import type { VscodeSessionHost } from "./vscode-session-host"

type StartInput = Parameters<VscodeSessionHost["start"]>[0]
type SessionConfig = Awaited<ReturnType<SdkSessionConfigBuilder["build"]>>

/**
 * Sent when the user resumes a task without typing anything: a turn cannot
 * start without a prompt, so the Resume button needs a synthetic one. Never
 * include the original task text here — the model treats it as new
 * instructions and redoes already-completed work (#12975). Hidden from the
 * transcript by isSyntheticUserPrompt via the [TASK RESUMPTION] prefix.
 */
const TASK_RESUMPTION_PROMPT = "[TASK RESUMPTION] Please continue where you left off."

export interface SdkFollowupCoordinatorOptions {
	stateManager: StateManager
	interactions: SdkInteractionCoordinator
	sessions: SdkSessionLifecycle
	messages: SdkMessageCoordinator
	taskHistory: SdkTaskHistory
	sessionConfigBuilder: SdkSessionConfigBuilder
	getTask: () => TaskProxy | undefined
	createTempSessionHost: () => Promise<SdkSessionHost>
	getWorkspaceRoot: () => Promise<string>
	loadInitialMessages: (sessionHost: SdkSessionHost, taskId: string) => Promise<unknown[] | undefined>
	buildStartSessionInput: (config: SessionConfig, input: { cwd: string; mode: Mode }) => StartInput
	resolveContextMentions: (text: string) => Promise<string>
	isClineManagedProviderActive: () => boolean
	emitClineAuthError: () => void
	resetMessageTranslator: () => void
	postStateToWebview: () => Promise<void>
	/** Serializes transcript preparation and session start with rebuilds and displayed-task compaction. */
	runExclusive: (operation: () => Promise<void>) => Promise<void>
	/**
	 * Called when resuming a task fails. askResponse moved the turn phase to
	 * streaming before delegating here, so the failure must move it to a
	 * terminal phase or the footer stays stuck on Thinking/Cancel.
	 */
	onResumeFailed: () => void
	/**
	 * Called when a follow-up ends without starting a turn (the displayed task
	 * changed, or no session could be chosen). Settles the streaming phase that
	 * askResponse pre-set, for the same reason as onResumeFailed.
	 */
	onFollowUpAbandoned: () => void
}

/**
 * How a message typed while the agent is working reaches it.
 *
 * `"queue"` holds the message until the run returns; `"steer"` hands it to the
 * agent at the next turn boundary, where the runtime appends it to the request
 * before the model is called again.
 *
 * Queue is the default: the owner's ruling, 2026-10-11, after steer had been
 * the default since 5e0bd73770 -- a message that cuts into the work in
 * progress is the user's decision, not ours. Both ways to make it are in the
 * chat: Ctrl+Enter sends a message that way, and a queued message has a
 * "send now" button, so the 58-minute run that prompted the steer default
 * (the user watching the model reason down a wrong path, with no way to say
 * so) still has its answer.
 */
function midRunDelivery(sendNow: boolean | undefined): "queue" | "steer" {
	return sendNow ? "steer" : "queue"
}

export class SdkFollowupCoordinator {
	constructor(private readonly options: SdkFollowupCoordinatorOptions) {}

	async askResponse(
		prompt?: string,
		images?: string[],
		files?: string[],
		askResponse?: ClineAskResponse,
		turnPhaseAtSubmit?: TurnPhase,
		sendNow?: boolean,
	): Promise<void> {
		if (this.options.interactions.resolvePendingToolApproval(prompt, askResponse, images, files)) {
			return
		}

		if (this.options.interactions.resolvePendingAskQuestion(prompt)) {
			return
		}

		const activeSession = this.options.sessions.getActiveSession()
		const task = this.options.getTask()
		const submittedDuringActiveTurn = turnPhaseAtSubmit === "streaming" || turnPhaseAtSubmit === "awaiting_approval"
		if (activeSession && (activeSession.isRunning || submittedDuringActiveTurn)) {
			await this.queueToActiveSession(activeSession, task?.taskId, prompt, images, files, sendNow)
			return
		}

		await this.options.runExclusive(async () => {
			// Task navigation and follow-up selection share this rebuild boundary.
			// Still recheck logical identity because navigation may have completed
			// before this operation acquired the boundary.
			// Compare by taskId: reloading the same task allocates a new TaskProxy,
			// and the user's follow-up should survive that.
			if (task && this.options.getTask()?.taskId !== task.taskId) {
				await this.abandonFollowUp(
					`askResponse: Task changed while waiting to resume ${task.taskId}; cancelling follow-up`,
				)
				return
			}

			const currentSession = this.options.sessions.getActiveSession()
			if (currentSession && (currentSession.isRunning || submittedDuringActiveTurn)) {
				await this.queueToActiveSession(currentSession, task?.taskId, prompt, images, files, sendNow)
				return
			}

			// Stopping a turn keeps the session alive, so a matching idle
			// session is continued in place — mirroring the CLI, which reuses
			// the live session after an abort. Rebuilding from task history is
			// reserved for tasks without a live session (opened from history,
			// extension host reload).
			if (currentSession && (!task || currentSession.sessionId === task.taskId)) {
				await this.continueIdleSession(currentSession, prompt, images, files)
				return
			}

			if (task) {
				Logger.log(`[SdkController] askResponse: Resuming task ${task.taskId} before follow-up`)
				await this.tryResumeSessionFromTask(task, prompt, images, files)
				return
			}

			Logger.error("[SdkController] askResponse: No active session")
			await this.abandonFollowUp("askResponse: No active session to receive the follow-up")
		})
	}

	/** Queue a follow-up onto a session whose turn is still running. */
	private async queueToActiveSession(
		activeSession: NonNullable<ReturnType<SdkSessionLifecycle["getActiveSession"]>>,
		displayedTaskId: string | undefined,
		prompt?: string,
		images?: string[],
		files?: string[],
		sendNow?: boolean,
	): Promise<void> {
		const { sessionId } = activeSession
		const delivery = midRunDelivery(sendNow)
		Logger.log(`[SdkController] Session is running - follow-up joins session ${sessionId} as "${delivery}"`)

		// The submitted turn phase is authoritative when the lifecycle flag is
		// briefly stale. Keep passive rebuilds behind the active turn while mention
		// resolution runs. Core owns the queue: it shows the prompt in the webview
		// at once, and a later session rebuild carries the queue over.
		this.options.sessions.setRunning(true)
		const resolvedPrompt = prompt ? await this.options.resolveContextMentions(prompt) : ""
		if (displayedTaskId && this.options.getTask()?.taskId !== displayedTaskId) {
			await this.abandonFollowUp(`Task changed while resolving a follow-up for ${displayedTaskId}; cancelling follow-up`)
			return
		}

		const currentSession = this.options.sessions.getActiveSession()
		if (!currentSession || (displayedTaskId && currentSession.sessionId !== displayedTaskId)) {
			await this.abandonFollowUp("askResponse: Session ended before the follow-up could be queued")
			return
		}
		this.options.sessions.fireAndForgetSend(
			currentSession.sdkHost,
			currentSession.sessionId,
			resolvedPrompt,
			images,
			files,
			delivery,
		)
	}

	/**
	 * Continue a live idle session in place instead of tearing it down and
	 * rebuilding it from task history. A bare resume (no user content) sends
	 * the synthetic resumption prompt without echoing a user bubble;
	 * user-provided content is echoed and sent as-is. If the session's abort
	 * is still settling, the runtime auto-queues the send and drains it once
	 * the abort completes.
	 */
	private async continueIdleSession(
		activeSession: NonNullable<ReturnType<SdkSessionLifecycle["getActiveSession"]>>,
		prompt?: string,
		images?: string[],
		files?: string[],
	): Promise<void> {
		const { sdkHost, sessionId } = activeSession
		Logger.log(`[SdkController] Continuing idle session for follow-up: ${sessionId}`)

		this.options.sessions.setRunning(true)
		// Bump the epoch before echoing the bubble, as resumeSessionFromTask does.
		// Echoed first, the bubble would carry the old epoch while a state snapshot
		// built moments later carries the new one; that snapshot replaces the
		// webview transcript wholesale, and the bubble's stale-epoch copies are
		// then dropped for good.
		this.options.resetMessageTranslator()
		if (prompt?.trim() || images?.length || files?.length) {
			this.emitUserFeedback(sessionId, prompt, images, files)
		}

		const effectivePrompt = prompt?.trim() || TASK_RESUMPTION_PROMPT
		const resolvedPrompt = await this.options.resolveContextMentions(effectivePrompt)
		this.options.sessions.fireAndForgetSend(sdkHost, sessionId, resolvedPrompt, images, files)
	}

	/**
	 * A turn nobody typed, for something that happened while the conversation
	 * was idle (a pipeline run ended). Only for `sessionId` while it is the
	 * conversation on screen and no turn is running: during a turn the news
	 * reaches the model with the next tool results, and a conversation the
	 * person left has it with their next message there. The person sees why
	 * it woke in an info row; the prompt is not shown as theirs. Returns
	 * whether it woke.
	 */
	async wakeIdleSession(
		sessionId: string,
		wake: {
			notice: string
			prompt: string
			/**
			 * Moves the turn phase to "streaming", as a sent message does: the
			 * footer shows the turn working, and a message typed meanwhile is
			 * queued instead of the send button being blocked.
			 */
			onStart?: () => void
		},
	): Promise<boolean> {
		let woke = false
		await this.options.runExclusive(async () => {
			const session = this.options.sessions.getActiveSession()
			if (!session || session.sessionId !== sessionId || session.isRunning) {
				Logger.log(
					`[SdkController] wake for ${sessionId} skipped: ${!session || session.sessionId !== sessionId ? "not the conversation on screen" : "a turn is running"}`,
				)
				return
			}
			this.options.sessions.setRunning(true)
			wake.onStart?.()
			this.options.resetMessageTranslator()
			await this.options.postStateToWebview()
			const row: ClineMessage = { ts: Date.now(), type: "say", say: "info", text: wake.notice, partial: false }
			this.options.messages.appendAndEmit([row], { type: "status", payload: { sessionId, status: "running" } })
			this.options.sessions.fireAndForgetSend(session.sdkHost, sessionId, wake.prompt)
			woke = true
		})
		return woke
	}

	/**
	 * The conversation on screen, made live without a turn: for the Board's
	 * Run on a conversation reopened from history and not resumed yet. The
	 * session is rebuilt from history exactly as a follow-up rebuilds it
	 * (same id, same transcript), and then left idle; the next message
	 * continues it in place. Returns the live session's id, or why there is
	 * none.
	 */
	async resumeWithoutTurn(): Promise<{ ok: true; sessionId: string } | { ok: false; line: string }> {
		let outcome: { ok: true; sessionId: string } | { ok: false; line: string } = {
			ok: false,
			line: "Open the conversation to run the pipeline in.",
		}
		await this.options.runExclusive(async () => {
			const task = this.options.getTask()
			const current = this.options.sessions.getActiveSession()
			if (current && (!task || current.sessionId === task.taskId)) {
				outcome = { ok: true, sessionId: current.sessionId }
				return
			}
			if (!task) return
			const taskId = task.taskId
			Logger.log(`[SdkController] Resuming ${taskId} without a turn (Board Run)`)
			try {
				const resumeStart = await prepareTaskResumeStartInput(this.options, taskId)
				if (this.options.getTask()?.taskId !== taskId) {
					outcome = { ok: false, line: "The conversation changed while it was being resumed; nothing was started." }
					return
				}
				const { startResult, sdkHost } = await this.options.sessions.startNewSession({
					...resumeStart,
					interactive: true,
				})
				if (this.options.getTask()?.taskId !== taskId) {
					await this.endStartedResume(sdkHost, startResult.sessionId)
					outcome = { ok: false, line: "The conversation changed while it was being resumed; nothing was started." }
					return
				}
				if (task.taskId !== startResult.sessionId) task.taskId = startResult.sessionId
				// A session is born running (a prompt normally follows at once).
				// None follows here: left running, a run's end found "a turn is
				// running" and did not wake it, and a typed message was queued
				// behind a turn that never came.
				this.options.sessions.setRunning(false)
				this.options.resetMessageTranslator()
				await this.options.postStateToWebview()
				outcome = { ok: true, sessionId: startResult.sessionId }
			} catch (error) {
				Logger.error("[SdkController] Resume without a turn failed:", error)
				outcome = {
					ok: false,
					line: `The conversation could not be resumed: ${error instanceof Error ? error.message : String(error)}`,
				}
			}
		})
		return outcome
	}

	private async tryResumeSessionFromTask(task: TaskProxy, prompt?: string, images?: string[], files?: string[]): Promise<void> {
		try {
			await this.resumeSessionFromTask(task, prompt, images, files)
		} catch (error) {
			if (this.options.getTask()?.taskId !== task.taskId) {
				// Settle the pre-set streaming phase, but do not emit the stale
				// failure into the newly displayed task's transcript.
				await this.abandonFollowUp(`Suppressing resume failure for task no longer displayed: ${task.taskId}`)
				return
			}
			Logger.error("[SdkController] Failed to resume session from task:", error)

			const errorMsg = error instanceof Error ? error.message : String(error)
			const isClineAuth =
				this.options.isClineManagedProviderActive() &&
				(errorMsg.includes(CLINE_ACCOUNT_AUTH_ERROR_MESSAGE) ||
					errorMsg.toLowerCase().includes("missing api key") ||
					errorMsg.toLowerCase().includes("unauthorized"))

			if (isClineAuth) {
				this.options.emitClineAuthError()
			} else {
				this.options.messages.emitSessionEvents(
					[
						{
							ts: Date.now(),
							type: "say",
							say: "error",
							text: `Failed to resume task: ${errorMsg}`,
							partial: false,
						},
					],
					{ type: "status", payload: { sessionId: task.taskId, status: "error" } },
				)
			}
			this.options.onResumeFailed()
			await this.options.postStateToWebview()
		}
	}

	private async resumeSessionFromTask(task: TaskProxy, prompt?: string, images?: string[], files?: string[]): Promise<void> {
		const taskId = task.taskId
		Logger.log(`[SdkController] Resuming session from task: ${taskId}`)

		const historyItem = await this.options.taskHistory.findHistoryItem(taskId)
		const resumeStart = await prepareTaskResumeStartInput(this.options, taskId)
		// Targeting checks below compare by taskId (logical identity): reloading
		// the same task allocates a new TaskProxy and must not cancel the
		// follow-up. Cleanup (endStartedResume) uses object identity instead.
		if (this.options.getTask()?.taskId !== taskId) {
			await this.abandonFollowUp(`Task changed before resume start for ${taskId}; cancelling follow-up`)
			return
		}

		Logger.log(`[SdkController] Resuming with ${resumeStart.initialMessages?.length ?? 0} initial messages`)

		const { startResult, sdkHost } = await this.options.sessions.startNewSession({
			...resumeStart,
			interactive: true,
		})

		if (this.options.getTask()?.taskId !== taskId) {
			await this.endStartedResume(sdkHost, startResult.sessionId)
			await this.abandonFollowUp(`Task changed during resume start for ${taskId}; cancelled follow-up`)
			return
		}

		try {
			if (historyItem) {
				historyItem.ts = Date.now()
				historyItem.modelId = resumeStart.config.modelId
				await this.options.taskHistory.updateTaskHistoryItem(historyItem)
				if (this.options.getTask()?.taskId !== taskId) {
					await this.endStartedResume(sdkHost, startResult.sessionId)
					await this.abandonFollowUp(`Task changed while updating history for ${taskId}; cancelled follow-up`)
					return
				}
			}

			const effectivePrompt = prompt?.trim() || TASK_RESUMPTION_PROMPT
			const resolvedPrompt = await this.options.resolveContextMentions(effectivePrompt)
			if (this.options.getTask()?.taskId !== taskId) {
				await this.endStartedResume(sdkHost, startResult.sessionId)
				await this.abandonFollowUp(`Task changed while resolving mentions for ${taskId}; cancelled follow-up`)
				return
			}

			if (task.taskId !== startResult.sessionId) {
				task.taskId = startResult.sessionId
			}
			this.options.resetMessageTranslator()

			// Echo whenever the user supplied content, including attachment-only
			// resumes, and include the attachments in the bubble. This also keeps the
			// visible transcript aligned with SDK history for edit/regenerate ordinal
			// mapping: a resumption prompt carrying user attachments is counted as a
			// visible user message, a bare resumption prompt is not.
			if (prompt?.trim() || images?.length || files?.length) {
				this.emitUserFeedback(startResult.sessionId, prompt, images, files)
			}

			await this.options.postStateToWebview()
			// Compare against the original taskId: a proxy reloaded from history
			// carries it, while task.taskId may have been reassigned above.
			if (this.options.getTask()?.taskId !== taskId && this.options.getTask() !== task) {
				await this.endStartedResume(sdkHost, startResult.sessionId)
				await this.abandonFollowUp(`Task changed while posting resumed state for ${taskId}; cancelled follow-up`)
				return
			}

			this.options.sessions.fireAndForgetSend(sdkHost, startResult.sessionId, resolvedPrompt, images, files)
		} catch (error) {
			await this.endStartedResume(sdkHost, startResult.sessionId)
			throw error
		}
	}

	private async endStartedResume(sdkHost: SdkSessionHost, sessionId: string): Promise<void> {
		// startNewSession installs the session before resolving. Clear that exact
		// session synchronously, but never stop a replacement session.
		const activeSession = this.options.sessions.getActiveSession()
		if (activeSession?.sdkHost === sdkHost && activeSession.sessionId === sessionId) {
			await this.options.sessions.endActiveSession("followupTargetChanged", { awaitStop: true })
		}
	}

	/** Settle the pre-set streaming phase for a follow-up that started no turn. */
	private async abandonFollowUp(detail: string): Promise<void> {
		Logger.log(`[SdkController] ${detail}`)
		this.options.onFollowUpAbandoned()
		await this.options.postStateToWebview()
	}

	private emitUserFeedback(sessionId: string, prompt?: string, images?: string[], files?: string[]): void {
		const hasPrompt = !!prompt?.trim()
		const hasImages = !!images?.length
		const hasFiles = !!files?.length
		if (!hasPrompt && !hasImages && !hasFiles) {
			return
		}

		const userMessage: ClineMessage = {
			ts: Date.now(),
			type: "say",
			say: "user_feedback",
			text: prompt ?? "",
			images,
			files,
			partial: false,
		}
		this.options.messages.appendAndEmit([userMessage], {
			type: "status",
			payload: { sessionId, status: "running" },
		})
	}
}
