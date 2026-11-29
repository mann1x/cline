import { existsSync } from "node:fs";
import {
	primeDeclaredNumCtx,
	primeReasoningHistoryForProvider,
	readDeclaredOllamaCapabilities,
	readResolvedOllamaWindow,
	readXollamaModel,
	reportReasoningHistoryForProvider,
	resolveOllamaOrigin,
	resolveProviderRequestHeaders,
} from "@cline/llms";
import type {
	AgentConfig,
	AgentEvent,
	AgentHooks,
	AgentTool,
	BasicLogger,
	ClientContext,
	ExtensionContext,
	ITelemetryService,
	RuntimeConfigExtensionKind,
	ToolApprovalRequest,
	ToolApprovalResult,
	WorkspaceInfo,
} from "@cline/shared";
import {
	buildClineSystemPrompt,
	hasRuntimeConfigExtension,
	isOllamaNativeProvider,
	withOutputBudgetSection,
} from "@cline/shared";
import {
	resolveClineDataDir,
	resolveGlobalSettingsPath,
	resolveProviderSettingsPath,
} from "@cline/shared/storage";
import { version as corePackageVersion } from "../../package.json";
import {
	type AgentPluginPackageDiagnostic,
	loadAgentPluginPackages,
} from "../extensions/agent-plugin";
import { createComposioToolsExtension } from "../extensions/composio/composio-tools-extension";
import {
	resolveAndLoadAgentPlugins,
	resolvePluginSkillDirectoriesFromPaths,
} from "../extensions/plugin/plugin-config-loader";
import type {
	PluginInitializationFailure,
	PluginInitializationWarning,
} from "../extensions/plugin/plugin-load-report";
import type {
	SubAgentEndContext,
	SubAgentProgressContext,
	SubAgentStartContext,
	TeamEvent,
} from "../extensions/tools/team";
import type { DelegatedSandboxes } from "../extensions/tools/team/delegated-sandboxes";
import type { SpawnToolOptions } from "../extensions/tools/team/spawn-agent-tool";
import { createCheckpointHooks } from "../hooks/checkpoint-hooks";
import {
	createHookAuditHooks,
	createHookConfigFileExtension,
	mergeAgentHooks,
} from "../hooks/hook-file-hooks";
import type { RuntimeCapabilities } from "../runtime/capabilities";
import { normalizeRuntimeCapabilities } from "../runtime/capabilities";
import type {
	LocalRuntimeStartOptions,
	ResolvedStartSessionInput,
} from "../runtime/host/runtime-host";
import type { RuntimeBuilderInput } from "../runtime/orchestration/session-runtime";
import type { SessionHistoryOriginMetadata } from "../session/history-origin";
import { SessionSource } from "../types/common";
import type { CoreSessionConfig } from "../types/config";
import {
	type ProviderConfig,
	type ProviderSettings,
	toProviderConfig,
} from "../types/provider-settings";
import { resolveWorkspacePath } from "./config";
import {
	filterExtensionToolRegistrations,
	resolveDisabledAgentPluginNames,
} from "./global-settings";
import {
	resolveSessionOutputCap,
	resolveSessionThinkBudgetMessage,
	resolveSessionThinkingAllowance,
} from "./llms/session-budget";
import {
	fieldsInheritedFromStoredProfile,
	type ResolvedSessionConfig,
	toReportValue,
} from "./resolved-session-config";
import { hasRuntimeHooks, mergeAgentExtensions } from "./session-data";
import type { ProviderSettingsManager } from "./storage/provider-settings-manager";
import { captureDetachedHookRuntime } from "./telemetry/core-events";
import {
	createClientScopedTelemetryService,
	createScopedTelemetryService,
} from "./telemetry/scoped-telemetry";
import { InMemoryWorkspaceManager } from "./workspace/workspace-manager";
import type { GitWorkspaceState } from "./workspace/workspace-manifest";
import { buildWorkspaceMetadataWithInfo } from "./workspace/workspace-manifest";
import { emitWorkspaceLifecycleTelemetry } from "./workspace/workspace-telemetry";

function formatPluginFailure(failure: PluginInitializationFailure): string {
	const label = failure.pluginName ?? failure.pluginPath;
	return `${label}: ${failure.message}`;
}

function logPluginDiagnostics(
	failures: PluginInitializationFailure[],
	warnings: PluginInitializationWarning[],
	logger: CoreSessionConfig["logger"],
): void {
	if (warnings.length > 0) {
		for (const warning of warnings) {
			logger?.log(warning.message, { severity: "warn" });
		}
	}
	if (failures.length === 0) {
		return;
	}
	const preview = failures.slice(0, 3).map(formatPluginFailure).join("; ");
	const suffix = failures.length > 3 ? `; and ${failures.length - 3} more` : "";
	logger?.log(
		`Some plugins failed to initialize. ${preview}${suffix}. Use --verbose for more details.`,
		{ severity: "warn" },
	);
	for (const failure of failures) {
		logger?.log(
			`Plugin initialization failed (${failure.phase}) for ${failure.pluginPath}`,
			{
				severity: "warn",
				stack: failure.stack,
				pluginPath: failure.pluginPath,
				pluginName: failure.pluginName,
			},
		);
	}
}

function logAgentPluginDiagnostics(
	diagnostics: ReadonlyArray<AgentPluginPackageDiagnostic>,
	logger: BasicLogger | undefined,
): void {
	for (const item of diagnostics) {
		const component = item.componentName ? ` (${item.componentName})` : "";
		logger?.log(
			`[agent-plugins] ${item.pluginName ?? item.pluginPath}${component}: ${item.message}`,
			{ severity: item.level === "warning" ? "warn" : "error" },
		);
	}
}

/**
 * Recover client identity from the Cline request headers baked into the
 * session config. Current Hub clients transport the serializable identity
 * explicitly; these headers preserve attribution for older clients and other
 * transport implementations that only forward the neutral session config.
 */
function resolveClientContextFromHeaders(
	headers: Record<string, string> | undefined,
): ClientContext | undefined {
	const name = headers?.["X-CLIENT-TYPE"]?.trim();
	if (!name) {
		return undefined;
	}
	const version = headers?.["X-CLIENT-VERSION"]?.trim();
	return { name, ...(version ? { version } : {}) };
}

function resolveReasoningSettings(
	config: CoreSessionConfig,
	storedReasoning: ProviderSettings["reasoning"],
): ProviderSettings["reasoning"] {
	const hasThinking = typeof config.thinking === "boolean";
	const hasEffort = typeof config.reasoningEffort === "string";
	if (!hasThinking && !hasEffort) return storedReasoning;
	return {
		...(storedReasoning ?? {}),
		...(hasThinking ? { enabled: config.thinking } : {}),
		...(hasEffort ? { effort: config.reasoningEffort } : {}),
	};
}

function hasConfigExtension(
	extensions: ReadonlyArray<RuntimeConfigExtensionKind> | undefined,
	kind: RuntimeConfigExtensionKind,
): boolean {
	return hasRuntimeConfigExtension(extensions, kind);
}

function resolveBootstrapSystemPrompt(
	config: CoreSessionConfig,
	workspaceInfo: WorkspaceInfo,
	workspaceMetadata: string,
): string {
	if (config.systemPrompt?.trim()) {
		return config.systemPrompt;
	}

	return buildClineSystemPrompt({
		ide: "Terminal Shell",
		workspaceRoot: workspaceInfo.rootPath,
		workspaceName: workspaceInfo.hint,
		metadata: workspaceMetadata,
		rules: config.rules,
		mode: config.mode,
		providerId: config.providerId,
		platform: process.platform || "unknown",
	});
}

/**
 * The stored profile this session may use: none when the host asked for the
 * session to be built from its own configuration alone.
 */
function readStoredProviderSettings(
	config: CoreSessionConfig,
	providerSettingsManager: ProviderSettingsManager,
): ProviderSettings | undefined {
	if (config.storedProviderSettings === "ignore") {
		return undefined;
	}
	const stored = providerSettingsManager.getProviderSettings(config.providerId);
	const overlay = config.providerSettingsOverlay;
	if (!overlay || typeof overlay !== "object" || Array.isArray(overlay)) {
		return stored;
	}
	return {
		...(stored ?? {}),
		...(overlay as Partial<ProviderSettings>),
		provider: config.providerId,
	} as ProviderSettings;
}

function buildProviderConfig(
	config: CoreSessionConfig,
	sessionId: string,
	source: ResolvedStartSessionInput["source"],
	stored: ProviderSettings | undefined,
	modelCatalogDefaults?: Partial<ProviderSettings["modelCatalog"]>,
	defaultFetch?: typeof fetch,
): ProviderConfig {
	const modelCatalog =
		modelCatalogDefaults || stored?.modelCatalog
			? {
					...(modelCatalogDefaults ?? {}),
					...(stored?.modelCatalog ?? {}),
				}
			: undefined;
	const sessionProviderConfig =
		config.providerConfig?.providerId === config.providerId
			? config.providerConfig
			: undefined;
	const sessionWindow = positiveNumber(config.contextWindow);
	const resolvedHeaders = resolveProviderRequestHeaders({
		providerId: config.providerId,
		sessionId,
		source,
		defaultSource: SessionSource.CLI,
		client: {
			name: config.extensionContext?.client?.name,
			version: config.extensionContext?.client?.version,
			versionHeaderFallback: config.headers?.["X-CLIENT-VERSION"],
			platform: config.extensionContext?.client?.platform,
			platformVersion: config.extensionContext?.client?.platformVersion,
			isMultiRoot: config.extensionContext?.client?.isMultiRoot,
		},
		coreVersion: corePackageVersion,
		openAiCodex: {
			accountId: sessionProviderConfig?.accountId ?? stored?.auth?.accountId,
			accessToken:
				sessionProviderConfig?.accessToken ??
				config.apiKey ??
				stored?.auth?.accessToken ??
				stored?.apiKey,
			userAgentVersion: process.env.npm_package_version,
		},
		headers: {
			stored: stored?.headers,
			config: config.headers,
			session: sessionProviderConfig?.headers,
		},
	});
	const settings: ProviderSettings = {
		...(stored ?? {}),
		provider: config.providerId,
		model: config.modelId,
		apiKey: config.apiKey ?? stored?.apiKey,
		baseUrl: config.baseUrl ?? stored?.baseUrl,
		headers: undefined,
		reasoning: resolveReasoningSettings(config, stored?.reasoning),
		modelCatalog,
		...(sessionWindow !== undefined ? { contextWindow: sessionWindow } : {}),
	};
	const providerConfig: ProviderConfig = {
		...toProviderConfig(settings),
		...(sessionProviderConfig ?? {}),
	};
	if (resolvedHeaders) {
		providerConfig.headers = resolvedHeaders;
	}
	if (config.knownModels) {
		providerConfig.knownModels = config.knownModels;
	}
	if (sessionWindow !== undefined) {
		// The model's catalog entry is what a request's `num_ctx` and the
		// compaction trigger are read from, so the window goes there too.
		// `maxInputTokens` is cleared, not set: where both are present the
		// smaller wins, and a stale catalog figure would cap the window.
		providerConfig.knownModels = {
			...(providerConfig.knownModels ?? {}),
			[config.modelId]: {
				...(providerConfig.knownModels?.[config.modelId] ?? {}),
				id: config.modelId,
				contextWindow: sessionWindow,
				maxInputTokens: undefined,
			},
		} as ProviderConfig["knownModels"];
	}
	if (config.extensionContext) {
		providerConfig.extensionContext = config.extensionContext;
	}
	// Thread a host-provided custom fetch through to the AI gateway providers.
	// Precedence: explicit per-session config > stored provider settings > host default.
	const sessionFetch = (config as { fetch?: typeof fetch }).fetch;
	const resolvedFetch = sessionFetch ?? providerConfig.fetch ?? defaultFetch;
	if (resolvedFetch) {
		providerConfig.fetch = resolvedFetch;
	}
	return providerConfig;
}

const positiveNumber = (value: unknown): number | undefined =>
	typeof value === "number" && Number.isFinite(value) && value > 0
		? value
		: undefined;

/**
 * The plugin's defaults, for a host that leaves a switch out.
 *
 * The VS Code factory always sends these three, on by default, so the SDK's
 * own absent-means-off was never seen there -- and every other host got a
 * session the plugin never runs: no auto-compaction, no checkpoints, no
 * checklist. A harness measuring "the plugin's behaviour" through the SDK was
 * measuring something else (owner, 2026-10-23). Off is still a value a host
 * can send.
 */
export function withSessionDefaults(
	config: CoreSessionConfig,
): CoreSessionConfig {
	return {
		...config,
		compaction: {
			...(config.compaction ?? {}),
			enabled: config.compaction?.enabled ?? true,
		},
		checkpoint: {
			...(config.checkpoint ?? {}),
			enabled: config.checkpoint?.enabled ?? true,
		},
	};
}

/**
 * What the model says about itself, asked before the session budgets.
 *
 * The plugin asks Ollama's `/api/show` before it resolves anything: the
 * window the session budgets against, the think-budget message, and whether
 * the model reads images and calls tools. Every other host budgeted first, so
 * the output cap and thinking allowance were sized without the window, and
 * the first request -- which the vendor primes for itself -- went out with a
 * `num_ctx` the session's own figures did not know. And an xOllama council
 * compacts its conversation server-side, so client compaction has to stand
 * down there, which only the plugin knew to do.
 */
async function askModelForSession(
	config: CoreSessionConfig,
	providerConfig: ProviderConfig,
): Promise<{ council: boolean }> {
	const modelId = providerConfig.modelId ?? config.modelId;
	const fetchImpl = providerConfig.fetch ?? globalThis.fetch;
	// A host that resolved its own budget asked already: the plugin reads
	// `/api/show` and the council flag itself, keyed by its own URL field, and
	// asking again here would repeat those requests under another key.
	const hostResolved =
		config.providerConfig?.providerId === config.providerId &&
		positiveNumber(config.providerConfig?.defaultMaxOutputTokens) !== undefined;
	if (hostResolved || !modelId || !isOllamaNativeProvider(config.providerId)) {
		return { council: false };
	}
	await primeDeclaredNumCtx(
		providerConfig.baseUrl,
		modelId,
		fetchImpl,
		config.logger,
	).catch(() => undefined);
	applyDeclaredCapabilities(
		providerConfig,
		modelId,
		readDeclaredOllamaCapabilities(providerConfig.baseUrl, modelId),
		config.knownModels?.[modelId],
	);
	if (config.providerId !== "xollama") {
		return { council: false };
	}
	const model = await readXollamaModel(
		resolveOllamaOrigin(config.providerId, providerConfig.baseUrl),
		modelId,
		fetchImpl,
	).catch(() => undefined);
	return { council: model?.council === true };
}

/**
 * The capabilities Ollama declared, onto the model's catalog entry, by the
 * plugin's rule. A list is unspecified only while it is empty: once one is
 * written, a capability it leaves out reads as "cannot", so a model Ollama
 * did not describe as unable to call tools keeps `tools`. A host that stated
 * the model's capabilities itself is left alone.
 */
function applyDeclaredCapabilities(
	providerConfig: ProviderConfig,
	modelId: string,
	declared: { images?: boolean; tools?: boolean } | undefined,
	hostEntry: unknown,
): void {
	if (
		!declared ||
		(declared.images === undefined && declared.tools === undefined) ||
		Array.isArray((hostEntry as { capabilities?: unknown })?.capabilities)
	) {
		return;
	}
	const existing = providerConfig.knownModels?.[modelId] as
		| { capabilities?: string[] }
		| undefined;
	const capabilities = new Set<string>(existing?.capabilities ?? []);
	const apply = (name: string, supported: boolean | undefined) => {
		if (supported === true) {
			capabilities.add(name);
		} else if (supported === false) {
			capabilities.delete(name);
		}
	};
	apply("images", declared.images);
	apply("tools", declared.tools);
	if (declared.tools === undefined && capabilities.size > 0) {
		capabilities.add("tools");
	}
	providerConfig.knownModels = {
		...(providerConfig.knownModels ?? {}),
		[modelId]: {
			...(existing ?? {}),
			id: modelId,
			capabilities: [...capabilities],
		},
	} as ProviderConfig["knownModels"];
}

/**
 * An xOllama council folds its own conversation (xollama #370, D1), keyed on
 * the messages its record replaced. Client compaction, the stale-read rewrite
 * and the capped-thinking condenser would all hand it a history it did not
 * fold, and it would fold again. The plugin turns all three off for one,
 * whatever the settings say; so does every other host now.
 */
function withoutClientCompaction(config: CoreSessionConfig): CoreSessionConfig {
	config.logger?.log(
		`${config.modelId} is an xOllama council: it compacts server-side; client compaction is off`,
		{ severity: "info" },
	);
	return {
		...config,
		compaction: {
			...(config.compaction ?? {}),
			enabled: false,
			cappedThinkingEnabled: false,
		},
		staleReadRewrites: false,
	};
}

/**
 * The session's window and output cap, onto the model's catalog entry.
 *
 * That entry is where compaction reads the window and the cap from. The
 * plugin writes both there for every session; without them a local model's
 * trigger was computed from a catalog guess and its long-conversation target
 * from no cap at all (the factory's account of both is at the same write).
 * Only a window that was actually reported is written, or an entry that
 * already exists amended, so a provider whose lookup failed gets no invented
 * metadata.
 */
function writeSessionWindow(
	providerConfig: ProviderConfig,
	config: CoreSessionConfig,
	stored: ProviderSettings | undefined,
	contextWindow: number | undefined,
	reported: boolean,
): void {
	const modelId = config.modelId;
	const existing = providerConfig.knownModels?.[modelId] as
		| { contextWindow?: number; maxInputTokens?: number; maxTokens?: number }
		| undefined;
	if (contextWindow === undefined || (!reported && !existing)) {
		return;
	}
	// A cap someone chose goes on the wire, so it wins; then the model's own;
	// the synthesized one only for Ollama, whose models publish none.
	const explicitCap =
		positiveNumber(stored?.sampling?.numPredict) ??
		positiveNumber(config.maxTokensPerTurn) ??
		(stored?.outputBudget?.mode === "manual"
			? positiveNumber(stored.outputBudget.maxTokens)
			: undefined);
	const maxTokens =
		explicitCap ??
		positiveNumber(existing?.maxTokens) ??
		(isOllamaNativeProvider(config.providerId)
			? positiveNumber(providerConfig.defaultMaxOutputTokens)
			: undefined);
	providerConfig.knownModels = {
		...(providerConfig.knownModels ?? {}),
		[modelId]: {
			...(existing ?? {}),
			id: modelId,
			contextWindow,
			// A window the host named was written by `buildProviderConfig`, which
			// clears this so a stale catalog figure cannot cap it; left so.
			maxInputTokens:
				positiveNumber(config.contextWindow) !== undefined
					? existing?.maxInputTokens
					: Math.min(existing?.maxInputTokens ?? contextWindow, contextWindow),
			...(maxTokens !== undefined ? { maxTokens } : {}),
		},
	} as ProviderConfig["knownModels"];
}

/**
 * The report a host is handed before the first request: what the session
 * will run with, and what of it came from the stored profile.
 */
function describeResolvedSession(input: {
	/** The session's configuration as built. */
	config: CoreSessionConfig;
	/**
	 * The configuration as the host passed it. The built one carries the
	 * merged provider configuration, so asking it what the host set would
	 * answer "everything".
	 */
	hostConfig: CoreSessionConfig;
	providerConfig: ProviderConfig;
	sessionId: string;
	source: ResolvedStartSessionInput["source"];
	stored: ProviderSettings | undefined;
	modelCatalogDefaults?: Partial<ProviderSettings["modelCatalog"]>;
	defaultFetch?: typeof fetch;
	contextWindow: number | undefined;
}): ResolvedSessionConfig {
	const { config, hostConfig, providerConfig, stored } = input;
	const known = providerConfig.knownModels?.[config.modelId] as
		| { contextWindow?: number; maxInputTokens?: number }
		| undefined;
	// What the same session would be with no stored profile, to see what the
	// profile contributed. Built the same way so the comparison is like for like.
	const inherited = stored
		? fieldsInheritedFromStoredProfile(
				providerConfig,
				(() => {
					const bare = buildProviderConfig(
						hostConfig,
						input.sessionId,
						input.source,
						undefined,
						input.modelCatalogDefaults,
						input.defaultFetch,
					);
					// The budget is applied after the build, from the profile
					// among other things; it is reported separately below.
					bare.defaultMaxOutputTokens = providerConfig.defaultMaxOutputTokens;
					bare.thinkingBudgetTokens = providerConfig.thinkingBudgetTokens;
					return bare;
				})(),
			)
		: [];
	// The budget's own inputs from the profile, which the comparison above
	// cannot see because the budget is computed, not copied.
	const hostResolvedBudget =
		hostConfig.providerConfig?.providerId === hostConfig.providerId &&
		positiveNumber(hostConfig.providerConfig?.defaultMaxOutputTokens) !==
			undefined;
	if (stored && !hostResolvedBudget) {
		const budgetInputs: [string, unknown][] = [
			[
				"budget.contextWindow",
				positiveNumber(config.contextWindow) === undefined
					? stored.contextWindow
					: undefined,
			],
			["budget.numPredict", stored.sampling?.numPredict],
			["budget.thinkBudget", stored.sampling?.thinkBudget],
			["budget.outputBudget", stored.outputBudget],
			["budget.reasoningBudgetTokens", stored.reasoning?.budgetTokens],
		];
		for (const [name, value] of budgetInputs) {
			if (value !== undefined && value !== null) {
				inherited.push(name);
			}
		}
	}
	const globalSettingsPath = resolveGlobalSettingsPath();
	return {
		sessionId: input.sessionId,
		providerId: config.providerId,
		modelId: config.modelId,
		...(providerConfig.baseUrl ? { baseUrl: providerConfig.baseUrl } : {}),
		contextWindow:
			positiveNumber(config.contextWindow) ??
			input.contextWindow ??
			positiveNumber(known?.contextWindow) ??
			positiveNumber(providerConfig.maxInputTokens),
		maxOutputTokens: positiveNumber(providerConfig.defaultMaxOutputTokens),
		thinking: {
			...(typeof providerConfig.thinking === "boolean"
				? { enabled: providerConfig.thinking }
				: {}),
			...(providerConfig.reasoningEffort
				? { effort: String(providerConfig.reasoningEffort) }
				: {}),
			...(positiveNumber(providerConfig.thinkingBudgetTokens) !== undefined
				? { budgetTokens: providerConfig.thinkingBudgetTokens }
				: {}),
		},
		...(providerConfig.sampling
			? {
					sampling: toReportValue(providerConfig.sampling) as Record<
						string,
						unknown
					>,
				}
			: {}),
		reasoningHistory: reportReasoningHistoryForProvider(config.providerId, {
			modelId: providerConfig.modelId ?? config.modelId,
			baseUrl: providerConfig.baseUrl,
			reasoningHistory: providerConfig.reasoningHistory,
			reasoningInline: providerConfig.reasoningInline,
		}),
		provider: toReportValue(providerConfig) as Record<string, unknown>,
		session: toReportValue(config) as Record<string, unknown>,
		...(config.systemPrompt ? { systemPrompt: config.systemPrompt } : {}),
		sources: {
			storedProviderSettings:
				config.storedProviderSettings === "ignore"
					? "ignored"
					: stored
						? "merged"
						: "absent",
			inheritedFromStoredProfile: inherited.sort(),
			dataDir: resolveClineDataDir(),
			providerSettingsPath: resolveProviderSettingsPath(),
			globalSettingsPath,
			globalSettingsPresent: existsSync(globalSettingsPath),
		},
	};
}

/**
 * The plugin's output cap and thinking allowance, for a host that did not
 * resolve its own.
 *
 * The VS Code factory resolves both and hands them over on
 * `config.providerConfig`; nothing here touches that. Every other host -- the
 * CLI, and so every harness run -- used to get the stored profile's numbers
 * alone, and a profile that names no window has no `auto` cap to take: the
 * gateway fell back to a quarter of the window and the level to a quarter of
 * that, half what the plugin sends for the same model. The window is the
 * session's, in the factory's order: the configured one, then the one the
 * model declares, then the catalog's.
 */
async function applySessionBudget(
	providerConfig: ProviderConfig,
	config: CoreSessionConfig,
	stored: ProviderSettings | undefined,
): Promise<
	| {
			contextWindow: number | undefined;
			thinking: { level: string; budgetTokens: number } | undefined;
			budgetMessage: string | undefined;
	  }
	| undefined
> {
	const hostResolved =
		config.providerConfig?.providerId === config.providerId &&
		positiveNumber(config.providerConfig?.defaultMaxOutputTokens) !== undefined;
	if (hostResolved) {
		return undefined;
	}
	const modelId = config.modelId;
	const baseUrl = providerConfig.baseUrl;
	const known = providerConfig.knownModels?.[modelId] as
		| { contextWindow?: number; maxTokens?: number }
		| undefined;
	const contextWindow =
		positiveNumber(config.contextWindow) ??
		positiveNumber(stored?.contextWindow) ??
		(isOllamaNativeProvider(config.providerId)
			? readResolvedOllamaWindow(baseUrl, modelId)
			: undefined) ??
		positiveNumber(known?.contextWindow);
	const sampling = stored?.sampling;
	const outputCap = resolveSessionOutputCap({
		configuredNumPredict: sampling?.numPredict,
		maxTokensPerTurn: config.maxTokensPerTurn,
		outputBudget: stored?.outputBudget,
		contextWindow,
		modelMaxOutputTokens: known?.maxTokens,
	});
	providerConfig.defaultMaxOutputTokens = outputCap;
	let thinking: { level: string; budgetTokens: number } | undefined;
	try {
		thinking = await resolveSessionThinkingAllowance({
			providerId: config.providerId,
			modelId,
			baseUrl,
			thinking: providerConfig.thinking,
			reasoningEffort: providerConfig.reasoningEffort,
			configuredThinkBudget: sampling?.thinkBudget,
			configuredReasoningLevel: sampling?.reasoningLevel,
			configuredNumPredict: sampling?.numPredict,
			outputCap,
			contextWindow,
			fetchImpl: providerConfig.fetch ?? fetch,
		});
	} catch {
		// Advisory, as in the factory: the session runs without a stated bound.
		thinking = undefined;
	}
	// A count the user typed is the answer and is kept.
	if (
		thinking &&
		positiveNumber(stored?.reasoning?.budgetTokens) === undefined
	) {
		providerConfig.thinkingBudgetTokens = thinking.budgetTokens;
	}
	config.logger?.log(
		`Output budget: cap=${outputCap} contextWindow=${contextWindow ?? "unknown"}` +
			(thinking
				? ` thinking=${thinking.budgetTokens} (${thinking.level})`
				: ""),
		{ severity: "info" },
	);
	return {
		contextWindow,
		thinking,
		budgetMessage: resolveSessionThinkBudgetMessage({
			providerId: config.providerId,
			modelId,
			baseUrl,
			configuredMessage: sampling?.thinkBudgetMessage,
		}),
	};
}

export interface PrepareLocalRuntimeBootstrapOptions {
	input: ResolvedStartSessionInput;
	localRuntime?: LocalRuntimeStartOptions;
	sessionId: string;
	/**
	 * How the session was initiated (user, automation, import, ...). Stamped
	 * on every telemetry event the session emits so errors can be filtered by
	 * provenance, e.g. transcripts imported from another agent.
	 */
	sessionOrigin?: SessionHistoryOriginMetadata;
	providerSettingsManager: ProviderSettingsManager;
	defaultTelemetry?: ITelemetryService;
	defaultLogger?: BasicLogger;
	defaultCapabilities?: RuntimeCapabilities;
	defaultToolPolicies?: AgentConfig["toolPolicies"];
	/**
	 * Host-level default `fetch` threaded into `ProviderConfig.fetch` so the
	 * AI gateway providers can use a custom HTTP implementation.
	 */
	defaultFetch?: typeof fetch;
	onPluginEvent: (event: { name: string; payload?: unknown }) => void;
	onTeamEvent: (event: TeamEvent) => void;
	createSubAgentLifecycleCallbacks?: (config: CoreSessionConfig) => {
		onSubAgentEvent?: (event: AgentEvent) => void;
		onSubAgentStart?: (context: SubAgentStartContext) => void | Promise<void>;
		onSubAgentEnd?: (context: SubAgentEndContext) => void | Promise<void>;
		onSubAgentProgress?: (
			context: SubAgentProgressContext,
		) => void | Promise<void>;
	};
	createSpawnTool: (options?: SpawnToolOptions) => AgentTool;
	createSwarmTool?: () => AgentTool;
	/**
	 * The session's delegated-agent workspaces, for the paths the runtime
	 * builder runs itself: configured agents and teammates. See
	 * `RuntimeBuilderInput.delegatedSandboxes`.
	 */
	delegatedSandboxes?: () => DelegatedSandboxes;
	readSessionMetadata: () => Promise<Record<string, unknown> | undefined>;
	writeSessionMetadata: (
		metadata: Record<string, unknown>,
	) => Promise<void> | void;
}

export interface LocalRuntimeBootstrap {
	effectiveInput: ResolvedStartSessionInput;
	config: CoreSessionConfig;
	providerConfig: ProviderConfig;
	/** What the session was built with, as a report. */
	resolvedConfig: ResolvedSessionConfig;
	workspaceMetadata: string;
	/** Structured git + path metadata generated alongside workspaceMetadata. */
	workspaceInfo: WorkspaceInfo;
	gitState: GitWorkspaceState;
	extensions: AgentConfig["extensions"];
	hooks: AgentHooks | undefined;
	toolPolicies: AgentConfig["toolPolicies"];
	requestToolApproval?: (
		request: ToolApprovalRequest,
	) => Promise<ToolApprovalResult> | ToolApprovalResult;
	pluginSandboxShutdown?: () => Promise<void>;
	runtimeBuilderInput: RuntimeBuilderInput;
}

export async function prepareLocalRuntimeBootstrap(
	options: PrepareLocalRuntimeBootstrapOptions,
): Promise<LocalRuntimeBootstrap> {
	const {
		input,
		sessionId,
		sessionOrigin,
		providerSettingsManager,
		defaultTelemetry,
		defaultLogger,
		defaultCapabilities,
		defaultToolPolicies,
		defaultFetch,
		onPluginEvent,
		onTeamEvent,
		createSubAgentLifecycleCallbacks,
		createSpawnTool,
		createSwarmTool,
		delegatedSandboxes,
		localRuntime,
		readSessionMetadata,
		writeSessionMetadata,
	} = options;
	const workspacePath = resolveWorkspacePath(input.config);
	const {
		modelCatalogDefaults,
		userInstructionService,
		configExtensions,
		onTeamRestored,
		...localConfigFields
	} = localRuntime ?? {};
	const localConfig =
		Object.keys(localConfigFields).length > 0
			? (localConfigFields as Partial<CoreSessionConfig>)
			: undefined;

	// Generate workspace + git metadata once, early, so it can be forwarded to
	// hooks and extensions. The serialized string goes into CoreSessionConfig
	// as workspaceMetadata; the structured object is kept as workspaceInfo.
	const {
		workspaceInfo,
		workspaceMetadata,
		gitState,
		durationMs,
		vcsType,
		initError,
	} = await buildWorkspaceMetadataWithInfo(workspacePath);
	const configuredExtensionContext = localConfig?.extensionContext;
	const headerClientContext = configuredExtensionContext?.client
		? undefined
		: resolveClientContextFromHeaders(input.config.headers);
	const clientContext =
		configuredExtensionContext?.client ?? headerClientContext;
	const configuredTelemetry =
		configuredExtensionContext?.telemetry ?? localConfig?.telemetry;
	// Hub-backed sessions execute inside a shared daemon and therefore inherit
	// its process telemetry service. Scope that singleton to the serialized
	// client identity without mutating it; local clients already carry their
	// own telemetry instance and keep using it directly.
	const clientTelemetry =
		configuredTelemetry ??
		(defaultTelemetry && clientContext
			? createClientScopedTelemetryService(defaultTelemetry, {
					client: clientContext,
					source: input.source,
					user: configuredExtensionContext?.user,
				})
			: defaultTelemetry);
	const telemetry =
		clientTelemetry && sessionOrigin
			? createScopedTelemetryService(clientTelemetry, {
					session_origin: sessionOrigin.mode,
					session_origin_trigger: sessionOrigin.trigger,
				})
			: clientTelemetry;
	const extensionContext: ExtensionContext = {
		...(configuredExtensionContext ?? {}),
		...(headerClientContext ? { client: headerClientContext } : {}),
		workspace: {
			...workspaceInfo,
			...(configuredExtensionContext?.workspace ?? {}),
		},
		session: {
			...(configuredExtensionContext?.session ?? {}),
			sessionId,
		},
		logger:
			configuredExtensionContext?.logger ??
			localConfig?.logger ??
			defaultLogger,
		telemetry,
	};
	emitWorkspaceLifecycleTelemetry({
		telemetry: extensionContext.telemetry,
		rootPath: workspaceInfo.rootPath,
		dedupeScope: extensionContext.client?.name ?? input.source,
		workspaceInfo,
		rootCount: 1,
		vcsType,
		durationMs,
		initError,
		featureFlagEnabled: true,
	});

	// Hosts with their own hook execution layer (the VS Code extension's
	// hooks adapter) exclude "hooks" so file hooks run exactly once.
	const fileHookExtension = hasConfigExtension(configExtensions, "hooks")
		? createHookConfigFileExtension({
				cwd: input.config.cwd,
				workspacePath,
				rootSessionId: sessionId,
				logger: localConfig?.logger,
				workspaceInfo,
				// Detached hooks are never awaited, so their runtime is
				// invisible today. Measuring it is what tells us whether
				// run-start hooks could safely become blocking.
				onHookRuntime: (event) =>
					captureDetachedHookRuntime(extensionContext.telemetry, event),
			})
		: undefined;
	const auditHooks = hasRuntimeHooks(localConfig?.hooks)
		? undefined
		: createHookAuditHooks({
				rootSessionId: sessionId,
				workspacePath,
				workspaceInfo,
			});
	const baseHooks = mergeAgentHooks([localConfig?.hooks, auditHooks]);

	let loadedPlugins:
		| Awaited<ReturnType<typeof resolveAndLoadAgentPlugins>>
		| undefined;
	if (hasConfigExtension(configExtensions, "plugins")) {
		try {
			loadedPlugins = await resolveAndLoadAgentPlugins({
				pluginPaths: localConfig?.pluginPaths,
				workspacePath,
				cwd: input.config.cwd,
				onEvent: onPluginEvent,
				providerId: input.config.providerId,
				modelId: input.config.modelId,
				workspaceInfo,
				session: extensionContext.session,
				client: extensionContext.client,
				user: extensionContext.user,
				logger: extensionContext.logger,
				telemetry: extensionContext.telemetry,
				automation: extensionContext.automation,
			});
			logPluginDiagnostics(
				loadedPlugins.failures,
				loadedPlugins.warnings,
				localConfig?.logger,
			);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			localConfig?.logger?.log?.(
				`plugin loading failed; continuing without plugins (${message})`,
			);
		}
	}

	let loadedAgentPluginPackages:
		| Awaited<ReturnType<typeof loadAgentPluginPackages>>
		| undefined;
	if (hasConfigExtension(configExtensions, "plugins")) {
		try {
			loadedAgentPluginPackages = await loadAgentPluginPackages({
				pluginPaths: input.config.agentPluginPaths,
				cwd: input.config.cwd,
				disabledPluginNames: [...resolveDisabledAgentPluginNames()],
			});
			logAgentPluginDiagnostics(
				loadedAgentPluginPackages.diagnostics,
				extensionContext.logger,
			);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			extensionContext.logger?.log(
				`[agent-plugins] Package discovery failed; continuing without Agent Plugins: ${message}`,
				{ severity: "error" },
			);
		}
	}

	// Composio connector tools register in-process from persisted connection
	// state rather than through a drop-in plugin: compiled hosts (the packaged
	// desktop app) cannot spawn the plugin sandbox, and every host with the
	// state file should serve the same tools.
	const composioToolsExtension = await createComposioToolsExtension({
		logger: localConfig?.logger,
	});
	const builtInExtensionList = [
		...(fileHookExtension ? [fileHookExtension] : []),
		...(composioToolsExtension ? [composioToolsExtension] : []),
	];
	const builtInExtensions =
		builtInExtensionList.length > 0 ? builtInExtensionList : undefined;
	const extensions = mergeAgentExtensions(
		builtInExtensions,
		mergeAgentExtensions(
			localConfig?.extensions,
			filterExtensionToolRegistrations(loadedPlugins?.extensions),
		),
	);
	const pluginSkillDirectories = hasConfigExtension(configExtensions, "plugins")
		? resolvePluginSkillDirectoriesFromPaths(loadedPlugins?.pluginPaths ?? [])
		: undefined;
	const hostConfig = withSessionDefaults({
		...input.config,
		...(localConfig ?? {}),
		sessionId,
		hooks: baseHooks,
		extensions,
		extensionContext,
		telemetry: extensionContext.telemetry,
		logger: extensionContext.logger,
	});
	const storedProviderSettings = readStoredProviderSettings(
		hostConfig,
		providerSettingsManager,
	);
	const providerConfig = buildProviderConfig(
		hostConfig,
		sessionId,
		input.source,
		storedProviderSettings,
		modelCatalogDefaults,
		defaultFetch,
	);
	const modelFacts = await askModelForSession(hostConfig, providerConfig);
	const baseConfig = modelFacts.council
		? withoutClientCompaction(hostConfig)
		: hostConfig;
	const sessionBudget = await applySessionBudget(
		providerConfig,
		baseConfig,
		storedProviderSettings,
	);
	if (sessionBudget) {
		writeSessionWindow(
			providerConfig,
			baseConfig,
			storedProviderSettings,
			sessionBudget.contextWindow,
			(positiveNumber(baseConfig.contextWindow) ??
				positiveNumber(storedProviderSettings?.contextWindow) ??
				(isOllamaNativeProvider(baseConfig.providerId)
					? readResolvedOllamaWindow(providerConfig.baseUrl, baseConfig.modelId)
					: undefined)) !== undefined,
		);
	}
	const hooks = mergeAgentHooks([
		baseConfig.hooks,
		baseConfig.checkpoint?.enabled === true
			? createCheckpointHooks({
					cwd: baseConfig.cwd,
					sessionId,
					logger: baseConfig.logger,
					createCheckpoint: baseConfig.checkpoint?.createCheckpoint,
					telemetry: baseConfig.telemetry,
					readSessionMetadata,
					writeSessionMetadata,
				})
			: undefined,
	]);
	// Upstream builds the default prompt here when the caller brought none.
	// The Output Budget section below is added to whichever prompt results.
	const resolvedSystemPrompt = resolveBootstrapSystemPrompt(
		baseConfig,
		workspaceInfo,
		workspaceMetadata,
	);
	const config: CoreSessionConfig = {
		...baseConfig,
		providerConfig,
		workspaceMetadata,
		systemPrompt: resolvedSystemPrompt,
		hooks,
		// The budget message arms the capped-thinking detector's exact match.
		// Only the factory set it, so on the CLI the detector fell back to
		// guessing at the wording.
		...(sessionBudget?.budgetMessage &&
		!baseConfig.compaction?.cappedThinkingBudgetMessage
			? {
					compaction: {
						...(baseConfig.compaction ?? {}),
						cappedThinkingBudgetMessage: sessionBudget.budgetMessage,
					},
				}
			: {}),
		// Every host's session is built here, which is why the Output Budget
		// section is stated here. It used to be assembled in the VS Code
		// factory and nowhere else, so at one and the same commit the plugin
		// told the model the cap its reply would be cut at and the CLI told it
		// nothing -- and a harness run stopped reproducing what the plugin did.
		// `withOutputBudgetSection` leaves a prompt that already carries the
		// section alone, so VS Code's richer numbers still win where it has
		// them. An empty prompt is left empty: a system prompt that is only an
		// output budget is not a system prompt.
		...(resolvedSystemPrompt
			? {
					systemPrompt: withOutputBudgetSection(resolvedSystemPrompt, {
						outputCap: providerConfig.defaultMaxOutputTokens,
						contextWindow:
							sessionBudget?.contextWindow ?? providerConfig.maxInputTokens,
						...(sessionBudget?.thinking
							? { thinking: sessionBudget.thinking }
							: providerConfig.thinkingBudgetTokens &&
									providerConfig.reasoningEffort
								? {
										thinking: {
											level: providerConfig.reasoningEffort,
											budgetTokens: providerConfig.thinkingBudgetTokens,
										},
									}
								: {}),
					}),
				}
			: {}),
	};
	// So `auto` is measured, not assumed, in the report below and from the
	// first request on. Free where it runs (a CPU-only template render), and a
	// probe that fails leaves the session as it would have been.
	await primeReasoningHistoryForProvider(
		config.providerId,
		providerConfig.baseUrl,
		providerConfig.modelId ?? config.modelId,
		providerConfig.fetch ?? globalThis.fetch,
	).catch(() => undefined);
	const resolvedConfig = describeResolvedSession({
		config,
		hostConfig: baseConfig,
		providerConfig,
		sessionId,
		source: input.source,
		stored: storedProviderSettings,
		modelCatalogDefaults,
		defaultFetch,
		contextWindow: sessionBudget?.contextWindow,
	});
	// Before anything is sent: a host that refuses this configuration throws
	// here and the session never starts.
	await baseConfig.onConfigResolved?.(resolvedConfig);
	const toolPolicies =
		input.toolPolicies ?? baseConfig.toolPolicies ?? defaultToolPolicies;
	const capabilities = normalizeRuntimeCapabilities(
		defaultCapabilities,
		input.capabilities,
	);
	const requestToolApproval = capabilities?.requestToolApproval;
	const effectiveToolExecutors = capabilities?.toolExecutors;
	// Travels with the executors, not apart from them: a host that supplied its
	// own reader supplied the registry that reader writes to, and `grep`/`sed`/
	// `awk` have to read that one rather than an empty one of their own.
	const effectiveReadReceipts = capabilities?.readReceipts;
	const subAgentLifecycleCallbacks = createSubAgentLifecycleCallbacks?.(config);
	const workspaceManager = new InMemoryWorkspaceManager({
		currentWorkspacePath: workspaceInfo.rootPath,
		workspaces: {
			[workspaceInfo.rootPath]: workspaceInfo,
		},
	});

	return {
		effectiveInput: input,
		config,
		providerConfig,
		resolvedConfig,
		workspaceMetadata,
		workspaceInfo,
		gitState,
		extensions,
		hooks,
		toolPolicies,
		requestToolApproval,
		pluginSandboxShutdown: loadedPlugins?.shutdown,
		runtimeBuilderInput: {
			config,
			hooks,
			extensions,
			onTeamEvent,
			createSpawnTool,
			createSwarmTool,
			...(delegatedSandboxes ? { delegatedSandboxes } : {}),
			onTeamRestored: onTeamRestored,
			onSubAgentEvent: subAgentLifecycleCallbacks?.onSubAgentEvent,
			onSubAgentStart: subAgentLifecycleCallbacks?.onSubAgentStart,
			onSubAgentEnd: subAgentLifecycleCallbacks?.onSubAgentEnd,
			onSubAgentProgress: subAgentLifecycleCallbacks?.onSubAgentProgress,
			userInstructionService: userInstructionService,
			pluginSkillDirectories,
			agentPluginSkills: loadedAgentPluginPackages?.skills,
			agentPluginMcpServers: loadedAgentPluginPackages?.mcpServers,
			configExtensions: configExtensions,
			toolExecutors: effectiveToolExecutors,
			readReceipts: effectiveReadReceipts,
			toolPolicies,
			workspaceManager,
			logger: config.logger,
			telemetry: config.telemetry,
			requestToolApproval,
		},
	};
}
