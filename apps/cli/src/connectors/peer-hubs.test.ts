import type { HubSessionClient } from "@cline/core";
import type { ChatStartSessionRequest } from "@cline/shared";
import { describe, expect, it } from "vitest";
import { peerStartRequest } from "./peer-hubs";

const chat: ChatStartSessionRequest = {
	provider: "openrouter",
	model: "this-machine-model",
	apiKey: "sk-this-machine",
	baseUrl: "http://127.0.0.1:11434",
	workspaceRoot: "C:\\Users\\me\\project",
	cwd: "C:\\Users\\me\\project",
	systemPrompt: "this machine's prompt",
	enableTools: true,
	sandbox: { confine: true, extraRoots: ["C:\\extra"] },
	agentPluginPaths: ["C:\\plugins"],
	toolPolicies: { "*": { autoApprove: false } },
	source: "telegram",
} as ChatStartSessionRequest;

function client(row: unknown): HubSessionClient {
	return { getSession: async () => row } as unknown as HubSessionClient;
}

describe("a conversation on another hub", () => {
	it("runs with its own provider, model, folder, mode and prompt, and nothing of this machine's", async () => {
		const request = await peerStartRequest(
			client({
				sessionId: "s1",
				cwd: "/srv/work",
				workspaceRoot: "/srv/work",
				metadata: {
					provider: "ollama",
					model: "gemma4:31b-cloud",
					mode: "plan",
					systemPrompt: "its prompt",
					enableTools: true,
					autoApproveTools: true,
				},
			}),
			"s1",
			chat,
		);
		expect(request).toMatchObject({
			provider: "ollama",
			model: "gemma4:31b-cloud",
			workspaceRoot: "/srv/work",
			cwd: "/srv/work",
			mode: "plan",
			systemPrompt: "its prompt",
			autoApproveTools: true,
			toolPolicies: chat.toolPolicies,
		});
		const text = JSON.stringify(request);
		for (const leaked of [
			"sk-this-machine",
			"11434",
			"this machine's prompt",
			"C:\\\\",
			"this-machine-model",
		]) {
			expect(text).not.toContain(leaked);
		}
	});

	it("is undefined when the other hub does not know it, or did not record its model", async () => {
		expect(
			await peerStartRequest(client(undefined), "s1", chat),
		).toBeUndefined();
		expect(
			await peerStartRequest(
				client({
					sessionId: "s1",
					cwd: "/w",
					metadata: { provider: "ollama" },
				}),
				"s1",
				chat,
			),
		).toBeUndefined();
	});
});
