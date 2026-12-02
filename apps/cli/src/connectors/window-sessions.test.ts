import {
	HOSTED_SESSIONS_METADATA_KEY,
	type HubClientRecord,
	SESSION_HOST_CAPABILITY,
	SESSION_HOST_CLIENT_TYPE,
} from "@cline/shared";
import { describe, expect, it, vi } from "vitest";
import { formatSessionListing, pickListedSession } from "./session-directory";
import {
	abortWindowTurn,
	attachWindowTurn,
	ensureWindowHost,
	findWindowHost,
	listWindowSessions,
	mergeListedSessions,
	sendToWindow,
	startInWindow,
	watchWindow,
} from "./window-sessions";

function windowClient(
	clientId: string,
	sessions: Array<Record<string, unknown>>,
	displayName = "VS Code · repo",
): HubClientRecord {
	return {
		clientId,
		clientType: SESSION_HOST_CLIENT_TYPE,
		displayName,
		actorKind: "client",
		connectedAt: 0,
		lastSeenAt: 0,
		transport: "websocket",
		capabilities: [{ name: SESSION_HOST_CAPABILITY }],
		metadata: { [HOSTED_SESSIONS_METADATA_KEY]: sessions },
	} as unknown as HubClientRecord;
}

const client = (clients: HubClientRecord[]) => ({
	listClients: vi.fn(async () => clients),
	requestCapability: vi.fn(async () => ({ result: { text: "done" } })),
});

describe("window sessions", () => {
	it("lists the conversations open in VS Code windows, with their window", async () => {
		const hub = client([
			windowClient("w1", [
				{
					sessionId: "s1",
					title: "Fix tests",
					status: "running",
					updatedAt: 5,
				},
			]),
			{
				...windowClient("tg", [{ sessionId: "nope", status: "idle" }]),
				clientType: "cline-connector",
			},
		]);
		expect(await listWindowSessions(hub)).toEqual([
			{
				sessionId: "s1",
				status: "running",
				metadata: { title: "Fix tests" },
				updatedAt: 5,
				host: "VS Code · repo",
				hostClientId: "w1",
			},
		]);
		expect(await findWindowHost(hub, "s1")).toBe("w1");
		expect(await findWindowHost(hub, "gone")).toBeUndefined();
	});

	it("lists nothing when the hub cannot list its clients", async () => {
		const hub = client([]);
		hub.listClients.mockRejectedValueOnce(new Error("old hub"));
		expect(await listWindowSessions(hub)).toEqual([]);
	});

	it("shows window conversations first in /sessions and binds them by number", async () => {
		const rows = mergeListedSessions(
			[
				{
					sessionId: "h1",
					status: "idle",
					metadata: { title: "Hub one" },
					updatedAt: 9,
				},
				{ sessionId: "s1", status: "idle", metadata: { title: "stale copy" } },
			],
			await listWindowSessions(
				client([
					windowClient("w1", [
						{ sessionId: "s1", title: "Fix tests", status: "waiting" },
					]),
				]),
			),
		);
		expect(rows.map((row) => row.sessionId)).toEqual(["s1", "h1"]);
		const listing = formatSessionListing(rows, "s1", 10);
		expect(listing).toContain('⏸ waiting · "Fix tests" · VS Code · repo');
		expect(listing).not.toContain("not listed yet");
		const picked = pickListedSession(rows, "s1");
		expect("session" in picked && picked.session.hostClientId).toBe("w1");
	});

	it("sends a message and an abort to the window as session.host requests", async () => {
		const hub = client([]);
		const sent = await sendToWindow(hub, {
			sessionId: "s1",
			hostClientId: "w1",
			prompt: "run it",
			requesterClientId: "tg",
		});
		expect(sent).toEqual({ result: { text: "done" } });
		expect(hub.requestCapability).toHaveBeenCalledWith({
			sessionId: "s1",
			capabilityName: SESSION_HOST_CAPABILITY,
			targetClientId: "w1",
			payload: { action: "send", prompt: "run it", requesterClientId: "tg" },
			timeoutMs: null,
		});
		await abortWindowTurn(hub, { sessionId: "s1", hostClientId: "w1" });
		expect(hub.requestCapability).toHaveBeenLastCalledWith(
			expect.objectContaining({ payload: { action: "abort" } }),
		);
	});
});

describe("a closed window conversation", () => {
	it("is listed once, by the window that has it open if any", async () => {
		const hub = client([
			windowClient("w1", [
				{ sessionId: "old", status: "closed", title: "Old" },
			]),
			windowClient("w2", [
				{ sessionId: "old", status: "idle", title: "Old" },
				{ sessionId: "older", status: "closed" },
			]),
			windowClient("w3", [{ sessionId: "older", status: "closed" }]),
		]);
		const rows = await listWindowSessions(hub);
		expect(
			rows.map((row) => [row.sessionId, row.status, row.hostClientId]),
		).toEqual([
			["old", "idle", "w2"],
			["older", "closed", "w2"],
		]);
		// Only an open conversation has a host to send to.
		expect(await findWindowHost(hub, "older")).toBeUndefined();
	});

	it("is reopened in a window that has it in its history before a message goes", async () => {
		const hub = client([
			windowClient("w1", [
				{ sessionId: "now", status: "idle" },
				{ sessionId: "old", status: "closed" },
			]),
		]);
		expect(await ensureWindowHost(hub, "old")).toEqual({
			hostClientId: "w1",
			reopened: "VS Code · repo",
		});
		expect(hub.requestCapability).toHaveBeenCalledWith(
			expect.objectContaining({
				sessionId: "old",
				targetClientId: "w1",
				payload: { action: "open" },
			}),
		);
		expect(await ensureWindowHost(hub, "now")).toEqual({ hostClientId: "w1" });
		expect(await ensureWindowHost(hub, "unknown")).toBeUndefined();
	});
});

describe("following a window", () => {
	it("starts a fresh conversation, attaches to its turn and watches for desk turns", async () => {
		const requestCapability = vi
			.fn()
			.mockResolvedValueOnce({ sessionId: "s9", turnId: "turn-1" })
			.mockResolvedValueOnce({ result: { text: "Hi" } })
			.mockResolvedValueOnce({
				started: true,
				turnId: "turn-2",
				prompt: "run the tests",
			})
			.mockResolvedValueOnce({ closed: true, sessionId: "s10" });
		const hub = { listClients: vi.fn(async () => []), requestCapability };
		expect(
			await startInWindow(hub, {
				sessionId: "new",
				hostClientId: "w1",
				prompt: "hello",
				requesterClientId: "discord-1",
				fresh: true,
			}),
		).toEqual({ sessionId: "s9", turnId: "turn-1" });
		expect(
			await attachWindowTurn(hub, {
				sessionId: "s9",
				hostClientId: "w1",
				turnId: "turn-1",
			}),
		).toEqual({ result: { text: "Hi" } });
		const watch = {
			sessionId: "s9",
			hostClientId: "w1",
			requesterClientId: "discord-1",
		};
		expect(await watchWindow(hub, watch)).toEqual({
			started: true,
			turnId: "turn-2",
			prompt: "run the tests",
		});
		expect(await watchWindow(hub, watch)).toEqual({ closed: true });
		expect(requestCapability.mock.calls.map((call) => call[0])).toEqual([
			expect.objectContaining({
				sessionId: "new",
				targetClientId: "w1",
				payload: {
					action: "start",
					prompt: "hello",
					requesterClientId: "discord-1",
					fresh: true,
				},
			}),
			expect.objectContaining({
				payload: { action: "attach", turnId: "turn-1" },
				timeoutMs: null,
			}),
			expect.objectContaining({
				payload: { action: "watch", requesterClientId: "discord-1" },
				timeoutMs: null,
			}),
			expect.anything(),
		]);
	});
});
