import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Thread } from "chat";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearSession } from "./session-runtime";
import type { ConnectorThreadState } from "./thread-bindings";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

function fakeThread(state: ConnectorThreadState) {
	let current = state;
	return {
		id: "telegram:1",
		channelId: "telegram:1",
		isDM: true,
		get state() {
			return Promise.resolve(current);
		},
		setState: vi.fn(async (next: ConnectorThreadState) => {
			current = next;
		}),
		toJSON: () => ({
			_type: "chat:Thread",
			id: "telegram:1",
			channelId: "telegram:1",
			isDM: true,
			adapterName: "telegram",
		}),
		current: () => current,
	};
}

function hubClient() {
	return {
		stopRuntimeSession: vi.fn(async () => ({ applied: true })),
		deleteSession: vi.fn(async () => true),
	};
}

async function clear(state: ConnectorThreadState) {
	const dir = mkdtempSync(join(tmpdir(), "clear-session-"));
	dirs.push(dir);
	const thread = fakeThread(state);
	const client = hubClient();
	await clearSession({
		thread: thread as unknown as Thread<ConnectorThreadState>,
		client: client as never,
		bindingsPath: join(dir, "threads.json"),
		baseStartRequest: {
			workspaceRoot: dir,
			cwd: dir,
			provider: "p",
			model: "m",
			enableTools: true,
		} as never,
		errorLabel: "test",
	});
	return { thread, client };
}

describe("clearSession", () => {
	it("lets go of a VS Code window's conversation without deleting it", async () => {
		const { thread, client } = await clear({
			sessionId: "s-window",
			hostedBy: "vscode",
		});
		expect(client.stopRuntimeSession).not.toHaveBeenCalled();
		expect(client.deleteSession).not.toHaveBeenCalled();
		expect(thread.current().sessionId).toBeUndefined();
		expect(thread.current().hostedBy).toBeUndefined();
	});

	it("still ends a hub conversation", async () => {
		const { client } = await clear({ sessionId: "s-hub" });
		expect(client.stopRuntimeSession).toHaveBeenCalledWith("s-hub");
		expect(client.deleteSession).toHaveBeenCalledWith("s-hub", true);
	});
});
