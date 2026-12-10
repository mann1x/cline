/**
 * @cline/core
 *
 * Core contracts, shared state utilities, and Node runtime services.
 */

export * as Llms from "@cline/llms";
export {
	buildClineClientHeaders,
	ClineFreeModelLimitError,
	ClineNotSubscribedError,
	ClineOrgIndividualInferenceSubscriptionError,
	ClinePassLimitError,
	extractClineFreeModelLimitResetTime,
	extractClinePassLimitMessage,
	getClineNotSubscribedMessage,
	getClineOrgIndividualInferenceSubscriptionMessage,
	getClinePassSubscriptionUrl,
	isClineFreeModelLimitError,
	isClineFreeModelLimitMessage,
	isClineModelNotFoundMessage,
	isClineNotSubscribedError,
	isClineNotSubscribedMessage,
	isClineOrgIndividualInferenceSubscriptionError,
	isClineOrgIndividualInferenceSubscriptionMessage,
	isClinePassLimitError,
	isClinePassLimitMessage,
	// A host that resolves the context window itself has to be able to ask the
	// server what the model declares, and to ask before the first request —
	// otherwise the window the sampler uses and the one compaction sizes itself
	// against are two different numbers.
	primeDeclaredNumCtx,
	readDeclaredFamily,
	readDeclaredNumCtx,
	// A cloud model declares no `num_ctx`; its window comes from the
	// recommendations list or from `model_info`, and both hosts must read the
	// same resolver or the wire and the compaction budget drift apart again.
	readResolvedOllamaWindow,
} from "@cline/llms";
// Shared contracts and path helpers re-exported for app consumers.
export type {
	AddProviderActionRequest,
	AgentConfig,
	AgentEvent,
	AgentExtension as AgentPlugin, // Public-facing alias for extensions
	AgentExtensionCommand,
	AgentExtensionCommand as AgentPluginCommand,
	AgentExtensionCommandResult,
	AgentHooks,
	AgentMode,
	AgentResult,
	AgentRunResult,
	AgentRunStatus,
	AgentTool,
	AgentToolContext,
	AutomationEventEnvelope,
	BasicLogger,
	BasicLogger as Logger,
	CaptureSdkErrorInput,
	ChatRunTurnRequest,
	ChatRuntimeConfig,
	ChatStartSessionArtifacts,
	ChatStartSessionRequest,
	ChatTurnResult,
	ClineAccountActionRequest,
	ConnectorHookEvent,
	ContentBlock,
	FeatureFlagPayload,
	FeatureFlagsAndPayloads,
	FeatureFlagsContext,
	FeatureFlagsSettings,
	FileContent,
	GetProviderModelsActionRequest,
	HookSessionContext,
	IFeatureFlagsProvider,
	ImageContent,
	ITelemetryService,
	ListProvidersActionRequest,
	Message,
	MessageWithMetadata,
	ProviderActionRequest,
	ProviderCatalogResponse,
	ProviderListItem,
	ProviderModel,
	ProviderOAuthLoginResponse,
	RuntimeLoggerConfig,
	SaveProviderSettingsActionRequest,
	SdkTelemetryErrorComponent,
	SdkTelemetryErrorSeverity,
	SessionLineage,
	TEAM_LIFECYCLE_EVENT_TYPE,
	TEAM_PROGRESS_EVENT_TYPE,
	TeamProgressProjectionEvent,
	TelemetryArray,
	TelemetryMetadata,
	TelemetryObject,
	TelemetryPrimitive,
	TelemetryProperties,
	TelemetryValue,
	TextContent,
	ThinkingContent,
	ToolApprovalRequest,
	ToolApprovalResult,
	ToolPolicy,
	ToolResultContent,
	ToolUseContent,
	WorkspaceInfo,
	WorkspaceInfoSchema,
	WorkspaceManifest,
	WorkspaceManifestSchema,
} from "@cline/shared";
export {
	buildClineSystemPrompt as getClineDefaultSystemPrompt,
	buildSdkErrorProperties,
	ContributionRegistry,
	captureSdkError,
	createClineTelemetryServiceConfig,
	createClineTelemetryServiceMetadata,
	createContributionRegistry,
	createTool,
	emptyWorkspaceManifest,
	FEATURE_FLAGS,
	FeatureFlag,
	FeatureFlagDefaultValue,
	formatDisplayUserInput,
	noopBasicLogger,
	normalizeSdkError,
	normalizeUserInput,
	parseUserCommandEnvelope,
	registerDisposable,
	SDK_ERROR_TELEMETRY_EVENT,
	stripUtf8Bom,
} from "@cline/shared";
export * from "@cline/shared/storage";
export {
	type ClineAccountBalance,
	type ClineAccountOperations,
	type ClineAccountOrganization,
	type ClineAccountOrganizationBalance,
	type ClineAccountOrganizationUsageTransaction,
	type ClineAccountPaymentTransaction,
	ClineAccountService,
	type ClineAccountServiceOptions,
	type ClineAccountTelemetryIdentity,
	type ClineAccountUsageTransaction,
	type ClineAccountUser,
	type ClineOrganization,
	type ClineSubscriptionPlan,
	executeClineAccountAction,
	type FeaturebaseTokenResponse,
	isClineAccountActionRequest,
	type ProviderActionExecutor,
	persistClineAccountTelemetryIdentity,
	RpcClineAccountService,
	resolveClineAccountTelemetryIdentity,
	type UserCurrentPlan,
	type UserRemoteConfigOrganization,
	type UserRemoteConfigResponse,
} from "./account";
export {
	createOAuthClientCallbacks,
	type OAuthClientCallbacksOptions,
} from "./auth/client";
export {
	completeClineDeviceAuth,
	getValidClineCredentials,
	loginClineOAuth,
	refreshClineToken,
	startClineDeviceAuth,
} from "./auth/cline";
export {
	getValidOpenAICodexCredentials,
	loginOpenAICodex,
	refreshOpenAICodexToken,
} from "./auth/codex";
export {
	getValidOcaCredentials,
	loginOcaOAuth,
	refreshOcaToken,
} from "./auth/oca";
export {
	formatProviderOAuthApiKey,
	getPersistedProviderApiKey,
	getProviderAuthHandler,
	getProviderAuthStorageId,
	getProviderOAuthCredentialsFromSettings,
	isOAuthProvider,
	loginAndSaveProviderOAuthCredentials,
	type ProviderAuthHandler,
	type ProviderAuthLoginInput,
	type ProviderAuthRefreshInput,
	type ProviderAuthSaveCredentialsInput,
	type ProviderOAuthCredentials,
	resolveProviderApiKeyFromSettings,
	saveProviderOAuthCredentials,
} from "./auth/provider-auth-registry";
export type {
	LocalOAuthServer,
	LocalOAuthServerOptions,
	OAuthCallbackPayload,
	OAuthServerCloseInfo,
	OAuthServerListeningInfo,
} from "./auth/server";
export { startLocalOAuthServer } from "./auth/server";
export type {
	OAuthCredentials,
	OAuthLoginCallbacks,
	OAuthPrompt,
	OAuthProviderInterface,
	OcaClientMetadata,
	OcaMode,
	OcaOAuthConfig,
	OcaOAuthEnvironmentConfig,
	OcaOAuthProviderOptions,
	OcaTokenResolution,
} from "./auth/types";
export { ClineCore } from "./ClineCore";
export { toClineCoreStartInput } from "./cline-core/start-input";
export type {
	ClineAutomationEventIngressResult,
	ClineAutomationEventLog,
	ClineAutomationEventSuppression,
	ClineAutomationListEventsOptions,
	ClineAutomationListRunsOptions,
	ClineAutomationListSpecsOptions,
	ClineAutomationRun,
	ClineAutomationRunStatus,
	ClineAutomationSpec,
	ClineCoreAutomationApi,
	ClineCoreAutomationOptions,
	ClineCoreListHistoryOptions,
	ClineCoreOptions,
	ClineCoreSettingsApi,
	ClineCoreStartInput,
	CompareCheckpointInput,
	CompareCheckpointResult,
	HubOptions,
	RemoteOptions,
	RestoreInput,
	RestoreOptions,
	RestoreResult,
} from "./cline-core/types";
export type {
	AgentPluginPackageDiagnostic,
	AgentPluginPackageDiagnosticScope,
	AgentPluginPackageLoadReport,
	AgentPluginPackageManifest,
	AgentPluginPackageMcpServer,
	AgentPluginPackageSkill,
	AgentSkillMetadata,
	LoadAgentPluginFromPathOptions,
	LoadAgentPluginPackagesOptions,
	LoadedAgentPluginPackage,
	ParsedAgentSkill,
	PluginInitializationFailure,
	PluginInitializationWarning,
	PluginLoadDiagnostics,
	ResolveAgentPluginPathsOptions,
} from "./extensions";
export {
	AGENT_PLUGINS_V1_MANIFEST_SCHEMA,
	AGENT_PLUGINS_V1_MCP_SCHEMA,
	discoverPluginModulePaths,
	getPluginDisplayName,
	loadAgentPluginFromPath,
	loadAgentPluginPackages,
	loadAgentPluginsFromPaths,
	loadAgentPluginsFromPathsWithDiagnostics,
	parseAgentSkillMarkdown,
	resolveAgentPluginPaths,
	resolveAndLoadAgentPlugins,
	resolvePluginConfigSearchPaths,
	resolvePluginSkillDirectoriesFromPaths,
} from "./extensions";
export type {
	AvailableRuntimeCommand,
	CreateInstructionWatcherOptions,
	CreateRulesConfigDefinitionOptions,
	CreateSkillsConfigDefinitionOptions,
	CreateUserInstructionConfigServiceOptions,
	CreateWorkflowsConfigDefinitionOptions,
	ParseMarkdownFrontmatterResult,
	ResolveRuntimeSlashCommandOptions,
	RuleConfig,
	SkillConfig,
	UnifiedConfigDefinition,
	UnifiedConfigFileCandidate,
	UnifiedConfigFileContext,
	UnifiedConfigRecord,
	UnifiedConfigWatcherEvent,
	UnifiedConfigWatcherOptions,
	UserInstructionConfig,
	UserInstructionConfigRecord,
	UserInstructionConfigService,
	UserInstructionConfigType,
	WorkflowConfig,
} from "./extensions/config";
export {
	type AuditPromptTemplateProposalArgs,
	auditCompactionSections,
	auditPromptTemplateProposal,
	BUILTIN_COMPACTION_PROMPTS,
	BUNDLED_SKILLS_DIRECTORY_NAME,
	type CompactionPromptSources,
	combineUserInstructionConfigServices,
	createPromptTemplateHooks,
	createRulesConfigDefinition,
	createSkillsConfigDefinition,
	createUserInstructionConfigService,
	createWorkflowsConfigDefinition,
	DEFAULT_REQUIRED_REWRITES,
	describeResolvedPromptTemplate,
	type GeneratePromptTemplateArgs,
	type GeneratePromptTemplateResult,
	generatePromptTemplate,
	getBuiltinPromptTemplateSource,
	getBuiltinPromptTemplates,
	getShippedToolCallSignatures,
	HOST_TOOL_INPUT_SCHEMAS,
	isBundledSkillPath,
	loadPromptTemplates,
	loadPromptTemplatesFromDirectory,
	normalizeRuntimeCommandName,
	PROMPT_TEMPLATES_DIRECTORY_NAME,
	type PromptTemplateDirectory,
	type PromptTemplateFileWarnings,
	type PromptTemplateHooksOptions,
	type PromptTemplateLoadError,
	type PromptTemplateLoadResult,
	type PromptTemplateParseInput,
	type PromptTemplateParseResult,
	type PromptTemplateProposalAudit,
	parsePromptTemplate,
	parseRuleConfigFromMarkdown,
	parseSkillConfigFromMarkdown,
	parseWorkflowConfigFromMarkdown,
	RULES_CONFIG_DIRECTORY_NAME,
	resolveBundledSkillsDirectory,
	resolveCompactionPromptSources,
	resolvePromptTemplateDirectories,
	resolveRulesConfigSearchPaths,
	resolveSessionPromptTemplate,
	resolveSessionPromptTemplateFrom,
	resolveSkillsConfigSearchPaths,
	resolveWorkflowsConfigSearchPaths,
	type SessionPromptTemplateRequest,
	type SessionPromptTemplateResult,
	SKILLS_CONFIG_DIRECTORY_NAME,
	setBundledSkillEnabled,
	setBundledSkillEnabledByPath,
	stripCompactionSections,
	summarizeToolCallSignatures,
	type ToolCallSignature,
	UnifiedConfigFileWatcher,
	WORKFLOWS_CONFIG_DIRECTORY_NAME,
} from "./extensions/config";
export {
	type AuthorizeMcpServerOAuthOptions,
	type AuthorizeMcpServerOAuthResult,
	augmentMcpTimeoutError,
	authorizeMcpServerOAuth,
	type CreateDisabledMcpToolPoliciesOptions,
	type CreateDisabledMcpToolPolicyOptions,
	type CreateMcpToolsOptions,
	createDefaultMcpServerClientFactory,
	createDisabledMcpToolPolicies,
	createDisabledMcpToolPolicy,
	createMcpCallTool,
	createMcpTools,
	DEFAULT_MCP_CONNECT_TIMEOUT_MS,
	type DefaultMcpServerClientFactoryOptions,
	defaultMcpToolNameTransform,
	getMcpServerOAuthState,
	getMcpServerOAuthStatus,
	hasMcpSettingsFile,
	InMemoryMcpManager,
	isOnCallMcpServer,
	type LoadMcpSettingsOptions,
	listMcpServerOAuthStatuses,
	loadMcpSettingsFile,
	MCP_CALL_TOOL_NAME,
	type McpConnectionStatus,
	type McpManager,
	type McpManagerOptions,
	McpOAuthClientChangedError,
	type McpServerClient,
	type McpServerClientFactory,
	type McpServerOAuthClientConfig,
	type McpServerOAuthState,
	type McpServerOAuthStatus,
	type McpServerRegistration,
	type McpServerSnapshot,
	type McpServerTransportConfig,
	type McpSettingsFile,
	type McpSettingsLockOptions,
	McpSettingsLockTimeoutError,
	type McpSettingsMutator,
	McpSettingsMutatorPurityError,
	McpSettingsUpdateSkippedError,
	type McpSseTransportConfig,
	type McpStdioTransportConfig,
	type McpStreamableHttpTransportConfig,
	type McpToolCallRequest,
	type McpToolCallResult,
	type McpToolDescriptor,
	type McpToolNameTransform,
	type McpToolProvider,
	type ProbeMcpServerConnectionOptions,
	type ProbeMcpServerConnectionResult,
	parseMcpServerRegistration,
	probeMcpServerConnection,
	type RegisterMcpServersFromSettingsOptions,
	registerMcpServersFromSettingsFile,
	resolveDefaultMcpSettingsPath,
	resolveMcpServerRegistration,
	resolveMcpServerRegistrations,
	type SetMcpServerDisabledOptions,
	type SignOutMcpServerOAuthOptions,
	type SignOutMcpServerOAuthResult,
	setMcpServerDisabled,
	signOutMcpServerOAuth,
	type UpdateMcpServerOAuthStateOptions,
	updateMcpServerOAuthState,
	updateMcpServerOAuthStateAsync,
	updateMcpSettingsFile,
	updateMcpSettingsFileSync,
	withAuthorizationPrompt,
} from "./extensions/mcp";
export {
	type AgentCommandAgent,
	type AgentCommandContext,
	type AgentCommandPlan,
	type AgentProfileConnection,
	type AgentProviderConnection,
	type AgentTask,
	AgentTeam,
	AgentTeamsRuntime,
	type AgentTeamsRuntimeOptions,
	type BackgroundDelegationControls,
	type BackgroundDelegationRegistry,
	type BackgroundDelegationStatus,
	type BackgroundDelegationView,
	type BootstrapAgentTeamsOptions,
	type BootstrapAgentTeamsResult,
	bootstrapAgentTeams,
	buildConfiguredAgentToolDescriptors,
	buildConfiguredAgentToolName,
	buildDelegatedAgentConfig,
	buildTeamProgressSummary,
	type ConfiguredAgentConfig,
	type ConfiguredAgentInput,
	type ConfiguredAgentLoadResult,
	type ConfiguredAgentReadError,
	type ConfiguredAgentToolConfig,
	type ConfiguredAgentToolDescriptor,
	type CreateAgentTeamsToolsOptions,
	createAgentTeamsTools,
	createBackgroundDelegationRegistry,
	createConfiguredAgentTools,
	createDelegatedAgent,
	createDelegatedAgentConfigProvider,
	createSpawnAgentTool,
	createSpawnSwarmTool,
	type DelegatedAgentConfigProvider,
	type DelegatedAgentConnectionConfig,
	type DelegatedAgentKind,
	type DelegatedAgentRuntimeConfig,
	delegateToConfiguredAgent,
	findConfiguredAgent,
	isAgentCommand,
	listConfiguredAgentSummaries,
	loadConfiguredAgentConfigs,
	parseConfiguredAgentConfig,
	planAgentCommand,
	renderDelegationForTranscript,
	reviveTeamStateDates,
	type SpawnTeammateOptions,
	type StartBackgroundDelegationInput,
	SUBAGENT_OUTPUT_STEP_CHARS,
	type SubAgentEndContext,
	type SubAgentStartContext,
	type SubagentOutputChunk,
	type SubagentOutputEvent,
	type SubagentStopOutcome,
	startBackgroundDelegation,
	stopSubagent,
	subagentCancelId,
	subagentCancellation,
	subagentOutput,
	type TaskResult,
	type TeamEvent,
	type TeamMemberConfig,
	type TeamTeammateRuntimeConfig,
	toTeamProgressLifecycleEvent,
	UnknownConfiguredAgentError,
} from "./extensions/tools/team";
export {
	type RoundAgentRecord,
	type RoundRecord,
	type RoundRowTarget,
	readRoundRecords,
} from "./extensions/tools/team/agent-rounds";
export {
	createAgentHooksExtension,
	createHookAuditHooks,
	createHookConfigFileExtension,
	createHookConfigFileHooks,
	createSubprocessHooks,
	HOOK_CONFIG_FILE_EVENT_MAP,
	HOOKS_CONFIG_DIRECTORY_NAME,
	type HookConfigFileEntry,
	HookConfigFileName,
	type HookEventName,
	HookEventNameSchema,
	type HookEventPayload,
	HookEventPayloadSchema,
	listHookConfigFiles,
	mergeAgentHooks,
	parseHookEventPayload,
	type RunHookOptions,
	type RunHookResult,
	type RunSubprocessEventOptions,
	type RunSubprocessEventResult,
	resolveHooksConfigSearchPaths,
	runHook,
	runSubprocessEvent,
	type SubprocessHookControl,
	type SubprocessHooksOptions,
	toHookConfigFileName,
} from "./hooks";
export type {
	CheckpointEntry,
	CheckpointMetadata,
} from "./hooks/checkpoint-hooks";
export * from "./hub";
export { HubRuntimeHost } from "./hub/runtime-host/hub-runtime-host";
export { RemoteRuntimeHost } from "./hub/runtime-host/remote-runtime-host";
export {
	hashSecret,
	sdkDebug,
	setSdkLogger,
} from "./logging/early-logger";
export {
	buildRemoteConfigSessionBlobUploadMetadata,
	createRemoteConfigSessionMessagesArtifactUploader,
	type PreparedRemoteConfigCoreIntegration,
	type PrepareRemoteConfigCoreIntegrationOptions,
	prepareRemoteConfigCoreIntegration,
	REMOTE_CONFIG_SESSION_BLOB_UPLOAD_METADATA_KEY,
	readRemoteConfigSessionBlobUploadMetadata,
	registerRemoteConfigSessionBlobUpload,
} from "./remote-config/integration";
export type { RuntimeCapabilities } from "./runtime/capabilities";
export { normalizeRuntimeCapabilities } from "./runtime/capabilities";
export type {
	ConnectionUpdate,
	ConnectionUpdateInput,
} from "./runtime/config/connection-update";
export { buildConnectionUpdate } from "./runtime/config/connection-update";
export { listSessionHistoryFromBackend } from "./runtime/host/history";
export type { SessionBackend } from "./runtime/host/host";
export {
	createRuntimeHost,
	createRuntimeHost as createSessionHost,
	resolveSessionBackend,
} from "./runtime/host/host";
export { LocalRuntimeHost } from "./runtime/host/local-runtime-host";
export type {
	CommandExecutionRuntimeService,
	PendingPromptMutationResult,
	PendingPromptsDeleteInput,
	PendingPromptsListInput,
	PendingPromptsRuntimeService,
	PendingPromptsServiceApi,
	PendingPromptsUpdateInput,
	RestoreSessionInput,
	RestoreSessionResult,
	RuntimeHost,
	RuntimeHost as SessionHost,
	RuntimeHostMode,
	RuntimeHostSubscribeOptions,
	SendSessionInput,
	SessionAccumulatedUsage,
	SessionUsageSummary,
	StartSessionConfig,
	StartSessionInput,
	StartSessionResult,
} from "./runtime/host/runtime-host";
export {
	isSessionNotFoundError,
	isUnusableSessionError,
	SESSION_NOT_FOUND_ERROR_CODE,
	SessionNotFoundError,
	splitCoreSessionConfig,
} from "./runtime/host/runtime-host";
export {
	createTeamName,
	DefaultRuntimeBuilder,
} from "./runtime/orchestration/runtime-builder";
export {
	OAuthReauthRequiredError,
	type RuntimeOAuthResolution,
	RuntimeOAuthTokenManager,
} from "./runtime/orchestration/runtime-oauth-token-manager";
export type {
	BuiltRuntime,
	RuntimeBuilder,
	RuntimeBuilderInput,
	SessionRuntime,
} from "./runtime/orchestration/session-runtime";
export {
	getProcessStartToken,
	getProcessStartTokenAsync,
	type ProcessStartTokenProbeResult,
	probeProcessStartToken,
	probeProcessStartTokenAsync,
} from "./runtime/process-start-token";
export {
	formatRulesForSystemPrompt,
	isRuleEnabled,
	loadRulesForSystemPromptFromRecords,
	mergeRulesForSystemPrompt,
} from "./runtime/safety/rules";
export {
	type ResolvedStruggleThresholds,
	resolveStruggleThresholds,
	type StruggleThresholds,
} from "./runtime/safety/struggle-detector";
export {
	type SandboxCallOptions,
	SubprocessSandbox,
	type SubprocessSandboxOptions,
} from "./runtime/tools/subprocess-sandbox";
export {
	type DesktopToolApprovalOptions,
	requestDesktopToolApproval,
} from "./runtime/tools/tool-approval";
export * from "./services/cloud-handoff";
export { listActiveConnectors } from "./services/connectors/active-connectors";
export {
	disableConnectorAutostart,
	getPersistedConnectorConnection,
	persistConnectorConnection,
	type ReconnectAttempt,
	type ReconnectPersistedConnectorsOptions,
	type ReconnectTarget,
	reconnectPersistedConnectors,
	removePersistedConnectorConnection,
} from "./services/connectors/connector-autostart";
export { buildConnectorChildEnv } from "./services/connectors/connector-child-env";
export { cleanupConnectorInstanceViaCli } from "./services/connectors/connector-cleanup";
export {
	ADOPTED_POLL_INTERVAL_MS,
	ConnectorSupervisor,
	type ConnectorSupervisorDeps,
	getActiveConnectorSupervisor,
	RESTART_BASE_DELAY_MS,
	RESTART_COUNTER_RESET_MS,
	RESTART_GIVE_UP_AFTER,
	RESTART_MAX_DELAY_MS,
	STOP_SIGKILL_TIMEOUT_MS,
	STOP_SIGTERM_TIMEOUT_MS,
	setActiveConnectorSupervisor,
} from "./services/connectors/connector-supervisor";
export {
	FeatureFlagsService,
	type FeatureFlagsServiceOptions,
	NoOpFeatureFlagsProvider,
} from "./services/feature-flags";
export type {
	GlobalCompactionMode,
	GlobalCompactionStrategy,
	GlobalPlanActMode,
	GlobalSettings,
} from "./services/global-settings";
export {
	filterDisabledPluginPaths,
	filterDisabledTools,
	filterExtensionToolRegistrations,
	GlobalSettingsSchema,
	isAgentPluginDisabledGlobally,
	isAutoUpdateEnabledGlobally,
	isModelToolEnabledGlobally,
	isPluginDisabledGlobally,
	isTelemetryOptedOutGlobally,
	isToolDisabledGlobally,
	readCompactionModeGlobally,
	readCompactionStrategyGlobally,
	readGlobalSettings,
	readPlanActModeGlobally,
	readToolAutoApproveGlobally,
	readTuiThemeGlobally,
	resolveDisabledAgentPluginNames,
	resolveDisabledPluginPaths,
	resolveDisabledPromptTemplateNames,
	resolveDisabledToolNames,
	resolveModelToolSettings,
	setAutoUpdateEnabledGlobally,
	setCompactionModeGlobally,
	setCompactionStrategyGlobally,
	setDisabledAgentPlugin,
	setDisabledPlugin,
	setDisabledTools,
	setModelToolEnabledGlobally,
	setPlanActModeGlobally,
	setPromptTemplateEnabledGlobally,
	setTelemetryOptOutGlobally,
	setToolAutoApproveGlobally,
	setTuiThemeGlobally,
	toggleDisabledTool,
	writeGlobalSettings,
} from "./services/global-settings";
export type {
	MarketplaceActionResult,
	MarketplaceEntryInput,
	MarketplacePrimitiveType,
	MarketplaceSpawnCommand,
	MarketplaceSpawnResult,
	UninstallMarketplaceEntryOptions,
} from "./services/marketplace";
export {
	findInstalledGlobalMarketplaceSkillName,
	getGlobalMarketplaceSkillPaths,
	getMarketplaceSkillCandidates,
	isMarketplaceSkillInstalled,
	marketplaceEntryKey,
	resolveMarketplaceMcpServerName,
	uninstallMarketplaceEntry,
	uninstallMarketplaceMcpServerFromSettings,
	uninstallMarketplacePlugin,
	uninstallMarketplaceSkill,
} from "./services/marketplace";
export type {
	McpInstallOptions,
	McpInstallResult,
	McpUninstallOptions,
	McpUninstallResult,
} from "./services/mcp-install";
export {
	buildMcpInstallTransport,
	installMcpServer,
	parseMcpHeaders,
	parseMcpInstallArgs,
	uninstallMcpServer,
} from "./services/mcp-install";
export type {
	PluginCommandResult,
	PluginCommandService,
	PluginSlashCommand,
} from "./services/plugin-commands";
export {
	createPluginCommandService,
	normalizePluginCommandName,
} from "./services/plugin-commands";
export type {
	ParsedPluginSource,
	PluginInstallOptions,
	PluginInstallResult,
	PluginInstallSourceType,
	PluginMcpOAuthCandidate,
} from "./services/plugin-install";
export {
	collectPluginMcpOAuthCandidates,
	installPlugin,
	isOfficialPluginSlug,
	parsePluginSource,
} from "./services/plugin-install";
export type {
	PluginMcpSettingsMutation,
	PluginMcpSettingsSyncResult,
	RemovePluginMcpServersFromSettingsOptions,
	SyncPluginMcpServersToSettingsOptions,
} from "./services/plugin-mcp-settings";
export {
	disablePluginMcpServersInSettings,
	removePluginMcpServersFromSettings,
	syncPluginMcpServersToSettings,
} from "./services/plugin-mcp-settings";
export type {
	ListPluginToolsResult,
	PluginContributionSummary,
	PluginToolSummary,
} from "./services/plugin-tools";
export {
	listPluginTools,
	listPluginToolsWithDiagnostics,
} from "./services/plugin-tools";
export type {
	PluginUninstallOptions,
	PluginUninstallResult,
} from "./services/plugin-uninstall";
export { uninstallPlugin } from "./services/plugin-uninstall";
export {
	ensureCustomProvidersLoadedSync,
	readModelsFileSync,
	resolveModelsRegistryPath,
	type StoredModelEntry,
	type StoredProviderEntry,
	syncStoredProviderRegistration,
	writeModelsFileSync,
} from "./services/providers/local-provider-registry";
export {
	addLocalProvider,
	type CreateConfiguredStreamingTranscriptionSessionRequest,
	createConfiguredStreamingTranscriptionSession,
	type DeleteLocalProviderRequest,
	deleteLocalProvider,
	ensureCustomProvidersLoaded,
	getLocalProviderModels,
	getLocalTranscriptionModels,
	isDedicatedTranscriptionModel,
	listLocalProviders,
	loginAndSaveLocalProviderOAuthCredentials,
	loginLocalProvider,
	markLocalProviderEnabled,
	normalizeOAuthProvider,
	refreshProviderModelsFromSource,
	resolveLocalClineAuthToken,
	saveLocalProviderOAuthCredentials,
	saveLocalProviderSettings,
	saveVoiceInputSettings,
	type TranscribeConfiguredVoiceInputRequest,
	type TranscribeLocalAudioRequest,
	transcribeConfiguredVoiceInput,
	transcribeLocalAudio,
	type UpdateLocalProviderRequest,
	updateLocalProvider,
} from "./services/providers/local-provider-service";
export {
	getProviderConfigFields,
	isLocalAuthProvider,
	type ProviderConfigFieldKey,
	type ProviderConfigFieldRequirement,
	type ProviderConfigFields,
} from "./services/providers/provider-config-fields";
export { isProviderSettingsUsable } from "./services/providers/provider-readiness";
export * from "./services/session-import";
export {
	type MigrateLegacyProviderSettingsOptions,
	type MigrateLegacyProviderSettingsResult,
	migrateLegacyProviderSettings,
} from "./services/storage/provider-settings-legacy-migration";
export { ProviderSettingsManager } from "./services/storage/provider-settings-manager";
export { SqliteSessionStore } from "./services/storage/sqlite-session-store";
export {
	SqliteTeamStore,
	type SqliteTeamStoreOptions,
} from "./services/storage/team-store";
export {
	resolveCoreDeviceId,
	resolveCoreDistinctId,
} from "./services/telemetry";
export type {
	CaptureAgentUnexpectedReasoningTokensInput,
	CaptureCompactionExecutedProperties,
	CaptureCompactionSkippedProperties,
	GitSnapshotProperties,
	TelemetryAgentIdentityProperties,
	TelemetryAgentKind,
	TelemetryCompactionMode,
	TelemetryCompactionStrategy,
	WorkspaceInitErrorProperties,
	WorkspaceInitializedProperties,
	WorkspacePathResolvedProperties,
} from "./services/telemetry/core-events";
export {
	CORE_TELEMETRY_EVENTS,
	captureAgentCreated,
	captureAgentTeamCreated,
	captureAgentUnexpectedReasoningTokens,
	captureAuthFailed,
	captureAuthLoggedOut,
	captureAuthRefreshSoftFailure,
	captureAuthStarted,
	captureAuthSucceeded,
	captureCompactionExecuted,
	captureCompactionSkipped,
	captureConversationTurnEvent,
	captureDiffEditFailure,
	captureExtensionActivated,
	captureGitSnapshot,
	captureHookDiscovery,
	captureMentionFailed,
	captureMentionSearchResults,
	captureMentionUsed,
	captureMistakeLimitReached,
	captureModeSwitch,
	captureProviderApiError,
	captureProviderConfigured,
	captureSkillUsed,
	captureSubagentExecution,
	captureTaskCompleted,
	captureTaskCreated,
	captureTaskRestarted,
	captureTokenUsage,
	captureToolUsage,
	captureWorkspaceInitError,
	captureWorkspaceInitialized,
	captureWorkspacePathResolved,
	clearAccountTelemetryIdentity,
	identifyAccount,
} from "./services/telemetry/core-events";
export type { ITelemetryAdapter } from "./services/telemetry/ITelemetryAdapter";
export {
	type ConfiguredTelemetryHandle,
	type CreateOpenTelemetryTelemetryServiceOptions,
	createConfiguredTelemetryHandle,
	createConfiguredTelemetryService,
	createOpenTelemetryTelemetryService,
	OpenTelemetryProvider,
	type OpenTelemetryProviderOptions,
} from "./services/telemetry/OpenTelemetryProvider";
export {
	type ClientTelemetryContext,
	createClientScopedTelemetryService,
	createScopedTelemetryService,
	resolveClientTelemetryProperties,
} from "./services/telemetry/scoped-telemetry";
export {
	TelemetryLoggerSink,
	type TelemetryLoggerSinkOptions,
} from "./services/telemetry/TelemetryLoggerSink";
export {
	accumulateUsageTotals,
	createInitialAccumulatedUsage,
	getCurrentContextSize,
	summarizeUsageFromMessages,
} from "./services/usage";
export type {
	FastFileIndexOptions,
	MentionEnricherOptions,
	MentionEnrichmentResult,
} from "./services/workspace";
export {
	enrichPromptWithMentions,
	ensureChatWorkspace,
	getFileIndex,
	prewarmFileIndex,
} from "./services/workspace";
export type {
	WorkspaceManager,
	WorkspaceManagerEvent,
} from "./services/workspace/workspace-manager";
export { InMemoryWorkspaceManager } from "./services/workspace/workspace-manager";
export {
	buildWorkspaceMetadata,
	generateWorkspaceInfo,
	generateWorkspaceInfoWithDiagnostics,
	normalizeWorkspacePath,
} from "./services/workspace/workspace-manifest";
export {
	buildCheckpointWorkspaceDiff,
	type CheckpointComparePlan,
	type CheckpointContentDiff,
	type CheckpointWorkspaceCompareResult,
	compareCheckpointToWorkspace,
	createCheckpointComparePlan,
} from "./session/checkpoint-diff";
export {
	createRestoredCheckpointMetadata,
	findCheckpointForRun,
	readSessionCheckpointHistory,
	trimMessagesBeforeUserRun,
} from "./session/checkpoint-restore";
export {
	projectSessionMessagesForDisplay,
	type SessionDisplayMessage,
} from "./session/display-messages";
export { createForkSessionMetadata } from "./session/fork-metadata";
export {
	deriveSubsessionStatus,
	makeSubSessionId,
	makeTeamTaskSubSessionId,
	sanitizeSessionToken,
} from "./session/models/session-graph";
export type { SessionManifest } from "./session/models/session-manifest";
export type { SessionRow } from "./session/models/session-row";
export * from "./session/search";
export type {
	CreateRootSessionWithArtifactsInput,
	RootSessionArtifacts,
} from "./session/services/session-service";
export { CoreSessionService } from "./session/services/session-service";
export type {
	CoreSessionCheckpointSnapshot,
	CoreSessionSnapshot,
} from "./session/session-snapshot";
export { createCoreSessionSnapshot } from "./session/session-snapshot";
export type {
	SessionCheckpointRestoreContext,
	SessionCheckpointRestoreResult,
	SessionVersioningErrorCode,
} from "./session/session-versioning-service";
export {
	SessionVersioningError,
	SessionVersioningService,
} from "./session/session-versioning-service";
export {
	FileTeamPersistenceStore,
	type FileTeamPersistenceStoreOptions,
} from "./session/stores/team-persistence-store";
export {
	countUserRunMessages,
	getUserRunSpan,
	isUserRunMessage,
	type MessageDisplayRole,
	resolveMessageDisplayRole,
} from "./session/user-run-messages";
export type {
	CorePluginContributions,
	CorePluginSettingsSnapshot,
	CorePluginSettingsSource,
	CoreSettingsItem,
	CoreSettingsItemKind,
	CoreSettingsItemSource,
	CoreSettingsListInput,
	CoreSettingsMutationResult,
	CoreSettingsServiceOptions,
	CoreSettingsSnapshot,
	CoreSettingsToggleInput,
	CoreSettingsType,
} from "./settings";
export {
	CoreSettingsService,
	createCoreSettingsService,
} from "./settings";
export * from "./tasks";
export type {
	ChatMessage,
	ChatMessageImage,
	ChatSessionConfig,
	ChatSessionStatus,
	ChatSummary,
	ChatViewState,
} from "./types/chat-schema";
export {
	ChatMessageImageSchema,
	ChatMessageRoleSchema,
	ChatMessageSchema,
	ChatSessionConfigSchema,
	ChatSessionStatusSchema,
	ChatSummarySchema,
	ChatViewStateSchema,
} from "./types/chat-schema";
export type { SessionMessagesArtifactUploader } from "./types/session";
export { CORE_BUILD_VERSION } from "./version";
export async function loadOpenTelemetryAdapter() {
	return import("./services/telemetry/index.js");
}
export { Agent, createAgentRuntime } from "@cline/agents";
// Plan mode's hand-over to act mode, one implementation for every host.
export {
	ACT_MODE_CONTINUATION_PROMPT,
	ALREADY_IN_ACT_MODE_MESSAGE,
	type AppliedModeSwitch,
	createSwitchToActModeTool,
	DEFAULT_LIBRARY_SETTINGS,
	DEFAULT_MEMORY_SELECTION,
	DEFAULT_MEMORY_SETTINGS,
	DEFAULT_SCRAPE_SETTINGS,
	type LibrarySettings,
	MAIN_MEMORY,
	type MemorySelection,
	type MemorySettings,
	memorySelectionFor,
	memoryWorkspaceKey,
	resolveLibrarySettings,
	resolveMemorySettings,
	resolveScrapeSettings,
	type ScrapeSettings,
	SWITCH_TO_ACT_MODE_TOOL_DESCRIPTION,
	SWITCH_TO_ACT_MODE_TOOL_NAME,
	SWITCHED_TO_ACT_MODE_RESULT,
	type SwitchToActModeToolOptions,
	sendTurnWithActModeContinuation,
	withSwitchToActModeTool,
} from "@cline/shared";
// A task log's events, checked one by one (a board read from Memory or a file).
// The task board read from a conversation's log, for saving a board from a
// conversation that has no live session (task graph phase 2).
// A board the person builds before a conversation exists (the Board tab's
// draft), handed to the next new conversation as its seed.
// Saved plans (task graph phase 3 templates), listed for the task panel even
// when no session is running.
export {
	approvePipeline,
	type BoardTaskLike,
	boardPlanFromEvents,
	boardToPipeline,
	createPipelineTool,
	EXPRESSION_FUNCTIONS,
	type ExportedTaskBoard,
	expandTaskTemplate,
	exportTaskEvents,
	exportTaskLog,
	findPipeline,
	findTaskTemplate,
	foldJournal,
	isTaskEvent,
	listPipelines,
	listPipelineVersions,
	loadTaskTemplates,
	NODE_TYPES,
	PIPELINE_RUNS_DIR,
	PIPELINE_TOOL_DESCRIPTION,
	PIPELINE_TOOL_NAME,
	PIPELINES_DIR,
	type PipelineActOutcome,
	type PipelineDefinition,
	type PipelineFile,
	type PipelineHost,
	PipelineRun,
	type PipelineRunAction,
	type PipelineRunOptions,
	type PipelineRunResult,
	PipelineSession,
	type PipelineVersion,
	pipelineHash,
	pipelineSlug,
	pipelineToTemplate,
	RUNNABLE_NODE_TYPES,
	readJournal,
	readPipelineVersion,
	rejectPipeline,
	savePipeline,
	saveTaskTemplate,
	TASK_TEMPLATE_DIR,
	type TaskEvent,
	TaskGraphStore,
	type TaskTemplate,
	taskTemplateDirs,
	templateSlug,
	validatePipeline,
} from "@cline/taskboard";
export {
	type BrowserEngine,
	browserCandidatePaths,
	engineOf,
	findLocalBrowser,
	findLocalBrowsers,
	identifyBrowser,
	LOCAL_BROWSER_NAMES,
	LOCAL_BROWSER_ORDER,
	type LocalBrowser,
	type LocalBrowserId,
	puppeteerLaunchOptions,
} from "./extensions/browser/browser-catalog";
export {
	BrowserLaunchError,
	browserLabel,
	type LaunchCandidate,
	type LaunchOutcome,
	type LaunchWithFallbackOptions,
	launchWithFallback,
	readUpdateState,
	stagedUpdatePath,
	type UpdateEvidence,
	updateEvidence,
} from "./extensions/browser/browser-launch";
export {
	type PuppeteerStarter,
	parseDevToolsActivePort,
	type StartedBrowser,
	startBrowserProcess,
	wasAdopted,
} from "./extensions/browser/browser-process";
export {
	type BrowserViewport,
	type ChromeBrowserDriverOptions,
	chromeCandidates,
	createChromeBrowserDriver,
	DEFAULT_CHROME_ARGS,
	findChrome,
	loadPuppeteer,
	MissingChromeError,
	type PuppeteerLoader,
	storedBrowserViewport,
} from "./extensions/browser/chrome-browser-driver";
export {
	type ChromeRenderDriverOptions,
	createChromeRenderDriver,
	type RenderEnvironment,
	renderWithChrome,
} from "./extensions/browser/chrome-render-driver";
export { resolveComposioToolsStatePath } from "./extensions/composio/composio-tools-extension";
export {
	createCappedThinkingNoteWriter,
	createCappedThinkingPrepareTurn,
	DEFAULT_CAPPED_THINKING_PROMPT,
	findCappedThinkingIndex,
} from "./extensions/context/capped-thinking";
export {
	createCompactionStateAwarePrepareTurn,
	createContextCompactionPrepareTurn,
} from "./extensions/context/compaction";
export {
	COMPACTION_JOURNAL_DEPTH,
	type CompactionJournal,
	type CompactionJournalEntry,
	createCompactionJournal,
} from "./extensions/context/compaction-journal";
// Exported so the settings panel can show the built-in prompt as the
// placeholder for the field that replaces it.
export {
	DEFAULT_COMPACTION_PROMPT,
	DEFAULT_THINKING_COMPACTION_PROMPT,
	// Exported for the same reason the struggle thresholds are: the panel shows
	// the number actually in force rather than an empty box, and the two
	// literals live in two packages with nothing in the type system holding
	// them together.
	FORCE_FULL_FROM_COMPACTION,
} from "./extensions/context/compaction-shared";
export {
	DEFAULT_COUNCIL_CRITIC_PROMPT,
	DEFAULT_COUNCIL_SYNTHESIZER_PROMPT,
	DEFAULT_COUNCIL_WRITER_PROMPT,
	withCouncilWriterPrompt,
} from "./extensions/context/council-compaction";
export {
	DEFAULT_FULL_COMPACTION_PROMPT,
	FULL_COMPACTION_SECTIONS,
} from "./extensions/context/full-compaction";
export { DEFAULT_REPLAY_COMPACTION_PROMPT } from "./extensions/context/replay-compaction";
export {
	readToolSurface,
	type ToolSurface,
	type ToolSurfaceTool,
	toolSurfacePath,
} from "./extensions/context/tool-surface";
// The host halves every host without an editor needs, one copy for all of
// them: language servers behind ask_lsp, check_file and the post-edit report;
// diagnostics read from them (or from VS Code) and rendered one way; a Chrome
// driven for browser, render_image and transform_image.
export {
	CHECK_SETTLE_BUDGET,
	createDiagnosticsCheckFileTool,
	DIAGNOSTICS_CHECK_FILE_TOOL_DESCRIPTION,
	DIAGNOSTICS_CHECK_FILE_TOOL_INPUT_SCHEMA,
	type DiagnosticsCheckFileToolOptions,
	type LoadedDocument,
	readRequestedPaths,
} from "./extensions/diagnostics/check-file-diagnostics";
export {
	appendToOutput,
	comparablePath,
	createEditorDiagnosticsHooks,
	type EditorDiagnosticsHooksOptions,
	filterToPaths,
	formatIntroducedDiagnostics,
	isLintableFile,
	isReportableDiagnostic,
	MAX_DIAGNOSTICS_PER_FILE,
	markRegressed,
	REPORTED_SEVERITIES,
	readSettledDiagnostics,
	readTargetPaths,
	renderFileDiagnostics,
	SETTLE_POLL_MS,
	SETTLE_TIMEOUT_MS,
	samePath,
	withoutPending,
} from "./extensions/diagnostics/editor-diagnostics";
export {
	diagnosticsToProblemsString,
	getNewDiagnostics,
	sameDiagnostic,
	singleFileDiagnosticsToProblemsString,
} from "./extensions/diagnostics/render";
export type {
	DiagnosticPosition,
	DiagnosticSeverityName,
	HostDiagnostic,
	HostFileDiagnostics,
	ReadDiagnostics,
	ReadText,
	TouchDocument,
} from "./extensions/diagnostics/types";
export {
	fileUri,
	LspConnection,
	type LspConnectionOptions,
	type LspServerSpec,
	normalizeLspDiagnostic,
	serverName as lspServerName,
	uriToPath,
} from "./extensions/lsp/lsp-connection";
export {
	commandExists,
	createLspHost,
	DEFAULT_LSP_SERVERS,
	findGlobalTypescriptLib,
	findHtmlServerTypescriptGap,
	HTML_SERVER_SETTINGS,
	type HtmlServerTypescriptGap,
	isServerInstalled,
	LANGUAGE_BY_EXTENSION,
	type LspHost,
	type LspHostOptions,
	type LspServerStatus,
	languageIdFor,
	repairHtmlServerTypescript,
	workspaceLanguages,
} from "./extensions/lsp/lsp-host";
export {
	ALL_DEFAULT_TOOL_NAMES,
	type ApplyPatchExecutor,
	type ApplyPatchInput,
	type AskQuestionExecutor,
	type BuiltinToolAvailabilityContext,
	CommandExitError,
	CommandSpawnError,
	CommandTerminationError,
	type CreateBuiltinToolsOptions,
	type CreateDefaultToolsOptions,
	computePatchChanges,
	createApplyPatchExecutor,
	createBuiltinTools,
	createDefaultExecutors,
	createDefaultShellExecutor,
	createDefaultTools,
	createDefaultToolsWithPreset,
	createDocumentExtractExecutor,
	createEditorExecutor,
	createExtractDocumentTool,
	createFileReadExecutor,
	createReadReceipts,
	createSecretRedactor,
	createShellExecutor,
	createShellTool,
	createToolPoliciesWithPreset,
	DEFAULT_EXTRACTION_DIR,
	type DefaultExecutorsOptions,
	type DefaultToolName,
	DefaultToolNames,
	type DefaultToolsConfig,
	DOCUMENT_EXTENSIONS,
	type EditFileInput,
	type EditorExecutor,
	type EditorExecutorOptions,
	getCoreAcpToolNames,
	getCoreBuiltinToolCatalog,
	getCoreDefaultEnabledToolIds,
	getCoreHeadlessToolNames,
	isCoreBuiltinToolAvailable,
	isSkillsToolAvailable,
	MAX_COMMAND_OUTPUT_CHARS,
	MAX_READ_REFUSAL_CHARS,
	PATCH_MARKERS,
	PatchActionType,
	type PatchFileChange,
	type ReadReceipts,
	readFileRequestsFrom,
	readTaskProgress,
	resolveCoreSelectedToolIds,
	resolveToolClientType,
	type ShellExecutionOptions,
	type ShellExecutor,
	type ShellExecutorOptions,
	type StructuredCommandInput,
	StructuredCommandInputSchema,
	TEAM_TOOL_NAMES,
	type ToolCatalogEntry,
	type ToolClientType,
	type ToolExecutors,
	type ToolPolicyPresetName,
	type ToolPresetName,
	ToolPresets,
	truncateCommandOutput,
} from "./extensions/tools";
export {
	ASK_LSP_OPERATIONS,
	ASK_LSP_TOOL_DESCRIPTION,
	ASK_LSP_TOOL_INPUT_SCHEMA,
	ASK_LSP_TOOL_NAME,
	type AskLspOperation,
	type AskLspToolOptions,
	type CodeIntelLocation,
	type CodeIntelProvider,
	type CodeIntelSymbol,
	createAskLspTool,
	type ParsedAskLspRequest,
	parseAskLspRequest,
} from "./extensions/tools/ask-lsp";
// Text to and from sound: transcription and speech on the OpenAI audio routes,
// sound effects on opencoti's.
export {
	audioExtension,
	createGenerateSoundEffectTool,
	createSynthesizeSpeechTool,
	createTranscribeAudioTool,
	GENERATE_SOUND_EFFECT_TOOL_DESCRIPTION,
	GENERATE_SOUND_EFFECT_TOOL_INPUT_SCHEMA,
	GENERATE_SOUND_EFFECT_TOOL_NAME,
	type GenerateSoundEffectToolOptions,
	listSpeechVoices,
	type SoundEffectEndpoint,
	type SpeechEndpoint,
	type SpeechVoices,
	SYNTHESIZE_SPEECH_TOOL_DESCRIPTION,
	SYNTHESIZE_SPEECH_TOOL_INPUT_SCHEMA,
	SYNTHESIZE_SPEECH_TOOL_NAME,
	type SynthesizeSpeechToolOptions,
	sniffAudioExtension,
	TRANSCRIBE_AUDIO_TOOL_DESCRIPTION,
	TRANSCRIBE_AUDIO_TOOL_INPUT_SCHEMA,
	TRANSCRIBE_AUDIO_TOOL_NAME,
	type TranscribeAudioToolOptions,
	type TranscriptionEndpoint,
	wavSeconds,
} from "./extensions/tools/audio-tools";
// The browser and the language-server tools. Both were the extension's alone,
// and that was the difference between the two hosts: the CLI could not check
// that a page runs, and could not ask what a symbol means. Each takes its host
// half as an injected interface -- a `BrowserDriver`, a `CodeIntelProvider` --
// so the definition and the description are shared while VS Code keeps its
// language servers and the CLI brings its own.
export {
	BROWSER_ACTIONS,
	BROWSER_TOOL_DESCRIPTION,
	BROWSER_TOOL_INPUT_SCHEMA,
	BROWSER_TOOL_NAME,
	type BrowserActionResult,
	type BrowserChoice,
	type BrowserDriver,
	type BrowserLaunchOptions,
	type BrowserToolAction,
	type BrowserToolOptions,
	createBrowserTool,
	localPathOf,
	renderBrowserList,
	renderBrowserResult,
	splitDataUrl,
	toNavigableUrl,
} from "./extensions/tools/browser";
export {
	buildCheckFileDescription,
	buildLintCommand,
	CHECK_FILE_TOOL_DESCRIPTION,
	CHECK_FILE_TOOL_INPUT_SCHEMA,
	CHECK_FILE_TOOL_NAME,
	checkSource,
	compileCheck,
	createCheckFileTool,
	extractScripts,
	LINT_COMMAND_FILE_PLACEHOLDER,
	type LintCommandResult,
} from "./extensions/tools/check-file";
// The code index: a workspace's code searched by meaning, through search_codebase.
export {
	type CodeIndexProgress,
	type CodeIndexRefreshState,
	type CodeSearch,
	type CodeSearchConfig,
	type CreateCodeSearchOptions,
	codeSearchAvailable,
	createCodeSearch,
	formatCodeHits,
	semanticSearchForAgent,
} from "./extensions/tools/code-search";
// The state of the program being debugged, read through the host's debug API.
export {
	createDebugSnapshotTool,
	DEBUG_SNAPSHOT_MAX_CHARS,
	DEBUG_SNAPSHOT_TOOL_DESCRIPTION,
	DEBUG_SNAPSHOT_TOOL_INPUT_SCHEMA,
	DEBUG_SNAPSHOT_TOOL_NAME,
	type DebugSnapshot,
	type DebugSnapshotRequest,
	type DebugSnapshotToolOptions,
	type DebugVariableNode,
	formatDebugSnapshot,
	parseDebugSnapshotRequest,
} from "./extensions/tools/debug-snapshot";
// The bracket scanner is host-independent and two hosts want it: the checker
// above, and VS Code's own `check_file`, which pairs it with the language
// servers this one has no access to.
export {
	type DelimiterFinding,
	type DelimiterScan,
	describeDelimiterBalance,
	scanDelimiters,
	scanWithBalance,
} from "./extensions/tools/delimiter-balance";
export {
	type DocumentReaderSettings,
	installedOcrLanguages,
	installOcrLanguages,
	type OcrEngine,
	type OcrInstallResult,
	parseOcrLanguages,
	resolveOcrDataDir,
} from "./extensions/tools/executors/document/ocr";
export {
	buildIconPrompt,
	buildProposalSheet,
	createGenerateIconTool,
	GENERATE_ICON_TOOL_DESCRIPTION,
	GENERATE_ICON_TOOL_INPUT_SCHEMA,
	GENERATE_ICON_TOOL_NAME,
	type GenerateIconToolOptions,
} from "./extensions/tools/icon-generation";
// The other half of the images API: change a picture that already exists.
export {
	createEditImageTool,
	EDIT_IMAGE_TOOL_DESCRIPTION,
	EDIT_IMAGE_TOOL_INPUT_SCHEMA,
	EDIT_IMAGE_TOOL_NAME,
	type EditImageToolOptions,
	parseImagePaths,
} from "./extensions/tools/image-edit";
// Image generation. Cline could write the CSS for a theme and had nothing to
// say about what it looked like; this is the tool that makes one. It speaks the
// OpenAI images API because that is what every local image server already
// serves, and it is only offered when the user has configured an endpoint.
export {
	createGenerateImageTool,
	defaultImagePath,
	extensionForMediaType,
	GENERATE_IMAGE_TOOL_DESCRIPTION,
	GENERATE_IMAGE_TOOL_INPUT_SCHEMA,
	GENERATE_IMAGE_TOOL_NAME,
	type GenerateImageToolOptions,
	type ImageGenerationEndpoint,
	normalizeBaseUrl,
	parseSize,
	readGeneratedImage,
	resolveInsideWorkspace,
	selectImageGenerationModels,
	sniffMediaType,
} from "./extensions/tools/image-generation";
// Jev, TypeSafe's scoring model: typed questions answered with probabilities.
// The tool the model calls when it is unsure, and the two host hooks that run
// it without being asked -- ranking a question's options, and scoring a task
// about to be escalated. Offered only when the user enabled it and set a key.
export {
	applyOptionRanking,
	appraiseEscalation,
	boundJevText,
	createJevTool,
	describeJevAnswer,
	describeOptionRanking,
	detectJevDialect,
	evaluateJev,
	JEV_COMPLEXITY_LEVELS,
	JEV_DEFAULT_BASE_URL,
	JEV_DEFAULT_FLOOR,
	JEV_DEFAULT_HIGH_STAKES_FLOOR,
	JEV_DEFAULT_MODEL,
	JEV_DEFAULT_TIMEOUT_MS,
	JEV_DROP_BELOW,
	JEV_TOOL_DESCRIPTION,
	JEV_TOOL_INPUT_SCHEMA,
	JEV_TOOL_NAME,
	type JevAnswer,
	type JevDialect,
	type JevEndpoint,
	JevError,
	type JevQuestion,
	type JevResponse,
	type JevRoutes,
	type JevToolOptions,
	jevConfidence,
	listJevModels,
	OLLAMA_JEV_MAX_BODY_BYTES,
	OLLAMA_JEV_MAX_OPTIONS,
	type RankedOptions,
	rankQuestionOptions,
	readJevToolQuestions,
	resetJevDialectCache,
	resolveJevRoutes,
} from "./extensions/tools/jev";
// The Library: documents kept for retrieval, and the tools the model has on it.
export {
	addBookFromPanel,
	createLibrarianTools,
	LIBRARIAN_TOOL_NAMES,
	LIBRARY_IMPORT_EXTENSIONS,
	PANEL_IMPORT_PLACE,
} from "./extensions/tools/librarian-tools";
export {
	cancelLibraryImports,
	hasActiveLibraryImports,
} from "./extensions/tools/library-import-run";
export {
	type CreateLibraryToolsOptions,
	createLibraryTools,
	isLibrarianEnabled,
	LIBRARIAN_SKILL_NAME,
	LIBRARY_TOOL_NAMES,
	type LibraryScrapeConfig,
	type LibraryToolName,
	type LibraryToolsConfig,
} from "./extensions/tools/library-tools";
// The workspace lister, and the tool that reads it. Both hosts install this:
// the reflex it displaces -- `ls`, `dir /s` -- is not VS Code's, it is any
// model that has no other way to find out what exists.
export {
	createListFilesTool,
	createLocalWorkspaceLister,
	type DirectoryEntry,
	globToRegExp,
	isWithin,
	LIST_FILES_TOOL_DESCRIPTION,
	LIST_FILES_TOOL_INPUT_SCHEMA,
	LIST_FILES_TOOL_NAME,
	type ListFilesToolOptions,
	namedExcludedDirectories,
	normalizeGlob,
	normalizeMaxResults,
	renderDirectory,
	renderMatches,
	type WorkspaceLister,
} from "./extensions/tools/list-files";
// Where a media tool sends its request: the session's own opencoti or xOllama
// when it serves the kind, the typed endpoint otherwise, and no tool at all
// when neither answers.
export {
	listMediaModels,
	MEDIA_KINDS,
	type MediaEndpoint,
	type MediaEndpointProbe,
	type MediaKind,
	type MediaModel,
	type MediaProbeOptions,
	type MediaRequestOptions,
	MediaRequestTimeoutError,
	type MediaServer,
	type MediaSessionProvider,
	mediaKindsOfModelRow,
	mediaServerOrigin,
	probeMediaEndpoint,
	type ResolvedMediaEndpoint,
	type ResolveMediaEndpointInput,
	resolveMediaEndpoint,
	retryAfterMs,
	sendMediaRequest,
} from "./extensions/tools/media-endpoint";
// The five media tools as one set: the hosts differ only in how they read it.
export {
	type CreateMediaToolsOptions,
	createMediaProbeCache,
	createMediaTools,
	MEDIA_TOOL_NAMES,
	type MediaProbe,
	type MediaSectionSettings,
	type MediaToolName,
	type MediaToolsConfig,
	parseMediaToolsConfig,
	type ResolvedMediaTool,
	resolveMediaTool,
} from "./extensions/tools/media-tools";
// Memory: notes kept between tasks, on the Library's retrieval core.
export {
	type CreateMemoryToolsOptions,
	createMemoryTools,
	MEMORY_TOOL_NAMES,
	type MemoryToolName,
	type MemoryToolsConfig,
	resolveMemoryAccess,
} from "./extensions/tools/memory-tools";
export {
	commandText,
	describeQaCredentials,
	type NormalizedQaCredentials,
	normalizeQaCredentials,
	QA_CREDENTIAL_MIN_VALUE_LENGTH,
	QA_CREDENTIAL_NAME_PATTERN,
	type QaCredential,
	qaCredentialNames,
	type RejectedQaCredential,
	referencedCredentialNames,
	resolveCredentialEnv,
} from "./extensions/tools/qa-credentials";
export {
	type CreateRemoteTerminalToolsOptions,
	createRemoteTerminalTools,
	listRemoteMachines,
	matchRemoteTerminal,
	REMOTE_TERMINAL_TOOL_NAMES,
	REMOTE_WORKSPACE_ROOT,
	type RemoteActivity,
	type RemoteTerminal,
	type RemoteTerminalsConfig,
	type RemoteWorkspaceRecord,
	RUN_MARKER_VARIABLE,
	remoteTerminalsUnavailable,
	remoteWorkspaceId,
	removeRemoteWorkspace,
	stopCommand,
	summarizeSystemInfo,
	trimRemoteOutput,
} from "./extensions/tools/remote-terminals";
export {
	buildRenderDocument,
	createRenderImageTool,
	detectRenderKind,
	parseCrop,
	RENDER_IMAGE_TOOL_DESCRIPTION,
	RENDER_IMAGE_TOOL_INPUT_SCHEMA,
	RENDER_IMAGE_TOOL_NAME,
	RENDER_ROOT_ID,
	type RenderDriver,
	type RenderImageToolOptions,
	type RenderKind,
	type RenderRegion,
	type RenderRequest,
	type RenderResult,
} from "./extensions/tools/render-image";
// The spec-driven engine and its one tool.
export {
	createSddTool,
	createSddTools,
	isSddEnabled,
	runSddAction,
	SDD_ACTIONS,
	SDD_SKILL_NAMES,
	SDD_TOOL_NAME,
	type SddAction,
	type SddToolOptions,
} from "./extensions/tools/sdd-tool";
export {
	type AgentFileFields,
	agentFileName,
	renderAgentFile,
	validateAgentFields,
	writeAgentFile,
} from "./extensions/tools/team/agent-file";
// Agents of one call named apart; the host applies it to its rows too.
export {
	describeRenamedAgents,
	uniqueAgentNames,
} from "./extensions/tools/team/agent-names";
export {
	type CreateAgentInput,
	type CreateAgentOutput,
	createCreateAgentTool,
} from "./extensions/tools/team/create-agent-tool";
export type {
	ConfiguredAgentDelegationResult,
	ConfiguredAgentSummary,
	DelegateToConfiguredAgentInput,
} from "./extensions/tools/team/delegate-to-agent";
export {
	buildTransformDocument,
	createTransformImageTool,
	encodeIcns,
	encodeIco,
	ICNS_SIZES,
	ICO_SIZES,
	type ImageFit,
	parseIconSizes,
	planTransform,
	renderIconSizes,
	TRANSFORM_IMAGE_TOOL_DESCRIPTION,
	TRANSFORM_IMAGE_TOOL_INPUT_SCHEMA,
	TRANSFORM_IMAGE_TOOL_NAME,
	type TransformImageToolOptions,
	type TransformPlan,
	type TransformSpec,
	transformWithDriver,
	UnreadableImageError,
} from "./extensions/tools/transform-image";
export type {
	SemanticSearchExecutor,
	SemanticSearchOptions,
} from "./extensions/tools/types";
// A clip from a description: the OpenAI videos job routes.
export {
	createGenerateVideoTool,
	defaultVideoPath,
	GENERATE_VIDEO_TOOL_DESCRIPTION,
	GENERATE_VIDEO_TOOL_INPUT_SCHEMA,
	GENERATE_VIDEO_TOOL_NAME,
	type GenerateVideoToolOptions,
	sniffVideoExtension,
	type VideoGenerationEndpoint,
} from "./extensions/tools/video-generation";
export {
	createWebScrapeTools,
	WEB_SCRAPE_TOOL_NAME,
	type WebScrapeToolOptions,
} from "./extensions/tools/web-scrape-tool";
export * from "./remote/remote-environments";
export { ensureLoginShellPath } from "./remote/shell-path";
// The transaction's base revision: what every file said when the open
// transaction started. Read through `read_files` with `revision: "base"`, and
// written back over one file by `restore_file`. Both exist only while the
// change protocol is armed. The same reads serve the escalation's history of
// the expert's writes, under `ESCALATION_REVISION_WORDING`.
export {
	BASE_REVISION,
	ESCALATION_REVISION_WORDING,
	type RevisionWording,
	TRANSACTION_REVISION_WORDING,
	withBaseRevisionReads,
} from "./runtime/atomic/base-revision-reads";
export {
	describeRestoreTarget,
	type RestoreTarget,
} from "./runtime/atomic/file-revisions";
// The check a model proposes and a host puts to the user. A host that has
// somewhere to ask supplies `approveCheck`; one that has not leaves it out.
export type {
	CheckApproval,
	CheckApprover,
	CheckProposal,
} from "./runtime/atomic/proposal";
export {
	createRestoreFileTool,
	MAX_RESTORES_PER_TRANSACTION,
	RESTORE_FILE_TOOL_DESCRIPTION,
	RESTORE_FILE_TOOL_NAME,
} from "./runtime/atomic/restore-file-tool";
export {
	createRunCheckTool,
	describeCheckRun,
	MAX_CHECKS_PER_TRANSACTION,
	RUN_CHECK_TOOL_DESCRIPTION,
	RUN_CHECK_TOOL_NAME,
} from "./runtime/atomic/run-check-tool";
// The protocol's budgets. Exported because the VS Code extension keeps a
// stored copy of them and its copy is the one that wins -- it is passed to the
// SDK unconditionally, so a default that disagrees here silently replaces the
// one below. Its test imports these to prove they still agree.
export {
	DEFAULT_MAX_CHANGES,
	DEFAULT_MAX_TRANSACTIONS,
} from "./runtime/atomic/session-protocol";
// What the user said when an escalation was put to them. A bare boolean still
// counts: a host with only a yes and a no should not have to wrap it.
export type { EscalationApproval } from "./runtime/escalation/escalation-session";
export { isClineAccountFeatureEnabled } from "./services/feature-flags/cline-account-feature-flags";
export {
	applyClineFeaturedModels,
	type ClineRecommendedModel,
	type ClineRecommendedModelsData,
	FALLBACK_CLINE_RECOMMENDED_MODELS,
	type FetchClineRecommendedModelsOptions,
	fetchClineRecommendedModels,
	getCachedClineRecommendedModels,
	peekClineRecommendedModels,
	resetClineRecommendedModelsCacheForTests,
} from "./services/llms/cline-recommended-models";
// Exported so a host can build a *second* model from a session's own settings —
// a describer that reads images for the session's model. The extension builds
// one from its own handler; the CLI had no way to reach this at all, which is
// why the vision path could not be run headlessly.
export { createAgentModelFromConfig } from "./services/llms/handler-factory";
export {
	applyModelRequestCapture,
	createModelRequestWriter,
	type ModelRequestCaptureOptions,
	modelRequestCaptureDir,
} from "./services/llms/model-request-files";
export {
	clearLiveModelsCatalogCache,
	clearPrivateModelsCatalogCache,
	DEFAULT_MODELS_CATALOG_URL,
	getLiveModelsCatalog,
	getProviderConfig,
	isPrivateModelCatalogProvider,
	OPENAI_COMPATIBLE_PROVIDERS,
	resolveProviderConfig,
} from "./services/llms/provider-defaults";
export type {
	AuthSettings,
	AwsSettings,
	AzureSettings,
	BuiltInProviderId,
	GcpSettings,
	ModelCatalogConfig,
	ModelCatalogSettings,
	OcaSettings,
	ProviderCapability,
	ProviderClient,
	ProviderConfig,
	ProviderDefaultsConfig,
	ProviderId,
	ProviderProtocol,
	ProviderSettings,
	ReasoningSettings,
	SamplingSettings,
	SapSettings,
	ToProviderConfigOptions,
} from "./services/llms/provider-settings";
export {
	AuthSettingsSchema,
	AwsSettingsSchema,
	AzureSettingsSchema,
	BUILT_IN_PROVIDER,
	BUILT_IN_PROVIDER_IDS,
	createProviderConfig,
	GcpSettingsSchema,
	isBuiltInProviderId,
	ModelCatalogSettingsSchema,
	normalizeProviderId,
	OcaSettingsSchema,
	ProviderClientSchema,
	ProviderIdSchema,
	ProviderProtocolSchema,
	ProviderSettingsSchema,
	parseSettings,
	ReasoningSettingsSchema,
	SamplingSettingsSchema,
	SapSettingsSchema,
	safeCreateProviderConfig,
	safeParseSettings,
	toProviderConfig,
} from "./services/llms/provider-settings";
export {
	defineLlmsConfig,
	loadLlmsConfigFromFile,
} from "./services/llms/runtime-config";
export {
	createLlmsSdk,
	DefaultLlmsSdk,
} from "./services/llms/runtime-registry";
export type {
	BuiltInProviderSummary,
	CreateHandlerInput,
	LlmsConfig,
	LlmsSdk,
	ProviderConfigDefaults,
	ProviderSelectionConfig,
	RegisterBuiltinProviderInput,
	RegisteredProviderSummary,
	RegisterModelInput,
	RegisterProviderInput,
} from "./services/llms/runtime-types";
// One session's output cap and thinking allowance, resolved by the same rule on
// every host so the CLI (and the harness) sends what the plugin sends.
export {
	resolveSessionOutputCap,
	resolveSessionThinkBudgetMessage,
	resolveSessionThinkingAllowance,
	type SessionOutputCapInput,
	type SessionThinkingEngine,
	type SessionThinkingInput,
	sessionThinkingEngine,
} from "./services/llms/session-budget";
export {
	fieldsInheritedFromStoredProfile,
	type ResolvedSessionConfig,
	toReportValue,
} from "./services/resolved-session-config";
export {
	BOOK_FORMAT,
	type BookImage,
	type BookMatch,
	type BookMetadata,
	type BookSource,
	type BookWebOrigin,
	Catalogue,
	type CatalogueProblem,
	type ExportScope,
	LIBRARY_EXPORT_FORMAT,
	type LibraryBook,
	type LibrarySection,
	type LibraryShelf,
	TRASH_DAYS,
} from "./services/retrieval/catalogue";
export {
	CODE_INDEX_MAX_FILE_BYTES,
	CODE_INDEX_MAX_FILES,
	type CodeHit,
	CodeIndex,
	type CodeIndexOptions,
	type CodeIndexStatus,
	type CodeSearchResult,
	type CodeSyncResult,
	closeSharedCodeIndex,
	codeCollectionName,
	isIndexableCodePath,
	resolveCodeIndexDirectory,
	sharedCodeIndex,
} from "./services/retrieval/code-index";
export {
	type EmbedOptions,
	type EmbedResult,
	embedTexts,
	isInputTooLarge,
	type RerankOptions,
	type RetrievalEndpoint,
	RetrievalEndpointError,
	rerankDocuments,
	resolveRetrievalBaseUrl,
} from "./services/retrieval/embedding-client";
export {
	type ConnectionLimits,
	createEmbedPacer,
	DEFAULT_CONNECTION_LIMITS,
	type EmbedPacer,
	type EmbedPriority,
	type EmbedRequestRecord,
	type EmbedService,
	embedGateState,
	readServerLoad,
	recentEmbedRequests,
} from "./services/retrieval/embedding-gate";
export {
	crawlSite,
	htmlToMarkdown,
	mapSite,
	type ScrapedPage,
	type ScrapeEndpoint,
	ScrapeError,
	scrapePage,
	searchWeb,
	type WebSearchHit,
} from "./services/retrieval/firecrawl";
export {
	currentPlatformKey,
	ensureLanceDb,
	installLanceDb,
	isLanceDbInstalled,
	isLanceDbLoaded,
	type LanceDbInstallProgress,
	type LanceDbStatus,
	LanceDbUnavailableError,
	lanceDbInstallBytes,
	lanceDbStatus,
	lanceDbUnsupportedReason,
} from "./services/retrieval/lancedb-runtime";
export {
	closeSharedLibraries,
	type EmbedPendingOptions,
	type EmbedPendingResult,
	type EmbedProgress,
	Library,
	type LibraryDocumentText,
	type LibraryOptions,
	type LibrarySearchOptions,
	type LibraryVectorSet,
	resolveLanceDbRuntimeDirectory,
	resolveLibraryDirectory,
	sharedLibrary,
} from "./services/retrieval/library";
export {
	type CreateLibraryRecallerOptions,
	createLibraryRecaller,
	LIBRARY_LOOKUP_TOOLS,
	type LibraryRecaller,
	type LibraryRecallInput,
	type LibraryRecallResult,
	libraryPassageIds,
} from "./services/retrieval/library-recall";
export type {
	LibraryCollection,
	LibraryDocument,
	LibraryHit,
} from "./services/retrieval/library-store";
export {
	buildMemoryDistillPrompt,
	closeSharedMemories,
	MEMORY_DISTILL_SYSTEM_PROMPT,
	MEMORY_EXPORT_FORMAT,
	MEMORY_MAX_CHARS,
	MEMORY_NAME_MAX_CHARS,
	Memory,
	type MemoryEndpoints,
	type MemoryExport,
	type MemoryInfo,
	type MemoryItem,
	normalizeMemoryName,
	type RecalledMemory,
	resolveMemoryDirectory,
	sharedMemory,
} from "./services/retrieval/memory";
export {
	buildHydeUserPrompt,
	type CreateMemoryRecallerOptions,
	clampRecallQuery,
	createMemoryRecaller,
	HYDE_SYSTEM_PROMPT,
	type MemoryQueryExpander,
	type MemoryRecaller,
	type MemoryRecallInput,
	type MemoryRecallResult,
	recalledMemoryIds,
} from "./services/retrieval/memory-recall";
export {
	knownRerankLimits,
	pairBudget,
	type RerankLimits,
} from "./services/retrieval/rerank-limits";
export type {
	RetrievedHit,
	RetrieveResult,
} from "./services/retrieval/retrieve";
export { isTarGz } from "./services/retrieval/tar-extract";
export {
	majorVersions,
	type VersionTarget,
	versionFit,
	workspaceVersionTargets,
} from "./services/retrieval/version-preference";
export {
	SDD_DATABASE,
	SDD_DIRECTORY,
	SddEngine,
	type SddMilestone,
	type SddNext,
	type SddRequirement,
	SddRuleError,
	type SddSlice,
	type SddStep,
	type SddTask,
} from "./services/sdd/sdd-engine";
export {
	TelemetryService,
	type TelemetryServiceOptions,
} from "./services/telemetry/TelemetryService";
export {
	createSessionCompactionState,
	parseSessionCompactionState,
	projectSessionCompactionState,
	type SessionCompactionState,
} from "./session/models/session-compaction";
// Compatibility barrel (legacy imports).
export type { RuntimeEnvironment } from "./types";
export type { SessionStatus } from "./types/common";
export { SESSION_STATUSES, SessionSource } from "./types/common";
export type {
	ClineCoreStartConfig,
	CoreAgentMode,
	CoreCheckpointConfig,
	CoreCheckpointContext,
	CoreCompactionConfig,
	CoreCompactionContext,
	CoreCompactionResult,
	CoreCompactionStrategy,
	CoreCompactionSummarizerConfig,
	CoreModelConfig,
	CorePipelineControl,
	CorePipelinesConfig,
	CoreRuntimeFeatures,
	CoreSessionConfig,
	CoreTaskGraphControl,
	DelegatedAgentConnectionOverride,
} from "./types/config";
export type {
	CoreSessionEvent,
	SessionChunkEvent,
	SessionEndedEvent,
	SessionPendingPrompt,
	SessionPendingPromptSubmittedEvent,
	SessionPendingPromptsEvent,
	SessionTeamProgressEvent,
	SessionToolEvent,
} from "./types/events";
export type {
	ProviderTokenSource,
	StoredProviderModes,
	StoredProviderSettings,
	StoredProviderSettingsEntry,
} from "./types/provider-settings";
export {
	emptyStoredProviderSettings,
	StoredProviderModesSchema,
	StoredProviderSettingsEntrySchema,
	StoredProviderSettingsSchema,
} from "./types/provider-settings";
export type {
	SessionHistoryMetadata,
	SessionHistoryRecord,
	SessionRecord,
	SessionRef,
} from "./types/sessions";
export type { ArtifactStore, SessionStore, TeamStore } from "./types/storage";
