import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { getGeneratedModelsForProvider, MODEL_COLLECTIONS_BY_PROVIDER_ID } from "@cline/llms"
import type { CoreSpawnReason } from "@cline/shared"
import { createFileReadExecutor } from "../../../../sdk/packages/core/src/extensions/tools/executors/file-read"

export {
	browserCandidatePaths,
	engineOf,
	findLocalBrowser,
	findLocalBrowsers,
	identifyBrowser,
	LOCAL_BROWSER_NAMES,
	LOCAL_BROWSER_ORDER,
	puppeteerLaunchOptions,
} from "../../../../sdk/packages/core/src/extensions/browser/browser-catalog"
export {
	BrowserLaunchError,
	browserLabel,
	launchWithFallback,
	readUpdateState,
	stagedUpdatePath,
	updateEvidence,
} from "../../../../sdk/packages/core/src/extensions/browser/browser-launch"
export { startBrowserProcess, wasAdopted } from "../../../../sdk/packages/core/src/extensions/browser/browser-process"
export {
	installOcrLanguages,
	parseOcrLanguages,
} from "../../../../sdk/packages/core/src/extensions/tools/executors/document/ocr"
export { createModelRequestWriter } from "../../../../sdk/packages/core/src/services/llms/model-request-files"
export {
	resolveSessionOutputCap,
	resolveSessionThinkBudgetMessage,
	resolveSessionThinkingAllowance,
	sessionThinkingEngine,
} from "../../../../sdk/packages/core/src/services/llms/session-budget"
export { boardToPipeline, pipelineToTemplate } from "../../../../sdk/packages/taskboard/src/pipelines/convert"
export { EXPRESSION_FUNCTIONS } from "../../../../sdk/packages/taskboard/src/pipelines/expr"
export {
	foldJournal,
	PIPELINE_RUNS_DIR,
	readJournal,
} from "../../../../sdk/packages/taskboard/src/pipelines/journal"
export { validatePipeline } from "../../../../sdk/packages/taskboard/src/pipelines/validate"
export {
	approvePipeline,
	findPipeline,
	listPipelines,
	listPipelineVersions,
	PIPELINES_DIR,
	pipelineSlug,
	readPipelineVersion,
	rejectPipeline,
	savePipeline,
} from "../../../../sdk/packages/taskboard/src/pipelines/workspace"
export { isTaskEvent } from "../../../../sdk/packages/taskboard/src/task-graph/model"
export { exportTaskEvents, exportTaskLog } from "../../../../sdk/packages/taskboard/src/task-graph/saved-board"
export { TaskGraphStore } from "../../../../sdk/packages/taskboard/src/task-graph/store"
export {
	boardPlanFromEvents,
	expandTaskTemplate,
	findTaskTemplate,
	loadTaskTemplates,
	saveTaskTemplate,
	TASK_TEMPLATE_DIR,
	taskTemplateDirs,
	templateSlug,
} from "../../../../sdk/packages/taskboard/src/task-graph/templates"

export interface OAuthCredentials {
	accessToken?: string
	refreshToken?: string
	accountId?: string
}

export interface StartSessionResult {
	sessionId: string
}

export {
	MAX_COMMAND_OUTPUT_CHARS,
	truncateCommandOutput,
} from "../../../../sdk/packages/core/src/extensions/tools/executors/output-limits"

export interface StoredModelEntry {
	id?: string
	name?: string
	maxTokens?: number
	contextWindow?: number
	maxInputTokens?: number
	capabilities?: string[]
	[key: string]: unknown
}

export interface StoredModelsFile {
	version: 1
	providers: Record<string, { models?: Record<string, StoredModelEntry> }>
}

const modelsFiles = new Map<string, StoredModelsFile>()

function cloneModelsFile(modelsFile: StoredModelsFile): StoredModelsFile {
	return structuredClone(modelsFile)
}

export function resetModelsFileState(): void {
	modelsFiles.clear()
}

export function readModelsFileSync(filePath: string): StoredModelsFile {
	return cloneModelsFile(modelsFiles.get(filePath) ?? { version: 1, providers: {} })
}

export function writeModelsFileSync(filePath: string, next: StoredModelsFile): void {
	modelsFiles.set(filePath, cloneModelsFile(next))
}

export function resolveModelsRegistryPath(): string {
	return "/tmp/models.json"
}

export function ensureCustomProvidersLoadedSync(): void {}

export { toClineCoreStartInput } from "../../../../sdk/packages/core/src/cline-core/start-input"
export { renderWithChrome } from "../../../../sdk/packages/core/src/extensions/browser/chrome-render-driver"
export {
	getBuiltinPromptTemplateSource,
	getBuiltinPromptTemplates,
} from "../../../../sdk/packages/core/src/extensions/config/builtin-templates"
export { setBundledSkillEnabled } from "../../../../sdk/packages/core/src/extensions/config/bundled-skills"
// Prompt templates are re-exported from source rather than stubbed: the
// session factory both resolves a template and layers its hooks into the
// stack, and a stub that returned nothing would let a broken layering pass.
export { createPromptTemplateHooks } from "../../../../sdk/packages/core/src/extensions/config/prompt-template-hooks"
export type {
	PromptTemplateDirectory,
	PromptTemplateFileWarnings,
	PromptTemplateLoadError,
	PromptTemplateLoadResult,
} from "../../../../sdk/packages/core/src/extensions/config/prompt-template-loader"
export {
	loadPromptTemplates,
	loadPromptTemplatesFromDirectory,
	PROMPT_TEMPLATES_DIRECTORY_NAME,
	resolvePromptTemplateDirectories,
} from "../../../../sdk/packages/core/src/extensions/config/prompt-template-loader"
export { parsePromptTemplate } from "../../../../sdk/packages/core/src/extensions/config/prompt-template-parser"
export {
	auditPromptTemplateProposal,
	DEFAULT_REQUIRED_REWRITES,
	generatePromptTemplate,
	summarizeToolCallSignatures,
	type ToolCallSignature,
} from "../../../../sdk/packages/core/src/extensions/config/prompt-template-review"
export {
	describeResolvedPromptTemplate,
	resolveSessionPromptTemplateFrom,
} from "../../../../sdk/packages/core/src/extensions/config/prompt-template-session"
export {
	getShippedToolCallSignatures,
	HOST_TOOL_INPUT_SCHEMAS,
} from "../../../../sdk/packages/core/src/extensions/config/shipped-tool-signatures"
// From source, not stubbed: the panel's defaults exist to show the number the
// detector actually uses, and a guard that compared them against a stub would
// pass while the two drifted apart. The compaction threshold below is here for
// the same reason and guarded the same way.
export { FORCE_FULL_FROM_COMPACTION } from "../../../../sdk/packages/core/src/extensions/context/compaction-shared"
export { readToolSurface, toolSurfacePath } from "../../../../sdk/packages/core/src/extensions/context/tool-surface"
export {
	createDiagnosticsCheckFileTool,
	DIAGNOSTICS_CHECK_FILE_TOOL_DESCRIPTION,
	DIAGNOSTICS_CHECK_FILE_TOOL_INPUT_SCHEMA,
	readRequestedPaths,
} from "../../../../sdk/packages/core/src/extensions/diagnostics/check-file-diagnostics"
export {
	appendToOutput,
	comparablePath,
	createEditorDiagnosticsHooks,
	formatIntroducedDiagnostics,
	isLintableFile,
	isReportableDiagnostic,
	MAX_DIAGNOSTICS_PER_FILE,
	markRegressed,
	readSettledDiagnostics,
	readTargetPaths,
	renderFileDiagnostics,
	SETTLE_POLL_MS,
	SETTLE_TIMEOUT_MS,
	samePath,
} from "../../../../sdk/packages/core/src/extensions/diagnostics/editor-diagnostics"
export {
	diagnosticsToProblemsString,
	sameDiagnostic,
	singleFileDiagnosticsToProblemsString,
} from "../../../../sdk/packages/core/src/extensions/diagnostics/render"
export {
	ASK_LSP_OPERATIONS,
	ASK_LSP_TOOL_DESCRIPTION,
	ASK_LSP_TOOL_INPUT_SCHEMA,
	ASK_LSP_TOOL_NAME,
	createAskLspTool,
	parseAskLspRequest,
} from "../../../../sdk/packages/core/src/extensions/tools/ask-lsp"
export {
	GENERATE_SOUND_EFFECT_TOOL_DESCRIPTION,
	GENERATE_SOUND_EFFECT_TOOL_NAME,
	SYNTHESIZE_SPEECH_TOOL_DESCRIPTION,
	SYNTHESIZE_SPEECH_TOOL_NAME,
	TRANSCRIBE_AUDIO_TOOL_DESCRIPTION,
	TRANSCRIBE_AUDIO_TOOL_NAME,
} from "../../../../sdk/packages/core/src/extensions/tools/audio-tools"
export {
	BROWSER_ACTIONS,
	BROWSER_TOOL_DESCRIPTION,
	BROWSER_TOOL_INPUT_SCHEMA,
	BROWSER_TOOL_NAME,
	createBrowserTool,
	localPathOf,
	renderBrowserResult,
	splitDataUrl,
	toNavigableUrl,
} from "../../../../sdk/packages/core/src/extensions/tools/browser"
// The same for `check_file`, the post-edit report and the diagnostics
// renderer: they moved into core so every host shares them, and the
// extension's modules became adapters over these. Real code, so the
// extension's suites test what ships rather than a fake.
export {
	buildLintCommand,
	CHECK_FILE_TOOL_NAME,
	LINT_COMMAND_FILE_PLACEHOLDER,
} from "../../../../sdk/packages/core/src/extensions/tools/check-file"
export { createCodeSearch } from "../../../../sdk/packages/core/src/extensions/tools/code-search"
export {
	createDebugSnapshotTool,
	DEBUG_SNAPSHOT_MAX_CHARS,
	DEBUG_SNAPSHOT_TOOL_DESCRIPTION,
	DEBUG_SNAPSHOT_TOOL_INPUT_SCHEMA,
	DEBUG_SNAPSHOT_TOOL_NAME,
	formatDebugSnapshot,
	parseDebugSnapshotRequest,
} from "../../../../sdk/packages/core/src/extensions/tools/debug-snapshot"
// Likewise, and for a sharper reason. The delimiter scan moved out of the
// extension and into core, and the three extension files that call it were
// repointed at `@cline/core` — which under vitest is this file. Absent here the
// import was `undefined`, the scan produced nothing, and four tests failed on
// an empty verdict while the shipped build was fine. It is a pure function over
// a string with no imports of its own, so a fake would only test the fake.
export { describeDelimiterBalance } from "../../../../sdk/packages/core/src/extensions/tools/delimiter-balance"
export {
	createGenerateIconTool,
	GENERATE_ICON_TOOL_DESCRIPTION,
	GENERATE_ICON_TOOL_NAME,
} from "../../../../sdk/packages/core/src/extensions/tools/icon-generation"
export {
	EDIT_IMAGE_TOOL_DESCRIPTION,
	EDIT_IMAGE_TOOL_NAME,
} from "../../../../sdk/packages/core/src/extensions/tools/image-edit"
export {
	createGenerateImageTool,
	GENERATE_IMAGE_TOOL_DESCRIPTION,
	GENERATE_IMAGE_TOOL_INPUT_SCHEMA,
	GENERATE_IMAGE_TOOL_NAME,
} from "../../../../sdk/packages/core/src/extensions/tools/image-generation"
// From source: the host's Jev hooks are pure over these, and a fake would
// agree with itself about which option was recommended.
export {
	applyOptionRanking,
	appraiseEscalation,
	createJevTool,
	describeOptionRanking,
	JEV_DEFAULT_FLOOR,
	JEV_DEFAULT_HIGH_STAKES_FLOOR,
	JEV_DEFAULT_MODEL,
	JEV_DEFAULT_TIMEOUT_MS,
	JEV_TOOL_DESCRIPTION,
	JEV_TOOL_INPUT_SCHEMA,
	JEV_TOOL_NAME,
	rankQuestionOptions,
} from "../../../../sdk/packages/core/src/extensions/tools/jev"
export {
	addBookFromPanel,
	LIBRARY_IMPORT_EXTENSIONS,
	PANEL_IMPORT_PLACE,
} from "../../../../sdk/packages/core/src/extensions/tools/librarian-tools"
export {
	cancelLibraryImports,
	hasActiveLibraryImports,
} from "../../../../sdk/packages/core/src/extensions/tools/library-import-run"
// From source: the Library's defaults are the panel's defaults, and a stub
// of them would let the two drift apart unseen.
export {
	createLibraryTools,
	isLibrarianEnabled,
	LIBRARIAN_SKILL_NAME,
} from "../../../../sdk/packages/core/src/extensions/tools/library-tools"
export {
	listMediaModels,
	MEDIA_KINDS,
	mediaServerOrigin,
	probeMediaEndpoint,
	resolveMediaEndpoint,
} from "../../../../sdk/packages/core/src/extensions/tools/media-endpoint"
// From source: which media tools a configuration makes is core's decision, and
// the host's tests are about the configuration it reads.
export {
	createMediaTools,
	resolveMediaTool,
} from "../../../../sdk/packages/core/src/extensions/tools/media-tools"
export { createMemoryTools } from "../../../../sdk/packages/core/src/extensions/tools/memory-tools"
export {
	createRenderImageTool,
	RENDER_IMAGE_TOOL_DESCRIPTION,
	RENDER_IMAGE_TOOL_INPUT_SCHEMA,
	RENDER_IMAGE_TOOL_NAME,
	RENDER_ROOT_ID,
} from "../../../../sdk/packages/core/src/extensions/tools/render-image"
export { createSddTools } from "../../../../sdk/packages/core/src/extensions/tools/sdd-tool"
// From source: the host names a batch's rows with it and the tool names the
// agents with it, and the two have to agree.
export { uniqueAgentNames } from "../../../../sdk/packages/core/src/extensions/tools/team/agent-names"
export {
	createTransformImageTool,
	TRANSFORM_IMAGE_TOOL_DESCRIPTION,
	TRANSFORM_IMAGE_TOOL_INPUT_SCHEMA,
	TRANSFORM_IMAGE_TOOL_NAME,
} from "../../../../sdk/packages/core/src/extensions/tools/transform-image"
export {
	GENERATE_VIDEO_TOOL_DESCRIPTION,
	GENERATE_VIDEO_TOOL_NAME,
} from "../../../../sdk/packages/core/src/extensions/tools/video-generation"
export { createWebScrapeTools } from "../../../../sdk/packages/core/src/extensions/tools/web-scrape-tool"
// Re-exported from source rather than stubbed: the session factory composes
// its hook layers with it, so a fake would test the fake's composition.
export { mergeAgentHooks } from "../../../../sdk/packages/core/src/hooks/hook-file-hooks"
// From source, like describeDelimiterBalance above and for the same reason:
// a pure function over a string, and the sentence the chat row prints about a
// restore is the thing under test. A fake would agree with itself while the
// row went on naming the wrong revision.
export { describeRestoreTarget } from "../../../../sdk/packages/core/src/runtime/atomic/file-revisions"
export {
	DEFAULT_MAX_CHANGES,
	DEFAULT_MAX_TRANSACTIONS,
} from "../../../../sdk/packages/core/src/runtime/atomic/session-protocol"
export {
	resolveStruggleThresholds,
	type StruggleThresholds,
} from "../../../../sdk/packages/core/src/runtime/safety/struggle-detector"
// From source: the switch is core's global setting, and the panel has to read
// the same file the session does.
export {
	resolveDisabledPromptTemplateNames,
	setPromptTemplateEnabledGlobally,
} from "../../../../sdk/packages/core/src/services/global-settings"
export { isPrivateModelCatalogProvider } from "../../../../sdk/packages/core/src/services/llms/provider-defaults"
// Real implementation re-exported from the sdk source (same pattern as the
// apply-patch executors below) so store writes are reflected in the live
// @cline/llms registry exactly as in production. Tests that touch it must
// reset the registry (LlmsModels.resetRegistry()) between tests.
export {
	StoredModelEntrySchema,
	syncStoredProviderRegistration,
} from "../../../../sdk/packages/core/src/services/providers/local-provider-registry"
export { TRASH_DAYS } from "../../../../sdk/packages/core/src/services/retrieval/catalogue"
export { closeSharedCodeIndex, sharedCodeIndex } from "../../../../sdk/packages/core/src/services/retrieval/code-index"
export {
	embedTexts,
	rerankDocuments,
	resolveRetrievalBaseUrl,
} from "../../../../sdk/packages/core/src/services/retrieval/embedding-client"
export { scrapePage } from "../../../../sdk/packages/core/src/services/retrieval/firecrawl"
export {
	installLanceDb,
	isLanceDbInstalled,
	isLanceDbLoaded,
	lanceDbInstallBytes,
	lanceDbStatus,
	lanceDbUnsupportedReason,
} from "../../../../sdk/packages/core/src/services/retrieval/lancedb-runtime"
export {
	closeSharedLibraries,
	resolveLanceDbRuntimeDirectory,
	sharedLibrary,
} from "../../../../sdk/packages/core/src/services/retrieval/library"
export { createLibraryRecaller } from "../../../../sdk/packages/core/src/services/retrieval/library-recall"
export {
	buildMemoryDistillPrompt,
	closeSharedMemories,
	MEMORY_DISTILL_SYSTEM_PROMPT,
	sharedMemory,
} from "../../../../sdk/packages/core/src/services/retrieval/memory"
export { createMemoryRecaller } from "../../../../sdk/packages/core/src/services/retrieval/memory-recall"
export { knownRerankLimits, pairBudget } from "../../../../sdk/packages/core/src/services/retrieval/rerank-limits"
export { isTarGz } from "../../../../sdk/packages/core/src/services/retrieval/tar-extract"
export { captureGitSnapshot } from "../../../../sdk/packages/core/src/services/telemetry/core-events"
// From source: `resumed-compaction.ts` rebases a saved compaction with these,
// and a stub that always "projects" would pass a test of exactly that.
export {
	createSessionCompactionState,
	projectSessionCompactionState,
} from "../../../../sdk/packages/core/src/session/models/session-compaction"
export { DEFAULT_LIBRARY_SETTINGS, resolveLibrarySettings } from "../../../../sdk/packages/shared/src/retrieval/library-settings"
export {
	DEFAULT_MEMORY_SELECTION,
	DEFAULT_MEMORY_SETTINGS,
	MAIN_MEMORY,
	memorySelectionFor,
	memoryWorkspaceKey,
	renameMemoryInSelections,
	resolveMemorySettings,
} from "../../../../sdk/packages/shared/src/retrieval/memory-settings"
export { resolveScrapeSettings } from "../../../../sdk/packages/shared/src/retrieval/scrape-settings"

export type GlobalCompactionStrategy = "basic" | "agentic"

export function readCompactionStrategyGlobally(): GlobalCompactionStrategy {
	try {
		const settings = JSON.parse(readFileSync(process.env.CLINE_GLOBAL_SETTINGS_PATH ?? "", "utf8"))
		return settings.compactionStrategy === "basic" ? "basic" : "agentic"
	} catch {
		return "agentic"
	}
}

export function setCompactionStrategyGlobally(compactionStrategy: GlobalCompactionStrategy): void {
	const filePath = process.env.CLINE_GLOBAL_SETTINGS_PATH
	if (filePath) {
		let settings = {}
		try {
			settings = JSON.parse(readFileSync(filePath, "utf8"))
		} catch {}
		writeFileSync(filePath, JSON.stringify({ ...settings, compactionStrategy }))
	}
}

export type ModelToolName = "web_search"

export function isModelToolEnabledGlobally(name: ModelToolName): boolean {
	const filePath = process.env.CLINE_GLOBAL_SETTINGS_PATH ?? ""
	try {
		const settings = JSON.parse(readFileSync(filePath, "utf8"))
		return settings.tools?.[name]?.enabled ?? true
	} catch {
		return !existsSync(filePath)
	}
}

export function setModelToolEnabledGlobally(name: ModelToolName, enabled: boolean): void {
	const filePath = process.env.CLINE_GLOBAL_SETTINGS_PATH
	if (filePath) {
		let settings: { tools?: Record<string, { enabled: boolean }> } = {}
		try {
			settings = JSON.parse(readFileSync(filePath, "utf8"))
		} catch {}
		writeFileSync(filePath, JSON.stringify({ ...settings, tools: { ...settings.tools, [name]: { enabled } } }))
	}
}

export {
	CommandExitError,
	CommandSpawnError,
	CommandTerminationError,
} from "../../../../sdk/packages/core/src/extensions/tools/executors/bash"

export function createShellExecutor() {
	return async () => ""
}

// The real transform, for the same reason as createMcpTools below: the
// approval gate keys its policies by the name a tool is registered under,
// and a stub that re-implemented the sanitizing and truncation would agree
// with itself while the shipped build disagreed.
export { defaultMcpToolNameTransform } from "../../../../sdk/packages/core/src/extensions/mcp/name-transform"
export { augmentMcpTimeoutError } from "../../../../sdk/packages/core/src/extensions/mcp/timeout"
// The real createMcpTools, so a test of the VS Code bridge exercises the
// actual name transform and description building rather than a stub that
// would have to restate them -- the whole point of routing the borrowed
// tools through it is that they come out named like every other MCP tool.
export { createMcpTools } from "../../../../sdk/packages/core/src/extensions/mcp/tools"
// The real createShellTool, so tests exercise the actual description
// building and shell classification (getShellKind) rather than a stub that
// would have to duplicate those invariants.
export { createShellTool, readFileRequestsFrom } from "../../../../sdk/packages/core/src/extensions/tools/definitions"
// Real (dependency-light) edit-executor implementations, re-exported from the sdk source so
// the diff-edit coordinator and its tests exercise the actual content/parse semantics. These
// modules only pull in node:fs/node:path and the patch parser — not the heavy core runtime.
export {
	computePatchChanges,
	createApplyPatchExecutor,
	type PatchFileChange,
} from "../../../../sdk/packages/core/src/extensions/tools/executors/apply-patch"
export { PATCH_MARKERS, PatchActionType } from "../../../../sdk/packages/core/src/extensions/tools/executors/apply-patch-parser"
export { createEditorExecutor } from "../../../../sdk/packages/core/src/extensions/tools/executors/editor"
export { createFileReadExecutor } from "../../../../sdk/packages/core/src/extensions/tools/executors/file-read"
export {
	createReadReceipts,
	type ReadReceipts,
} from "../../../../sdk/packages/core/src/extensions/tools/executors/read-receipts"
export type { EditFileInput } from "../../../../sdk/packages/core/src/extensions/tools/schemas"
// The one reader for the task checklist. The translator delegates to it, so a
// stub that omits it hands the translator `undefined` and every checklist test
// passes by reading nothing.
export { readTaskProgress } from "../../../../sdk/packages/core/src/extensions/tools/task-progress"
export type { ApplyPatchExecutor, EditorExecutor, ToolExecutors } from "../../../../sdk/packages/core/src/extensions/tools/types"
// Real rule selection re-exported from SDK source so standalone callers are
// tested against the same pipeline a session's system prompt uses.
export { loadRulesForSystemPromptFromRecords } from "../../../../sdk/packages/core/src/runtime/safety/rules"
export { projectSessionMessagesForDisplay } from "../../../../sdk/packages/core/src/session/display-messages"
// Real source-of-truth values re-exported so the extension is tested against the
// same session-source tag and core version the SDK stamps on a session's requests.
export { SessionSource } from "../../../../sdk/packages/core/src/types/common"
export { CORE_BUILD_VERSION } from "../../../../sdk/packages/core/src/version"

// Real file-read executor (dependency-light: node:fs/node:path + @cline/shared/storage)
// so the workspace read override and its tests exercise the actual read semantics.
// Only the readFile executor is provided; the heavy executors are not needed in tests.
export function createDefaultExecutors() {
	return { readFile: createFileReadExecutor() }
}

export interface SessionHistoryRecord {
	id: string
	metadata?: Record<string, unknown>
}

export interface CheckpointEntry {
	ref: string
	createdAt: number
	runCount: number
	kind?: "stash" | "commit"
}

export function readSessionCheckpointHistory(session: { metadata?: Record<string, unknown> } | undefined): CheckpointEntry[] {
	const checkpoint =
		session?.metadata?.checkpoint &&
		typeof session.metadata.checkpoint === "object" &&
		!Array.isArray(session.metadata.checkpoint)
			? (session.metadata.checkpoint as Record<string, unknown>)
			: undefined
	const history = Array.isArray(checkpoint?.history) ? checkpoint.history : []
	return history.flatMap((entry): CheckpointEntry[] => {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
			return []
		}
		const record = entry as Record<string, unknown>
		const ref = typeof record.ref === "string" ? record.ref.trim() : ""
		const createdAt = Number(record.createdAt ?? 0)
		const runCount = Number(record.runCount ?? 0)
		if (!ref || !Number.isFinite(createdAt) || !Number.isInteger(runCount) || runCount < 1) {
			return []
		}
		const kind = record.kind === "stash" || record.kind === "commit" ? record.kind : undefined
		return [{ ref, createdAt, runCount, ...(kind ? { kind } : {}) }]
	})
}

export function createRestoredCheckpointMetadata(
	session: { metadata?: Record<string, unknown> } | undefined,
	runCount: number,
): { latest: CheckpointEntry; history: CheckpointEntry[] } | undefined {
	const history = readSessionCheckpointHistory(session).filter((entry) => entry.runCount <= runCount)
	const latest = history.at(-1)
	return latest ? { latest, history } : undefined
}

export function findCheckpointForRun(history: readonly CheckpointEntry[], runCount: number): CheckpointEntry | undefined {
	return history.reduce<CheckpointEntry | undefined>((best, entry) => {
		if (entry.runCount > runCount) {
			return best
		}
		if (!best || entry.runCount > best.runCount) {
			return entry
		}
		return best
	}, undefined)
}

export interface CheckpointContentDiff {
	filePath: string
	leftContent: string
	rightContent: string
}

export interface CheckpointWorkspaceCompareResult {
	checkpoint: CheckpointEntry
	cwd: string
	diffs: CheckpointContentDiff[]
}

export async function compareCheckpointToWorkspace(): Promise<CheckpointWorkspaceCompareResult> {
	throw new Error("compareCheckpointToWorkspace is not implemented in the Vitest @cline/core stub")
}

export type CoreSessionEvent = { type: string; payload?: unknown }

export type TelemetryProperties = Record<string, unknown>

export interface TelemetryMetadata {
	extension_version: string
	cline_type: string
	platform: string
	platform_version: string
	os_type: string
	os_version: string
	is_dev?: string
	core_spawn_ordinal?: number
	core_spawn_reason?: CoreSpawnReason
}

export interface ITelemetryService {
	setDistinctId(distinctId?: string): void
	setMetadata(metadata: Partial<TelemetryMetadata>): void
	updateMetadata(metadata: Partial<TelemetryMetadata>): void
	setCommonProperties(properties: TelemetryProperties): void
	updateCommonProperties(properties: TelemetryProperties): void
	isEnabled(): boolean
	capture(input: { event: string; properties?: TelemetryProperties }): void
	captureRequired(event: string, properties?: TelemetryProperties): void
	recordCounter(name: string, value: number, attributes?: TelemetryProperties, description?: string, required?: boolean): void
	recordHistogram(name: string, value: number, attributes?: TelemetryProperties, description?: string, required?: boolean): void
	recordGauge(
		name: string,
		value: number | null,
		attributes?: TelemetryProperties,
		description?: string,
		required?: boolean,
	): void
	flush(): Promise<void>
	dispose(): Promise<void>
}

export interface ConfiguredTelemetryHandle {
	readonly telemetry: ITelemetryService
	flush(): Promise<void>
	dispose(): Promise<void>
	emitProviderCreated?(): void
}

function createNoopTelemetry(): ITelemetryService {
	return {
		setDistinctId() {},
		setMetadata() {},
		updateMetadata() {},
		setCommonProperties() {},
		updateCommonProperties() {},
		isEnabled: () => false,
		capture() {},
		captureRequired() {},
		recordCounter() {},
		recordHistogram() {},
		recordGauge() {},
		flush: async () => {},
		dispose: async () => {},
	}
}

export function createClineTelemetryServiceConfig(config: Record<string, unknown> = {}) {
	return {
		enabled: false,
		metadata: {
			extension_version: "test",
			cline_type: "test",
			platform: "test",
			platform_version: "test",
			os_type: "test",
			os_version: "test",
		},
		...config,
	}
}

export function createConfiguredTelemetryHandle(): ConfiguredTelemetryHandle {
	const telemetry = createNoopTelemetry()
	return {
		telemetry,
		flush: async () => {},
		dispose: async () => {},
	}
}

interface ProviderSettingsState {
	providers: Record<string, Record<string, unknown>>
	lastUsedProvider?: string
}

// State is keyed by dataDir so that — like the real file-backed manager —
// two managers constructed for the same directory observe the same providers.
// (Tests isolate by using a unique dataDir per test.)
const providerSettingsStores = new Map<string, ProviderSettingsState>()

export class ProviderSettingsManager {
	private readonly filePath: string
	private readonly state: ProviderSettingsState

	constructor(options?: { filePath?: string; dataDir?: string }) {
		this.filePath = options?.filePath ?? options?.dataDir ?? "<default>"
		let store = providerSettingsStores.get(this.filePath)
		if (!store) {
			store = { providers: {} }
			providerSettingsStores.set(this.filePath, store)
		}
		this.state = store
	}

	getFilePath(): string {
		return this.filePath
	}

	read(): ProviderSettingsState {
		return { providers: { ...this.state.providers }, lastUsedProvider: this.state.lastUsedProvider }
	}

	getProviderSettings(providerId: string): Record<string, unknown> | undefined {
		return this.state.providers[providerId]
	}

	getLastUsedProviderSettings(): Record<string, unknown> | undefined {
		return this.state.lastUsedProvider ? this.state.providers[this.state.lastUsedProvider] : undefined
	}

	saveProviderSettings(settings: Record<string, unknown>, options?: { setLastUsed?: boolean }): ProviderSettingsState {
		const provider = settings.provider
		if (typeof provider !== "string") {
			throw new Error("provider is required")
		}
		this.state.providers[provider] = { ...settings }
		if (options?.setLastUsed !== false) {
			this.state.lastUsedProvider = provider
		}
		return this.read()
	}
}

const WORKOS_TOKEN_PREFIX = "workos:"

export function getProviderAuthStorageId(providerId: string): string | undefined {
	const normalized = providerId.trim().toLowerCase()
	if (normalized === "cline" || normalized === "cline-pass") {
		return "cline"
	}
	if (normalized === "oca" || normalized === "openai-codex") {
		return normalized
	}
	return undefined
}

function formatClineApiKey(accessToken: string): string {
	const token = accessToken.trim()
	return token.toLowerCase().startsWith(WORKOS_TOKEN_PREFIX) ? token : `${WORKOS_TOKEN_PREFIX}${token}`
}

export function getProviderAuthHandler(providerId: string) {
	const storageProviderId = getProviderAuthStorageId(providerId)
	if (!storageProviderId) {
		return undefined
	}
	return {
		providerId,
		storageProviderId,
		getApiKey(settings: Record<string, unknown> | undefined): string | undefined {
			const auth = settings?.auth as { accessToken?: string; apiKey?: string } | undefined
			const accessToken = auth?.accessToken?.trim()
			if (accessToken) {
				return storageProviderId === "cline" ? formatClineApiKey(accessToken) : accessToken
			}
			return (settings?.apiKey as string | undefined)?.trim() || auth?.apiKey?.trim() || undefined
		},
	}
}

export function resolveProviderApiKeyFromSettings(manager: ProviderSettingsManager, providerId: string): string | undefined {
	const handler = getProviderAuthHandler(providerId)
	const storageProviderId = handler?.storageProviderId ?? providerId
	const settings = manager.getProviderSettings(storageProviderId)
	return handler?.getApiKey(settings) ?? ((settings?.apiKey as string | undefined)?.trim() || undefined)
}

export interface ModelCatalogConfig {
	loadLatestOnInit?: boolean
	loadPrivateOnAuth?: boolean
	failOnError?: boolean
	cacheTtlMs?: number
}

function titleCaseFromId(id: string): string {
	return id
		.split(/[-_]/)
		.filter(Boolean)
		.map((part) => part.charAt(0).toUpperCase() + part.slice(1))
		.join(" ")
}

export async function listLocalProviders(
	manager: ProviderSettingsManager,
	options: { isClinePassEnabled?: boolean } = {},
): Promise<{ providers: Array<Record<string, unknown>>; settingsPath: string }> {
	const state = manager.read()
	const providers = Object.entries(MODEL_COLLECTIONS_BY_PROVIDER_ID)
		.map(([id, collection]) => {
			const settings = state.providers[id]?.settings as Record<string, unknown> | undefined
			const provider = collection.provider
			return {
				id,
				name: provider.name ?? titleCaseFromId(id),
				models: Object.keys(collection.models ?? {}).length,
				enabled: Boolean(settings),
				apiKey: settings?.apiKey,
				baseUrl: settings?.baseUrl ?? provider.baseUrl,
				defaultModelId: provider.defaultModelId,
				protocol: settings?.protocol ?? provider.protocol,
				client: settings?.client ?? provider.client,
				capabilities: provider.capabilities,
				authDescription: "This provider uses API keys for authentication.",
				baseUrlDescription: "The base endpoint to use for provider requests.",
			}
		})
		.filter((provider) => options.isClinePassEnabled === true || provider.id !== "cline-pass")
		.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))

	return { providers, settingsPath: manager.getFilePath() }
}

export async function resolveProviderConfig(
	providerId: string,
	_config?: ModelCatalogConfig,
	providerConfig?: { modelId?: string },
) {
	const knownModels = getGeneratedModelsForProvider(providerId)
	const requestedModelId = providerConfig?.modelId?.trim()
	const collection = MODEL_COLLECTIONS_BY_PROVIDER_ID[providerId]
	const manifestDefaultModelId = collection?.provider.defaultModelId
	const defaultModelId =
		manifestDefaultModelId && knownModels[manifestDefaultModelId]
			? manifestDefaultModelId
			: Object.keys(knownModels)[0] || Object.keys(collection?.models ?? {})[0]
	const modelId = requestedModelId && knownModels[requestedModelId] ? requestedModelId : defaultModelId
	return { modelId, knownModels }
}

export interface ClineRecommendedModel {
	id: string
	name: string
	description: string
	tags: string[]
}

export interface ClineRecommendedModelsData {
	recommended: ClineRecommendedModel[]
	free: ClineRecommendedModel[]
}

export const FALLBACK_CLINE_RECOMMENDED_MODELS: ClineRecommendedModelsData = {
	recommended: [
		{
			id: "anthropic/claude-sonnet-4.6",
			name: "Claude Sonnet 4.6",
			description: "Strong coding and agent performance",
			tags: ["NEW"],
		},
	],
	free: [
		{
			id: "z-ai/glm-5",
			name: "GLM 5",
			description: "Remote free",
			tags: [],
		},
	],
}

export async function fetchClineRecommendedModels(_options?: {
	baseUrl?: string
	fetchImpl?: typeof fetch
}): Promise<ClineRecommendedModelsData> {
	return { recommended: [], free: [] }
}

export function createOAuthClientCallbacks() {
	return {}
}

export async function getValidClineCredentials(): Promise<OAuthCredentials | undefined> {
	return undefined
}

export async function loginClineOAuth(): Promise<OAuthCredentials> {
	return {}
}

export async function loginOcaOAuth(): Promise<OAuthCredentials> {
	return {}
}

export async function loginOpenAICodex(): Promise<OAuthCredentials> {
	return {}
}

export { normalizeRuntimeCommandName } from "../../../../sdk/packages/core/src/extensions/config/runtime-commands"
// The real planner, from source: the chat and the CLI must plan `/agent` the
// same way, and a stub would only agree with itself.
export { isAgentCommand, planAgentCommand } from "../../../../sdk/packages/core/src/extensions/tools/team/agent-command"
export { loadConfiguredAgentConfigs } from "../../../../sdk/packages/core/src/extensions/tools/team/configured-agent-config"
export { resolveMessageDisplayRole } from "../../../../sdk/packages/core/src/session/user-run-messages"
