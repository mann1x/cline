import type { DebugSnapshot, DebugSnapshotRequest, DebugVariableNode } from "@cline/core"
import type { DebugEventRecorder, DebugSessionLike } from "./debug-recorder"

/**
 * Collect a `DebugSnapshot` by asking the session's debug adapter.
 *
 * Only reads: `threads`, `stackTrace`, `scopes`, `variables` and
 * `exceptionInfo`, the requests VS Code's own views make whenever the program
 * pauses. Never `evaluate`, which can run code (a getter, a function call in
 * a watch expression), and nothing that changes the program's state.
 *
 * Bounded every way it can grow: each request times out, the whole snapshot
 * has a deadline after which no new request is started, and the lists and
 * values are capped. A slow or broken adapter costs a few seconds and a note,
 * never a hang.
 */

/** What the collector needs from the host: VS Code in `debug-support.ts`, fakes in tests. */
export interface DebugHostLike {
	activeSession(): DebugSessionLike | undefined
	/** What VS Code has focused in the Call Stack view: set only while paused. */
	focus(): { sessionId: string; threadId?: number; frameId?: number } | undefined
	breakpoints(): DebugSnapshot["breakpoints"]
	recorder: DebugEventRecorder
}

export interface CollectLimits {
	requestTimeoutMs: number
	deadlineMs: number
	frames: number
	variablesPerScope: number
	childrenPerVariable: number
	/** Top-level variables whose children are opened. */
	openedVariables: number
	valueChars: number
	consoleLines: number
}

export const DEFAULT_COLLECT_LIMITS: CollectLimits = {
	requestTimeoutMs: 2500,
	deadlineMs: 8000,
	frames: 30,
	variablesPerScope: 50,
	childrenPerVariable: 20,
	openedVariables: 15,
	valueChars: 300,
	consoleLines: 30,
}

interface DapVariable {
	name?: string
	value?: string
	type?: string
	variablesReference?: number
	presentationHint?: { visibility?: string }
}

class DeadlinePassed extends Error {}

function clip(text: string | undefined, max: number): string {
	const flat = (text ?? "").replace(/\s*\n\s*/g, " ")
	return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}

/** A path as written, split into names: `Locals.items[2].name` -> Locals, items, [2], name. */
export function splitVariablePath(path: string): string[] {
	const parts: string[] = []
	for (const piece of path.split(".")) {
		const re = /([^[\]]+)|(\[[^\]]*\])/g
		let match: RegExpExecArray | null = re.exec(piece)
		while (match) {
			parts.push(match[0])
			match = re.exec(piece)
		}
	}
	return parts.filter(Boolean)
}

/** Whether a variable's name is what a path segment asked for: `[2]`, `2` and `"key"` forms all match. */
function nameMatches(name: string, wanted: string): boolean {
	const strip = (s: string) => s.replace(/^\[(.*)\]$/, "$1").replace(/^["'](.*)["']$/, "$1")
	return name === wanted || strip(name) === strip(wanted)
}

export async function collectDebugSnapshot(
	host: DebugHostLike,
	request: DebugSnapshotRequest,
	limits: CollectLimits = DEFAULT_COLLECT_LIMITS,
): Promise<DebugSnapshot> {
	const notes: string[] = []
	const breakpoints = safe(() => host.breakpoints(), [])
	const recorded = host.recorder.sessions()
	const active = host.activeSession()
	const all = active && !recorded.some((s) => s.id === active.id) ? [...recorded, active] : recorded

	let session: DebugSessionLike | undefined
	if (request.session) {
		const wanted = request.session.toLowerCase()
		session = all.find((s) => s.name.toLowerCase() === wanted) ?? all.find((s) => s.name.toLowerCase().includes(wanted))
		if (!session && all.length > 0) {
			notes.push(`No session is called "${request.session}"; showing the focused one.`)
		}
	}
	session ??= active ?? all[all.length - 1]

	const empty: DebugSnapshot = {
		state: "none",
		sessions: all.map((s) => s.name),
		threads: [],
		frames: [],
		scopes: [],
		breakpoints,
		console: { lines: [], earlier: 0 },
		notes,
	}
	if (!session) return empty
	const current = session

	const started = Date.now()
	const ask = async <T>(command: string, args?: unknown): Promise<T> => {
		if (Date.now() - started > limits.deadlineMs) throw new DeadlinePassed()
		let timer: ReturnType<typeof setTimeout> | undefined
		try {
			return (await Promise.race([
				Promise.resolve(current.customRequest(command, args)),
				new Promise<never>((_, reject) => {
					timer = setTimeout(
						() =>
							reject(
								new Error(
									`the debug adapter did not answer "${command}" within ${limits.requestTimeoutMs / 1000} s`,
								),
							),
						limits.requestTimeoutMs,
					)
				}),
			])) as T
		} finally {
			clearTimeout(timer)
		}
	}
	let deadlineNoted = false
	const noteFailure = (what: string, error: unknown) => {
		if (error instanceof DeadlinePassed) {
			if (!deadlineNoted) notes.push("Stopped early: the debug adapter was slow, so part of the state is missing.")
			deadlineNoted = true
		} else {
			notes.push(`Could not read ${what}: ${errorText(error)}`)
		}
	}

	const consoleLines = request.consoleLines ?? limits.consoleLines
	const snapshot: DebugSnapshot = {
		...empty,
		state: "running",
		session: { name: current.name, type: current.type, request: current.configuration?.request },
		console: host.recorder.output(current.id, consoleLines),
	}

	let threads: { id: number; name: string }[] = []
	try {
		const body = await ask<{ threads?: { id: number; name: string }[] }>("threads")
		threads = (body?.threads ?? []).filter((t) => typeof t?.id === "number")
	} catch (error) {
		noteFailure("the threads", error)
	}

	const focus = safe(() => host.focus(), undefined)
	const focusHere = focus && focus.sessionId === current.id ? focus : undefined
	const stopped = host.recorder.stopped(current.id)
	snapshot.stopped = stopped
		? { reason: stopped.reason, description: stopped.description, text: stopped.text, threadId: stopped.threadId }
		: undefined

	let threadId = focusHere?.threadId ?? stopped?.threadId
	// A session that started before the recorder was listening has no recorded
	// state either way: try its first thread, and let the answer say whether
	// it is paused.
	if (threadId === undefined && (stopped || !host.recorder.knows(current.id))) threadId = threads[0]?.id

	snapshot.threads = threads.map((t) => ({ id: t.id, name: clip(t.name, 80), shown: t.id === threadId }))
	if (threadId === undefined) return snapshot

	interface DapFrame {
		id: number
		name?: string
		line?: number
		column?: number
		source?: { path?: string; name?: string; presentationHint?: string }
		presentationHint?: string
	}
	let frames: DapFrame[] = []
	try {
		const levels = Math.min(200, Math.max(limits.frames, (request.frame ?? 0) + 1))
		const body = await ask<{ stackFrames?: DapFrame[]; totalFrames?: number }>("stackTrace", {
			threadId,
			startFrame: 0,
			levels,
		})
		frames = body?.stackFrames ?? []
		snapshot.totalFrames = typeof body?.totalFrames === "number" ? Math.max(body.totalFrames, frames.length) : undefined
	} catch (error) {
		// Not paused, or the adapter would not say: only worth a note when
		// something said it was paused.
		if (stopped || focusHere) noteFailure("the call stack", error)
		return snapshot
	}
	if (frames.length === 0) return snapshot

	snapshot.state = "paused"
	const thread = threads.find((t) => t.id === threadId)
	snapshot.thread = { id: threadId, name: clip(thread?.name ?? `thread ${threadId}`, 80) }
	snapshot.frames = frames.slice(0, Math.max(limits.frames, (request.frame ?? 0) + 1)).map((frame, index) => ({
		index,
		name: clip(frame.name ?? "?", 120),
		source: frame.source?.path ?? frame.source?.name,
		line: frame.line || undefined,
		column: frame.column || undefined,
		dim:
			frame.presentationHint === "subtle" ||
			frame.source?.presentationHint === "deemphasize" ||
			frame.presentationHint === "label"
				? true
				: undefined,
	}))
	if (snapshot.frames.length < frames.length && snapshot.totalFrames === undefined) snapshot.totalFrames = frames.length

	let frameIndex = 0
	if (request.frame !== undefined) {
		if (request.frame < frames.length) frameIndex = request.frame
		else notes.push(`There is no frame ${request.frame}; the stack has ${frames.length}. Showing frame 0.`)
	} else if (focusHere?.frameId !== undefined) {
		const focused = frames.findIndex((f) => f.id === focusHere.frameId)
		if (focused >= 0) frameIndex = focused
	}
	snapshot.frameIndex = frameIndex
	const frameId = frames[frameIndex].id

	if (stopped?.reason === "exception") {
		try {
			const info = await ask<{
				exceptionId?: string
				description?: string
				breakMode?: string
				details?: { message?: string; typeName?: string; stackTrace?: string }
			}>("exceptionInfo", { threadId })
			const details = [info?.details?.typeName, info?.details?.message].filter(Boolean).join(": ")
			const trace = info?.details?.stackTrace?.split("\n").slice(0, 20).join("\n")
			snapshot.exception = {
				id: info?.exceptionId,
				description: clip(info?.description, 1000) || undefined,
				breakMode: info?.breakMode,
				details: [details, trace].filter(Boolean).join("\n") || undefined,
			}
		} catch {
			// Not every adapter answers exceptionInfo; the stopped text above still says it was one.
		}
	}

	const toNode = (variable: DapVariable): DebugVariableNode => ({
		name: clip(variable.name ?? "?", 100),
		value: clip(variable.value, limits.valueChars),
		type: variable.type ? clip(variable.type, 80) : undefined,
		expandable: (variable.variablesReference ?? 0) > 0 ? true : undefined,
	})

	const listVariables = async (reference: number): Promise<DapVariable[]> => {
		const body = await ask<{ variables?: DapVariable[] }>("variables", { variablesReference: reference })
		// Internal members a language marks hidden are not what anyone is looking for.
		return (body?.variables ?? []).filter((v) => v?.presentationHint?.visibility !== "internal")
	}

	const openChildren = async (variable: DapVariable, node: DebugVariableNode, limit: number): Promise<DapVariable[]> => {
		const children = await listVariables(variable.variablesReference ?? 0)
		node.children = children.slice(0, limit).map(toNode)
		node.omitted = children.length > limit ? children.length - limit : undefined
		node.expandable = undefined
		return children
	}

	interface DapScope {
		name?: string
		variablesReference?: number
		expensive?: boolean
	}
	let scopes: DapScope[] = []
	try {
		const body = await ask<{ scopes?: DapScope[] }>("scopes", { frameId })
		scopes = (body?.scopes ?? []).filter((s) => (s?.variablesReference ?? 0) > 0)
	} catch (error) {
		noteFailure("the variables", error)
	}

	const expandHeads = new Set((request.expand ?? []).map((p) => splitVariablePath(p)[0]?.toLowerCase()))
	const scopeMatches = (scope: DapScope, wanted: string) => {
		const name = (scope.name ?? "").toLowerCase()
		const w = wanted.toLowerCase()
		return name === w || name.startsWith(w) || w.startsWith(name)
	}

	let opened = 0
	for (const scope of scopes) {
		const name = clip(scope.name ?? "Scope", 60)
		if (scope.expensive && ![...expandHeads].some((head) => head && scopeMatches(scope, head))) {
			snapshot.scopes.push({ name, variables: [], skipped: "not fetched (expensive scope); name it in expand to see it" })
			continue
		}
		try {
			const variables = await listVariables(scope.variablesReference ?? 0)
			const shown = variables.slice(0, limits.variablesPerScope)
			const nodes = shown.map(toNode)
			// One level of children for the first structured variables, in parallel:
			// the adapter answers each from the paused program it already holds.
			const toOpen = shown
				.map((variable, index) => ({ variable, node: nodes[index] }))
				.filter(({ variable }) => (variable.variablesReference ?? 0) > 0)
				.slice(0, Math.max(0, limits.openedVariables - opened))
			opened += toOpen.length
			await Promise.all(
				toOpen.map(({ variable, node }) =>
					openChildren(variable, node, limits.childrenPerVariable).catch((error) => {
						if (error instanceof DeadlinePassed) noteFailure("", error)
					}),
				),
			)
			snapshot.scopes.push({
				name,
				variables: nodes,
				omitted: variables.length > shown.length ? variables.length - shown.length : undefined,
			})
		} catch (error) {
			if (error instanceof DeadlinePassed) {
				noteFailure("", error)
				break
			}
			snapshot.scopes.push({ name, variables: [], skipped: `could not be read: ${errorText(error)}` })
		}
	}

	for (const path of request.expand ?? []) {
		try {
			const node = await expandPath(path)
			if (typeof node === "string") notes.push(node)
			else snapshot.scopes.push({ name: `Expanded ${path}`, variables: [node] })
		} catch (error) {
			noteFailure(`"${path}"`, error)
		}
	}

	return snapshot

	async function expandPath(path: string): Promise<DebugVariableNode | string> {
		const parts = splitVariablePath(path)
		if (parts.length === 0) return `"${path}" is not a variable path.`
		let candidates: DapScope[] = scopes.filter((scope) => scopeMatches(scope, parts[0]))
		let rest = parts.slice(1)
		if (candidates.length === 0) {
			// No scope named first: look for the variable in every scope, cheapest first.
			candidates = [...scopes.filter((s) => !s.expensive), ...scopes.filter((s) => s.expensive)]
			rest = parts
		}
		if (rest.length === 0) return `"${path}" names a scope; its variables are listed above.`
		for (const scope of candidates) {
			let reference = scope.variablesReference ?? 0
			let found: DapVariable | undefined
			let where = scope.name ?? "the scope"
			let ok = true
			for (const part of rest) {
				const variables = await listVariables(reference)
				found = variables.find((v) => nameMatches(v.name ?? "", part))
				if (!found) {
					ok = false
					if (candidates.length === 1) return `"${path}": nothing called "${part}" in ${where}.`
					break
				}
				where = found.name ?? part
				reference = found.variablesReference ?? 0
				if (reference === 0 && part !== rest[rest.length - 1]) {
					return `"${path}": ${where} has no members to open.`
				}
			}
			if (!ok || !found) continue
			const node = toNode(found)
			node.name = path
			if (reference > 0) {
				const children = await openChildren(found, node, limits.variablesPerScope)
				// And one more level under each, briefly, so a nested object reads at a glance.
				await Promise.all(
					children
						.slice(0, 10)
						.map((child, index) =>
							(child.variablesReference ?? 0) > 0 && node.children?.[index]
								? openChildren(child, node.children[index], 10).catch(() => undefined)
								: undefined,
						),
				)
			}
			return node
		}
		return `"${path}": not found in any scope of this frame.`
	}
}

function safe<T>(read: () => T, fallback: T): T {
	try {
		return read()
	} catch {
		return fallback
	}
}
