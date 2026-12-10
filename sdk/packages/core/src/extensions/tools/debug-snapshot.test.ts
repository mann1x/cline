import { describe, expect, it } from "vitest";
import {
	createDebugSnapshotTool,
	DEBUG_SNAPSHOT_MAX_CHARS,
	type DebugSnapshot,
	formatDebugSnapshot,
	parseDebugSnapshotRequest,
} from "./debug-snapshot";

function paused(overrides: Partial<DebugSnapshot> = {}): DebugSnapshot {
	return {
		state: "paused",
		session: { name: "Launch Server", type: "node", request: "launch" },
		sessions: ["Launch Server"],
		stopped: { reason: "breakpoint", threadId: 1 },
		threads: [
			{ id: 1, name: "main", shown: true },
			{ id: 2, name: "worker", shown: false },
		],
		thread: { id: 1, name: "main" },
		frames: [
			{
				index: 0,
				name: "handleRequest",
				source: "/work/src/server.ts",
				line: 42,
				column: 7,
			},
			{
				index: 1,
				name: "processTicks",
				source: "/work/node_modules/x/index.js",
				line: 3,
				dim: true,
			},
		],
		totalFrames: 9,
		frameIndex: 0,
		scopes: [
			{
				name: "Local",
				variables: [
					{
						name: "req",
						value: "IncomingMessage {…}",
						type: "IncomingMessage",
						children: [{ name: "method", value: '"GET"' }],
						omitted: 40,
					},
					{ name: "count", value: "3", type: "number" },
					{ name: "user", value: "Object", expandable: true },
				],
			},
			{
				name: "Global",
				variables: [],
				skipped: "not fetched (expensive scope); name it in expand to see it",
			},
		],
		breakpoints: [
			{
				kind: "source",
				location: "/work/src/server.ts:42",
				enabled: true,
				condition: "count > 2",
			},
			{ kind: "function", location: "parseBody", enabled: false },
		],
		console: { lines: ["listening on 3000", "GET /api"], earlier: 12 },
		notes: [],
		...overrides,
	};
}

describe("formatDebugSnapshot", () => {
	it("says why it stopped, the stack with the shown frame marked, and paths relative to the workspace", () => {
		const text = formatDebugSnapshot(paused(), "/work");
		expect(text).toContain(
			'Debug session "Launch Server" (node, launch): paused (breakpoint) in thread 1 "main".',
		);
		expect(text).toContain("Call stack (9 frames, 2 shown):");
		expect(text).toContain("> #0 handleRequest  src/server.ts:42:7");
		expect(text).toContain(
			"  #1 processTicks  node_modules/x/index.js:3  (library)",
		);
		expect(text).toContain("Variables (frame #0 handleRequest):");
	});

	it("shows opened children, counts the rest, and marks what can still be opened", () => {
		const text = formatDebugSnapshot(paused(), "/work");
		expect(text).toContain(
			'  req = IncomingMessage {…} (IncomingMessage)\n    method = "GET"\n    …and 40 more',
		);
		expect(text).toContain("  count = 3 (number)");
		expect(text).toContain("  user = Object …");
		expect(text).toContain("Global: not fetched (expensive scope)");
	});

	it("lists breakpoints with their conditions, other threads, and the console tail", () => {
		const text = formatDebugSnapshot(paused(), "/work");
		expect(text).toContain(
			"Breakpoints (2):\n  src/server.ts:42 (if count > 2)\n  parseBody (disabled)",
		);
		expect(text).toContain('Other threads: 2 "worker".');
		expect(text).toContain(
			"Debug Console (last 2 lines, 12 earlier not shown):\n  listening on 3000\n  GET /api",
		);
	});

	it("shows the exception when the program stopped on one", () => {
		const text = formatDebugSnapshot(
			paused({
				stopped: {
					reason: "exception",
					description: "Paused on exception",
					threadId: 1,
				},
				exception: {
					id: "TypeError",
					description: "x is undefined",
					breakMode: "unhandled",
					details: "at f (a.js:1)",
				},
			}),
		);
		expect(text).toContain("paused (Paused on exception)");
		expect(text).toContain(
			"Exception TypeError (unhandled):\n  x is undefined\n  at f (a.js:1)",
		);
	});

	it("says a running session is not paused and shows no stack", () => {
		const text = formatDebugSnapshot(
			paused({
				state: "running",
				stopped: undefined,
				frames: [],
				scopes: [],
				thread: undefined,
			}),
		);
		expect(text).toContain("running, not paused.");
		expect(text).not.toContain("Call stack");
	});

	it("says plainly when nothing is being debugged, and still lists breakpoints", () => {
		const text = formatDebugSnapshot(
			{
				state: "none",
				sessions: [],
				threads: [],
				frames: [],
				scopes: [],
				breakpoints: [
					{ kind: "source", location: "/work/a.ts:3", enabled: true },
				],
				console: { lines: [], earlier: 0 },
				notes: [],
			},
			"/work",
		);
		expect(text).toBe(
			"No debug session is running in VS Code.\n\nBreakpoints (1):\n  a.ts:3",
		);
	});

	it("cuts a huge snapshot and says how to ask for less", () => {
		const lines = Array.from(
			{ length: 2000 },
			(_, i) => `line ${i} ${"x".repeat(40)}`,
		);
		const text = formatDebugSnapshot(
			paused({ console: { lines, earlier: 0 } }),
		);
		expect(text.length).toBeLessThan(DEBUG_SNAPSHOT_MAX_CHARS + 200);
		expect(text).toContain("Ask for less");
	});
});

describe("parseDebugSnapshotRequest", () => {
	it("keeps what is valid and drops the rest", () => {
		expect(
			parseDebugSnapshotRequest({
				session: " A ",
				frame: 2,
				expand: ["Local.req", ""],
				console_lines: 500,
			}),
		).toEqual({
			session: "A",
			frame: 2,
			expand: ["Local.req"],
			consoleLines: 200,
		});
		expect(parseDebugSnapshotRequest({ frame: -1, expand: "Local.x" })).toEqual(
			{ expand: ["Local.x"] },
		);
		expect(parseDebugSnapshotRequest(undefined)).toEqual({});
		expect(parseDebugSnapshotRequest({ frame: "1" })).toEqual({ frame: 1 });
	});
});

describe("createDebugSnapshotTool", () => {
	it("is read-only, passes the parsed request on, and turns a failure into text", async () => {
		const seen: unknown[] = [];
		const tool = createDebugSnapshotTool({
			cwd: "/work",
			capture: async (request) => {
				seen.push(request);
				return paused();
			},
		});
		expect((tool as { readOnly?: boolean }).readOnly).toBe(true);
		const text = await tool.execute({ frame: 1 } as never, {} as never);
		expect(seen).toEqual([{ frame: 1 }]);
		expect(String(text)).toContain("Launch Server");

		const failing = createDebugSnapshotTool({
			cwd: "/work",
			capture: async () => {
				throw new Error("adapter gone");
			},
		});
		expect(String(await failing.execute({} as never, {} as never))).toBe(
			"Could not read the debug session: adapter gone",
		);
	});
});
