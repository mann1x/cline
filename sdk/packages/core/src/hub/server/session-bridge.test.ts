import {
	HOSTED_SESSIONS_METADATA_KEY,
	type HubEventEnvelope,
	SESSION_HOST_CAPABILITY,
} from "@cline/shared";
import { describe, expect, it, vi } from "vitest";
import {
	handleApprovalRequest,
	resolvePendingApproval,
} from "./handlers/approval-handlers";
import {
	handleCapabilityRequest,
	publishSessionHostProgress,
} from "./handlers/capability-handlers";
import type { HubTransportContext } from "./handlers/context";

function context(overrides: Partial<Record<string, unknown>> = {}) {
	const published: HubEventEnvelope[] = [];
	const ctx = {
		clients: new Map(),
		pendingApprovals: new Map(),
		sessionState: new Map(),
		sessionHost: {
			getSession: async () => {
				throw new Error("not a hub session");
			},
		},
		publish: (event: HubEventEnvelope) => published.push(event),
		buildEvent: (event: string, payload: unknown, sessionId?: string) => ({
			event,
			payload,
			sessionId,
		}),
		...overrides,
	} as unknown as HubTransportContext;
	return { ctx, published };
}

describe("session bridge: progress of a session.host request", () => {
	it("publishes a window's turn events on its conversation, and nothing else", () => {
		const { ctx, published } = context();
		publishSessionHostProgress(ctx, "s1", {
			event: "assistant.delta",
			payload: { text: "Hi" },
		});
		publishSessionHostProgress(ctx, "s1", {
			event: "run.completed",
			payload: { text: "forged end" },
		});
		publishSessionHostProgress(ctx, "s1", { event: "tool.started" });
		expect(published).toEqual([
			{ event: "assistant.delta", payload: { text: "Hi" }, sessionId: "s1" },
		]);
	});

	it("passes a progress handler for session.host requests only", async () => {
		const requestCapability = vi.fn(
			async (
				_sessionId: string,
				_name: string,
				_payload: unknown,
				_target: string,
				onProgress?: (payload: Record<string, unknown>) => void,
			) => {
				onProgress?.({ event: "tool.started", payload: { toolName: "x" } });
				return { result: { text: "done" } };
			},
		);
		const { ctx, published } = context({ requestCapability });
		const reply = await handleCapabilityRequest(ctx, {
			version: "v1",
			command: "capability.request",
			clientId: "telegram",
			payload: {
				sessionId: "s1",
				capabilityName: SESSION_HOST_CAPABILITY,
				targetClientId: "window",
				payload: { action: "send", prompt: "hello" },
			},
		});
		expect(reply.ok).toBe(true);
		expect(reply.payload).toEqual({ result: { text: "done" } });
		expect(published).toEqual([
			{ event: "tool.started", payload: { toolName: "x" }, sessionId: "s1" },
		]);

		await handleCapabilityRequest(ctx, {
			version: "v1",
			command: "capability.request",
			clientId: "telegram",
			payload: {
				sessionId: "s1",
				capabilityName: "ask_question",
				targetClientId: "window",
			},
		});
		expect(requestCapability.mock.calls[1]?.[4]).toBeUndefined();
	});
});

describe("session bridge: approval.request", () => {
	const hosting = (sessionId: string) =>
		new Map([
			[
				"window",
				{
					clientId: "window",
					metadata: {
						[HOSTED_SESSIONS_METADATA_KEY]: [{ sessionId, status: "running" }],
					},
				},
			],
		]);

	it("refuses a conversation the client does not host", async () => {
		const { ctx, published } = context({ clients: hosting("other") });
		const reply = await handleApprovalRequest(ctx, {
			version: "v1",
			command: "approval.request",
			clientId: "window",
			payload: { sessionId: "s1", toolCallId: "c1", toolName: "write_to_file" },
		});
		expect(reply.ok).toBe(false);
		expect(reply.error?.code).toBe("approval_not_hosted");
		expect(published).toEqual([]);
	});

	it("asks the connectors as for a hub run and replies with the decision", async () => {
		const { ctx, published } = context({ clients: hosting("s1") });
		const pending = handleApprovalRequest(ctx, {
			version: "v1",
			command: "approval.request",
			clientId: "window",
			payload: {
				sessionId: "s1",
				toolCallId: "c1",
				toolName: "write_to_file",
				input: { path: "a.ts" },
			},
		});
		await vi.waitFor(() => expect(published).toHaveLength(1));
		const requested = published[0];
		expect(requested?.event).toBe("approval.requested");
		expect(requested?.sessionId).toBe("s1");
		const payload = requested?.payload as Record<string, unknown>;
		expect(payload.toolName).toBe("write_to_file");
		expect(payload.inputJson).toBe(JSON.stringify({ path: "a.ts" }));
		resolvePendingApproval(ctx, String(payload.approvalId), {
			approved: false,
			reason: "not now",
		});
		const reply = await pending;
		expect(reply.ok).toBe(true);
		expect(reply.payload).toEqual({ approved: false, reason: "not now" });
	});
});
