import { describe, expect, it, vi } from "vitest";
import { requestCapability } from "./capability-handlers";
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
