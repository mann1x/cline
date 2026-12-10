import type { TurnPhase, TurnState } from "@shared/ExtensionMessage"
import { describe, expect, it, vi } from "vitest"
import {
	decideResume,
	MAX_AUTOMATIC_RESUMES,
	type MarkerStore,
	RESTART_WINDOW_MS,
	type RunMarker,
	RunMarkerTracker,
	resumeInterruptedRun,
} from "./resume-after-restart"

function memoryStore(initial?: RunMarker): MarkerStore & { value: RunMarker | undefined } {
	const store = {
		value: initial,
		get: () => store.value,
		set: (marker: RunMarker | undefined) => {
			store.value = marker
		},
	}
	return store
}

const state = (phase: TurnPhase): TurnState => ({ phase, seq: 1 })

describe("RunMarkerTracker", () => {
	it("marks a running task, notes when it waits for an approval, and clears when the run ends", () => {
		const store = memoryStore()
		const tracker = new RunMarkerTracker(store, () => 1000)
		tracker.onPhase(state("streaming"), "t1")
		expect(store.value).toEqual({ taskId: "t1", waiting: false, heartbeat: 1000, resumes: 0 })
		tracker.onPhase(state("awaiting_approval"), "t1")
		expect(store.value?.waiting).toBe(true)
		for (const ended of ["completed", "error", "resumable", "awaiting_followup", "idle"] as TurnPhase[]) {
			tracker.onPhase(state("streaming"), "t1")
			tracker.onPhase(state(ended), "t1")
			expect(store.value, ended).toBeUndefined()
		}
		tracker.dispose()
	})

	it("keeps the marker through the phases a shutdown passes through", () => {
		const store = memoryStore()
		const tracker = new RunMarkerTracker(store, () => 1000)
		tracker.onPhase(state("streaming"), "t1")
		tracker.freeze()
		tracker.onPhase(state("resumable"), "t1")
		tracker.onPhase(state("idle"), undefined)
		expect(store.value?.taskId).toBe("t1")
	})

	it("carries the automatic resume count for the task it resumed, and drops it once the run ends", () => {
		const store = memoryStore()
		const tracker = new RunMarkerTracker(store, () => 1000)
		tracker.noteResumed("t1", 1)
		tracker.onPhase(state("streaming"), "t1")
		expect(store.value?.resumes).toBe(1)
		tracker.onPhase(state("completed"), "t1")
		tracker.onPhase(state("streaming"), "t1")
		expect(store.value?.resumes).toBe(0)
		tracker.dispose()
	})

	it("beats while the run goes", () => {
		vi.useFakeTimers()
		try {
			let clock = 1000
			const store = memoryStore()
			const tracker = new RunMarkerTracker(store, () => clock)
			tracker.onPhase(state("streaming"), "t1")
			clock = 70_000
			vi.advanceTimersByTime(60_000)
			expect(store.value?.heartbeat).toBe(70_000)
			tracker.dispose()
		} finally {
			vi.useRealTimers()
		}
	})
})

describe("decideResume", () => {
	const marker = (over: Partial<RunMarker> = {}): RunMarker => ({
		taskId: "t1",
		waiting: false,
		heartbeat: 1_000_000,
		resumes: 0,
		...over,
	})

	it("resumes a working run after a restart, and only reopens one that waited for an approval", () => {
		expect(decideResume(marker(), "restart", 1_000_000 + 5000)).toEqual({ action: "resume", taskId: "t1", resumes: 1 })
		expect(decideResume(marker({ waiting: true }), "restart", 1_000_000)).toEqual({
			action: "reopen",
			taskId: "t1",
			reason: "waiting",
		})
	})

	it("treats an old heartbeat as a quit unless the setting says always", () => {
		const later = 1_000_000 + RESTART_WINDOW_MS + 1
		expect(decideResume(marker(), "restart", later)).toEqual({ action: "none" })
		expect(decideResume(marker(), "always", later).action).toBe("resume")
	})

	it("does nothing when off or when there is no marker", () => {
		expect(decideResume(marker(), "off", 1_000_000)).toEqual({ action: "none" })
		expect(decideResume(undefined, "always", 1_000_000)).toEqual({ action: "none" })
	})

	it("stops resuming automatically after repeated resumes that never ended", () => {
		expect(decideResume(marker({ resumes: MAX_AUTOMATIC_RESUMES }), "restart", 1_000_000)).toEqual({
			action: "reopen",
			taskId: "t1",
			reason: "repeated",
		})
	})
})

/** A controller whose task opens on `openAs` a moment after it is asked to. */
function fakeController(openAs: TurnPhase, options: { connecting?: boolean; missing?: boolean } = {}) {
	const listeners = new Set<(state: TurnState) => void>()
	const resumed: string[] = []
	const controller = {
		task: undefined as undefined | { taskId: string; handleWebviewAskResponse: (r: "yesButtonClicked") => Promise<void> },
		mcpHub: { isConnecting: options.connecting ?? false },
		onTurnPhase(listener: (state: TurnState) => void) {
			listeners.add(listener)
			return () => listeners.delete(listener)
		},
		async showTaskWithId(taskId: string) {
			if (options.missing) throw new Error(`Task not found in history: ${taskId}`)
			controller.task = {
				taskId,
				handleWebviewAskResponse: async (response) => {
					resumed.push(`${taskId}:${response}`)
				},
			}
			setTimeout(() => {
				for (const listener of listeners) listener(state(openAs))
			}, 5)
			return {}
		},
	}
	return { controller, resumed, listeners }
}

describe("resumeInterruptedRun", () => {
	const recent = (): RunMarker => ({ taskId: "t1", waiting: false, heartbeat: Date.now(), resumes: 0 })

	it("reopens the task and presses Resume, once, and tells the user", async () => {
		const store = memoryStore(recent())
		const tracker = new RunMarkerTracker(store)
		const { controller, resumed, listeners } = fakeController("resumable")
		const notes: string[] = []
		const decision = await resumeInterruptedRun({
			controller,
			store,
			tracker,
			mode: "restart",
			notify: (m) => notes.push(m),
			log: () => {},
		})
		expect(decision).toEqual({ action: "resume", taskId: "t1", resumes: 1 })
		expect(resumed).toEqual(["t1:yesButtonClicked"])
		expect(store.value).toBeUndefined()
		expect(notes[0]).toContain("continued the conversation")
		expect(listeners.size).toBe(0)
		// The resumed run's marker carries the count, so a crash loop stops.
		tracker.onPhase(state("streaming"), "t1")
		expect(store.value?.resumes).toBe(1)
		tracker.dispose()
	})

	it("reopens a run that waited for an approval without continuing it", async () => {
		const store = memoryStore({ ...recent(), waiting: true })
		const { controller, resumed } = fakeController("resumable")
		const notes: string[] = []
		const decision = await resumeInterruptedRun({
			controller,
			store,
			tracker: new RunMarkerTracker(store),
			mode: "restart",
			notify: (m) => notes.push(m),
			log: () => {},
		})
		expect(decision.action).toBe("reopen")
		expect(controller.task?.taskId).toBe("t1")
		expect(resumed).toEqual([])
		expect(notes[0]).toContain("waiting for your approval")
	})

	it("does not press Resume on a task that opens as finished", async () => {
		const store = memoryStore(recent())
		const { controller, resumed } = fakeController("completed")
		const decision = await resumeInterruptedRun({
			controller,
			store,
			tracker: new RunMarkerTracker(store),
			mode: "restart",
			notify: () => {},
			log: () => {},
		})
		expect(decision).toEqual({ action: "none" })
		expect(resumed).toEqual([])
	})

	it("clears the marker and does nothing when the task is gone from history", async () => {
		const store = memoryStore(recent())
		const { controller, resumed } = fakeController("resumable", { missing: true })
		const logs: string[] = []
		const decision = await resumeInterruptedRun({
			controller,
			store,
			tracker: new RunMarkerTracker(store),
			mode: "always",
			notify: () => {},
			log: (m) => logs.push(m),
		})
		expect(decision).toEqual({ action: "none" })
		expect(store.value).toBeUndefined()
		expect(resumed).toEqual([])
		expect(logs[0]).toContain("could not reopen")
	})

	it("waits for MCP servers to connect before resuming, but not forever", async () => {
		const store = memoryStore(recent())
		const { controller, resumed } = fakeController("resumable", { connecting: true })
		setTimeout(() => {
			controller.mcpHub.isConnecting = false
		}, 30)
		await resumeInterruptedRun({
			controller,
			store,
			tracker: new RunMarkerTracker(store),
			mode: "restart",
			notify: () => {},
			log: () => {},
			sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 10))),
		})
		expect(resumed).toEqual(["t1:yesButtonClicked"])
	})

	it("does nothing when the setting is off, and still clears the marker", async () => {
		const store = memoryStore(recent())
		const { controller, resumed } = fakeController("resumable")
		const decision = await resumeInterruptedRun({
			controller,
			store,
			tracker: new RunMarkerTracker(store),
			mode: "off",
			notify: () => {},
			log: () => {},
		})
		expect(decision).toEqual({ action: "none" })
		expect(controller.task).toBeUndefined()
		expect(resumed).toEqual([])
		expect(store.value).toBeUndefined()
	})
})
