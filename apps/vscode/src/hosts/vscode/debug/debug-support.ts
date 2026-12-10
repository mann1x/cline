import { type DebugSnapshot, type DebugSnapshotRequest, formatDebugSnapshot } from "@cline/core"
import * as vscode from "vscode"
import { collectDebugSnapshot, type DebugHostLike } from "./debug-collector"
import { DebugEventRecorder } from "./debug-recorder"

/**
 * VS Code's half of the debug snapshot: the recorder registered at
 * activation, and the host the collector asks.
 *
 * The recorder has to exist before a session starts, because the Debug
 * Console output and the reason a program stopped go past once as adapter
 * events and cannot be asked for later. A session started before activation
 * still gets a snapshot -- the stack and variables are always askable -- only
 * without its earlier output.
 */

let recorder: DebugEventRecorder | undefined

export function registerDebugRecorder(context: vscode.ExtensionContext): DebugEventRecorder {
	const created = new DebugEventRecorder()
	recorder = created
	// A session already running is deliberately not recorded: its earlier
	// events were missed, and a record with no stop in it would read as
	// "running". Unrecorded, the collector asks the adapter instead.
	context.subscriptions.push(
		vscode.debug.registerDebugAdapterTrackerFactory("*", {
			createDebugAdapterTracker(session) {
				created.start(session)
				return {
					onDidSendMessage: (message) => created.message(session.id, message),
				}
			},
		}),
		vscode.debug.onDidStartDebugSession((session) => created.start(session)),
		vscode.debug.onDidTerminateDebugSession((session) => created.end(session.id)),
	)
	return created
}

function breakpoints(): DebugSnapshot["breakpoints"] {
	return vscode.debug.breakpoints.map((bp) => {
		const common = {
			enabled: bp.enabled,
			condition: bp.condition || undefined,
			hitCondition: bp.hitCondition || undefined,
			logMessage: bp.logMessage || undefined,
		}
		if (bp instanceof vscode.SourceBreakpoint) {
			return {
				kind: "source" as const,
				location: `${bp.location.uri.fsPath}:${bp.location.range.start.line + 1}`,
				...common,
			}
		}
		if (bp instanceof vscode.FunctionBreakpoint) {
			return { kind: "function" as const, location: bp.functionName, ...common }
		}
		return { kind: "other" as const, location: "a data or exception breakpoint", ...common }
	})
}

function vscodeDebugHost(): DebugHostLike {
	return {
		activeSession: () => vscode.debug.activeDebugSession,
		focus: () => {
			const item = vscode.debug.activeStackItem
			if (item instanceof vscode.DebugStackFrame) {
				return { sessionId: item.session.id, threadId: item.threadId, frameId: item.frameId }
			}
			if (item instanceof vscode.DebugThread) {
				return { sessionId: item.session.id, threadId: item.threadId }
			}
			return undefined
		},
		breakpoints,
		// Without activation having run (a test host), an empty recorder: the
		// snapshot then has no console output and no stop reason, nothing worse.
		recorder: recorder ?? new DebugEventRecorder(),
	}
}

export function captureDebugSnapshot(request: DebugSnapshotRequest = {}): Promise<DebugSnapshot> {
	return collectDebugSnapshot(vscodeDebugHost(), request)
}

/** The text an `@debug` mention puts in the message. */
export async function debugSnapshotText(cwd?: string): Promise<string> {
	return formatDebugSnapshot(await captureDebugSnapshot(), cwd)
}

/**
 * A variable picked in the Variables or Watch view, as text for the chat
 * input: its name and value, and its members one level down when it has any.
 *
 * VS Code hands the command `{ container, variable }` (Variables) or
 * `{ expression }`-shaped items (Watch); both are read defensively.
 */
export async function describePickedVariable(arg: unknown): Promise<string | undefined> {
	const item = (arg ?? {}) as {
		variable?: { name?: string; value?: string; evaluateName?: string; variablesReference?: number }
		sessionId?: string
	}
	const variable = item.variable
	if (!variable?.name) return undefined
	const label = variable.evaluateName || variable.name
	const lines = [`Debugger variable \`${label}\` = ${variable.value ?? ""}`]
	const session =
		(item.sessionId && recorder?.sessions().find((s) => s.id === item.sessionId)) || vscode.debug.activeDebugSession
	if (session && (variable.variablesReference ?? 0) > 0) {
		try {
			const body = (await Promise.race([
				Promise.resolve(session.customRequest("variables", { variablesReference: variable.variablesReference })),
				new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 2500)),
			])) as { variables?: { name?: string; value?: string }[] }
			const children = body?.variables ?? []
			for (const child of children.slice(0, 30)) lines.push(`  ${child.name} = ${(child.value ?? "").slice(0, 200)}`)
			if (children.length > 30) lines.push(`  …and ${children.length - 30} more`)
		} catch {
			// The value alone is still worth adding.
		}
	}
	return lines.join("\n")
}
