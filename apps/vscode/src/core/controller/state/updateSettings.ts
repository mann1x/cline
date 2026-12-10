import { parseOcrLanguages, setCompactionStrategyGlobally, setModelToolEnabledGlobally } from "@cline/core"
import { readAtomicProtocolMode } from "@shared/AtomicProtocolSettings"
import { clampMessageHistoryLimit, pushMessageHistory } from "@shared/message-history"
import { Empty } from "@shared/proto/cline/common"
import { PlanActMode, McpDisplayMode as ProtoMcpDisplayMode, UpdateSettingsRequest } from "@shared/proto/cline/state"
import { convertProtoToApiProvider } from "@shared/proto-conversions/models/api-configuration-conversion"
import { OpenaiReasoningEffort } from "@shared/storage/types"
import { TelemetrySetting } from "@shared/TelemetrySetting"
import { asUpdateChannel } from "@shared/UpdateSettings"
import { ClineEnv } from "@/config"
import { normalizeMaxTerminals } from "@/hosts/vscode/terminal/terminal-limit"
import { installDocumentReaderLanguages } from "@/sdk/document-reader-languages"
import { installLibraryVectors } from "@/sdk/library-config"
import { applyModelRequestCapture } from "@/sdk/model-request-capture"
import { updateQaCredentials } from "@/sdk/qa-credentials-store"
import { refreshRemoteTerminalDiscovery } from "@/sdk/remote-terminals-config"
import { McpDisplayMode } from "@/shared/McpDisplayMode"
import { Logger } from "@/shared/services/Logger"
import { telemetryService } from "../../../services/telemetry"
import { BrowserSettings as SharedBrowserSettings } from "../../../shared/BrowserSettings"
import { Controller } from ".."
import { accountLogoutClicked } from "../account/accountLogoutClicked"
import { normalizeProviderSwitchModel } from "../models/providerSwitchNormalization"
import { createTaskApiModelShim, resolveActiveModelIdFromApiConfiguration } from "../models/taskApiModel"

/**
 * Updates multiple extension settings in a single request
 * @param controller The controller instance
 * @param request The request containing the settings to update
 * @returns An empty response
 */
export async function updateSettings(controller: Controller, request: UpdateSettingsRequest): Promise<Empty> {
	try {
		if (request.clineEnv !== undefined && request.clineEnv !== "") {
			ClineEnv.setEnvironment(request.clineEnv)
			await accountLogoutClicked(controller, Empty.create())
		}

		if (request.apiConfiguration) {
			const protoApiConfiguration = request.apiConfiguration

			const convertedApiConfigurationFromProto = {
				...protoApiConfiguration,
				// Convert proto ApiProvider enums to native string types
				planModeApiProvider: protoApiConfiguration.planModeApiProvider
					? convertProtoToApiProvider(protoApiConfiguration.planModeApiProvider)
					: undefined,
				actModeApiProvider: protoApiConfiguration.actModeApiProvider
					? convertProtoToApiProvider(protoApiConfiguration.actModeApiProvider)
					: undefined,
				planModeReasoningEffort: protoApiConfiguration.planModeReasoningEffort as OpenaiReasoningEffort | undefined,
				actModeReasoningEffort: protoApiConfiguration.actModeReasoningEffort as OpenaiReasoningEffort | undefined,
			}

			const previousApiConfiguration = controller.stateManager.getApiConfiguration()
			const normalizedApiConfiguration = normalizeProviderSwitchModel(
				controller.getProviderConfigStore(),
				previousApiConfiguration,
				convertedApiConfigurationFromProto,
			)

			controller.stateManager.setApiConfiguration(normalizedApiConfiguration)

			if (controller.task) {
				const currentMode = controller.stateManager.getGlobalSettingsKey("mode")
				const modelId = resolveActiveModelIdFromApiConfiguration(normalizedApiConfiguration, currentMode)
				controller.task.api = createTaskApiModelShim(modelId)
			}
			controller.handleApiConfigurationChanged(previousApiConfiguration, normalizedApiConfiguration)
		}

		// Update telemetry setting
		if (request.telemetrySetting) {
			await controller.updateTelemetrySetting(request.telemetrySetting as TelemetrySetting)
		}

		// Update plan/act separate models setting
		if (request.planActSeparateModelsSetting !== undefined) {
			controller.stateManager.setGlobalState("planActSeparateModelsSetting", request.planActSeparateModelsSetting)
		}

		// Vision model: a second model that reads images for a primary one that
		// cannot. The configuration and the profile list travel as JSON strings;
		// see `@shared/api-config-snapshot` for why they are not proto messages.
		if (request.visionModelEnabled !== undefined) {
			controller.stateManager.setGlobalState("visionModelEnabled", request.visionModelEnabled)
		}
		if (request.visionModeApiConfiguration !== undefined) {
			controller.stateManager.setGlobalState("visionModeApiConfiguration", request.visionModeApiConfiguration)
		}
		// Delegated agents: the same arrangement, for the model subagents and
		// teammates run on rather than the one driving the session.
		if (request.agentsModelEnabled !== undefined) {
			controller.stateManager.setGlobalState("agentsModelEnabled", request.agentsModelEnabled)
		}
		if (request.agentsModeApiConfiguration !== undefined) {
			controller.stateManager.setGlobalState("agentsModeApiConfiguration", request.agentsModeApiConfiguration)
		}
		if (request.agentNodes !== undefined) {
			controller.stateManager.setGlobalState("agentNodes", request.agentNodes)
		}
		// The expert, and where it runs. Same arrangement again, for the model a
		// stuck session hands the task to rather than the one driving it.
		if (request.escalationModelEnabled !== undefined) {
			controller.stateManager.setGlobalState("escalationModelEnabled", request.escalationModelEnabled)
		}
		if (request.escalationModeApiConfiguration !== undefined) {
			controller.stateManager.setGlobalState("escalationModeApiConfiguration", request.escalationModeApiConfiguration)
		}
		if (request.imageGenEnabled !== undefined) {
			controller.stateManager.setGlobalState("imageGenEnabled", request.imageGenEnabled)
		}
		if (request.imageGenEndpoint !== undefined) {
			controller.stateManager.setGlobalState("imageGenEndpoint", request.imageGenEndpoint)
		}
		// Write-only, and one direction only: the webview is never sent this
		// back, so an empty string is the only way it can say "clear it".
		if (request.imageGenApiKey !== undefined) {
			controller.stateManager.setSecret("imageGenApiKey", request.imageGenApiKey.trim() || undefined)
		}
		if (request.audioEnabled !== undefined) {
			controller.stateManager.setGlobalState("audioEnabled", request.audioEnabled)
		}
		if (request.audioEndpoints !== undefined) {
			controller.stateManager.setGlobalState("audioEndpoints", request.audioEndpoints)
		}
		// Write-only like the image key: empty clears it, unset leaves it alone.
		if (request.audioSttApiKey !== undefined) {
			controller.stateManager.setSecret("audioSttApiKey", request.audioSttApiKey.trim() || undefined)
		}
		if (request.audioTtsApiKey !== undefined) {
			controller.stateManager.setSecret("audioTtsApiKey", request.audioTtsApiKey.trim() || undefined)
		}
		if (request.audioSfxApiKey !== undefined) {
			controller.stateManager.setSecret("audioSfxApiKey", request.audioSfxApiKey.trim() || undefined)
		}
		if (request.embeddingEnabled !== undefined) {
			controller.stateManager.setGlobalState("embeddingEnabled", request.embeddingEnabled)
			// Fetched when the box is ticked, like an OCR language: the user is
			// looking at the setting, and a task never downloads anything.
			if (request.embeddingEnabled) {
				void installLibraryVectors()
			}
		}
		if (request.retrievalEndpoints !== undefined) {
			controller.stateManager.setGlobalState("retrievalEndpoints", request.retrievalEndpoints)
		}
		// Write-only like the image key: empty clears it, unset leaves it alone.
		if (request.embeddingApiKey !== undefined) {
			controller.stateManager.setSecret("embeddingApiKey", request.embeddingApiKey.trim() || undefined)
		}
		if (request.rerankingApiKey !== undefined) {
			controller.stateManager.setSecret("rerankingApiKey", request.rerankingApiKey.trim() || undefined)
		}
		if (request.libraryEnabled !== undefined) {
			controller.stateManager.setGlobalState("libraryEnabled", request.libraryEnabled)
		}
		if (request.librarySettings !== undefined) {
			controller.stateManager.setGlobalState("librarySettings", request.librarySettings)
		}
		if (request.memoryEnabled !== undefined) {
			controller.stateManager.setGlobalState("memoryEnabled", request.memoryEnabled)
		}
		if (request.memorySettings !== undefined) {
			controller.stateManager.setGlobalState("memorySettings", request.memorySettings)
		}
		if (request.videoEnabled !== undefined) {
			controller.stateManager.setGlobalState("videoEnabled", request.videoEnabled)
		}
		if (request.videoEndpoint !== undefined) {
			controller.stateManager.setGlobalState("videoEndpoint", request.videoEndpoint)
		}
		if (request.videoApiKey !== undefined) {
			controller.stateManager.setSecret("videoApiKey", request.videoApiKey.trim() || undefined)
		}
		if (request.remoteTerminalsEnabled !== undefined) {
			controller.stateManager.setGlobalState("remoteTerminalsEnabled", request.remoteTerminalsEnabled)
		}
		if (request.startSkills !== undefined) {
			controller.stateManager.setGlobalState("startSkills", request.startSkills)
		}
		if (request.remoteTerminals !== undefined) {
			controller.stateManager.setGlobalState("remoteTerminals", request.remoteTerminals)
		}
		if (request.openWebUiApiKey !== undefined) {
			controller.stateManager.setSecret("openWebUiApiKey", request.openWebUiApiKey.trim() || undefined)
		}
		if (
			request.remoteTerminalsEnabled !== undefined ||
			request.remoteTerminals !== undefined ||
			request.openWebUiApiKey !== undefined
		) {
			// The tab shows what Open WebUI reports: ask it now, briefly, so the
			// state posted below already has the answer (or why there is none).
			await refreshRemoteTerminalDiscovery({ force: true, timeoutMs: 5000 }).catch(() => undefined)
		}
		if (request.jevEnabled !== undefined) {
			controller.stateManager.setGlobalState("jevEnabled", request.jevEnabled)
		}
		if (request.jevSettings !== undefined) {
			controller.stateManager.setGlobalState("jevSettings", request.jevSettings)
		}
		// Write-only, like the image key.
		if (request.jevApiKey !== undefined) {
			controller.stateManager.setSecret("jevApiKey", request.jevApiKey.trim() || undefined)
		}
		if (request.jevCustomApiKey !== undefined) {
			controller.stateManager.setSecret("jevCustomApiKey", request.jevCustomApiKey.trim() || undefined)
		}
		if (request.apiConfigurationProfiles !== undefined) {
			controller.stateManager.setGlobalState("apiConfigurationProfiles", request.apiConfigurationProfiles)
		}
		if (request.activeApiConfigurationProfile !== undefined) {
			controller.stateManager.setGlobalState("activeApiConfigurationProfile", request.activeApiConfigurationProfile)
		}

		// Update checkpoints setting
		if (request.enableCheckpointsSetting !== undefined) {
			const previousCheckpointsEnabled = controller.stateManager.getGlobalSettingsKey("enableCheckpointsSetting") ?? true
			const checkpointsEnabled = request.enableCheckpointsSetting
			controller.stateManager.setGlobalState("enableCheckpointsSetting", checkpointsEnabled)
			if (previousCheckpointsEnabled !== checkpointsEnabled) {
				// The new value takes effect on the next message. An active turn finishes
				// first, then its idle session is rebuilt before that message is sent.
				controller.handleCheckpointsSettingChanged(previousCheckpointsEnabled, checkpointsEnabled)
			}
		}

		// Update MCP responses collapsed setting
		if (request.mcpResponsesCollapsed !== undefined) {
			controller.stateManager.setGlobalState("mcpResponsesCollapsed", request.mcpResponsesCollapsed)
		}

		// Update MCP display mode setting
		if (request.mcpDisplayMode !== undefined) {
			// Convert proto enum to string type
			let displayMode: McpDisplayMode
			switch (request.mcpDisplayMode) {
				case ProtoMcpDisplayMode.RICH:
					displayMode = "rich"
					break
				case ProtoMcpDisplayMode.PLAIN:
					displayMode = "plain"
					break
				case ProtoMcpDisplayMode.MARKDOWN:
					displayMode = "markdown"
					break
				default:
					throw new Error(`Invalid MCP display mode value: ${request.mcpDisplayMode}`)
			}
			controller.stateManager.setGlobalState("mcpDisplayMode", displayMode)
		}

		if (request.mode !== undefined) {
			const mode = request.mode === PlanActMode.PLAN ? "plan" : "act"
			controller.stateManager.setGlobalState("mode", mode)
		}

		if (request.preferredLanguage !== undefined) {
			controller.stateManager.setGlobalState("preferredLanguage", request.preferredLanguage)
		}

		// Update terminal timeout setting
		if (request.shellIntegrationTimeout !== undefined) {
			controller.stateManager.setGlobalState("shellIntegrationTimeout", Number(request.shellIntegrationTimeout))
			controller.terminalManager?.setShellIntegrationTimeout(Number(request.shellIntegrationTimeout))
		}

		// How much of a single tool result survives into the provider request.
		// Zero clears the override and hands the decision back to the SDK.
		if (request.maxToolResultChars !== undefined) {
			const requested = Number(request.maxToolResultChars)
			controller.stateManager.setGlobalState(
				"maxToolResultChars",
				Number.isFinite(requested) && requested > 0 ? Math.floor(requested) : 0,
			)
		}

		// Anything but `json` is the default, `text`. Empty is proto3's "not sent".
		if (request.resumeAfterRestart !== undefined && request.resumeAfterRestart !== "") {
			const mode = request.resumeAfterRestart
			controller.stateManager.setGlobalState("resumeAfterRestart", mode === "off" || mode === "always" ? mode : "restart")
		}
		if (request.toolResultFormat !== undefined && request.toolResultFormat !== "") {
			controller.stateManager.setGlobalState("toolResultFormat", request.toolResultFormat === "json" ? "json" : "text")
		}

		// Update terminal reuse setting
		if (request.terminalReuseEnabled !== undefined) {
			controller.stateManager.setGlobalState("terminalReuseEnabled", request.terminalReuseEnabled)
			controller.terminalManager?.setTerminalReuseEnabled(!!request.terminalReuseEnabled)
		}

		// Zero is a value here ("no limit"), so this tests presence, not truth.
		if (request.powershellNoProfile !== undefined) {
			controller.stateManager.setGlobalState("powershellNoProfile", request.powershellNoProfile)
			controller.terminalManager?.setPowershellNoProfile(!!request.powershellNoProfile)
		}
		if (request.maxTerminals !== undefined) {
			const maxTerminals = normalizeMaxTerminals(request.maxTerminals)
			controller.stateManager.setGlobalState("maxTerminals", maxTerminals)
			controller.terminalManager?.setMaxTerminals(maxTerminals)
		}

		if (request.vscodeTerminalExecutionMode !== undefined && request.vscodeTerminalExecutionMode !== "") {
			const previousMode = controller.stateManager.getGlobalStateKey("vscodeTerminalExecutionMode")
			const nextMode = request.vscodeTerminalExecutionMode === "backgroundExec" ? "backgroundExec" : "vscodeTerminal"
			controller.stateManager.setGlobalState("vscodeTerminalExecutionMode", nextMode)
			controller.handleTerminalExecutionModeChanged(previousMode, nextMode)
		}

		if (request.hooksEnabled !== undefined) {
			const wasEnabled = controller.stateManager.getGlobalSettingsKey("hooksEnabled") ?? true
			const isEnabled = !!request.hooksEnabled
			controller.stateManager.setGlobalState("hooksEnabled", isEnabled)
			if (controller.task && wasEnabled !== isEnabled) {
				telemetryService.captureFeatureToggle(controller.task.ulid, "hooks", isEnabled, controller.task.api.getModel().id)
			}
		}
		// Update worktrees setting
		if (request.worktreesEnabled !== undefined) {
			controller.stateManager.setGlobalState("worktreesEnabled", request.worktreesEnabled)
		}

		// Guarded on presence rather than truthiness: the default is on, so a
		// false here is the user switching it off and must be stored, not read
		// as unset.
		if (request.strongNudgesEnabled !== undefined) {
			controller.stateManager.setGlobalState("strongNudgesEnabled", !!request.strongNudgesEnabled)
		}

		// The same guard, for the same reason: on by default, so `false` is a
		// choice and has to be stored.
		if (request.toolIntentGuardEnabled !== undefined) {
			controller.stateManager.setGlobalState("toolIntentGuardEnabled", !!request.toolIntentGuardEnabled)
		}

		// Update subagents setting
		if (request.subagentsEnabled !== undefined) {
			const wasEnabled = controller.stateManager.getGlobalSettingsKey("subagentsEnabled") ?? false
			const isEnabled = !!request.subagentsEnabled
			controller.stateManager.setGlobalState("subagentsEnabled", isEnabled)

			// Capture telemetry when setting changes
			if (wasEnabled !== isEnabled) {
				telemetryService.captureSubagentToggle(isEnabled)
			}
		}

		// Update the "agents can run commands" setting
		if (request.subagentCommandsEnabled !== undefined) {
			controller.stateManager.setGlobalState("subagentCommandsEnabled", !!request.subagentCommandsEnabled)
		}
		// Write confinement, for the agents' commands and for the lead's.
		if (request.subagentSandboxConfine !== undefined) {
			controller.stateManager.setGlobalState("subagentSandboxConfine", !!request.subagentSandboxConfine)
		}
		if (request.leadSandboxConfine !== undefined) {
			controller.stateManager.setGlobalState("leadSandboxConfine", !!request.leadSandboxConfine)
		}
		// Update the "Teammates" setting
		if (request.teammatesEnabled !== undefined) {
			controller.stateManager.setGlobalState("teammatesEnabled", !!request.teammatesEnabled)
		}
		if (request.taskGraphEnabled !== undefined) {
			controller.stateManager.setGlobalState("taskGraphEnabled", !!request.taskGraphEnabled)
		}
		if (request.pipelinesEnabled !== undefined) {
			controller.stateManager.setGlobalState("pipelinesEnabled", !!request.pipelinesEnabled)
		}
		if (request.extractDocumentEnabled !== undefined) {
			controller.stateManager.setGlobalState("extractDocumentEnabled", !!request.extractDocumentEnabled)
		}
		if (request.extractDocumentOcr !== undefined) {
			const engine = ["tesseract", "vision", "off"].includes(request.extractDocumentOcr)
				? request.extractDocumentOcr
				: "tesseract"
			controller.stateManager.setGlobalState("extractDocumentOcr", engine)
		}
		if (request.extractDocumentOcrLanguages !== undefined) {
			const languages = parseOcrLanguages(request.extractDocumentOcrLanguages)
			const stored = (languages.length ? languages : ["eng"]).join(",")
			controller.stateManager.setGlobalState("extractDocumentOcrLanguages", stored)
			// Downloaded now, not at the first scanned page: the user is here and
			// can see a failure, and a session should never fetch what nobody
			// asked for mid-task.
			void installDocumentReaderLanguages(stored.split(","))
		}
		if (request.extractDocumentDescribeImages !== undefined) {
			controller.stateManager.setGlobalState("extractDocumentDescribeImages", !!request.extractDocumentDescribeImages)
		}
		// A size, so zero or less is not "no limit": it is ignored.
		if (request.extractDocumentMaxFileMb !== undefined && request.extractDocumentMaxFileMb > 0) {
			controller.stateManager.setGlobalState("extractDocumentMaxFileMb", Math.round(request.extractDocumentMaxFileMb))
		}
		if (request.polykvAgentsPriorityZero !== undefined) {
			controller.stateManager.setGlobalState("polykvAgentsPriorityZero", !!request.polykvAgentsPriorityZero)
		}

		// Update the global agent-model override
		if (request.agentModelOverride !== undefined) {
			controller.stateManager.setGlobalState("agentModelOverride", request.agentModelOverride)
		}

		// Update auto-condense setting
		if (request.compactionPrompt !== undefined) {
			controller.stateManager.setGlobalState("compactionPrompt", request.compactionPrompt)
		}

		// Zero is the off switch, so the guard is on the field being sent at all
		// rather than on its value: a falsy check here would make "never drop the
		// tail" unsettable.
		if (request.forceFullFromCompaction !== undefined) {
			controller.stateManager.setGlobalState("forceFullFromCompaction", request.forceFullFromCompaction)
		}
		if (request.keepRecentMessagesAtCompaction !== undefined) {
			controller.stateManager.setGlobalState("keepRecentMessagesAtCompaction", request.keepRecentMessagesAtCompaction)
		}

		if (request.fullCompactionPrompt !== undefined) {
			controller.stateManager.setGlobalState("fullCompactionPrompt", request.fullCompactionPrompt)
		}

		if (request.councilCompactionEnabled !== undefined) {
			controller.stateManager.setGlobalState("councilCompactionEnabled", request.councilCompactionEnabled)
		}
		if (request.thinkingCompactionEnabled !== undefined) {
			controller.stateManager.setGlobalState("thinkingCompactionEnabled", request.thinkingCompactionEnabled)
		}

		if (request.thinkingCompactionPrompt !== undefined) {
			controller.stateManager.setGlobalState("thinkingCompactionPrompt", request.thinkingCompactionPrompt)
		}

		if (request.councilWriterPrompt !== undefined) {
			controller.stateManager.setGlobalState("councilWriterPrompt", request.councilWriterPrompt)
		}

		if (request.councilCriticPrompt !== undefined) {
			controller.stateManager.setGlobalState("councilCriticPrompt", request.councilCriticPrompt)
		}

		if (request.councilSynthesizerPrompt !== undefined) {
			controller.stateManager.setGlobalState("councilSynthesizerPrompt", request.councilSynthesizerPrompt)
		}

		if (request.translateCompactionPrompts !== undefined) {
			controller.stateManager.setGlobalState("translateCompactionPrompts", request.translateCompactionPrompts)
		}

		// Off deletes what was kept: someone who switches the history off does
		// not expect last week's messages to still be in a file.
		if (request.messageHistoryEnabled !== undefined) {
			const enabled = !!request.messageHistoryEnabled
			controller.stateManager.setGlobalState("messageHistoryEnabled", enabled)
			if (!enabled) {
				controller.stateManager.setGlobalState("messageHistory", [])
				controller.stateManager.setGlobalState("messageDraft", "")
			}
		}

		if (request.saveModelRequests !== undefined) {
			const enabled = !!request.saveModelRequests
			controller.stateManager.setGlobalState("saveModelRequests", enabled)
			applyModelRequestCapture(enabled)
		}

		if (request.messageHistoryLimit !== undefined) {
			const limit = clampMessageHistoryLimit(request.messageHistoryLimit)
			controller.stateManager.setGlobalState("messageHistoryLimit", limit)
			controller.stateManager.setGlobalState(
				"messageHistory",
				pushMessageHistory(controller.stateManager.getGlobalStateKey("messageHistory") ?? [], "", limit),
			)
		}

		if (request.showRequestTimings !== undefined) {
			controller.stateManager.setGlobalState("showRequestTimings", request.showRequestTimings)
		}

		if (request.updateChannel !== undefined) {
			// Narrowed rather than trusted: this arrives as a proto string, and
			// anything that is not one of the three reads as the default rather
			// than being stored and silently disabling the check.
			controller.stateManager.setGlobalState("updateChannel", asUpdateChannel(request.updateChannel))
		}

		if (request.cappedThinkingEnabled !== undefined) {
			controller.stateManager.setGlobalState("cappedThinkingEnabled", request.cappedThinkingEnabled)
		}

		if (request.cappedThinkingPrompt !== undefined) {
			controller.stateManager.setGlobalState("cappedThinkingPrompt", request.cappedThinkingPrompt)
		}

		if (request.useAutoCondense !== undefined) {
			if (controller.task) {
				telemetryService.captureAutoCondenseToggle(
					controller.task.ulid,
					request.useAutoCondense,
					controller.task.api.getModel().id,
				)
			}
			controller.stateManager.setGlobalState("useAutoCondense", request.useAutoCondense)
		}

		// Update web search setting (stored in the SDK global settings file; applied when the next session is built)
		if (request.webSearchEnabled !== undefined) {
			setModelToolEnabledGlobally("web_search", !!request.webSearchEnabled)
		}

		if (request.compactionStrategy !== undefined) {
			const strategy = request.compactionStrategy
			if (strategy !== "basic" && strategy !== "agentic") {
				throw new Error(`Invalid compaction strategy value: ${strategy}`)
			}
			setCompactionStrategyGlobally(strategy)
		}

		// Update browser settings
		if (request.browserSettings !== undefined) {
			// Get current browser settings to preserve fields not in the request
			const currentSettings = controller.stateManager.getGlobalSettingsKey("browserSettings")

			// Convert from protobuf format to shared format, merging with existing settings
			const newBrowserSettings: SharedBrowserSettings = {
				...currentSettings, // Start with existing settings (and defaults)
				viewport: {
					// Apply updates from request
					width: request.browserSettings.viewport?.width || currentSettings.viewport.width,
					height: request.browserSettings.viewport?.height || currentSettings.viewport.height,
				},
				// Explicitly handle optional boolean and string fields from the request
				remoteBrowserEnabled:
					request.browserSettings.remoteBrowserEnabled === undefined
						? currentSettings.remoteBrowserEnabled
						: request.browserSettings.remoteBrowserEnabled,
				remoteBrowserHost:
					request.browserSettings.remoteBrowserHost === undefined
						? currentSettings.remoteBrowserHost
						: request.browserSettings.remoteBrowserHost,
				chromeExecutablePath:
					// If chromeExecutablePath is explicitly in the request (even as ""), use it.
					// Otherwise, fall back to mergedWithDefaults.
					"chromeExecutablePath" in request.browserSettings
						? request.browserSettings.chromeExecutablePath
						: currentSettings.chromeExecutablePath,
				disableToolUse:
					request.browserSettings.disableToolUse === undefined
						? currentSettings.disableToolUse
						: request.browserSettings.disableToolUse,
				customArgs:
					"customArgs" in request.browserSettings ? request.browserSettings.customArgs : currentSettings.customArgs,
			}

			// Update global state with new settings
			controller.stateManager.setGlobalState("browserSettings", newBrowserSettings)
		}

		// Update default terminal profile
		if (request.defaultTerminalProfile !== undefined) {
			controller.stateManager.setGlobalState("defaultTerminalProfile", request.defaultTerminalProfile)
			// Update the live terminal manager so new terminals use the new profile.
			// Existing terminals are left open — they're keyed by effective shell
			// and reused when compatible, or skipped when not. No session rebuild
			// is needed: the run_commands tool re-reads the profile each time a
			// model request is built, so the description and execution both pick
			// up the new shell at the next request boundary.
			controller.terminalManager?.setDefaultTerminalProfile(request.defaultTerminalProfile)
		}

		if (request.backgroundEditEnabled !== undefined) {
			controller.stateManager.setGlobalState("backgroundEditEnabled", !!request.backgroundEditEnabled)
		}

		if (request.multiRootEnabled !== undefined) {
			controller.stateManager.setGlobalState("multiRootEnabled", !!request.multiRootEnabled)
		}

		if (request.optOutOfRemoteConfig !== undefined) {
			const hadOptedOut = !!controller.stateManager.getGlobalSettingsKey("optOutOfRemoteConfig")
			const isOptingOut = !!request.optOutOfRemoteConfig

			// Update first so the authoritative refresh evaluates the new preference.
			controller.stateManager.setGlobalState("optOutOfRemoteConfig", isOptingOut)
			if (isOptingOut !== hadOptedOut) {
				// force: never coalesce onto an in-flight refresh that already
				// evaluated the pre-change opt-out preference.
				await controller.refreshRemoteConfig({ force: true })
			}
		}

		if (request.showFeatureTips !== undefined) {
			controller.stateManager.setGlobalState("showFeatureTips", request.showFeatureTips)
		}

		if (request.showCloudUsageInTaskHeader !== undefined) {
			controller.stateManager.setGlobalState("showCloudUsageInTaskHeader", request.showCloudUsageInTaskHeader)
		}

		// Merged onto the stored value rather than assigned: the settings UI sends
		// only the field it changed, and proto3 gives an absent number the same
		// wire form as zero — assigning the request wholesale would reset the
		// reminder interval to 0 (i.e. remind on every message) whenever the
		// toggle is flipped.
		// The QA guard's insistence. Stored whole rather than merged: `mode` is
		// the only field, and an unknown value would leave the guard in a state
		// nothing downstream knows how to read.
		if (request.editVerificationSettings !== undefined) {
			const mode = request.editVerificationSettings.mode
			if (mode === "off" || mode === "nudge" || mode === "require") {
				controller.stateManager.setGlobalState("editVerificationSettings", { mode })
			}
		}

		// The change protocol. Merged onto what is stored rather than assigned:
		// proto3 gives an absent number the same wire form as zero, so a request
		// that carries only the mode would otherwise set the change limit to zero
		// and arm the protocol to a combination the user never chose.
		if (request.atomicProtocolSettings !== undefined) {
			const stored = controller.stateManager.getGlobalSettingsKey("atomicProtocolSettings")
			const mode = request.atomicProtocolSettings.mode
			const maxChanges = request.atomicProtocolSettings.maxChanges
			const maxTransactions = request.atomicProtocolSettings.maxTransactions
			const maxCheckProposals = request.atomicProtocolSettings.maxCheckProposals
			controller.stateManager.setGlobalState("atomicProtocolSettings", {
				...stored,
				// An unknown string leaves the stored mode alone rather than
				// defaulting: defaulting would switch the protocol off for
				// someone who had it on. `auto` and `always` are read as
				// `static`, which is what they both did.
				...(readAtomicProtocolMode(mode) !== undefined ? { mode: readAtomicProtocolMode(mode) } : {}),
				...(request.atomicProtocolSettings.oracleCommand !== undefined
					? { oracleCommand: request.atomicProtocolSettings.oracleCommand }
					: {}),
				...(request.atomicProtocolSettings.oracleExpect !== undefined
					? { oracleExpect: request.atomicProtocolSettings.oracleExpect }
					: {}),
				...(maxChanges > 0 ? { maxChanges } : {}),
				...(maxTransactions > 0 ? { maxTransactions } : {}),
				// Optional on the wire for the same reason the numbers are merged:
				// absent has to mean "not touched", and for a boolean proto3 would
				// otherwise send `false` for both.
				...(request.atomicProtocolSettings.proposeCheck !== undefined
					? { proposeCheck: request.atomicProtocolSettings.proposeCheck }
					: {}),
				...(maxCheckProposals > 0 ? { maxCheckProposals } : {}),
				// Optional on the wire because zero is a value here and not an
				// absence: it turns reconsideration off, and a merge that read
				// it as "not touched" would leave it on.
				...(request.atomicProtocolSettings.checkReconsideredAfter !== undefined
					? {
							checkReconsideredAfter: request.atomicProtocolSettings.checkReconsideredAfter,
						}
					: {}),
			})
		}

		// The escalation path's budgets and switches. Merged onto what is
		// stored, for the reason the change protocol's block above spells out:
		// this arrives as a delta and proto3 cannot tell an untouched field from
		// the type's zero, so an assignment would clear every field the user did
		// not happen to be editing.
		if (request.escalationSettings !== undefined) {
			const stored = controller.stateManager.getGlobalSettingsKey("escalationSettings")
			const maxEscalations = request.escalationSettings.maxEscalations
			const maxFollowUps = request.escalationSettings.maxFollowUps
			// The trigger's thresholds. Zero is dropped for the same reason the
			// budgets drop it and a different reason than the switches keep
			// `false`: a budget or a threshold of zero is not a setting anyone
			// means -- at zero the trigger fires on every turn -- it is what an
			// emptied box sends, and an emptied box means "use the default".
			const struggle = {
				struggleFailedCalls: request.escalationSettings.struggleFailedCalls,
				struggleDistressHits: request.escalationSettings.struggleDistressHits,
				struggleWindow: request.escalationSettings.struggleWindow,
				struggleMinIteration: request.escalationSettings.struggleMinIteration,
				struggleMaxPerTask: request.escalationSettings.struggleMaxPerTask,
				struggleEditStreak: request.escalationSettings.struggleEditStreak,
				struggleFailedTransactions: request.escalationSettings.struggleFailedTransactions,
			}
			controller.stateManager.setGlobalState("escalationSettings", {
				...stored,
				...(request.escalationSettings.requireApproval !== undefined
					? { requireApproval: request.escalationSettings.requireApproval }
					: {}),
				...(request.escalationSettings.closeAfterEscalation !== undefined
					? { closeAfterEscalation: request.escalationSettings.closeAfterEscalation }
					: {}),
				...(request.escalationSettings.alternateWithBase !== undefined
					? { alternateWithBase: request.escalationSettings.alternateWithBase }
					: {}),
				...(request.escalationSettings.relayNothing !== undefined
					? { relayNothing: request.escalationSettings.relayNothing }
					: {}),
				...(maxEscalations !== undefined && maxEscalations > 0 ? { maxEscalations } : {}),
				...(maxFollowUps !== undefined && maxFollowUps > 0 ? { maxFollowUps } : {}),
				...Object.fromEntries(Object.entries(struggle).filter(([, value]) => value !== undefined && value > 0)),
			})
		}

		// The per-task half of the change protocol, from the auto-approve panel.
		// A delta for the same proto3 reason as the settings above, and handled
		// on the controller rather than here because two of its three outcomes
		// do more than store a value: engaging rebuilds the session so the
		// protocol's tools exist, and disengaging asks the runtime to stand down
		// at a moment of its own choosing, since judging the open transaction can
		// put files back and that must not race an open tool call.
		if (request.atomicProtocolSession !== undefined) {
			await controller.updateAtomicProtocolSession({
				...(request.atomicProtocolSession.engaged !== undefined
					? { engaged: request.atomicProtocolSession.engaged }
					: {}),
				...(request.atomicProtocolSession.oracleCommand !== undefined
					? { oracleCommand: request.atomicProtocolSession.oracleCommand }
					: {}),
				...(request.atomicProtocolSession.oracleExpect !== undefined
					? { oracleExpect: request.atomicProtocolSession.oracleExpect }
					: {}),
				...(request.atomicProtocolSession.proposeCheck !== undefined
					? { proposeCheck: request.atomicProtocolSession.proposeCheck }
					: {}),
			})
		}

		// QA credentials. A delta, because the settings view knows the names and
		// never the values, so it has nothing to send back for one the user did
		// not touch. Rejected entries are logged by name in the store; nothing
		// here echoes a value anywhere, and none of it reaches `state_json`.
		if (request.qaCredentials !== undefined) {
			updateQaCredentials({
				set: request.qaCredentials.set.map((credential) => ({
					name: credential.name,
					value: credential.value,
				})),
				remove: request.qaCredentials.remove,
			})
		}

		if (request.focusChainSettings !== undefined) {
			const current = controller.stateManager.getGlobalSettingsKey("focusChainSettings")
			const remindClineInterval = request.focusChainSettings.remindClineInterval
			controller.stateManager.setGlobalState("focusChainSettings", {
				enabled: request.focusChainSettings.enabled,
				remindClineInterval: remindClineInterval > 0 ? remindClineInterval : current.remindClineInterval,
				// Absent from a write that predates the field (or one that only
				// flips the checklist) keeps what is stored.
				taskGraph: request.focusChainSettings.taskGraph ?? current.taskGraph ?? false,
			})
		}

		// Post updated state to webview
		await controller.postStateToWebview()

		return Empty.create()
	} catch (error) {
		Logger.error("Failed to update settings:", error)
		throw error
	}
}
