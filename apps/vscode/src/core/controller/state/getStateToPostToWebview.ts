// Extracted from classic src/core/controller/index.ts (see origin/main)
//
// Standalone function to build ExtensionState from a Controller instance.
// This allows the SdkController to reuse the classic state-building logic
// without inheriting the entire classic Controller implementation.

import {
	DEFAULT_CAPPED_THINKING_PROMPT,
	DEFAULT_COUNCIL_CRITIC_PROMPT,
	DEFAULT_COUNCIL_SYNTHESIZER_PROMPT,
	DEFAULT_COUNCIL_WRITER_PROMPT,
	DEFAULT_FULL_COMPACTION_PROMPT,
	DEFAULT_REPLAY_COMPACTION_PROMPT,
	DEFAULT_THINKING_COMPACTION_PROMPT,
	isModelToolEnabledGlobally,
	readCompactionStrategyGlobally,
} from "@cline/core"
import { getHooksEnabledSafe } from "@core/hooks/hooks-utils"
import { normalizeAtomicProtocolMode } from "@shared/AtomicProtocolSettings"
import type { ExtensionState, Platform } from "@shared/ExtensionMessage"
import { ClineEnv } from "@/config"
import { ExtensionRegistryInfo, HostRegistryInfo } from "@/registry"
import { readImageGenerationApiKey } from "@/sdk/image-generation-config"
import { readJevApiKey, readJevCustomApiKey } from "@/sdk/jev-config"
import { readLibrarySettings, readMemorySettings } from "@/sdk/library-config"
import { readQaCredentialNames } from "@/sdk/qa-credentials-store"
import { BannerService } from "@/services/banner/BannerService"
import { featureFlagsService } from "@/services/feature-flags"
import { getDistinctId } from "@/services/logging/distinctId"
import { getCurrentNews } from "@/services/news/news-service"
import { getExtensionVariant } from "@/services/telemetry/rollout-metadata"
import { getLatestAnnouncementId } from "@/utils/announcements"
import { getClineOnboardingModels } from "../models/getClineOnboardingModels"

/**
 * Builds the ExtensionState object to push to the webview.
 * Extracted from the classic Controller.getStateToPostToWebview().
 */
export async function getStateToPostToWebview(controller: {
	task?: any
	stateManager: any
	mcpHub?: any
	backgroundCommandRunning?: boolean
	backgroundCommandTaskId?: string
	foregroundCommandRunning?: boolean
	workspaceManager?: any
	checkpointRestoreInput?: ExtensionState["checkpointRestoreInput"]
	isRemoteConfigAvailable?: boolean
	currentRemoteConfigRevision?: number
}): Promise<ExtensionState> {
	const stateManager = controller.stateManager

	// Get API configuration from cache for immediate access
	const onboardingModels = getClineOnboardingModels()
	const apiConfiguration = stateManager.getApiConfiguration()
	const lastShownAnnouncementId = stateManager.getGlobalStateKey("lastShownAnnouncementId")
	const taskHistory = stateManager.getGlobalStateKey("taskHistory")
	const autoApprovalSettings = stateManager.getGlobalSettingsKey("autoApprovalSettings")
	const browserSettings = stateManager.getGlobalSettingsKey("browserSettings")
	const preferredLanguage = stateManager.getGlobalSettingsKey("preferredLanguage")
	const mode = stateManager.getGlobalSettingsKey("mode")
	const useAutoCondense = stateManager.getGlobalSettingsKey("useAutoCondense")
	const compactionPrompt = stateManager.getGlobalSettingsKey("compactionPrompt")
	const keepRecentMessagesAtCompaction = stateManager.getGlobalSettingsKey("keepRecentMessagesAtCompaction")
	const forceFullFromCompaction = stateManager.getGlobalSettingsKey("forceFullFromCompaction")
	const fullCompactionPrompt = stateManager.getGlobalSettingsKey("fullCompactionPrompt")
	const thinkingCompactionEnabled = stateManager.getGlobalSettingsKey("thinkingCompactionEnabled")
	const councilCompactionEnabled = stateManager.getGlobalSettingsKey("councilCompactionEnabled")
	const thinkingCompactionPrompt = stateManager.getGlobalSettingsKey("thinkingCompactionPrompt")
	const councilWriterPrompt = stateManager.getGlobalSettingsKey("councilWriterPrompt")
	const councilCriticPrompt = stateManager.getGlobalSettingsKey("councilCriticPrompt")
	const councilSynthesizerPrompt = stateManager.getGlobalSettingsKey("councilSynthesizerPrompt")
	const translateCompactionPrompts = stateManager.getGlobalSettingsKey("translateCompactionPrompts")
	const cappedThinkingEnabled = stateManager.getGlobalSettingsKey("cappedThinkingEnabled")
	const showRequestTimings = stateManager.getGlobalSettingsKey("showRequestTimings")
	const updateChannel = stateManager.getGlobalSettingsKey("updateChannel")
	const availableUpdate = stateManager.getGlobalSettingsKey("availableUpdate")
	const cappedThinkingPrompt = stateManager.getGlobalSettingsKey("cappedThinkingPrompt")
	const noticeThinkTemplates = stateManager.getGlobalSettingsKey("noticeThinkTemplates")
	const noticeAnswerTemplates = stateManager.getGlobalSettingsKey("noticeAnswerTemplates")
	const noticeCopyBarThink = stateManager.getGlobalSettingsKey("noticeCopyBarThink")
	const noticeCopyBarAnswer = stateManager.getGlobalSettingsKey("noticeCopyBarAnswer")
	const focusChainSettings = stateManager.getGlobalSettingsKey("focusChainSettings")
	const compactionStrategy = readCompactionStrategyGlobally()
	const webSearchEnabled = isModelToolEnabledGlobally("web_search")
	const subagentsEnabled = stateManager.getGlobalSettingsKey("subagentsEnabled")
	const subagentCommandsEnabled = stateManager.getGlobalSettingsKey("subagentCommandsEnabled")
	const subagentSandboxConfine = stateManager.getGlobalSettingsKey("subagentSandboxConfine")
	const leadSandboxConfine = stateManager.getGlobalSettingsKey("leadSandboxConfine")
	const teammatesEnabled = stateManager.getGlobalSettingsKey("teammatesEnabled")
	const extractDocumentEnabled = stateManager.getGlobalSettingsKey("extractDocumentEnabled")
	const pipelinesEnabled = stateManager.getGlobalSettingsKey("pipelinesEnabled")
	const taskGraphEnabled = stateManager.getGlobalSettingsKey("taskGraphEnabled") !== false
	const extractDocumentOcr = stateManager.getGlobalSettingsKey("extractDocumentOcr")
	const extractDocumentOcrLanguages = stateManager.getGlobalSettingsKey("extractDocumentOcrLanguages")
	const extractDocumentDescribeImages = stateManager.getGlobalSettingsKey("extractDocumentDescribeImages")
	const extractDocumentMaxFileMb = stateManager.getGlobalSettingsKey("extractDocumentMaxFileMb")
	const polykvAgentsPriorityZero = stateManager.getGlobalSettingsKey("polykvAgentsPriorityZero")
	const agentModelOverride = stateManager.getGlobalSettingsKey("agentModelOverride")
	const strongNudgesEnabled = stateManager.getGlobalSettingsKey("strongNudgesEnabled")
	const toolIntentGuardEnabled = stateManager.getGlobalSettingsKey("toolIntentGuardEnabled")
	const messageHistoryEnabled = stateManager.getGlobalSettingsKey("messageHistoryEnabled")
	const saveModelRequests = stateManager.getGlobalSettingsKey("saveModelRequests")
	const messageHistoryLimit = stateManager.getGlobalSettingsKey("messageHistoryLimit")
	const userInfo = stateManager.getGlobalStateKey("userInfo")
	const mcpMarketplaceEnabled = stateManager.getGlobalStateKey("mcpMarketplaceEnabled")
	const mcpDisplayMode = stateManager.getGlobalStateKey("mcpDisplayMode")
	const telemetrySetting = stateManager.getGlobalSettingsKey("telemetrySetting")
	const planActSeparateModelsSetting = stateManager.getGlobalSettingsKey("planActSeparateModelsSetting")
	const visionModelEnabled = stateManager.getGlobalSettingsKey("visionModelEnabled")
	const visionModeApiConfiguration = stateManager.getGlobalSettingsKey("visionModeApiConfiguration")
	const agentsModelEnabled = stateManager.getGlobalSettingsKey("agentsModelEnabled")
	const agentsModeApiConfiguration = stateManager.getGlobalSettingsKey("agentsModeApiConfiguration")
	const agentNodes = stateManager.getGlobalSettingsKey("agentNodes")
	const escalationModelEnabled = stateManager.getGlobalSettingsKey("escalationModelEnabled")
	const escalationModeApiConfiguration = stateManager.getGlobalSettingsKey("escalationModeApiConfiguration")
	const imageGenEnabled = stateManager.getGlobalSettingsKey("imageGenEnabled")
	const imageGenEndpoint = stateManager.getGlobalSettingsKey("imageGenEndpoint")
	const audioEnabled = stateManager.getGlobalSettingsKey("audioEnabled")
	const audioEndpoints = stateManager.getGlobalSettingsKey("audioEndpoints")
	const videoEnabled = stateManager.getGlobalSettingsKey("videoEnabled")
	const videoEndpoint = stateManager.getGlobalSettingsKey("videoEndpoint")
	const remoteTerminalsEnabled = stateManager.getGlobalSettingsKey("remoteTerminalsEnabled")
	const remoteTerminals = stateManager.getGlobalSettingsKey("remoteTerminals")
	const startSkills = stateManager.getGlobalSettingsKey("startSkills")
	const embeddingEnabled = stateManager.getGlobalSettingsKey("embeddingEnabled")
	const retrievalEndpoints = stateManager.getGlobalSettingsKey("retrievalEndpoints")
	const libraryEnabled = stateManager.getGlobalSettingsKey("libraryEnabled")
	const secretSet = (
		key:
			| "audioSttApiKey"
			| "audioTtsApiKey"
			| "audioSfxApiKey"
			| "videoApiKey"
			| "embeddingApiKey"
			| "rerankingApiKey"
			| "openWebUiApiKey",
	) => Boolean(stateManager.getSecretKey(key)?.trim())
	const jevEnabled = stateManager.getGlobalSettingsKey("jevEnabled")
	const jevSettings = stateManager.getGlobalSettingsKey("jevSettings")
	const editVerificationSettings = stateManager.getGlobalSettingsKey("editVerificationSettings")
	// Normalized on the way out so the settings dropdown has a value it knows:
	// a profile stored before the rename still says `auto` or `always`, and a
	// select with no matching option renders blank.
	const storedAtomicProtocolSettings = stateManager.getGlobalSettingsKey("atomicProtocolSettings")
	const atomicProtocolSettings = {
		...storedAtomicProtocolSettings,
		mode: normalizeAtomicProtocolMode(storedAtomicProtocolSettings?.mode),
	}
	// The per-task half. The webview needs it to know whether the protocol is
	// engaged right now, which is what the Fix indicator reports.
	const atomicProtocolSession = stateManager.getGlobalSettingsKey("atomicProtocolSession")
	const escalationSettings = stateManager.getGlobalSettingsKey("escalationSettings")
	const apiConfigurationProfiles = stateManager.getGlobalSettingsKey("apiConfigurationProfiles")
	const activeApiConfigurationProfile = stateManager.getGlobalSettingsKey("activeApiConfigurationProfile")
	const enableCheckpointsSetting = stateManager.getGlobalSettingsKey("enableCheckpointsSetting")
	const globalClineRulesToggles = stateManager.getGlobalStateKey("globalClineRulesToggles")
	const globalWorkflowToggles = stateManager.getGlobalStateKey("globalWorkflowToggles")
	const globalSkillsToggles = stateManager.getGlobalStateKey("globalSkillsToggles")
	const localSkillsToggles = stateManager.getWorkspaceStateKey("localSkillsToggles")
	const remoteRulesToggles = stateManager.getGlobalStateKey("remoteRulesToggles")
	const remoteWorkflowToggles = stateManager.getGlobalStateKey("remoteWorkflowToggles")
	const shellIntegrationTimeout = stateManager.getGlobalSettingsKey("shellIntegrationTimeout")
	const maxToolResultChars = stateManager.getGlobalSettingsKey("maxToolResultChars")
	const toolResultFormat = stateManager.getGlobalSettingsKey("toolResultFormat")
	const resumeAfterRestart = stateManager.getGlobalSettingsKey("resumeAfterRestart")
	const terminalReuseEnabled = stateManager.getGlobalStateKey("terminalReuseEnabled")
	const maxTerminals = stateManager.getGlobalSettingsKey("maxTerminals")
	const powershellNoProfile = stateManager.getGlobalSettingsKey("powershellNoProfile")
	const vscodeTerminalExecutionMode = stateManager.getGlobalStateKey("vscodeTerminalExecutionMode")
	const defaultTerminalProfile = stateManager.getGlobalSettingsKey("defaultTerminalProfile")
	const isNewUser = stateManager.getGlobalStateKey("isNewUser")
	const welcomeViewCompleted = !!stateManager.getGlobalStateKey("welcomeViewCompleted")

	const mcpResponsesCollapsed = stateManager.getGlobalStateKey("mcpResponsesCollapsed")
	const favoritedModelIds = stateManager.getGlobalStateKey("favoritedModelIds")
	const lastDismissedInfoBannerVersion = stateManager.getGlobalStateKey("lastDismissedInfoBannerVersion") || 0
	const lastDismissedModelBannerVersion = stateManager.getGlobalStateKey("lastDismissedModelBannerVersion") || 0
	const lastDismissedCliBannerVersion = stateManager.getGlobalStateKey("lastDismissedCliBannerVersion") || 0
	const dismissedBanners = stateManager.getGlobalStateKey("dismissedBanners")
	const showFeatureTips = stateManager.getGlobalSettingsKey("showFeatureTips")

	const localClineRulesToggles = stateManager.getWorkspaceStateKey("localClineRulesToggles")
	const localWindsurfRulesToggles = stateManager.getWorkspaceStateKey("localWindsurfRulesToggles")
	const localCursorRulesToggles = stateManager.getWorkspaceStateKey("localCursorRulesToggles")
	const localAgentsRulesToggles = stateManager.getWorkspaceStateKey("localAgentsRulesToggles")
	const workflowToggles = stateManager.getWorkspaceStateKey("workflowToggles")

	const currentTaskItem = controller.task?.taskId
		? (taskHistory || []).find((item: any) => item.id === controller.task?.taskId)
		: undefined
	const clineMessages = [...(controller.task?.messageStateHandler?.getClineMessages?.() || [])]
	const checkpointRestoreInput = controller.checkpointRestoreInput

	const processedTaskHistory = (taskHistory || [])
		.filter((item: any) => item.ts && item.task)
		.sort((a: any, b: any) => b.ts - a.ts)
		.slice(0, 100)

	const latestAnnouncementId = getLatestAnnouncementId()
	const shouldShowAnnouncement = lastShownAnnouncementId !== latestAnnouncementId
	const platform = process.platform as Platform
	const remoteName = HostRegistryInfo.get()?.remoteName
	const distinctId = getDistinctId()
	const version = ExtensionRegistryInfo.version
	const clineConfig = ClineEnv.config()
	const environment = clineConfig.environment
	const banners = BannerService.get().getActiveBanners() ?? []
	const welcomeBanners = BannerService.get().getWelcomeBanners() ?? []

	// Check OpenAI Codex authentication status
	let openAiCodexIsAuthenticated = false
	try {
		const { openAiCodexOAuthManager } = await import("@/integrations/openai-codex/oauth")
		openAiCodexIsAuthenticated = await openAiCodexOAuthManager.isAuthenticated()
	} catch {
		// Codex OAuth not available
	}

	return {
		version,
		extensionVariant: getExtensionVariant(),
		apiConfiguration,
		currentTaskItem,
		clineMessages,
		checkpointRestoreInput,
		autoApprovalSettings,
		browserSettings,
		preferredLanguage,
		mode,
		useAutoCondense,
		compactionPrompt,
		// The replay prompt, not `DEFAULT_COMPACTION_PROMPT`: with a tail kept,
		// the summary is prepended to messages still in the transcript, and the
		// hand-over note this used to show is written for the other cut.
		defaultCompactionPrompt: DEFAULT_REPLAY_COMPACTION_PROMPT,
		keepRecentMessagesAtCompaction,
		forceFullFromCompaction,
		fullCompactionPrompt,
		defaultFullCompactionPrompt: DEFAULT_FULL_COMPACTION_PROMPT,
		thinkingCompactionEnabled,
		councilCompactionEnabled,
		thinkingCompactionPrompt,
		defaultThinkingCompactionPrompt: DEFAULT_THINKING_COMPACTION_PROMPT,
		councilWriterPrompt,
		defaultCouncilWriterPrompt: DEFAULT_COUNCIL_WRITER_PROMPT,
		councilCriticPrompt,
		defaultCouncilCriticPrompt: DEFAULT_COUNCIL_CRITIC_PROMPT,
		councilSynthesizerPrompt,
		defaultCouncilSynthesizerPrompt: DEFAULT_COUNCIL_SYNTHESIZER_PROMPT,
		translateCompactionPrompts,
		cappedThinkingEnabled,
		showRequestTimings,
		updateChannel,
		availableUpdate,
		news: getCurrentNews(),
		cappedThinkingPrompt,
		noticeThinkTemplates,
		noticeAnswerTemplates,
		noticeCopyBarThink,
		noticeCopyBarAnswer,
		defaultCappedThinkingPrompt: DEFAULT_CAPPED_THINKING_PROMPT,
		focusChainSettings,
		compactionStrategy,
		webSearchEnabled,
		subagentsEnabled,
		subagentCommandsEnabled,
		subagentSandboxConfine,
		leadSandboxConfine,
		teammatesEnabled,
		extractDocumentEnabled,
		pipelinesEnabled,
		taskGraphEnabled,
		extractDocumentOcr,
		extractDocumentOcrLanguages,
		extractDocumentDescribeImages,
		extractDocumentMaxFileMb,
		polykvAgentsPriorityZero,
		agentModelOverride,
		strongNudgesEnabled,
		toolIntentGuardEnabled,
		messageHistoryEnabled,
		saveModelRequests,
		messageHistoryLimit,
		userInfo,
		mcpMarketplaceEnabled,
		mcpDisplayMode,
		telemetrySetting,
		planActSeparateModelsSetting,
		visionModelEnabled,
		visionModeApiConfiguration,
		agentsModelEnabled,
		agentsModeApiConfiguration,
		agentNodes,
		escalationModelEnabled,
		escalationModeApiConfiguration,
		imageGenEnabled,
		imageGenEndpoint,
		// Whether a key is stored, never the key: this object is serialised into
		// the one `state_json` string the webview holds.
		imageGenApiKeySet: readImageGenerationApiKey() !== undefined,
		audioEnabled,
		audioEndpoints,
		audioSttApiKeySet: secretSet("audioSttApiKey"),
		audioTtsApiKeySet: secretSet("audioTtsApiKey"),
		audioSfxApiKeySet: secretSet("audioSfxApiKey"),
		videoEnabled,
		videoEndpoint,
		videoApiKeySet: secretSet("videoApiKey"),
		remoteTerminalsEnabled,
		remoteTerminals,
		startSkills,
		openWebUiApiKeySet: secretSet("openWebUiApiKey"),
		remoteTerminalsDiscovered: stateManager.getGlobalStateKey("remoteTerminalsDiscovered"),
		embeddingEnabled,
		retrievalEndpoints,
		embeddingApiKeySet: secretSet("embeddingApiKey"),
		rerankingApiKeySet: secretSet("rerankingApiKey"),
		libraryEnabled,
		// Complete, so the panel shows the value in use and never restates a default.
		librarySettings: JSON.stringify(readLibrarySettings()),
		memoryEnabled: stateManager.getGlobalSettingsKey("memoryEnabled"),
		memorySettings: JSON.stringify(readMemorySettings()),
		jevEnabled,
		jevSettings,
		// The same rule as the image key.
		jevApiKeySet: readJevApiKey() !== undefined,
		jevCustomApiKeySet: readJevCustomApiKey() !== undefined,
		editVerificationSettings,
		atomicProtocolSettings,
		escalationSettings,
		atomicProtocolSession,
		// Names only. The values live in secret storage and never travel with
		// the state; the settings view offers "replace" rather than showing one.
		qaCredentialNames: readQaCredentialNames(),
		apiConfigurationProfiles,
		activeApiConfigurationProfile,
		enableCheckpointsSetting: enableCheckpointsSetting ?? true,
		platform,
		remoteName,
		environment,
		distinctId,
		globalClineRulesToggles: globalClineRulesToggles || {},
		localClineRulesToggles: localClineRulesToggles || {},
		localWindsurfRulesToggles: localWindsurfRulesToggles || {},
		localCursorRulesToggles: localCursorRulesToggles || {},
		localAgentsRulesToggles: localAgentsRulesToggles || {},
		localWorkflowToggles: workflowToggles || {},
		globalWorkflowToggles: globalWorkflowToggles || {},
		globalSkillsToggles: globalSkillsToggles || {},
		localSkillsToggles: localSkillsToggles || {},
		remoteRulesToggles,
		remoteWorkflowToggles,
		shellIntegrationTimeout,
		maxToolResultChars,
		toolResultFormat,
		resumeAfterRestart,
		terminalReuseEnabled,
		maxTerminals,
		powershellNoProfile,
		vscodeTerminalExecutionMode,
		defaultTerminalProfile,
		isNewUser,
		welcomeViewCompleted,
		onboardingModels,
		mcpResponsesCollapsed,
		taskHistory: processedTaskHistory,
		shouldShowAnnouncement,
		favoritedModelIds,
		backgroundCommandRunning: controller.backgroundCommandRunning ?? false,
		backgroundCommandTaskId: controller.backgroundCommandTaskId,
		foregroundCommandRunning: controller.foregroundCommandRunning ?? false,
		workspaceRoots: controller.workspaceManager?.getRoots?.() ?? [],
		primaryRootIndex: controller.workspaceManager?.getPrimaryIndex?.() ?? 0,
		isMultiRootWorkspace: (controller.workspaceManager?.getRoots?.()?.length ?? 0) > 1,
		multiRootSetting: {
			user: stateManager.getGlobalStateKey("multiRootEnabled"),
			featureFlag: true,
		},
		worktreesEnabled: {
			user: stateManager.getGlobalSettingsKey("worktreesEnabled"),
			featureFlag: featureFlagsService.getWorktreesEnabled(),
		},
		hooksEnabled: getHooksEnabledSafe(stateManager.getGlobalSettingsKey("hooksEnabled")),
		lastDismissedInfoBannerVersion,
		lastDismissedModelBannerVersion,
		remoteConfigSettings: stateManager.getRemoteConfigSettings?.(),
		remoteConfigRevision: controller.currentRemoteConfigRevision ?? 0,
		lastDismissedCliBannerVersion,
		dismissedBanners,
		backgroundEditEnabled: stateManager.getGlobalSettingsKey("backgroundEditEnabled"),
		optOutOfRemoteConfig: stateManager.getGlobalSettingsKey("optOutOfRemoteConfig"),
		remoteConfigAvailable: controller.isRemoteConfigAvailable ?? false,
		showFeatureTips,
		showCloudUsageInTaskHeader: stateManager.getGlobalSettingsKey("showCloudUsageInTaskHeader"),
		banners,
		welcomeBanners,
		openAiCodexIsAuthenticated,
	} as ExtensionState
}
