import { describe, expect, it } from "vitest";
import {
	connectorToolPolicies,
	modelIdKeyFor,
	parseConnectorApprovals,
	resolveConnectorModelChoice,
} from "./session-profile";

/** Global state shaped as pandorum's was on 2026-11-29. */
function pandorumState(): Record<string, unknown> {
	const profiles = [
		{
			name: "pandorumx - Omnimege v6 iq2_xxs",
			updatedAt: 1,
			snapshot: {
				global: { ollamaBaseUrl: "http://pandorum:22434" },
				mode: {
					apiProvider: "xollama",
					apiModelId: "omnimerge-v6-mtp_tb_27b:iq2xxs-128k-FIXED",
					ollamaModelId: "v9-agentic_std12_tb:q4km-64k",
				},
				providerConfig: {
					baseUrl: "http://pandorum:22434",
					contextWindow: 96000,
					sampling: { temperature: 0.6 },
				},
			},
		},
		{
			name: "pandorum - glm-5.3-flash:cloud",
			updatedAt: 2,
			snapshot: {
				global: {},
				mode: {
					apiProvider: "ollama",
					apiModelId: "unused",
					ollamaModelId: "glm-5.3-flash:cloud",
				},
				providerConfig: {
					baseUrl: "http://pandorum:11434",
					contextWindow: 512000,
				},
			},
		},
	];
	return {
		actModeApiProvider: "xollama",
		planModeApiProvider: "xollama",
		actModeApiModelId: "omnimerge-v6-mtp_tb_27b:iq2xxs-128k-FIXED",
		actModeOllamaModelId: "v9-agentic_std12_tb:q4km-64k",
		apiConfigurationProfiles: JSON.stringify(profiles),
		activeApiConfigurationProfile: JSON.stringify({
			act: "pandorumx - Omnimege v6 iq2_xxs",
			escalation: "pandorum - glm-5.3-flash:cloud",
		}),
	};
}

const shared: Record<string, Record<string, unknown>> = {
	xollama: {
		provider: "xollama",
		baseUrl: "http://pandorum:22434",
		contextWindow: 128000,
		apiKey: "stored-key",
	},
	ollama: {
		provider: "ollama",
		model: "glm-5.3-flash:cloud",
		baseUrl: "http://pandorum:11434",
		apiKey: "ollama-key",
	},
};

describe("resolveConnectorModelChoice", () => {
	it("runs the extension's Act model, not the provider that last wrote providers.json", () => {
		// The connector ran ollama / glm-5.3-flash:cloud (the escalation
		// profile's) while every window ran xOllama.
		const choice = resolveConnectorModelChoice({
			state: pandorumState(),
			mode: "act",
			sharedEntry: (id) => shared[id],
		});
		expect(choice).toMatchObject({
			provider: "xollama",
			// xOllama has no model key of its own: the generic ApiModelId.
			model: "omnimerge-v6-mtp_tb_27b:iq2xxs-128k-FIXED",
			baseUrl: "http://pandorum:22434",
			profileName: "pandorumx - Omnimege v6 iq2_xxs",
			origin: "extension",
		});
	});

	it("lets the live entry win over the profile in force, which fills only the gaps (ol-88)", () => {
		const choice = resolveConnectorModelChoice({
			state: pandorumState(),
			mode: "act",
			sharedEntry: (id) => shared[id],
		});
		expect(choice?.providerSettingsOverlay).toMatchObject({
			contextWindow: 128000,
			sampling: { temperature: 0.6 },
			apiKey: "stored-key",
		});
	});

	it("runs a named profile with its own numbers, keeping the shared key", () => {
		const choice = resolveConnectorModelChoice({
			state: pandorumState(),
			mode: "act",
			profile: "PANDORUM - glm-5.3-flash:cloud",
			sharedEntry: (id) => shared[id],
		});
		expect(choice).toMatchObject({
			provider: "ollama",
			model: "glm-5.3-flash:cloud",
			baseUrl: "http://pandorum:11434",
			profileName: "pandorum - glm-5.3-flash:cloud",
			origin: "profile",
		});
		expect(choice?.providerSettingsOverlay).toMatchObject({
			contextWindow: 512000,
			apiKey: "ollama-key",
		});
	});

	it("refuses a profile that does not exist instead of running another model", () => {
		expect(() =>
			resolveConnectorModelChoice({
				state: pandorumState(),
				mode: "act",
				profile: "nope",
				sharedEntry: () => undefined,
			}),
		).toThrow(/No profile named "nope"\. Profiles: pandorumx/);
		expect(() =>
			resolveConnectorModelChoice({
				state: undefined,
				mode: "act",
				profile: "nope",
				sharedEntry: () => undefined,
			}),
		).toThrow(/no profiles are saved/);
	});

	it("leaves the choice to the CLI when there is no extension state", () => {
		expect(
			resolveConnectorModelChoice({
				state: undefined,
				mode: "act",
				sharedEntry: () => undefined,
			}),
		).toBeUndefined();
		expect(
			resolveConnectorModelChoice({
				state: { apiConfigurationProfiles: "not json" },
				mode: "act",
				sharedEntry: () => undefined,
			}),
		).toBeUndefined();
	});

	it("reads the provider's own model key where the extension has one", () => {
		expect(modelIdKeyFor("ollama", "act")).toBe("actModeOllamaModelId");
		expect(modelIdKeyFor("xollama", "plan")).toBe("planModeApiModelId");
		const choice = resolveConnectorModelChoice({
			state: { ...pandorumState(), actModeApiProvider: "ollama" },
			mode: "act",
			sharedEntry: (id) => shared[id],
		});
		expect(choice?.model).toBe("v9-agentic_std12_tb:q4km-64k");
	});
});

describe("connector approvals", () => {
	it("defaults to ask and refuses what is not a policy", () => {
		expect(parseConnectorApprovals(undefined)).toBe("ask");
		expect(parseConnectorApprovals(" Read-Only ")).toBe("read-only");
		expect(() => parseConnectorApprovals("yes")).toThrow(
			/ask, auto, read-only/,
		);
	});

	it("asks for every tool, approves every tool, or keeps only the readers", () => {
		const ask = connectorToolPolicies("ask");
		expect(ask["*"]).toEqual({ autoApprove: false });
		for (const tool of [
			"read_files",
			"list_files",
			"check_file",
			"ask_question",
			"task_plan",
		]) {
			expect(ask[tool]).toEqual({ autoApprove: true });
		}
		// Writers ask; nothing is disabled.
		expect(ask.editor).toBeUndefined();
		expect(ask.run_commands).toBeUndefined();
		expect(Object.values(ask).some((policy) => policy.enabled === false)).toBe(
			false,
		);
		expect(connectorToolPolicies("auto")).toEqual({
			"*": { autoApprove: true },
		});
		const readOnly = connectorToolPolicies("read-only");
		expect(readOnly["*"]).toEqual({ enabled: false, autoApprove: false });
		expect(readOnly.read_files).toEqual({ enabled: true, autoApprove: true });
		expect(readOnly.editor).toBeUndefined();
		expect(readOnly.run_commands).toBeUndefined();
	});
});
