import { describe, expect, it } from "vitest";
import type { ConfiguredAgentConfig } from "./configured-agent-config";
import { buildAgentRuntimeConfig } from "./configured-agent-tool";
import type { DelegatedAgentRuntimeConfig } from "./delegated-agent";

const sessionFetch = (async () => new Response("")) as unknown as typeof fetch;

const BASE: DelegatedAgentRuntimeConfig = {
	providerId: "ollama",
	modelId: "lead-model",
	apiKey: "lead-key",
	baseUrl: "http://localhost:11434",
	providerConfig: {
		providerId: "ollama",
		modelId: "lead-model",
		modelInfo: { contextWindow: 128_000 },
		fetch: sessionFetch,
	} as never,
};

function agent(
	overrides: Partial<ConfiguredAgentConfig> = {},
): ConfiguredAgentConfig {
	return {
		name: "reviewer",
		description: "reviews code",
		systemPrompt: "You review code.",
		...overrides,
	};
}

describe("a configured agent's connection", () => {
	it("inherits the session's when the agent names nothing", () => {
		const runtime = buildAgentRuntimeConfig(BASE, agent());

		expect(runtime.providerId).toBe("ollama");
		expect(runtime.modelId).toBe("lead-model");
		expect(runtime.apiKey).toBe("lead-key");
	});

	// The gateway reads the model from `providerConfig` as well as from the top
	// level, so swapping only one of them leaves the request naming one model
	// and running another.
	it("swaps the model in both places when the provider is the session's", () => {
		const runtime = buildAgentRuntimeConfig(
			BASE,
			agent({ modelId: "small-reviewer" }),
		);

		expect(runtime.modelId).toBe("small-reviewer");
		expect((runtime.providerConfig as { modelId?: string }).modelId).toBe(
			"small-reviewer",
		);
		expect(runtime.apiKey).toBe("lead-key");
	});

	// The reported case: "we have multiple providers that I would like to create
	// agents to handle specific tasks". The agent used to get the new provider's
	// *id* with the lead's base URL, key and context window — a request to the
	// wrong server, which fails as an auth error or, worse, succeeds against a
	// model nobody chose.
	it("takes the second provider's own credentials and base URL", () => {
		const runtime = buildAgentRuntimeConfig(
			BASE,
			agent({ providerId: "anthropic", modelId: "claude-sonnet-4-6" }),
			() => ({
				apiKey: "anthropic-key",
				baseUrl: "https://api.anthropic.com",
				providerConfig: { providerId: "anthropic", modelId: "placeholder" },
			}),
		);

		expect(runtime.providerId).toBe("anthropic");
		expect(runtime.apiKey).toBe("anthropic-key");
		expect(runtime.baseUrl).toBe("https://api.anthropic.com");
		expect((runtime.providerConfig as { modelId?: string }).modelId).toBe(
			"claude-sonnet-4-6",
		);
		// The lead's 128k window belonged to the lead's model on the lead's
		// server; carrying it across is how a request gets sized for the wrong
		// one.
		expect(runtime.providerConfig).not.toHaveProperty("modelInfo");
	});

	// A second provider's stored settings carry no `fetch`. Dropping the
	// session's is how a corporate proxy or a self-signed CA stops working for
	// subagents only.
	it("keeps the host's fetch across a provider switch", () => {
		const runtime = buildAgentRuntimeConfig(
			BASE,
			agent({ providerId: "anthropic" }),
			() => ({ apiKey: "k", providerConfig: { providerId: "anthropic" } }),
		);

		expect((runtime.providerConfig as { fetch?: unknown }).fetch).toBe(
			sessionFetch,
		);
	});

	// Refused, not silently run on the lead's connection: that is the failure
	// this change is about, and an error naming the agent and the provider is
	// worth more than a request to a server the user did not choose.
	it.each([
		["the host supplies no resolver", undefined],
		["the store has never heard of it", () => undefined],
	])("refuses an agent on a provider %s", (_label, resolve) => {
		expect(() =>
			buildAgentRuntimeConfig(
				BASE,
				agent({ providerId: "anthropic" }),
				resolve as never,
			),
		).toThrow(/reviewer.*anthropic/s);
	});
});

describe("an agent that names a saved profile", () => {
	const PROFILE = {
		providerId: "anthropic",
		modelId: "claude-sonnet-4-6",
		apiKey: "profile-key",
		baseUrl: "https://api.anthropic.com",
		providerConfig: { providerId: "anthropic", contextWindow: 200_000 },
	};

	// One word instead of three keys, and it is the word the user already has in
	// front of them in Settings. It also carries the context window, which has
	// nowhere to live in an agent file at all.
	it("takes the profile's provider, model and connection", () => {
		const runtime = buildAgentRuntimeConfig(
			BASE,
			agent({ profile: "vision-box" }),
			undefined,
			() => PROFILE,
		);

		expect(runtime.providerId).toBe("anthropic");
		expect(runtime.modelId).toBe("claude-sonnet-4-6");
		expect(runtime.apiKey).toBe("profile-key");
		expect(runtime.baseUrl).toBe("https://api.anthropic.com");
	});

	// "That configuration, this model" — the only reading under which writing
	// both keys is not redundant.
	it("lets an explicit modelId override the profile's", () => {
		const runtime = buildAgentRuntimeConfig(
			BASE,
			agent({ profile: "vision-box", modelId: "claude-haiku-4-5" }),
			undefined,
			() => PROFILE,
		);

		expect(runtime.modelId).toBe("claude-haiku-4-5");
		expect(runtime.apiKey).toBe("profile-key");
		expect((runtime.providerConfig as { modelId?: string }).modelId).toBe(
			"claude-haiku-4-5",
		);
	});

	// The point of a profile is the settings it carries. Falling back to the
	// session's connection because the provider happens to match would discard
	// the context window the user named it for.
	it("uses the profile's own connection even on the session's provider", () => {
		const runtime = buildAgentRuntimeConfig(
			BASE,
			agent({ profile: "small-ollama" }),
			undefined,
			() => ({
				providerId: "ollama",
				modelId: "small-model",
				providerConfig: { providerId: "ollama", contextWindow: 8_192 },
			}),
		);

		expect(runtime.modelId).toBe("small-model");
		expect(
			(runtime.providerConfig as { contextWindow?: number }).contextWindow,
		).toBe(8_192);
	});

	it("keeps the host's fetch across a profile switch", () => {
		const runtime = buildAgentRuntimeConfig(
			BASE,
			agent({ profile: "vision-box" }),
			undefined,
			() => PROFILE,
		);

		expect((runtime.providerConfig as { fetch?: unknown }).fetch).toBe(
			sessionFetch,
		);
	});

	// Refused rather than run on the session's model: a profile that was renamed
	// or deleted would otherwise make the agent silently something else.
	it.each([
		["the host has no profiles at all", undefined],
		["the profile has been renamed or deleted", () => undefined],
	])("refuses an agent whose profile cannot be resolved because %s", (_label, resolve) => {
		expect(() =>
			buildAgentRuntimeConfig(
				BASE,
				agent({ profile: "gone" }),
				undefined,
				resolve as never,
			),
		).toThrow(/reviewer.*gone/s);
	});

	/**
	 * Being told the name is unresolvable answers what went wrong, not what to
	 * do about it. A profile is usually deleted long after the agent naming it
	 * was written, so the user is looking at a name they no longer recognise
	 * with no list of what replaced it.
	 */
	it("names the profiles that do exist", () => {
		expect(() =>
			buildAgentRuntimeConfig(
				BASE,
				agent({ profile: "gone" }),
				undefined,
				() => undefined,
				() => ["vision-box", "cheap-and-fast"],
			),
		).toThrow(/vision-box, cheap-and-fast/);
	});

	it("says so plainly when the host has no profiles at all", () => {
		expect(() =>
			buildAgentRuntimeConfig(
				BASE,
				agent({ profile: "gone" }),
				undefined,
				() => undefined,
				() => [],
			),
		).toThrow(/no saved profiles/);
	});

	it("leaves an agent naming no profile alone", () => {
		const runtime = buildAgentRuntimeConfig(
			BASE,
			agent(),
			undefined,
			() => PROFILE,
		);

		expect(runtime.providerId).toBe("ollama");
		expect(runtime.modelId).toBe("lead-model");
	});
});

describe("the rest of the agent's configuration", () => {
	it("still applies the agent's iteration cap", () => {
		expect(
			buildAgentRuntimeConfig(BASE, agent({ maxIterations: 7 })).maxIterations,
		).toBe(7);
	});
});

// mann1x/cline#118 follow-up (2026-11-30): a docker-deploy agent on the
// session's mannix/omnimerge-v6:IQ2_XS, session and profile at 262,144, ran
// at the model's declared 32,768 and compacted 47 times in 102 tool calls.
describe("a configured agent's window", () => {
	const MODEL = "mannix/omnimerge-v6:IQ2_XS";
	const windowOf = (runtime: DelegatedAgentRuntimeConfig) => ({
		top: (
			runtime.knownModels as
				| Record<string, { contextWindow?: number }>
				| undefined
		)?.[runtime.modelId]?.contextWindow,
		provider: (
			runtime.providerConfig as {
				knownModels?: Record<string, { contextWindow?: number }>;
			}
		).knownModels?.[runtime.modelId]?.contextWindow,
	});
	const session: DelegatedAgentRuntimeConfig = {
		...BASE,
		modelId: MODEL,
		knownModels: { [MODEL]: { id: MODEL, contextWindow: 262_144 } } as never,
		providerConfig: {
			providerId: "ollama",
			modelId: MODEL,
			fetch: sessionFetch,
		} as never,
	};

	it("runs at the window of the profile it names", () => {
		const runtime = buildAgentRuntimeConfig(
			session,
			agent({ profile: "lappy" }),
			undefined,
			() => ({
				providerId: "ollama",
				modelId: MODEL,
				baseUrl: "http://192.168.1.127:22434",
				providerConfig: { providerId: "ollama", contextWindow: 262_144 },
			}),
		);
		expect(windowOf(runtime)).toEqual({ top: 262_144, provider: 262_144 });
	});

	it("keeps the session's window for the session's model spelled with a provider prefix", () => {
		const runtime = buildAgentRuntimeConfig(
			session,
			agent({ modelId: `ollama/${MODEL}` }),
		);
		expect(windowOf(runtime)).toEqual({ top: 262_144, provider: 262_144 });
	});

	it("never gives another model on the session's provider the session's window", () => {
		const runtime = buildAgentRuntimeConfig(
			session,
			agent({ modelId: "qwen3.5:9b" }),
		);
		expect(windowOf(runtime)).toEqual({ top: undefined, provider: undefined });
	});

	it("takes a second provider's window only for the model that entry is for", () => {
		const xollama = (modelId: string) =>
			buildAgentRuntimeConfig(
				session,
				agent({ providerId: "xollama", modelId }),
				() => ({
					baseUrl: "http://pandorum:22434",
					providerConfig: {
						providerId: "xollama",
						modelId: MODEL,
						maxInputTokens: 131_072,
					},
				}),
			);
		expect(windowOf(xollama(MODEL)).top).toBe(131_072);
		expect(windowOf(xollama("qwen3.5:9b")).top).toBeUndefined();
	});
});
