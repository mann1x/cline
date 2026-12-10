import { formatDebugSnapshot } from "@cline/core"
import { describe, expect, it } from "vitest"
import { collectDebugSnapshot, DEFAULT_COLLECT_LIMITS, type DebugHostLike, splitVariablePath } from "./debug-collector"
import { DebugEventRecorder, type DebugSessionLike } from "./debug-recorder"

/** A debug adapter that answers from a table, and records every request it was asked. */
function fakeSession(answers: Record<string, (args: any) => unknown>, id = "s1", name = "Launch Server") {
	const asked: { command: string; args: any }[] = []
	const session: DebugSessionLike = {
		id,
		name,
		type: "node",
		configuration: { request: "launch" },
		customRequest: async (command, args) => {
			asked.push({ command, args })
			const answer = answers[command]
			if (!answer) throw new Error(`unsupported request ${command}`)
			return answer(args)
		},
	}
	return { session, asked }
}

const PAUSED_PROGRAM: Record<string, (args: any) => unknown> = {
	threads: () => ({
		threads: [
			{ id: 1, name: "main" },
			{ id: 7, name: "worker" },
		],
	}),
	stackTrace: () => ({
		stackFrames: [
			{ id: 100, name: "handleRequest", line: 42, column: 7, source: { path: "/work/src/server.ts" } },
			{
				id: 101,
				name: "listOnTimeout",
				line: 581,
				source: { name: "node:internal/timers", presentationHint: "deemphasize" },
			},
		],
		totalFrames: 2,
	}),
	scopes: ({ frameId }) => ({
		scopes: [
			{ name: "Local", variablesReference: frameId * 10 + 1 },
			{ name: "Global", variablesReference: 9999, expensive: true },
		],
	}),
	variables: ({ variablesReference }) => {
		const table: Record<number, unknown[]> = {
			1001: [
				{ name: "req", value: "IncomingMessage", type: "IncomingMessage", variablesReference: 2000 },
				{ name: "count", value: "3", type: "number", variablesReference: 0 },
				{ name: "[[Scopes]]", value: "", variablesReference: 0, presentationHint: { visibility: "internal" } },
			],
			1011: [{ name: "timer", value: "Timeout", variablesReference: 0 }],
			2000: [
				{ name: "method", value: '"GET"', variablesReference: 0 },
				{ name: "headers", value: "Object", variablesReference: 3000 },
			],
			3000: [{ name: "host", value: '"localhost"', variablesReference: 0 }],
			9999: [{ name: "process", value: "process", variablesReference: 0 }],
		}
		const variables = table[variablesReference]
		if (!variables) throw new Error(`no such reference ${variablesReference}`)
		return { variables }
	},
	exceptionInfo: () => ({
		exceptionId: "TypeError",
		description: "Cannot read properties of undefined",
		breakMode: "unhandled",
		details: { stackTrace: "at handleRequest (server.ts:42)" },
	}),
}

/** A host for `session`; without a recorder of the test's own, the program is paused at a breakpoint in thread 1. */
function hostFor(
	session: DebugSessionLike | undefined,
	given?: DebugEventRecorder,
	focus?: ReturnType<DebugHostLike["focus"]>,
): DebugHostLike {
	const recorder = given ?? new DebugEventRecorder()
	if (session && !given) {
		recorder.start(session)
		recorder.message(session.id, { type: "event", event: "stopped", body: { reason: "breakpoint", threadId: 1 } })
	}
	return {
		activeSession: () => session,
		focus: () => focus,
		breakpoints: () => [{ kind: "source", location: "/work/src/server.ts:42", enabled: true }],
		recorder,
	}
}

describe("collectDebugSnapshot", () => {
	it("reports no session, with the breakpoints, when nothing is being debugged", async () => {
		const snapshot = await collectDebugSnapshot(hostFor(undefined), {})
		expect(snapshot.state).toBe("none")
		expect(snapshot.breakpoints).toHaveLength(1)
	})

	it("reads a paused program: reason, stack, variables one level deep, console tail", async () => {
		const { session, asked } = fakeSession(PAUSED_PROGRAM)
		const recorder = new DebugEventRecorder()
		recorder.start(session)
		recorder.message("s1", { type: "event", event: "output", body: { category: "stdout", output: "listening\nGET /api\n" } })
		recorder.message("s1", { type: "event", event: "stopped", body: { reason: "breakpoint", threadId: 1 } })
		const snapshot = await collectDebugSnapshot(hostFor(session, recorder), {})

		expect(snapshot.state).toBe("paused")
		expect(snapshot.thread).toEqual({ id: 1, name: "main" })
		expect(snapshot.frames.map((f) => f.name)).toEqual(["handleRequest", "listOnTimeout"])
		expect(snapshot.frames[1].dim).toBe(true)
		const local = snapshot.scopes.find((s) => s.name === "Local")
		expect(local?.variables.map((v) => v.name)).toEqual(["req", "count"])
		expect(local?.variables[0].children?.map((c) => c.name)).toEqual(["method", "headers"])
		expect(local?.variables[0].children?.[1].expandable).toBe(true)
		expect(snapshot.scopes.find((s) => s.name === "Global")?.skipped).toContain("expensive")
		expect(snapshot.console.lines).toEqual(["listening", "GET /api"])
		// Only reads were sent: never evaluate, continue, step or setBreakpoints.
		expect(new Set(asked.map((a) => a.command))).toEqual(new Set(["threads", "stackTrace", "scopes", "variables"]))
		// The expensive scope was not fetched.
		expect(asked.some((a) => a.args?.variablesReference === 9999)).toBe(false)

		const text = formatDebugSnapshot(snapshot, "/work")
		expect(text).toContain('paused (breakpoint) in thread 1 "main"')
		expect(text).toContain("> #0 handleRequest  src/server.ts:42:7")
	})

	it("follows the frame focused in VS Code, and a frame the model names over it", async () => {
		const { session } = fakeSession(PAUSED_PROGRAM)
		const focused = await collectDebugSnapshot(
			hostFor(session, undefined, { sessionId: "s1", threadId: 1, frameId: 101 }),
			{},
		)
		expect(focused.frameIndex).toBe(1)
		expect(focused.scopes.find((s) => s.name === "Local")?.variables.map((v) => v.name)).toEqual(["timer"])

		const named = await collectDebugSnapshot(hostFor(session, undefined, { sessionId: "s1", threadId: 1, frameId: 101 }), {
			frame: 0,
		})
		expect(named.frameIndex).toBe(0)

		const missing = await collectDebugSnapshot(hostFor(session), { frame: 9 })
		expect(missing.frameIndex).toBe(0)
		expect(missing.notes.join(" ")).toContain("There is no frame 9")
	})

	it("opens a named path, into an expensive scope too, and says when a path is wrong", async () => {
		const { session } = fakeSession(PAUSED_PROGRAM)
		const snapshot = await collectDebugSnapshot(hostFor(session), {
			expand: ["Local.req.headers", "req", "Global.process", "Local.nope"],
		})
		const headers = snapshot.scopes.find((s) => s.name === "Expanded Local.req.headers")
		expect(headers?.variables[0].children).toEqual([
			{ name: "host", value: '"localhost"', type: undefined, expandable: undefined },
		])
		// A path without a scope finds the variable in whichever scope has it.
		expect(snapshot.scopes.find((s) => s.name === "Expanded req")?.variables[0].children?.map((c) => c.name)).toEqual([
			"method",
			"headers",
		])
		// Naming an expensive scope in expand fetches it.
		expect(snapshot.scopes.find((s) => s.name === "Global")?.variables.map((v) => v.name)).toEqual(["process"])
		expect(snapshot.notes).toContain('"Local.nope": nothing called "nope" in Local.')
	})

	it("adds the exception when the program stopped on one", async () => {
		const { session } = fakeSession(PAUSED_PROGRAM)
		const recorder = new DebugEventRecorder()
		recorder.start(session)
		recorder.message("s1", { type: "event", event: "stopped", body: { reason: "exception", threadId: 1 } })
		const snapshot = await collectDebugSnapshot(hostFor(session, recorder), {})
		expect(snapshot.exception).toMatchObject({ id: "TypeError", breakMode: "unhandled" })
		expect(snapshot.exception?.details).toContain("at handleRequest")
	})

	it("reports a running program as running without asking for its stack", async () => {
		const { session, asked } = fakeSession(PAUSED_PROGRAM)
		const recorder = new DebugEventRecorder()
		recorder.start(session)
		recorder.message("s1", { type: "event", event: "stopped", body: { reason: "step", threadId: 1 } })
		recorder.message("s1", { type: "event", event: "continued", body: { threadId: 1 } })
		const snapshot = await collectDebugSnapshot(hostFor(session, recorder), {})
		expect(snapshot.state).toBe("running")
		expect(asked.map((a) => a.command)).toEqual(["threads"])
	})

	it("still reads a session that started before the recorder was listening", async () => {
		const { session } = fakeSession(PAUSED_PROGRAM)
		const host: DebugHostLike = { ...hostFor(undefined), activeSession: () => session }
		const snapshot = await collectDebugSnapshot(host, {})
		expect(snapshot.state).toBe("paused")
		expect(snapshot.sessions).toEqual(["Launch Server"])
	})

	it("never hangs on an adapter that does not answer", async () => {
		const silent: DebugSessionLike = {
			id: "s9",
			name: "Stuck",
			type: "python",
			customRequest: () => new Promise(() => {}),
		}
		const recorder = new DebugEventRecorder()
		recorder.start(silent)
		recorder.message("s9", { type: "event", event: "stopped", body: { reason: "pause", threadId: 1 } })
		const started = Date.now()
		const snapshot = await collectDebugSnapshot(
			hostFor(silent, recorder),
			{},
			{
				...DEFAULT_COLLECT_LIMITS,
				requestTimeoutMs: 50,
				deadlineMs: 200,
			},
		)
		expect(Date.now() - started).toBeLessThan(1000)
		expect(snapshot.notes.join(" ")).toContain('did not answer "threads"')
		expect(snapshot.notes.join(" ")).toContain("Could not read the call stack")
	})

	it("picks a session by name and says when the name matches none", async () => {
		const a = fakeSession(PAUSED_PROGRAM, "a", "Server")
		const b = fakeSession(PAUSED_PROGRAM, "b", "Tests")
		const recorder = new DebugEventRecorder()
		recorder.start(a.session)
		recorder.start(b.session)
		const host = { ...hostFor(undefined, recorder), activeSession: () => a.session }
		expect((await collectDebugSnapshot(host, { session: "tests" })).session?.name).toBe("Tests")
		const unknown = await collectDebugSnapshot(host, { session: "nope" })
		expect(unknown.session?.name).toBe("Server")
		expect(unknown.notes[0]).toContain('No session is called "nope"')
	})
})

describe("splitVariablePath", () => {
	it("splits names and indexes", () => {
		expect(splitVariablePath("Locals.items[2].name")).toEqual(["Locals", "items", "[2]", "name"])
		expect(splitVariablePath("a")).toEqual(["a"])
	})
})

describe("DebugEventRecorder", () => {
	const session: DebugSessionLike = { id: "r", name: "R", type: "node", customRequest: async () => ({}) }

	it("keeps console lines across partial writes, strips ANSI, skips telemetry, and bounds the tail", () => {
		const recorder = new DebugEventRecorder()
		recorder.start(session)
		recorder.message("r", { type: "event", event: "output", body: { output: "hel" } })
		recorder.message("r", { type: "event", event: "output", body: { output: "lo \u001b[31mred\u001b[0m\r\nnext" } })
		recorder.message("r", { type: "event", event: "output", body: { category: "telemetry", output: "secret\n" } })
		expect(recorder.output("r", 10)).toEqual({ lines: ["hello red", "next"], earlier: 0 })
		for (let i = 0; i < 600; i++) recorder.message("r", { type: "event", event: "output", body: { output: `l${i}\n` } })
		const tail = recorder.output("r", 3)
		expect(tail.lines).toEqual(["l597", "l598", "l599"])
		// 601 lines in all ("next" joined the first "l0"); everything before the three shown is counted.
		expect(tail.earlier).toBe(598)
	})

	it("ignores responses and requests, and forgets a session when it ends", () => {
		const recorder = new DebugEventRecorder()
		recorder.start(session)
		recorder.message("r", { type: "response", body: { output: "x\n" } } as never)
		expect(recorder.output("r", 5).lines).toEqual([])
		recorder.message("r", { type: "event", event: "stopped", body: { reason: "breakpoint", threadId: 3 } })
		expect(recorder.stopped("r")?.threadId).toBe(3)
		recorder.end("r")
		expect(recorder.knows("r")).toBe(false)
		expect(recorder.sessions()).toEqual([])
	})

	it("keeps the program paused when another thread continues alone", () => {
		const recorder = new DebugEventRecorder()
		recorder.start(session)
		recorder.message("r", { type: "event", event: "stopped", body: { reason: "breakpoint", threadId: 1 } })
		recorder.message("r", { type: "event", event: "continued", body: { threadId: 2, allThreadsContinued: false } })
		expect(recorder.stopped("r")?.threadId).toBe(1)
		recorder.message("r", { type: "event", event: "continued", body: { threadId: 1 } })
		expect(recorder.stopped("r")).toBeUndefined()
	})
})
