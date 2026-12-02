/**
 * Default Tools
 *
 * This module provides a set of configurable default tools for agents.
 */

// Zod Utilities
export { validateWithZod, zodToJsonSchema } from "@cline/shared";
export {
	createPlanModeCommandGuardExtension,
	PLAN_MODE_COMMAND_GUARD_EXTENSION_NAME,
	type PlanModeCommandGuardOptions,
} from "./command-guard-extension";
// Constants
export { ALL_DEFAULT_TOOL_NAMES, DefaultToolNames } from "./constants";
// AgentTool Definitions
export {
	createApplyPatchTool,
	createAskQuestionTool,
	createAwkTool,
	createDefaultTools,
	createEditorTool,
	createExtractDocumentTool,
	createGrepTool,
	createReadFilesTool,
	createSearchTool,
	createSedTool,
	createShellTool,
	createSkillsTool,
	createSubmitAndExitTool,
	createWebFetchTool,
	readFileRequestsFrom,
} from "./definitions";
// Built-in Executors
export {
	type ApplyPatchExecutorOptions,
	type AwkExecutorOptions,
	CommandExitError,
	CommandSpawnError,
	CommandTerminationError,
	computePatchChanges,
	createApplyPatchExecutor,
	createAwkExecutor,
	createDefaultExecutors,
	createDefaultShellExecutor,
	createDocumentExtractExecutor,
	createEditorExecutor,
	createFileReadExecutor,
	createGrepExecutor,
	createReadReceipts,
	createSearchExecutor,
	createSedExecutor,
	createShellExecutor,
	createWebFetchExecutor,
	DEFAULT_EXTRACTION_DIR,
	type DefaultExecutorsOptions,
	DOCUMENT_EXTENSIONS,
	type DocumentExtractExecutorOptions,
	type EditorExecutorOptions,
	type FileReadExecutorOptions,
	type GrepExecutorOptions,
	PATCH_MARKERS,
	PatchActionType,
	type PatchFileChange,
	type ReadReceipts,
	RunCommandExecutionController,
	type RunningCommandRegistration,
	type SearchExecutorOptions,
	type SedExecutorOptions,
	type ShellExecutorOptions,
	type WebFetchExecutorOptions,
} from "./executors/index";
export {
	MAX_COMMAND_OUTPUT_CHARS,
	MAX_READ_REFUSAL_CHARS,
	truncateCommandOutput,
} from "./executors/output-limits";
export {
	DEFAULT_MODEL_TOOL_ROUTING_RULES,
	resolveToolRoutingConfig,
	type ToolRoutingRule,
} from "./model-tool-routing";
// Presets
export {
	createDefaultToolsWithPreset,
	createToolPoliciesWithPreset,
	resolveToolPresetName,
	type ToolPolicyPresetName,
	type ToolPresetName,
	ToolPresets,
} from "./presets";
// QA credentials: named secrets a command can ask for, kept out of the model's
// context and masked back out of everything it reads.
export {
	commandText,
	createSecretRedactor,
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
} from "./qa-credentials";
export {
	type BuiltinToolAvailabilityContext,
	getCoreAcpToolNames,
	getCoreBuiltinToolCatalog,
	getCoreDefaultEnabledToolIds,
	getCoreHeadlessToolNames,
	isCoreBuiltinToolAvailable,
	isSkillsToolAvailable,
	resolveCoreSelectedToolIds,
	resolveToolClientType,
	type ToolCatalogEntry,
	type ToolClientType,
} from "./runtime";
// Schemas
export {
	type ApplyPatchInput,
	ApplyPatchInputSchema,
	type AskQuestionInput,
	AskQuestionInputSchema,
	AwkInputSchema,
	type AwkToolInput,
	type EditFileInput,
	EditFileInputSchema,
	type ExtractDocumentInput,
	ExtractDocumentInputSchema,
	type FetchWebContentInput,
	FetchWebContentInputSchema,
	GrepInputSchema,
	type GrepToolInput,
	type ReadFileRequest,
	ReadFileRequestSchema,
	type ReadFilesInput,
	ReadFilesInputSchema,
	type RunCommandsInput,
	RunCommandsInputSchema,
	RunCommandsToolInputSchema,
	type SearchCodebaseInput,
	SearchCodebaseInputSchema,
	SedInputSchema,
	type SedToolInput,
	type SkillsInput,
	SkillsInputSchema,
	type StructuredCommandInput,
	StructuredCommandInputSchema,
	type SubmitInput,
	SubmitInputSchema,
	type WebFetchRequest,
	WebFetchRequestSchema,
} from "./schemas";
// Reading a `task_progress` checklist: an old conversation's, imported onto
// the board on resume, and one a model still sends out of habit.
export {
	buildTaskProgressState,
	findLatestTaskProgress,
	parseTaskProgress,
	readTaskProgress,
	TASK_PROGRESS_PARAM,
	type TaskProgressItem,
	type TaskProgressState,
} from "./task-progress";
export { TEAM_TOOL_NAMES } from "./team/team-tools";
// Types
export type {
	ApplyPatchExecutor,
	AskQuestionExecutor,
	AwkExecutor,
	CreateDefaultToolsOptions,
	DefaultToolName,
	DefaultToolsConfig,
	EditorExecutor,
	FileReadExecutor,
	GrepExecutor,
	SearchExecutor,
	SedExecutor,
	SemanticSearchExecutor,
	ShellExecutionOptions,
	ShellExecutor,
	SkillsExecutor,
	SkillsExecutorSkillMetadata,
	SkillsExecutorWithMetadata,
	ToolExecutors,
	ToolOperationResult,
	VerifySubmitExecutor,
	WebFetchExecutor,
} from "./types";

// =============================================================================
// Convenience: Create Tools with Built-in Executors
// =============================================================================

import { type AgentTool, getDefaultShell } from "@cline/shared";
import { createDefaultTools } from "./definitions";
import {
	createDefaultExecutors,
	type DefaultExecutorsOptions,
} from "./executors/index";
import type { CreateDefaultToolsOptions, ToolExecutors } from "./types";
import { confineFileWrites, createWriteConfinement } from "./write-confinement";

/**
 * Options for creating default tools with built-in executors
 */
export interface CreateBuiltinToolsOptions
	extends Omit<CreateDefaultToolsOptions, "executors"> {
	/**
	 * Configuration for the built-in executors. `bash.shell` is used when the
	 * top-level `shell` option is not set; the top-level option takes precedence.
	 */
	executorOptions?: DefaultExecutorsOptions;
	/**
	 * Confined sessions: the folders the editor, `apply_patch` and an in-place
	 * `sed` may write (with the temp folder), the same as the launcher gives
	 * the session's commands. Unset, file tools write where they are asked.
	 */
	writeRoots?: readonly string[];
	/**
	 * Optional executor overrides/additions for tools without built-ins.
	 * An overriding `bash` executor replaces the built-in one wholesale: it
	 * decides its own shell, and the resolved `shell` option only shapes the
	 * run_commands description. Overriders must honor that shell themselves
	 * to keep the description truthful.
	 */
	executors?: Partial<ToolExecutors>;
}

/**
 * Create default tools with built-in Node.js executors
 *
 * This is a convenience function that creates the default tools with
 * working implementations using Node.js built-in modules.
 *
 * @example
 * ```typescript
 * import { Agent, createBuiltinTools } from "@cline/core"
 *
 * const tools = createBuiltinTools({
 *   cwd: "/path/to/project",
 *   enableBash: true,
 *   enableWebFetch: false, // Disable web fetching
 *   executorOptions: {
 *     bash: { timeoutMs: 60000 },
 *   },
 * })
 *
 * const agent = new Agent({
 *   providerId: "anthropic",
 *   modelId: "claude-sonnet-4-20250514",
 *   systemPrompt: "You are a coding assistant.",
 *   tools,
 * })
 * ```
 */
export function createBuiltinTools(
	options: CreateBuiltinToolsOptions = {},
): AgentTool[] {
	const {
		executorOptions = {},
		executors: executorOverrides,
		writeRoots,
		...toolsConfig
	} = options;
	// The top-level shell is the public tool configuration and takes precedence
	// over the legacy executor-specific location. Resolve it once so prompting
	// and execution cannot disagree.
	const shell =
		toolsConfig.shell ??
		executorOptions.bash?.shell ??
		getDefaultShell(process.platform);
	const resolvedExecutorOptions: DefaultExecutorsOptions = {
		...executorOptions,
		bash: {
			...executorOptions.bash,
			shell,
		},
		// The reader resolves a relative path against the workspace, like every
		// other tool here, rather than against wherever the process happens to
		// have been started. Threaded here because this is the one place that
		// knows both: an explicit `fileRead.cwd` still wins, for an embedder
		// pointing the reader somewhere of its own.
		fileRead: {
			...(toolsConfig.cwd ? { cwd: toolsConfig.cwd } : {}),
			// So a binary document is pointed at the tool only when there is one.
			documentReader: toolsConfig.enableExtractDocument === true,
			...executorOptions.fileRead,
		},
	};

	const merged = {
		...createDefaultExecutors(resolvedExecutorOptions),
		...(executorOverrides ?? {}),
	};
	const executors = writeRoots?.length
		? confineFileWrites(merged, createWriteConfinement(writeRoots))
		: merged;

	return createDefaultTools({
		...toolsConfig,
		shell,
		executors,
	});
}
