import type { HubSessionClient } from "@cline/core";
import type { ChatStartSessionRequest } from "@cline/shared";
import { describe, expect, it } from "vitest";
import {
	fitsPlatform,
	isMixedPath,
	peerStartRequest,
	peerTargets,
} from "./peer-hubs";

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

describe("the hubs /new offers", () => {
	const hub = (id: string) => ({ id, name: `hub-${id}` });
	const row = (
		sessionId: string,
		id: string,
		updatedAt: number,
		metadata: Record<string, unknown> = { provider: "ollama", model: "m" },
	) => ({
		sessionId,
		hubPeer: hub(id),
		cwd: `/w/${sessionId}`,
		updatedAt,
		metadata,
	});

	it("takes each hub's newest conversation with a provider, model and folder", () => {
		const targets = peerTargets(
			[
				row("old", "a", 1),
				row("new", "a", 3),
				row("nomodel", "a", 9, { provider: "ollama" }),
				row("b1", "b", 2),
			],
			{},
		);
		expect(targets.map((t) => [t.id, t.template, t.cwd])).toEqual([
			["a", "new", "/w/new"],
			["b", "b1", "/w/b1"],
		]);
	});

	it("skips a conversation whose folder mixes a POSIX path with a Windows drive", () => {
		const broken = {
			...row("broken", "a", 9),
			cwd: "/srv/cli/c:\\Users\\me\\test",
		};
		expect(peerTargets([broken, row("ok", "a", 1)], {})[0]?.template).toBe(
			"ok",
		);
		expect(isMixedPath("/srv/cli/c:\\Users\\me")).toBe(true);
		expect(isMixedPath("c:\\Users\\me")).toBe(false);
		expect(isMixedPath("/srv/work")).toBe(false);
	});

	it("skips a folder that cannot exist on that hub's OS", () => {
		const linuxHub = { id: "a", name: "hub-a", platform: "linux" };
		const winRow = {
			...row("win", "a", 9),
			hubPeer: linuxHub,
			cwd: "c:\\Users\\me\\test",
		};
		const okRow = { ...row("ok", "a", 1), hubPeer: linuxHub };
		expect(peerTargets([winRow, okRow], {})[0]?.template).toBe("ok");
		expect(fitsPlatform("c:\\Users\\me", "win32")).toBe(true);
		expect(fitsPlatform("\\\\server\\share", "win32")).toBe(true);
		expect(fitsPlatform("/srv/work", "win32")).toBe(false);
		expect(fitsPlatform("/srv/work", "linux")).toBe(true);
		expect(fitsPlatform("c:\\Users\\me", "darwin")).toBe(false);
		expect(fitsPlatform("c:\\Users\\me", undefined)).toBe(true);
	});

	it("copies the chat's own conversation for the hub it is on", () => {
		const [target] = peerTargets([row("new", "a", 3), row("mine", "a", 1)], {
			hubPeer: "a",
			sessionId: "mine",
			peerCwd: "/chosen",
		});
		expect(target).toMatchObject({ template: "mine", cwd: "/chosen" });
	});
});
