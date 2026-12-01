import { describe, expect, it, vi } from "vitest";
import {
	handleCapabilityCancel,
	requestCapability,
} from "./capability-handlers";
import type { HubTransportContext } from "./context";

function context(departed: string[] = []) {
	const publish = vi.fn();
	const ctx = {
		pendingCapabilityRequests: new Map(),
		departedClientIds: new Set(departed),
		publish,
		buildEvent: (event: string, payload: Record<string, unknown>) => ({
			event,
			payload,
		}),
	} as unknown as HubTransportContext;
	return { ctx, publish };
}

describe("requestCapability", () => {
	it("refuses at once when the serving client has disconnected", async () => {
		// A connector restarted under a new id; its old sessions still name the
		// old one. Waiting would hang the tool call for good.
		const { ctx, publish } = context(["telegram-1-1"]);
		await expect(
			requestCapability(
				ctx,
				"s1",
				"tool_executor.askQuestion",
				{},
				"telegram-1-1",
			),
		).rejects.toThrow(/telegram-1-1, which has disconnected/);
		expect(publish).not.toHaveBeenCalled();
		expect(ctx.pendingCapabilityRequests.size).toBe(0);
	});

	it("asks a client that is still there", async () => {
		const { ctx, publish } = context(["someone-else"]);
		const pending = requestCapability(
			ctx,
			"s1",
			"tool_executor.askQuestion",
			{ args: ["Which?", ["a", "b"]] },
			"telegram-2-2",
		);
		expect(publish).toHaveBeenCalledTimes(1);
		const [request] = [...ctx.pendingCapabilityRequests.values()];
		request.resolve({ ok: true, payload: { result: "a" } });
		await expect(pending).resolves.toEqual({ result: "a" });
	});
});

describe("capability.cancel", () => {
	it("withdraws only the caller's own requests and tells the client asked", async () => {
		const { ctx, publish } = context();
		const mine = requestCapability(
			ctx,
			"s1",
			"ask_question",
			{},
			"tg-1",
			undefined,
			"window-1",
		);
		const theirs = requestCapability(
			ctx,
			"s1",
			"ask_question",
			{},
			"tg-1",
			undefined,
			"window-2",
		);
		publish.mockClear();
		const reply = handleCapabilityCancel(ctx, {
			version: "v1",
			command: "capability.cancel",
			requestId: "r1",
			clientId: "window-1",
			payload: {
				sessionId: "s1",
				capabilityName: "ask_question",
				targetClientId: "tg-1",
				reason: "Answered in VS Code.",
			},
		} as never);
		expect(reply.payload).toEqual({ cancelled: 1 });
		await expect(mine).rejects.toThrow("Answered in VS Code.");
		expect(publish).toHaveBeenCalledWith(
			expect.objectContaining({
				event: "capability.resolved",
				payload: expect.objectContaining({
					cancelled: true,
					targetClientId: "tg-1",
				}),
			}),
		);
		expect(ctx.pendingCapabilityRequests.size).toBe(1);
		const [left] = [...ctx.pendingCapabilityRequests.values()];
		left.resolve({ ok: true, payload: {} });
		await expect(theirs).resolves.toEqual({});
	});
});
