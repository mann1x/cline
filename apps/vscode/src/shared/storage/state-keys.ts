import {
	AtomicProtocolSessionSettings,
	AtomicProtocolSettings,
	DEFAULT_ATOMIC_PROTOCOL_SESSION,
	DEFAULT_ATOMIC_PROTOCOL_SETTINGS,
} from "@shared/AtomicProtocolSettings"
import { AutoApprovalSettings, DEFAULT_AUTO_APPROVAL_SETTINGS } from "@shared/AutoApprovalSettings"
import {
	ApiProvider,
	DEFAULT_API_PROVIDER,
	LiteLLMModelInfo,
	ModelInfo,
	type OcaModelInfo,
	OpenAiCompatibleModelInfo,
} from "@shared/api"
import { BrowserSettings, DEFAULT_BROWSER_SETTINGS } from "@shared/BrowserSettings"
import { ClineRulesToggles } from "@shared/cline-rules"
import { DEFAULT_EDIT_VERIFICATION_SETTINGS, EditVerificationSettings } from "@shared/EditVerificationSettings"
import { DEFAULT_ESCALATION_SETTINGS, type EscalationSettings } from "@shared/EscalationSettings"
import { DEFAULT_FOCUS_CHAIN_SETTINGS, FocusChainSettings } from "@shared/FocusChainSettings"
import { HistoryItem } from "@shared/HistoryItem"
import { DEFAULT_MCP_DISPLAY_MODE, McpDisplayMode } from "@shared/McpDisplayMode"
import { DEFAULT_MESSAGE_HISTORY_LIMIT } from "@shared/message-history"
import { toLegacyApiProvider } from "@shared/model-catalog/provider-helpers"
import { GlobalInstructionsFile } from "@shared/remote-config/schema"
import { Mode } from "@shared/storage/types"
import { TelemetrySetting } from "@shared/TelemetrySetting"
import { DEFAULT_UPDATE_CHANNEL, type UpdateChannel } from "@shared/UpdateSettings"
import { UserInfo } from "@shared/UserInfo"
import { LanguageModelChatSelector } from "vscode"
import { type BlobStoreSettings } from "./types"

// ============================================================================
// SINGLE SOURCE OF TRUTH FOR STORAGE KEYS
//
// Property definitions with types, default values, and metadata
// NOTE: When adding a new field, the scripts/generate-state-proto.mjs will be
// executed automatically to regenerate the proto/cline/state.proto file with the
// new fields once the file is staged and committed.
// ============================================================================

/**
 * Defines the shape of a field definition. Each field must have a `default` value,
 * and optionally can have `isAsync`, `isComputed`, or `transform` metadata.
 *
 * The type casting on `default` (e.g., `true as boolean`) is necessary because
 * TypeScript would otherwise infer the literal type (`true`) instead of the
 * wider type (`boolean`). This ensures the generated interfaces allow any
 * value of that type, not just the default literal.
 */
type FieldDefinition<T> = {
	default: T // The default value for the field with proper type casting using as (e.g., `true as boolean | undefined`)
	isAsync?: boolean
	isComputed?: boolean
	transform?: (value: any) => T
}

type FieldDefinitions = Record<string, FieldDefinition<any>>

export type ConfiguredAPIKeys = Partial<Record<ApiProvider, boolean>>
const REMOTE_CONFIG_EXTRA_FIELDS = {
	remoteConfiguredProviders: { default: [] as ApiProvider[] },
	allowedMCPServers: { default: [] as Array<{ id: string }> },
	remoteMCPServers: { default: undefined as Array<{ name: string; url: string; alwaysEnabled?: boolean }> | undefined },
	previousRemoteMCPServers: { default: undefined as Array<{ name: string; url: string }> | undefined },
	remoteGlobalRules: { default: undefined as GlobalInstructionsFile[] | undefined },
	remoteGlobalWorkflows: { default: undefined as GlobalInstructionsFile[] | undefined },
	remoteGlobalSkills: { default: undefined as GlobalInstructionsFile[] | undefined },
	blockPersonalRemoteMCPServers: { default: false as boolean },
	openTelemetryOtlpHeaders: { default: undefined as Record<string, string> | undefined },
	otlpMetricsHeaders: { default: undefined as Record<string, string> | undefined },
	otlpLogsHeaders: { default: undefined as Record<string, string> | undefined },
	blobStoreConfig: { default: undefined as BlobStoreSettings | undefined },
	configuredApiKeys: { default: {} as ConfiguredAPIKeys | undefined },
} satisfies FieldDefinitions

const GLOBAL_STATE_FIELDS = {
	// JSON list of the remote workspaces sessions have used, for the retention
	// sweep: `[{terminal, machineId, workspaceId, path, firstUsed, deletedAt?}]`.
	remoteWorkspaces: { default: "" as string },
	// JSON `{at, machines: [{name, machineId}], error?}`: what Open WebUI last
	// said about the machines this user can reach (`GET /api/v1/machines/`).
	remoteTerminalsDiscovered: { default: "" as string },
	clineVersion: { default: undefined as string | undefined },
	"cline.generatedMachineId": { default: undefined as string | undefined }, // Note, distinctId reads/writes this directly from/to StorageContext before StateManager is initialized.
	lastShownAnnouncementId: { default: undefined as string | undefined },
	taskHistory: { default: [] as HistoryItem[], isAsync: true },
	userInfo: { default: undefined as UserInfo | undefined },
	favoritedModelIds: { default: [] as string[] },
	// SSH FS config names whose "reopen with Remote-SSH" offer was turned off
	// (hosts/vscode/remote/sshfs-bridge.ts).
	sshFsBridgeDismissed: { default: [] as string[] },
	mcpMarketplaceEnabled: { default: true as boolean },
	mcpResponsesCollapsed: { default: false as boolean },
	terminalReuseEnabled: { default: true as boolean },
	vscodeTerminalExecutionMode: {
		// Defaults only apply when no value is stored, so users who previously
		// chose either mode keep their saved preference.
		default: "vscodeTerminal" as "vscodeTerminal" | "backgroundExec",
	},
	isNewUser: { default: true as boolean },
	welcomeViewCompleted: { default: undefined as boolean | undefined },
	mcpDisplayMode: { default: DEFAULT_MCP_DISPLAY_MODE as McpDisplayMode },
	multiRootEnabled: { default: true as boolean },
	// The message box's history (oldest first) and unsent draft. Empty while
	// `messageHistoryEnabled` is off. See `shared/message-history.ts`.
	messageHistory: { default: [] as string[] },
	messageDraft: { default: "" as string },
	lastDismissedInfoBannerVersion: { default: 0 as number },
	lastDismissedModelBannerVersion: { default: 0 as number },
	lastDismissedCliBannerVersion: { default: 0 as number },
	// Organization id of the last successful managed remote-config publish.
	// Persistent evidence that this install is managed: the session gate uses it
	// to fail closed when the user's identity cannot be resolved (API unreachable)
	// instead of starting an unpoliced session. Cleared on explicit no-config.
	lastManagedOrganizationId: { default: undefined as string | undefined },
	remoteRulesToggles: { default: {} as ClineRulesToggles },
	remoteWorkflowToggles: { default: {} as ClineRulesToggles },
	remoteSkillsToggles: { default: {} as ClineRulesToggles },
	dismissedBanners: { default: [] as Array<{ bannerId: string; dismissedAt: number }> },
	// Path to worktree that should auto-open Cerebriline sidebar when launched
	worktreeAutoOpenPath: { default: undefined as string | undefined },
} satisfies FieldDefinitions

// Fields that map directly to ApiHandlerOptions in @shared/api.ts
const API_HANDLER_SETTINGS_FIELDS = {
	// Global configuration (not mode-specific)
	liteLlmBaseUrl: { default: undefined as string | undefined },
	liteLlmUsePromptCache: { default: undefined as boolean | undefined },
	openAiHeaders: { default: {} as Record<string, string> },
	anthropicBaseUrl: { default: undefined as string | undefined },
	openRouterProviderSorting: { default: undefined as string | undefined },
	awsRegion: { default: undefined as string | undefined },
	awsUseCrossRegionInference: { default: undefined as boolean | undefined },
	awsUseGlobalInference: { default: undefined as boolean | undefined },
	awsBedrockUsePromptCache: { default: undefined as boolean | undefined },
	awsAuthentication: { default: undefined as string | undefined },
	awsUseProfile: { default: undefined as boolean | undefined },
	awsProfile: { default: undefined as string | undefined },
	awsBedrockEndpoint: { default: undefined as string | undefined },
	claudeCodePath: { default: undefined as string | undefined },
	vertexProjectId: { default: undefined as string | undefined },
	vertexRegion: { default: undefined as string | undefined },
	openAiBaseUrl: { default: undefined as string | undefined },
	ollamaBaseUrl: { default: undefined as string | undefined },
	ollamaApiOptionsCtxNum: { default: undefined as string | undefined },
	lmStudioBaseUrl: { default: undefined as string | undefined },
	lmStudioMaxTokens: { default: undefined as string | undefined },
	geminiBaseUrl: { default: undefined as string | undefined },
	requestyBaseUrl: { default: undefined as string | undefined },
	fireworksModelMaxCompletionTokens: { default: undefined as number | undefined },
	fireworksModelMaxTokens: { default: undefined as number | undefined },
	qwenCodeOauthPath: { default: undefined as string | undefined },
	azureApiVersion: { default: undefined as string | undefined },
	azureIdentity: { default: undefined as boolean | undefined },
	qwenApiLine: { default: undefined as string | undefined },
	moonshotApiLine: { default: undefined as string | undefined },
	asksageApiUrl: { default: undefined as string | undefined },
	requestTimeoutMs: { default: undefined as number | undefined },
	sapAiResourceGroup: { default: undefined as string | undefined },
	sapAiCoreTokenUrl: { default: undefined as string | undefined },
	sapAiCoreBaseUrl: { default: undefined as string | undefined },
	sapAiCoreUseOrchestrationMode: { default: true as boolean },
	difyBaseUrl: { default: undefined as string | undefined },
	zaiApiLine: { default: undefined as string | undefined },
	ocaBaseUrl: { default: undefined as string | undefined },
	minimaxApiLine: { default: undefined as string | undefined },
	ocaMode: { default: "internal" as string },
	aihubmixBaseUrl: { default: undefined as string | undefined },
	aihubmixAppCode: { default: undefined as string | undefined },

	// Plan mode configurations
	planModeApiModelId: { default: undefined as string | undefined },
	planModeThinkingBudgetTokens: { default: undefined as number | undefined },
	geminiPlanModeThinkingLevel: { default: undefined as string | undefined },
	planModeReasoningEffort: { default: undefined as string | undefined },
	planModeVerbosity: { default: undefined as string | undefined },
	planModeVsCodeLmModelSelector: { default: undefined as LanguageModelChatSelector | undefined },
	planModeAwsBedrockCustomSelected: { default: undefined as boolean | undefined },
	planModeAwsBedrockCustomModelBaseId: { default: undefined as string | undefined },
	planModeOpenRouterModelId: { default: undefined as string | undefined },
	planModeOpenRouterModelInfo: { default: undefined as ModelInfo | undefined },
	planModeClineModelId: { default: undefined as string | undefined },
	planModeClineModelInfo: { default: undefined as ModelInfo | undefined },
	planModeClinePassModelId: { default: undefined as string | undefined },
	planModeClinePassModelInfo: { default: undefined as ModelInfo | undefined },
	planModeOpenAiModelId: { default: undefined as string | undefined },
	planModeOpenAiModelInfo: { default: undefined as OpenAiCompatibleModelInfo | undefined },
	planModeOllamaModelId: { default: undefined as string | undefined },
	planModeLmStudioModelId: { default: undefined as string | undefined },
	planModeLiteLlmModelId: { default: undefined as string | undefined },
	planModeLiteLlmModelInfo: { default: undefined as LiteLLMModelInfo | undefined },
	planModeRequestyModelId: { default: undefined as string | undefined },
	planModeRequestyModelInfo: { default: undefined as ModelInfo | undefined },
	planModeTogetherModelId: { default: undefined as string | undefined },
	planModeFireworksModelId: { default: undefined as string | undefined },
	planModeSapAiCoreModelId: { default: undefined as string | undefined },
	planModeSapAiCoreDeploymentId: { default: undefined as string | undefined },
	planModeGroqModelId: { default: undefined as string | undefined },
	planModeGroqModelInfo: { default: undefined as ModelInfo | undefined },
	planModeBasetenModelId: { default: undefined as string | undefined },
	planModeBasetenModelInfo: { default: undefined as ModelInfo | undefined },
	planModeHuggingFaceModelId: { default: undefined as string | undefined },
	planModeHuggingFaceModelInfo: { default: undefined as ModelInfo | undefined },
	planModeHuaweiCloudMaasModelId: { default: undefined as string | undefined },
	planModeHuaweiCloudMaasModelInfo: { default: undefined as ModelInfo | undefined },
	planModeOcaModelId: { default: undefined as string | undefined },
	planModeOcaModelInfo: { default: undefined as OcaModelInfo | undefined },
	planModeOcaReasoningEffort: { default: undefined as string | undefined },
	planModeAihubmixModelId: { default: undefined as string | undefined },
	planModeAihubmixModelInfo: { default: undefined as OpenAiCompatibleModelInfo | undefined },
	planModeHicapModelId: { default: undefined as string | undefined },
	planModeHicapModelInfo: { default: undefined as ModelInfo | undefined },
	planModeNousResearchModelId: { default: undefined as string | undefined },
	planModeVercelAiGatewayModelId: { default: undefined as string | undefined },
	planModeVercelAiGatewayModelInfo: { default: undefined as ModelInfo | undefined },

	// Act mode configurations
	actModeApiModelId: { default: undefined as string | undefined },
	actModeThinkingBudgetTokens: { default: undefined as number | undefined },
	geminiActModeThinkingLevel: { default: undefined as string | undefined },
	actModeReasoningEffort: { default: undefined as string | undefined },
	actModeVerbosity: { default: undefined as string | undefined },
	actModeVsCodeLmModelSelector: { default: undefined as LanguageModelChatSelector | undefined },
	actModeAwsBedrockCustomSelected: { default: undefined as boolean | undefined },
	actModeAwsBedrockCustomModelBaseId: { default: undefined as string | undefined },
	actModeOpenRouterModelId: { default: undefined as string | undefined },
	actModeOpenRouterModelInfo: { default: undefined as ModelInfo | undefined },
	actModeClineModelId: { default: undefined as string | undefined },
	actModeClineModelInfo: { default: undefined as ModelInfo | undefined },
	actModeClinePassModelId: { default: undefined as string | undefined },
	actModeClinePassModelInfo: { default: undefined as ModelInfo | undefined },
	actModeOpenAiModelId: { default: undefined as string | undefined },
	actModeOpenAiModelInfo: { default: undefined as OpenAiCompatibleModelInfo | undefined },
	actModeOllamaModelId: { default: undefined as string | undefined },
	actModeLmStudioModelId: { default: undefined as string | undefined },
	actModeLiteLlmModelId: { default: undefined as string | undefined },
	actModeLiteLlmModelInfo: { default: undefined as LiteLLMModelInfo | undefined },
	actModeRequestyModelId: { default: undefined as string | undefined },
	actModeRequestyModelInfo: { default: undefined as ModelInfo | undefined },
	actModeTogetherModelId: { default: undefined as string | undefined },
	actModeFireworksModelId: { default: undefined as string | undefined },
	actModeSapAiCoreModelId: { default: undefined as string | undefined },
	actModeSapAiCoreDeploymentId: { default: undefined as string | undefined },
	actModeGroqModelId: { default: undefined as string | undefined },
	actModeGroqModelInfo: { default: undefined as ModelInfo | undefined },
	actModeBasetenModelId: { default: undefined as string | undefined },
	actModeBasetenModelInfo: { default: undefined as ModelInfo | undefined },
	actModeHuggingFaceModelId: { default: undefined as string | undefined },
	actModeHuggingFaceModelInfo: { default: undefined as ModelInfo | undefined },
	actModeHuaweiCloudMaasModelId: { default: undefined as string | undefined },
	actModeHuaweiCloudMaasModelInfo: { default: undefined as ModelInfo | undefined },
	actModeOcaModelId: { default: undefined as string | undefined },
	actModeOcaModelInfo: { default: undefined as OcaModelInfo | undefined },
	actModeOcaReasoningEffort: { default: undefined as string | undefined },
	actModeAihubmixModelId: { default: undefined as string | undefined },
	actModeAihubmixModelInfo: { default: undefined as OpenAiCompatibleModelInfo | undefined },
	actModeHicapModelId: { default: undefined as string | undefined },
	actModeHicapModelInfo: { default: undefined as ModelInfo | undefined },
	actModeNousResearchModelId: { default: undefined as string | undefined },
	actModeVercelAiGatewayModelId: { default: undefined as string | undefined },
	actModeVercelAiGatewayModelInfo: { default: undefined as ModelInfo | undefined },

	// Model-specific settings
	// The transform folds SDK provider-id spellings (e.g. `openai-compatible`)
	// back to the legacy `ApiProvider` spelling (`openai`) when state written
	// by older builds or other hosts is loaded from disk.
	planModeApiProvider: {
		default: DEFAULT_API_PROVIDER as ApiProvider,
		transform: (v: any) => (typeof v === "string" ? toLegacyApiProvider(v) : v),
	},
	actModeApiProvider: {
		default: DEFAULT_API_PROVIDER as ApiProvider,
		transform: (v: any) => (typeof v === "string" ? toLegacyApiProvider(v) : v),
	},

	// Deprecated model settings
	hicapModelId: { default: undefined as string | undefined },
	lmStudioModelId: { default: undefined as string | undefined },
} satisfies FieldDefinitions

const USER_SETTINGS_FIELDS = {
	// Settings that are NOT part of ApiHandlerOptions
	autoApprovalSettings: {
		default: DEFAULT_AUTO_APPROVAL_SETTINGS as AutoApprovalSettings,
	},
	globalClineRulesToggles: { default: {} as ClineRulesToggles },
	globalWorkflowToggles: { default: {} as ClineRulesToggles },
	globalSkillsToggles: { default: {} as Record<string, boolean> },
	browserSettings: {
		default: DEFAULT_BROWSER_SETTINGS as BrowserSettings,
		transform: (v: any) => ({ ...DEFAULT_BROWSER_SETTINGS, ...v }),
	},
	telemetrySetting: { default: "unset" as TelemetrySetting },
	planActSeparateModelsSetting: { default: false as boolean, isComputed: true },
	// Use a second model to turn images into text for a primary model that
	// cannot read them itself.
	visionModelEnabled: { default: false as boolean },
	// Run subagents and teammates on a model of their own, rather than on the
	// one driving the session. A delegated agent inherits the session's whole
	// connection config — provider, model, sampler and the context window with
	// it — so up to now Plan, Act, Vision and Agents had one window between the
	// three that share a provider entry, and no way at all to give an agent a
	// smaller model than the lead.
	agentsModelEnabled: { default: false as boolean },
	// Hand a stuck task to a second, costlier model — a cloud account, or
	// simply a larger local one. Off by default and deliberately so: the point
	// of the expert is that calling it costs more than the session's own model,
	// so a session that has not been told where one is should never reach for
	// it.
	escalationModelEnabled: { default: false as boolean },
	// Offer `generate_image`, pointed at an OpenAI-compatible images endpoint.
	// Off by default and with nothing configured: there is no image endpoint on
	// a machine until someone stands one up, and a tool that always fails is
	// worse than an absent one.
	imageGenEnabled: { default: false as boolean },
	// Offer `transcribe_audio`, `synthesize_speech` and `generate_sound_effect`,
	// each pointed at an audio endpoint. Off by default for the image tool's
	// reason: nothing serves these on a machine until someone stands one up.
	audioEnabled: { default: false as boolean },
	// Offer `generate_video`, pointed at an OpenAI-compatible videos endpoint.
	videoEnabled: { default: false as boolean },
	// Offer `remote_run`, `remote_read` and `remote_write` on the Open Terminal
	// machines listed in `remoteTerminals`, reached through Open WebUI. Off by
	// default: there is no machine until someone registers one.
	remoteTerminalsEnabled: { default: false as boolean },
	// "Use an embedding model": the Library (and later Memory) searches by
	// meaning as well as by keyword, with the endpoints on the Embedding tab.
	// Off by default: nothing embeds on a machine until a model is pulled.
	embeddingEnabled: { default: false as boolean },
	// The Library: documents kept for retrieval, and the three tools the model
	// has on it. Off by default; it works on keywords alone when on.
	libraryEnabled: { default: false as boolean },
	// Memory: notes the model keeps between tasks (`remember`, `recall`,
	// `forget`). Off by default; like the Library it works on keywords alone.
	memoryEnabled: { default: false as boolean },
	// Offer `jev`, and let the harness ask Jev (TypeSafe's scoring model) for
	// a confidence before a question reaches the user and before an
	// escalation. Off by default: it is a paid, hosted service, and turning it
	// on sends parts of the conversation to it.
	jevEnabled: { default: false as boolean },
	// Both of these hold JSON rather than a proto message. What they carry is a
	// snapshot of the API configuration panel, and the panel's field list grows
	// with every provider added — spelling it out here would mean a generated
	// proto field per setting per profile, and a schema that has to be revised
	// in step with a list that is already the single source of truth
	// (`ApiHandlerSettingsKeys`). See `@shared/api-config-snapshot`.
	/** JSON `ApiConfigurationProfile[]`. */
	apiConfigurationProfiles: { default: "" as string },
	/** Name of the profile currently loaded, or "" when the panel is unsaved. */
	activeApiConfigurationProfile: { default: "" as string },
	/** JSON `ApiConfigurationSnapshot` for the vision model. */
	visionModeApiConfiguration: { default: "" as string },
	/** JSON `ApiConfigurationSnapshot` for delegated agents. */
	agentsModeApiConfiguration: { default: "" as string },
	/**
	 * JSON `AgentNodeRecord[]` (`src/shared/agent-nodes.ts`): every agent node's
	 * id and priority, and the configuration of each node after the first.
	 * Node1's configuration stays in `agentsModeApiConfiguration`.
	 */
	agentNodes: { default: "" as string },
	/** JSON `ApiConfigurationSnapshot` for the escalation expert. */
	escalationModeApiConfiguration: { default: "" as string },
	// JSON `{baseUrl, model, size}` naming where `generate_image` posts. Not an
	// `ApiConfigurationSnapshot`: what is being configured is an endpoint, not a
	// second model in the conversation, and the provider list a snapshot carries
	// has no image models in it. The key is not here -- it is a secret.
	imageGenEndpoint: { default: "" as string },
	// JSON `{useProvider, stt: {baseUrl, model, disabled}, tts: {baseUrl, model,
	// voice, format, disabled}, sfx: {baseUrl, model, format, disabled}}` for the
	// Audio tab, round-tripped whole. The keys are secrets.
	audioEndpoints: { default: "" as string },
	// JSON `{useProvider, baseUrl, model, size, seconds}` for the Video tab.
	videoEndpoint: { default: "" as string },
	// JSON `{openWebUiUrl, retentionDays, terminals: [{name, machineId,
	// description, enabled}]}` for the Remote terminals tab, round-tripped
	// whole. The Open WebUI API key is a secret (`openWebUiApiKey`).
	remoteTerminals: { default: "" as string },
	// JSON `[{name, message?}]`: skills that start every new conversation
	// (the ▶ on a skill in the Skills tab). See `src/shared/start-skills.ts`.
	startSkills: { default: "" as string },
	// JSON `{useProvider, embedding: {baseUrl, model}, reranking: {baseUrl,
	// model, enabled}}` for the Embedding tab, round-tripped whole. The two keys
	// are secrets.
	retrievalEndpoints: { default: "" as string },
	// JSON `LibrarySettings` (`@cline/shared`): chunking and retrieval, as the
	// Library panel stores them. Empty means the defaults.
	librarySettings: { default: "" as string },
	// JSON `MemorySettings` (`@cline/shared`), as the Memory panel stores them.
	memorySettings: { default: "" as string },
	// Web scraping. `scrapeSettings` is JSON `ScrapeSettings`
	// (`@cline/shared`): the Firecrawl endpoint and how far a crawl may go, set
	// under Features. `scrapeAllowed` is the tick in the API configuration that
	// lets a session use it; both are needed, because pages are fetched from
	// the open web on the user's behalf.
	scrapeSettings: { default: "" as string },
	scrapeAllowed: { default: false as boolean },
	// JSON `{model, floor, highStakesFloor, timeoutMs, rankQuestions,
	// appraiseEscalation}` for Jev, round-tripped whole by its tab like the
	// image endpoint above. The key is not here -- it is a secret.
	jevSettings: { default: "" as string },
	enableCheckpointsSetting: { default: true as boolean },
	shellIntegrationTimeout: { default: 4000 as number },
	// How many Cerebriline terminals a window may hold; 0 for no limit. At the
	// limit an idle one is closed for the new one, and a command that finds
	// them all busy runs without a terminal (mann1x/cline#56).
	maxTerminals: { default: 5 as number },
	// Start Cerebriline's PowerShell terminals with -NoProfile (VS Code's shell
	// integration is loaded by hand). See hosts/vscode/terminal/powershell-profile.ts.
	powershellNoProfile: { default: false as boolean },
	// 0 means "unset": the SDK's own DEFAULT_MAX_TOOL_RESULT_CHARS applies.
	maxToolResultChars: { default: 0 as number },
	// How a tool's result is written into the request: `json`, as it always
	// was, or `text`. Read when a conversation starts and fixed for it after;
	// a resumed one keeps the format it began with.
	toolResultFormat: { default: "text" as "json" | "text" },
	// Continue the run a reload, update or crash interrupted
	// (sdk/resume-after-restart.ts). `restart`: when the window comes back
	// within ten minutes; `always`: also after quitting; `off`.
	resumeAfterRestart: { default: "restart" as "off" | "restart" | "always" },
	defaultTerminalProfile: { default: "default" as string },
	hooksEnabled: { default: true as boolean },
	useAutoCondense: { default: true as boolean },
	/**
	 * Replaces the built-in instruction given to the compaction summarizer.
	 *
	 * Empty means the default. What a summary has to carry depends on the work
	 * and on the model writing it, and the summary is all that survives the turns
	 * it replaces, so this is worth being able to tune without a rebuild.
	 */
	compactionPrompt: { default: "" as string },
	/**
	 * Whether the most recent messages survive a compaction verbatim.
	 *
	 * On is the current behaviour and stays the default. Off makes the summary
	 * the whole context, which is a different operation rather than a tighter
	 * budget, and `fullCompactionPrompt` is the instruction that writes it. The
	 * two prompts are stored separately so switching the tickbox to try the
	 * other strategy does not discard whatever was tuned for this one.
	 */
	keepRecentMessagesAtCompaction: { default: true as boolean },
	// The compaction the tail stops surviving. Kept equal to core's measured
	// constant by `force-full-from-compaction.test.ts`; `0` turns it off and is
	// a value rather than an absence, so nothing on the way down may `??` it.
	forceFullFromCompaction: { default: 0 as number },
	fullCompactionPrompt: { default: "" as string },
	thinkingCompactionEnabled: { default: true as boolean },
	councilCompactionEnabled: { default: true as boolean },
	thinkingCompactionPrompt: { default: "" as string },
	// The council's three instructions. Blank uses the built-in; a matched
	// prompt template's `# compaction: council-*` section outranks both.
	councilWriterPrompt: { default: "" as string },
	councilCriticPrompt: { default: "" as string },
	councilSynthesizerPrompt: { default: "" as string },
	// Whether "Generate" also has the model rewrite the compaction prompts
	// into the template. Off: a compaction prompt decides what survives of a
	// session, and a bad one loses it with nothing downstream to notice.
	translateCompactionPrompts: { default: false as boolean },
	/**
	 * The condenser that replaces a turn's abandoned reasoning with a note of
	 * what it settled, when that reasoning ran out of thinking budget.
	 *
	 * On by default, and only where a budget is known — without one there is
	 * nothing to detect. The prompt is worth tuning per model for the same
	 * reason the compaction ones are: the note is all that survives the
	 * reasoning it replaces.
	 */
	cappedThinkingEnabled: { default: true as boolean },
	// Off by default: for anyone not chasing a slow local model the timing
	// panel is a row of numbers under every request that answers a question
	// they never asked.
	showRequestTimings: { default: false as boolean },
	// How the extension keeps itself current. Stored here rather than in
	// `contributes.configuration` so the panel owns it: VS Code's settings UI
	// and the plugin's own General tab writing to two different places is how a
	// feature ends up on in one and off in the other with nothing to say which
	// won. See `services/updates/`.
	updateChannel: { default: DEFAULT_UPDATE_CHANNEL as UpdateChannel },
	// The version the last check found, or "" when the installed build is the
	// released one. Persisted so the home-page banner is there on the next
	// window as well: a toast is gone the moment it is dismissed, and the whole
	// point is that someone who never saw the toast still finds out.
	availableUpdate: { default: "" as string },
	cappedThinkingPrompt: { default: "" as string },
	// The wording of each generation notice step, one line per step; blank
	// takes the engine's own. See `sdk/notice-templates.ts`.
	noticeThinkTemplates: { default: "" as string },
	noticeAnswerTemplates: { default: "" as string },
	// The engine's copy bar per phase: on for thinking, off for the answer.
	// See `sdk/notice-templates.ts`.
	noticeCopyBarThink: { default: true as boolean },
	noticeCopyBarAnswer: { default: false as boolean },
	subagentsEnabled: { default: false as boolean },
	// Whether a delegated agent is offered `run_commands` at all. Off by default:
	// a delegate's commands run in a sandbox rooted at the native launcher, and
	// where there is no launcher (or this is off) it gets no shell rather than one
	// pointed at the real workspace. Independent of which model the agent runs on.
	subagentCommandsEnabled: { default: false as boolean },
	// Whether a delegated agent's commands are confined: they read the system
	// and write only their copy of the workspace and a temp folder. On by
	// default; agents run unattended, and in swarm wlafh two of them changed the
	// host (the user's PATH, a 104 MB copy in the profile). One switch for every
	// agent, whichever provider runs it.
	subagentSandboxConfine: { default: true as boolean },
	// The same confinement for the lead's own commands. Off by default: package
	// managers and git write outside the workspace, and the user decides.
	leadSandboxConfine: { default: false as boolean },
	// Whether the lead is offered the `team_*` tools: durable named teammates
	// with a mailbox and a task board. Off by default -- eighteen tools in every
	// request that most sessions never call. An absent value reads as off, so a
	// user who never touched it gets none either. Only meaningful with
	// subagents on.
	teammatesEnabled: { default: false as boolean },
	// Whether the model is offered `extract_document`, which reads PDFs, Office
	// files and ebooks to text and their pictures to files. Off by default: a
	// niche reader whose schema every request would otherwise carry. Applies to
	// the lead and every agent it delegates to.
	extractDocumentEnabled: { default: false as boolean },
	// Pipelines: the `pipeline` tool and its runs. Off by default;
	// a provider's Tools section can still drop it once this is on.
	pipelinesEnabled: { default: false as boolean },
	// Tasks: the conversation's task graph (`task_plan`, `task_update`,
	// `task_view`) and its board. On by default, which is what every build
	// since 4.100.292 did; a provider's Tools section can still drop it once
	// this is on.
	taskGraphEnabled: { default: true as boolean },
	// How the Document Reader reads a scanned PDF page: "tesseract" on this
	// machine, "vision" through the Vision tab's model (or the session's model
	// when it can see and there is none), or "off".
	extractDocumentOcr: { default: "tesseract" as string },
	// tesseract languages, comma-separated. English ships with the extension;
	// any other is downloaded into the data directory when it is added here.
	extractDocumentOcrLanguages: { default: "eng" as string },
	// Whether the vision model describes each picture the reader extracts.
	extractDocumentDescribeImages: { default: false as boolean },
	// The largest file the Document Reader reads, in MB, for extract_document and the Library.
	extractDocumentMaxFileMb: { default: 1024 as number },
	// A global model for delegated agents, overriding the session's own model for
	// them only. Empty means agents run on the session's model. One value on the
	// session's provider — not per-provider, and it never touches the lead.
	agentModelOverride: { default: "" as string },
	// "Use PolyKV agents as Priority 0" (PLANS §9g). Delegated agents run first
	// as sub-pools of the Model's own opencoti session -- at most eight -- and
	// overflow to the Agent Nodes. Off by default: on, a swarm spends the
	// conversation's own window. Applied only while the Model provider is
	// opencoti and its `/props` confirms `pools_enabled`.
	polykvAgentsPriorityZero: { default: false as boolean },
	strongNudgesEnabled: { default: true as boolean },
	// Cut a tool call whose `intent` turns into the model's reasoning. On by
	// default; the switch exists so the guard can be ruled in or out.
	toolIntentGuardEnabled: { default: true as boolean },
	// Keep sent messages and the unsent draft of the message box. Off stores
	// nothing and deletes what was stored.
	messageHistoryEnabled: { default: true as boolean },
	// Save every model request's exact body for replay. See
	// `sdk/model-request-capture.ts`.
	saveModelRequests: { default: false as boolean },
	messageHistoryLimit: { default: DEFAULT_MESSAGE_HISTORY_LIMIT as number },
	worktreesEnabled: { default: false as boolean },
	preferredLanguage: { default: "English" as string },
	mode: { default: "act" as Mode },
	focusChainSettings: { default: DEFAULT_FOCUS_CHAIN_SETTINGS as FocusChainSettings },
	editVerificationSettings: { default: DEFAULT_EDIT_VERIFICATION_SETTINGS as EditVerificationSettings },
	atomicProtocolSettings: { default: DEFAULT_ATOMIC_PROTOCOL_SETTINGS as AtomicProtocolSettings },
	escalationSettings: { default: DEFAULT_ESCALATION_SETTINGS as EscalationSettings },
	// Written at task scope, which `getGlobalSettingsKey` already resolves over
	// the global value -- so the session host reads one key and gets the task's
	// answer where there is one. It is listed here because that resolution only
	// covers keys this registry knows about.
	atomicProtocolSession: { default: DEFAULT_ATOMIC_PROTOCOL_SESSION as AtomicProtocolSessionSettings },
	backgroundEditEnabled: { default: false as boolean },
	optOutOfRemoteConfig: { default: false as boolean },
	showFeatureTips: { default: false as boolean },
	// The Ollama cloud limits as bars in the task header, for a cloud model.
	// Two rows there, so it can be turned off; the provider settings show them
	// either way.
	showCloudUsageInTaskHeader: { default: true as boolean },

	// OpenTelemetry configuration
	openTelemetryEnabled: { default: true as boolean },
	openTelemetryMetricsExporter: { default: undefined as string | undefined },
	openTelemetryLogsExporter: { default: undefined as string | undefined },
	openTelemetryTracesExporter: { default: undefined as string | undefined },
	openTelemetryOtlpProtocol: { default: "http/json" as string | undefined },
	openTelemetryOtlpEndpoint: { default: "http://localhost:4318" as string | undefined },
	openTelemetryOtlpMetricsProtocol: { default: undefined as string | undefined },
	openTelemetryOtlpMetricsEndpoint: { default: undefined as string | undefined },
	openTelemetryOtlpLogsProtocol: { default: undefined as string | undefined },
	openTelemetryOtlpLogsEndpoint: { default: undefined as string | undefined },
	openTelemetryMetricExportInterval: { default: 60000 as number | undefined },
	openTelemetryOtlpInsecure: { default: false as boolean | undefined },
	openTelemetryLogBatchSize: { default: 512 as number | undefined },
	openTelemetryLogBatchTimeout: { default: 5000 as number | undefined },
	openTelemetryLogMaxQueueSize: { default: 2048 as number | undefined },
} satisfies FieldDefinitions

const SETTINGS_FIELDS = { ...API_HANDLER_SETTINGS_FIELDS, ...USER_SETTINGS_FIELDS }
const GLOBAL_STATE_AND_SETTINGS_FIELDS = { ...GLOBAL_STATE_FIELDS, ...SETTINGS_FIELDS }

// ============================================================================
// SECRET KEYS AND LOCAL STATE - Static definitions
// ============================================================================

// Secret keys used in Api Configuration
const SECRETS_KEYS = [
	"apiKey",
	"clineApiKey",
	"clineAccountId", // Cline Account ID for Firebase
	"cline:clineAccountId",
	"openRouterApiKey",
	"awsAccessKey",
	"awsSecretKey",
	"awsSessionToken",
	"awsBedrockApiKey",
	"openAiApiKey",
	"geminiApiKey",
	"openAiNativeApiKey",
	"ollamaApiKey",
	"deepSeekApiKey",
	"requestyApiKey",
	"togetherApiKey",
	"fireworksApiKey",
	"qwenApiKey",
	"doubaoApiKey",
	"mistralApiKey",
	"liteLlmApiKey",
	"authNonce",
	"asksageApiKey",
	"xaiApiKey",
	"moonshotApiKey",
	"zaiApiKey",
	"huggingFaceApiKey",
	"nebiusApiKey",
	"sambanovaApiKey",
	"cerebrasApiKey",
	"sapAiCoreClientId",
	"sapAiCoreClientSecret",
	"groqApiKey",
	"huaweiCloudMaasApiKey",
	"basetenApiKey",
	"vercelAiGatewayApiKey",
	"difyApiKey",
	"minimaxApiKey",
	"hicapApiKey",
	"aihubmixApiKey",
	"nousResearchApiKey",
	"remoteLiteLlmApiKey",
	"ocaApiKey",
	"ocaRefreshToken",
	"mcpOAuthSecrets",
	// QA credentials, as a JSON array of {name, value}. A secret rather than a
	// setting because the settings snapshot travels to the webview as one
	// `state_json` string, and these must never be in it.
	"qaCredentials",
	// The key for the image endpoint. A secret for the same reason: the settings
	// snapshot travels to the webview as one `state_json` string, and this must
	// never be in it. The webview is told whether one is set, and nothing else.
	"imageGenApiKey",
	// The keys for the audio endpoints and the video endpoint, secrets for the
	// same reason.
	"audioSttApiKey",
	"audioTtsApiKey",
	"audioSfxApiKey",
	"videoApiKey",
	"embeddingApiKey",
	"rerankingApiKey",
	// The scraping endpoint's key.
	"scrapeApiKey",
	// The Jev key, a secret for the same reason.
	"jevApiKey",
	// The Open WebUI API key the remote terminals sign in with.
	"openWebUiApiKey",
	// The key for a custom Jev endpoint (Ollama, xollama, a third party). One
	// for every custom URL, and never TypeSafe's: that one goes only to TypeSafe.
	"jevCustomApiKey",
	"openai-codex-oauth-credentials", // JSON blob containing OAuth tokens for OpenAI Codex (ChatGPT subscription)
	"wandbApiKey",
] as const

// WARNING, these are not ALL of the local state keys in practice. For example, FileContextTracker
// uses dynamic keys like pendingFileContextWarning_${taskId}.
export const LocalStateKeys = [
	"localClineRulesToggles",
	"localCursorRulesToggles",
	"localWindsurfRulesToggles",
	"localAgentsRulesToggles",
	"localSkillsToggles",
	"workflowToggles",
] as const

// ============================================================================
// GENERATED TYPES - Auto-generated from property definitions
// ============================================================================

type ExtractDefault<T> = T extends { default: infer U } ? U : never
type BuildInterface<T extends Record<string, { default: any }>> = { [K in keyof T]: ExtractDefault<T[K]> }

export type GlobalState = BuildInterface<typeof GLOBAL_STATE_FIELDS>
export type Settings = BuildInterface<typeof SETTINGS_FIELDS>
type RemoteConfigExtra = BuildInterface<typeof REMOTE_CONFIG_EXTRA_FIELDS>
export type ApiHandlerOptionSettings = BuildInterface<typeof API_HANDLER_SETTINGS_FIELDS>
export type ApiHandlerSettings = ApiHandlerOptionSettings & Secrets
export type GlobalStateAndSettings = GlobalState & Settings
export type RemoteConfigFields = GlobalStateAndSettings & RemoteConfigExtra

// ============================================================================
// TYPE ALIASES
// ============================================================================

/**
 * Secrets that are not part of any provider's configuration.
 *
 * `ApiHandlerSettings` is `ApiHandlerOptionSettings & Secrets`, and the API
 * configuration is sent to the webview inside `state_json`. So a key added here
 * for storage alone would travel out with it — which for a QA credential is the
 * exact leak the feature exists to prevent. These are stored the same way and
 * left out of the API configuration, because they are not one.
 */
export const NonApiHandlerSecretKeys = new Set<string>([
	"qaCredentials",
	"imageGenApiKey",
	"audioSttApiKey",
	"audioTtsApiKey",
	"audioSfxApiKey",
	"videoApiKey",
	"embeddingApiKey",
	"rerankingApiKey",
	"scrapeApiKey",
	"jevApiKey",
	"jevCustomApiKey",
	"openWebUiApiKey",
])

export type Secrets = { [K in (typeof SecretKeys)[number]]: string | undefined }
export type LocalState = { [K in (typeof LocalStateKeys)[number]]: ClineRulesToggles }
export type SecretKey = (typeof SecretKeys)[number]
export type GlobalStateKey = keyof GlobalState
export type LocalStateKey = keyof LocalState
export type SettingsKey = keyof Settings
export type GlobalStateAndSettingsKey = keyof GlobalStateAndSettings

// ============================================================================
// GENERATED KEYS AND LOOKUP SETS - Auto-generated from property definitions
// ============================================================================

const GlobalStateKeys = new Set(Object.keys(GLOBAL_STATE_FIELDS))
const SettingsKeysSet = new Set(Object.keys(SETTINGS_FIELDS))
const GlobalStateAndSettingsKeySet = new Set(Object.keys(GLOBAL_STATE_AND_SETTINGS_FIELDS))
const ApiHandlerSettingsKeysSet = new Set(Object.keys(API_HANDLER_SETTINGS_FIELDS))

export const SecretKeys = Array.from(SECRETS_KEYS)
export const SettingsKeys = Array.from(SettingsKeysSet) as (keyof Settings)[]
export const ApiHandlerSettingsKeys = Array.from(ApiHandlerSettingsKeysSet) as (keyof ApiHandlerOptionSettings)[]
export const GlobalStateAndSettingKeys = Array.from(GlobalStateAndSettingsKeySet) as GlobalStateAndSettingsKey[]

// GENERATED DEFAULTS - Auto-generated from property definitions
// ============================================================================

export const GLOBAL_STATE_DEFAULTS = extractDefaults(GLOBAL_STATE_FIELDS)
export const SETTINGS_DEFAULTS = extractDefaults(SETTINGS_FIELDS)
export const SETTINGS_TRANSFORMS = extractTransforms(SETTINGS_FIELDS)
const ASYNC_PROPERTIES = extractMetadata({ ...GLOBAL_STATE_FIELDS, ...SETTINGS_FIELDS }, "isAsync")
const COMPUTED_PROPERTIES = extractMetadata({ ...GLOBAL_STATE_FIELDS, ...SETTINGS_FIELDS }, "isComputed")

// ============================================================================
// HELPER FUNCTIONS
// ============================================================================

export const isGlobalStateKey = (key: string): key is GlobalStateKey => GlobalStateKeys.has(key)
export const isSettingsKey = (key: string): key is SettingsKey => SettingsKeysSet.has(key)
export const isSecretKey = (key: string): key is SecretKey => new Set(SECRETS_KEYS).has(key as SecretKey)
export const isLocalStateKey = (key: string): key is LocalStateKey => new Set(LocalStateKeys).has(key as LocalStateKey)

// ============================================================================
// UTILITY FUNCTIONS
// ============================================================================

export const isAsyncProperty = (key: string): boolean => ASYNC_PROPERTIES.has(key)
export const isComputedProperty = (key: string): boolean => COMPUTED_PROPERTIES.has(key)

export const getDefaultValue = <K extends GlobalStateAndSettingsKey>(key: K): GlobalStateAndSettings[K] | undefined => {
	return ((GLOBAL_STATE_DEFAULTS as any)[key] ?? (SETTINGS_DEFAULTS as any)[key]) as GlobalStateAndSettings[K] | undefined
}

export const hasTransform = (key: string): boolean => key in SETTINGS_TRANSFORMS
export const applyTransform = <T>(key: string, value: T): T => {
	const transform = SETTINGS_TRANSFORMS[key]
	return transform ? transform(value) : value
}

function extractDefaults<T extends Record<string, any>>(props: T): Partial<BuildInterface<T>> {
	return Object.fromEntries(
		Object.entries(props)
			.map(([key, prop]) => [key, prop.default])
			.filter(([_, value]) => value !== undefined),
	) as Partial<BuildInterface<T>>
}

function extractTransforms<T extends Record<string, any>>(props: T): Record<string, (value: any) => any> {
	return Object.fromEntries(
		Object.entries(props)
			.filter(([_, prop]) => "transform" in prop && prop.transform !== undefined)
			.map(([key, prop]) => [key, prop.transform]),
	)
}

function extractMetadata<T extends Record<string, any>>(props: T, field: string): Set<string> {
	return new Set(
		Object.entries(props)
			.filter(([_, prop]) => field in prop && prop[field] === true)
			.map(([key]) => key),
	)
}
