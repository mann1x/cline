import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connectorToolPolicies } from "./session-profile";

const {
	mockGetLastUsedProviderSettings,
	mockGetProviderSettings,
	mockResolveSystemPrompt,
	mockGetProviderCollection,
	mockGetBooleanFlagEnabled,
} = vi.hoisted(() => ({
	mockGetLastUsedProviderSettings: vi.fn(),
	mockGetProviderSettings: vi.fn(),
	mockResolveSystemPrompt: vi.fn(),
	mockGetProviderCollection: vi.fn(),
	mockGetBooleanFlagEnabled: vi.fn(),
}));

vi.mock("@cline/core", async () => {
	const actual =
		await vi.importActual<typeof import("@cline/core")>("@cline/core");
	return {
		...actual,
		// No server in a unit test: the /api/show primer answers nothing.
		primeDeclaredNumCtx: vi.fn(async () => undefined),
		ProviderSettingsManager: class {
			getLastUsedProviderSettings(options?: unknown) {
				return mockGetLastUsedProviderSettings(options);
			}

			getProviderSettings(providerId: string) {
				return mockGetProviderSettings(providerId);
			}
		},
		CoreSessionService: class {},
		SqliteSessionStore: class {},
		Llms: {
			...actual.Llms,
			getProviderCollection: mockGetProviderCollection,
		},
	};
});

vi.mock("../runtime/prompt", () => ({
	resolveSystemPrompt: mockResolveSystemPrompt,
}));

vi.mock("../utils/helpers", () => ({
	resolveWorkspaceRoot: vi.fn((cwd: string) => cwd),
}));

vi.mock("../utils/feature-flags", () => ({
	getCliFeatureFlagsService: () => ({
		getBooleanFlagEnabled: mockGetBooleanFlagEnabled,
	}),
}));

vi.mock("../commands/auth", async () => {
	const actual =
		await vi.importActual<typeof import("../commands/auth")>(
			"../commands/auth",
		);
	return {
		...actual,
		ensureOAuthProviderApiKey: vi.fn(),
	};
});

// Hermetic: never this machine's own extension state.
vi.mock("./session-profile", async () => {
	const actual =
		await vi.importActual<typeof import("./session-profile")>(
			"./session-profile",
		);
	return { ...actual, readExtensionGlobalState: () => undefined };
});

import {
	buildConnectorStartRequest,
	buildThreadStartRequest,
	connectorProfileStartRequests,
	connectorPromptKey,
	isReusableConnectorSession,
} from "./session-runtime";

describe("buildConnectorStartRequest", () => {
	beforeEach(() => {
		mockGetBooleanFlagEnabled.mockReturnValue(false);
	});

	afterEach(() => {
		vi.clearAllMocks();
		delete process.env.OPENROUTER_API_KEY;
	});

	it("runs the extension's Act model with its profile's settings, and asks for tools", async () => {
		// pandorum, 2026-11-29: the connector ran the provider that last wrote
		// providers.json (ollama, the escalation profile's cloud model).
		mockGetLastUsedProviderSettings.mockReturnValue({ provider: "ollama" });
		mockGetProviderSettings.mockImplementation((id: string) =>
			id === "xollama"
				? { provider: "xollama", baseUrl: "http://pandorum:22434" }
				: { provider: "ollama", model: "glm-5.3-flash:cloud" },
		);
		mockGetProviderCollection.mockReturnValue({ provider: { env: [] } });
		mockResolveSystemPrompt.mockResolvedValue("system");
		const log = vi.fn();
		const request = await buildConnectorStartRequest({
			options: { cwd: "/w", mode: "act", enableTools: true, apiKey: "k" },
			io: { writeln: vi.fn(), writeErr: vi.fn() },
			loggerConfig: { enabled: false, level: "info", destination: "stdout" },
			systemRules: "Rules",
			log,
			readGlobalState: () => ({
				actModeApiProvider: "xollama",
				actModeApiModelId: "omnimerge-v6",
				apiConfigurationProfiles: JSON.stringify([
					{
						name: "pandorumx - v6",
						updatedAt: 1,
						snapshot: {
							mode: { apiProvider: "xollama", apiModelId: "omnimerge-v6" },
							providerConfig: { contextWindow: 96000 },
						},
					},
				]),
				activeApiConfigurationProfile: JSON.stringify({
					act: "pandorumx - v6",
				}),
			}),
		});
		expect(request).toMatchObject({
			provider: "xollama",
			model: "omnimerge-v6",
			baseUrl: "http://pandorum:22434",
			providerSettingsOverlay: { contextWindow: 96000 },
			autoApproveTools: false,
			toolPolicies: { "*": { autoApprove: false } },
		});
		expect(log).toHaveBeenCalledWith(
			expect.stringContaining(
				'xollama / omnimerge-v6 (act profile "pandorumx - v6"), approvals ask',
			),
		);
		await expect(
			buildConnectorStartRequest({
				options: {
					cwd: "/w",
					mode: "act",
					enableTools: true,
					provider: "ollama",
					profile: "pandorumx - v6",
				},
				io: { writeln: vi.fn(), writeErr: vi.fn() },
				loggerConfig: { enabled: false, level: "info", destination: "stdout" },
				systemRules: "Rules",
			}),
		).rejects.toThrow(/--profile or --provider, not both/);
	});

	it("falls back to provider env vars when persisted settings have no api key", async () => {
		mockGetLastUsedProviderSettings.mockReturnValue({ provider: "openrouter" });
		mockGetProviderSettings.mockReturnValue({
			provider: "openrouter",
			model: "anthropic/claude-sonnet-4.6",
		});
		mockGetProviderCollection.mockReturnValue({
			provider: { env: ["OPENROUTER_API_KEY"] },
		});
		mockResolveSystemPrompt.mockResolvedValue("system");
		process.env.OPENROUTER_API_KEY = "env-openrouter-key";

		const request = await buildConnectorStartRequest({
			options: {
				cwd: "/tmp/work",
				mode: "act",
				enableTools: false,
			},
			io: { writeln: vi.fn(), writeErr: vi.fn() },
			loggerConfig: { enabled: false, level: "info", destination: "stdout" },
			systemRules: "Rules",
		});

		expect(request.provider).toBe("openrouter");
		expect(request.apiKey).toBe("env-openrouter-key");
		expect(request.model).toBe("anthropic/claude-sonnet-4.6");
		expect(mockGetLastUsedProviderSettings).toHaveBeenCalledWith({
			isClinePassEnabled: true,
		});
	});

	it("uses auth material resolved by provider settings manager", async () => {
		mockGetLastUsedProviderSettings.mockReturnValue({ provider: "cline-pass" });
		mockGetProviderSettings.mockReturnValue({
			provider: "cline-pass",
			auth: { accessToken: "workos:resolved-token" },
		});
		mockGetProviderCollection.mockReturnValue({
			provider: { env: ["CLINE_API_KEY"] },
		});
		mockResolveSystemPrompt.mockResolvedValue("system");

		const request = await buildConnectorStartRequest({
			options: {
				cwd: "/tmp/work",
				mode: "act",
				enableTools: false,
			},
			io: { writeln: vi.fn(), writeErr: vi.fn() },
			loggerConfig: { enabled: false, level: "info", destination: "stdout" },
			systemRules: "Rules",
			defaultModel: "cline-pass/glm-5.2",
		});

		expect(request.provider).toBe("cline-pass");
		expect(request.apiKey).toBe("workos:resolved-token");
		expect(request.model).toBe("cline-pass/glm-5.2");
	});

	it("falls back to the provider's declared default, skipping the placeholder", async () => {
		const build = (defaultModelId: string) => {
			mockGetLastUsedProviderSettings.mockReturnValue({ provider: "deepseek" });
			mockGetProviderSettings.mockReturnValue({
				provider: "deepseek",
				apiKey: "ds-key",
			});
			mockGetProviderCollection.mockReturnValue({
				provider: { env: [], defaultModelId },
			});
			mockResolveSystemPrompt.mockResolvedValue("system");
			return buildConnectorStartRequest({
				options: { cwd: "/tmp/work", mode: "act", enableTools: false },
				io: { writeln: vi.fn(), writeErr: vi.fn() },
				loggerConfig: { enabled: false, level: "info", destination: "stdout" },
				systemRules: "Rules",
			});
		};

		await expect(build("deepseek-v4-flash")).resolves.toMatchObject({
			model: "deepseek-v4-flash",
		});
		await expect(build("default")).resolves.toMatchObject({
			model: "anthropic/claude-sonnet-5.5",
		});
	});

	it("uses auth material resolved by provider settings manager", async () => {
		mockGetLastUsedProviderSettings.mockReturnValue({ provider: "cline-pass" });
		mockGetProviderSettings.mockReturnValue({
			provider: "cline-pass",
			auth: { accessToken: "workos:resolved-token" },
		});
		mockGetProviderCollection.mockReturnValue({
			provider: { env: ["CLINE_API_KEY"] },
		});
		mockResolveSystemPrompt.mockResolvedValue("system");

		const request = await buildConnectorStartRequest({
			options: {
				cwd: "/tmp/work",
				mode: "act",
				enableTools: false,
			},
			io: { writeln: vi.fn(), writeErr: vi.fn() },
			loggerConfig: { enabled: false, level: "info", destination: "stdout" },
			systemRules: "Rules",
			defaultModel: "cline-pass/glm-5.2",
		});

		expect(request.provider).toBe("cline-pass");
		expect(request.apiKey).toBe("workos:resolved-token");
		expect(request.model).toBe("cline-pass/glm-5.2");
	});
});

describe("isReusableConnectorSession", () => {
	it("rejects missing and terminal sessions", () => {
		expect(isReusableConnectorSession(undefined)).toBe(false);
		expect(isReusableConnectorSession({ sessionId: "" })).toBe(false);
		expect(
			isReusableConnectorSession({ sessionId: "s1", status: "completed" }),
		).toBe(false);
		expect(
			isReusableConnectorSession({ sessionId: "s1", status: "failed" }),
		).toBe(false);
		expect(
			isReusableConnectorSession({ sessionId: "s1", status: "aborted" }),
		).toBe(false);
		expect(
			isReusableConnectorSession({ sessionId: "s1", status: "cancelled" }),
		).toBe(false);
	});

	it("accepts live and status-omitted sessions", () => {
		expect(
			isReusableConnectorSession({ sessionId: "s1", status: "running" }),
		).toBe(true);
		expect(
			isReusableConnectorSession({ sessionId: "s1", status: "idle" }),
		).toBe(true);
		expect(isReusableConnectorSession({ sessionId: "s1" })).toBe(true);
	});
});

// A connector (Slack and the others) got the team tools whenever it had
// tools at all: eighteen of them, ~2.9k tokens a request, unasked.
describe("buildThreadStartRequest", () => {
	const base = {
		workspaceRoot: "/w",
		cwd: "/w",
		provider: "anthropic",
		model: "m",
		enableTools: true,
	} as Parameters<typeof buildThreadStartRequest>[0];

	it("leaves the teammates off with tools on, unless the start request asks", () => {
		expect(buildThreadStartRequest(base, {}).enableTeams).toBe(false);
		expect(buildThreadStartRequest(base, {}).enableSpawn).toBe(true);
		expect(
			buildThreadStartRequest({ ...base, enableTeams: true }, {}).enableTeams,
		).toBe(true);
		expect(
			buildThreadStartRequest(
				{ ...base, enableTeams: true },
				{ enableTools: false },
			).enableTeams,
		).toBe(false);
	});

	it("keeps another hub's folder and prompt, not this machine's", () => {
		const peerBase = {
			...base,
			cwd: "/srv/work",
			workspaceRoot: "/srv/work",
			systemPrompt: "theirs",
		};
		const local = {
			cwd: "c:\\Users\\me\\test",
			workspaceRoot: "c:\\Users\\me\\test",
		};
		const onPeer = buildThreadStartRequest(peerBase, {
			...local,
			hubPeer: "a5e5",
		});
		expect(onPeer).toMatchObject({
			cwd: "/srv/work",
			workspaceRoot: "/srv/work",
			systemPrompt: "theirs",
		});
		// On this machine the chat's folder still wins.
		expect(buildThreadStartRequest(peerBase, local).cwd).toBe(
			"c:\\Users\\me\\test",
		);
	});

	it("follows the chat's agents and MCP choices from the /new card", () => {
		const request = buildThreadStartRequest(base, {
			enableSpawn: false,
			enableTeams: true,
			disabledMcpServers: ["github"],
		});
		expect(request.enableSpawn).toBe(false);
		expect(request.enableTeams).toBe(true);
		expect(request.disabledMcpServers).toEqual(["github"]);
		expect(
			buildThreadStartRequest(base, {}).disabledMcpServers,
		).toBeUndefined();
	});

	it("uses a chat's own prompt only for its own folder and the model it was written for", () => {
		const start = { ...base, systemPrompt: "template prompt" };
		const key = connectorPromptKey(start);
		expect(key).toBe("anthropic/m");
		// Same folder as the connector: the start request's prompt.
		expect(
			buildThreadStartRequest(start, {
				cwd: "/w",
				systemPrompt: "own",
				systemPromptKey: key,
			}).systemPrompt,
		).toBe("template prompt");
		// A folder of its own, written for this model: its own.
		expect(
			buildThreadStartRequest(start, {
				cwd: "/other",
				systemPrompt: "own",
				systemPromptKey: key,
			}).systemPrompt,
		).toBe("own");
		// Written for another model, or before keys existed: stale.
		for (const systemPromptKey of ["ollama/glm", undefined]) {
			expect(
				buildThreadStartRequest(start, {
					cwd: "/other",
					systemPrompt: "own",
					systemPromptKey,
				}).systemPrompt,
			).toBe("template prompt");
		}
	});

	it("follows /yolo with the policies, except on a read-only connector", () => {
		const ask = { ...base, toolPolicies: { "*": { autoApprove: false } } };
		// A question is never held for approval (pandorum, 2026-11-29: the
		// thread's policies dropped the ask_question exception).
		expect(buildThreadStartRequest(ask, {}).toolPolicies).toEqual(
			connectorToolPolicies("ask"),
		);
		expect(buildThreadStartRequest(ask, {}).toolPolicies?.ask_question).toEqual(
			{ autoApprove: true },
		);
		expect(
			buildThreadStartRequest(ask, { autoApproveTools: true }).toolPolicies,
		).toEqual({ "*": { autoApprove: true } });
		const readOnly = {
			...base,
			toolPolicies: {
				"*": { enabled: false, autoApprove: false },
				read_files: { enabled: true, autoApprove: true },
			},
		};
		const yolo = buildThreadStartRequest(readOnly, { autoApproveTools: true });
		expect(yolo.toolPolicies).toEqual(readOnly.toolPolicies);
		expect(yolo.autoApproveTools).toBe(false);
		// No policies on the base (another host): left to autoApproveTools.
		expect(buildThreadStartRequest(base, {}).toolPolicies).toBeUndefined();
	});

	it("CLINE_TEAMMATES=1 on the connector process opts its threads in", async () => {
		mockGetLastUsedProviderSettings.mockReturnValue({ provider: "anthropic" });
		mockGetProviderSettings.mockReturnValue({ provider: "anthropic" });
		mockGetProviderCollection.mockReturnValue({ provider: { env: [] } });
		mockResolveSystemPrompt.mockResolvedValue("system");
		const start = () =>
			buildConnectorStartRequest({
				options: { cwd: "/w", mode: "act", enableTools: true, apiKey: "k" },
				io: { writeln: vi.fn(), writeErr: vi.fn() },
				loggerConfig: { enabled: false, level: "info", destination: "stdout" },
				systemRules: "Rules",
				readGlobalState: () => undefined,
			});
		const previous = process.env.CLINE_TEAMMATES;
		try {
			delete process.env.CLINE_TEAMMATES;
			expect(buildThreadStartRequest(await start(), {}).enableTeams).toBe(
				false,
			);
			process.env.CLINE_TEAMMATES = "1";
			expect(buildThreadStartRequest(await start(), {}).enableTeams).toBe(true);
		} finally {
			if (previous === undefined) delete process.env.CLINE_TEAMMATES;
			else process.env.CLINE_TEAMMATES = previous;
		}
	});
});

describe("connectorProfileStartRequests", () => {
	const state = {
		apiConfigurationProfiles: JSON.stringify([
			{
				name: "lappy",
				snapshot: { global: {}, mode: { apiProvider: "ollama" } },
			},
			{
				name: "cloud",
				snapshot: { global: {}, mode: { apiProvider: "anthropic" } },
			},
		]),
	};

	it("lists the saved profiles, read each time", () => {
		let current: Record<string, unknown> = state;
		const requests = connectorProfileStartRequests(
			async () => ({}) as never,
			() => current,
		);
		expect(requests.listProfiles()).toEqual(["lappy", "cloud"]);
		current = {};
		expect(requests.listProfiles()).toEqual([]);
	});

	it("builds a profile's start request once, and tries again after a failure", async () => {
		let calls = 0;
		const requests = connectorProfileStartRequests(
			async (profile) => {
				calls++;
				if (calls === 1) throw new Error(`No profile named "${profile}"`);
				return { model: profile } as never;
			},
			() => state,
		);
		await expect(requests.startRequestForProfile("lappy")).rejects.toThrow(
			"No profile named",
		);
		expect(await requests.startRequestForProfile("lappy")).toEqual({
			model: "lappy",
		});
		expect(await requests.startRequestForProfile("LAPPY")).toEqual({
			model: "lappy",
		});
		expect(calls).toBe(2);
	});
});
