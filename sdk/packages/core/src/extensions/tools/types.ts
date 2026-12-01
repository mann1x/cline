/**
 * Types for Default Tools
 *
 * Type definitions for executors, configuration, and results.
 */

import type {
	AgentToolContext,
	ImageContent,
	ITelemetryService,
	TextContent,
} from "@cline/shared";
import type { SedFileOutcome } from "./executors/sed";
import type { QaCredential } from "./qa-credentials";
import type { CommandInputWriter } from "./running-commands";
import type {
	ApplyPatchInput,
	AwkToolInput,
	EditFileInput,
	ExtractDocumentInput,
	GrepToolInput,
	ReadFileRequest,
	SedToolInput,
	StructuredCommandInput,
} from "./schemas";

// =============================================================================
// Tool Result Types
// =============================================================================

/**
 * Result from a single tool operation
 */
export interface ToolOperationResult {
	/** The query/input that was executed */
	query: string;
	/** The result content (if successful) */
	result: unknown;
	/** Error message (if failed) */
	error?: string;
	/** Whether the operation succeeded */
	success: boolean;
	/** Duration in MS */
	duration?: number;
	/**
	 * Something about a successful result the model would otherwise misread,
	 * kept out of `result` so the output stays exactly what the tool produced.
	 */
	note?: string;
}

export type FileReadResultContent = string | Array<TextContent | ImageContent>;

// =============================================================================
// Executor Interfaces
// =============================================================================

/**
 * Executor for reading files
 *
 * @param request - File path and optional inclusive line range to read
 * @param context - Tool execution context
 * @returns The file content as a string
 */
export type FileReadExecutor = (
	request: ReadFileRequest,
	context: AgentToolContext,
) => Promise<FileReadResultContent>;

/**
 * Executor for searching the codebase
 *
 * @param query - Regex pattern to search for
 * @param cwd - Current working directory for the search
 * @param context - Tool execution context
 * @returns Search results as a formatted string
 */
/** Per-call overrides for one search, on top of the executor's defaults. */
export interface SearchQueryOptions {
	/** Lines shown either side of a match. */
	contextLines?: number;
	/**
	 * Matches reported per file. One by default, which answers "which files
	 * mention this" and cannot answer "how many times, and where".
	 */
	maxPerFile?: number;
}

export type SearchExecutor = (
	query: string,
	cwd: string,
	context: AgentToolContext,
	options?: SearchQueryOptions,
) => Promise<string>;

/**
 * Search of the workspace's code by meaning, for `search_codebase`'s
 * `mode: "semantic"`. A host supplies it only where the workspace is indexed:
 * its presence is what adds the mode to the tool.
 */
export interface SemanticSearchExecutor {
	/**
	 * Asked once, when a session's tools are built: whether this folder is
	 * indexed. One host serves many workspaces, so the answer is per folder.
	 */
	available(cwd: string): boolean;
	search(
		query: string,
		cwd: string,
		context: AgentToolContext,
		options?: SemanticSearchOptions,
	): Promise<string>;
}

export interface SemanticSearchOptions {
	/**
	 * Read a file of the folder as the caller sees it, by absolute path. A
	 * delegated agent works on its own copy: the lines a passage is on are the
	 * lines of that copy, not of the lead's file.
	 */
	readFile?: (absolutePath: string) => Promise<string | undefined>;
}

/**
 * Per-call execution options for a shell executor.
 */

export interface ShellExecutionOptions {
	/**
	 * Environment for this command and no other.
	 *
	 * Separate from the executor's own `env` because it carries QA credentials,
	 * which are scoped to the single command that asked for them. An executor
	 * that cannot honour per-command environment -- a persistent terminal, where
	 * anything exported outlives the command -- must not silently ignore this;
	 * see the VS Code `run_commands` tool, which routes such a command to a
	 * child process instead.
	 */
	env?: Record<string, string>;
	/**
	 * Names to strip from the inherited environment before `env` is applied.
	 *
	 * Without this the gate is decorative wherever the host itself holds the
	 * secret: the CLI is started with `QA_PASSWORD` exported, `spawn` inherits
	 * the parent environment, and every command in the run sees it whether it
	 * asked or not. Withholding the declared names and re-adding only the ones a
	 * command asked for gives that host the same guarantee as one with a secret
	 * store.
	 */
	withhold?: readonly string[];
}

/**
 * Executor for running shell commands
 *
 * @param command - Shell command to execute
 * @param cwd - Current working directory for execution
 * @param context - Tool execution context
 * @param options - Per-call options, currently the command's own environment
 * @returns Command output (stdout)
 */
/**
 * The context `run_commands` gives its executor. `commandInput` is offered when
 * the caller can pass input to the running command (running-commands.ts): an
 * executor that keeps the command's input open calls it once the process has
 * started; one that cannot leaves it alone. It rides on the context, not the
 * per-call options, so an executor that knows nothing of it is called exactly
 * as before.
 */
export type ShellToolContext = AgentToolContext & {
	commandInput?: (writer: CommandInputWriter) => void;
};

export type ShellExecutor = (
	command: string | StructuredCommandInput,
	cwd: string,
	context: AgentToolContext,
	options?: ShellExecutionOptions,
) => Promise<string>;

/**
 * Executor for fetching web content
 *
 * @param url - URL to fetch
 * @param prompt - Analysis prompt for the content
 * @param context - Tool execution context
 * @returns Analyzed/extracted content
 */
export type WebFetchExecutor = (
	url: string,
	prompt: string,
	context: AgentToolContext,
) => Promise<string>;

/**
 * Executor for editing files
 *
 * @param input - Editor command input
 * @param cwd - Current working directory for filesystem operations
 * @param context - Tool execution context
 * @returns A formatted operation result string
 */
export type EditorExecutor = (
	input: EditFileInput,
	cwd: string,
	context: AgentToolContext,
) => Promise<string>;

/**
 * Executor for the in-process `grep`.
 *
 * Read-only, so there is no write guard to satisfy — but it does record what it
 * read, which is why it belongs to the same executor set as the editor rather
 * than being constructed wherever it is called.
 *
 * @param input - grep command input
 * @param cwd - Current working directory; paths are resolved against it
 * @param context - Tool execution context
 */
export type GrepExecutor = (
	input: GrepToolInput,
	cwd: string,
	context: AgentToolContext,
) => Promise<string>;

/**
 * Executor for the in-process `sed`.
 *
 * `in_place: true` writes, so it takes the same read receipt the editor takes:
 * a file the model has not read is not a file it may rewrite.
 *
 * @param input - sed command input
 * @param cwd - Current working directory; paths are resolved against it
 * @param context - Tool execution context
 */
export type SedExecutor = (
	input: SedToolInput,
	cwd: string,
	context: AgentToolContext,
) => Promise<SedFileOutcome[]>;

/**
 * Executor for the in-process `awk`.
 *
 * Read-only by construction — output redirection, pipes and `getline` are all
 * refused — so, like grep, it records reads and guards no writes.
 *
 * @param input - awk command input
 * @param cwd - Current working directory; paths are resolved against it
 * @param context - Tool execution context
 */
export type AwkExecutor = (
	input: AwkToolInput,
	cwd: string,
	context: AgentToolContext,
) => Promise<string>;

/**
 * Executor for `extract_document`: a document to markdown or text, its
 * pictures written as files. Returns image parts too when `images: "inline"`.
 */
export type ExtractDocumentExecutor = (
	input: ExtractDocumentInput,
	cwd: string,
	context: AgentToolContext,
) => Promise<FileReadResultContent>;

/**
 * Executor for apply_patch operations
 *
 * @param input - apply_patch command payload
 * @param cwd - Current working directory for filesystem operations
 * @param context - Tool execution context
 * @returns A formatted operation result string
 */
export type ApplyPatchExecutor = (
	input: ApplyPatchInput,
	cwd: string,
	context: AgentToolContext,
) => Promise<string>;

/**
 * Executor for invoking configured skills
 *
 * @param skill - Skill name to invoke
 * @param args - Optional arguments for the skill
 * @param context - Tool execution context
 * @returns Skill loading/invocation result
 */
export type SkillsExecutor = (
	skill: string,
	args: string | undefined,
	context: AgentToolContext,
) => Promise<string>;

/**
 * Executor for asking a single follow-up question with selectable options
 *
 * @param question - Single clarifying question for the user
 * @param options - 2-5 selectable answer options
 * @param context - Tool execution context
 * @returns Executor-specific result payload
 */
export type AskQuestionExecutor = (
	question: string,
	options: string[],
	context: AgentToolContext,
) => Promise<string>;

/**
 * Skill metadata exposed by SkillsExecutor for clients/UI
 */
export interface SkillsExecutorSkillMetadata {
	/** Normalized skill id (usually lowercased name) */
	id: string;
	/** Display name for the skill */
	name: string;
	/** Optional short description */
	description?: string;
	/** True when configured but intentionally disabled */
	disabled: boolean;
}

/**
 * A callable executor that can also expose configured skill metadata.
 */
export interface SkillsExecutorWithMetadata {
	(
		skill: string,
		args: string | undefined,
		context: AgentToolContext,
	): Promise<string>;
	configuredSkills?: SkillsExecutorSkillMetadata[];
}

/**
 * Executor for verifying a user's response to a question
 *
 * @param summary - Summary of the solution ans steps taken
 * @param verified - Boolean indicating if the solution has been verified
 * @param context - Tool execution context
 * @returns Executor-specific result payload
 */
export type VerifySubmitExecutor = (
	summary: string,
	verified: boolean,
	context: AgentToolContext,
) => Promise<string>;

/**
 * Collection of all tool executors
 */
export interface ToolExecutors {
	/** File reading implementation */
	readFile?: FileReadExecutor;
	/** Codebase search implementation */
	search?: SearchExecutor;
	/** Code search by meaning; adds `mode: "semantic"` to search_codebase */
	semanticSearch?: SemanticSearchExecutor;
	/** Shell command execution implementation */
	bash?: ShellExecutor;
	/** Web content fetching implementation */
	webFetch?: WebFetchExecutor;
	/** Filesystem editor implementation */
	editor?: EditorExecutor;
	/** In-process grep implementation */
	grep?: GrepExecutor;
	/** In-process sed implementation */
	sed?: SedExecutor;
	/** In-process awk implementation */
	awk?: AwkExecutor;
	/** Document to text/markdown, pictures to files */
	extractDocument?: ExtractDocumentExecutor;
	/** Apply patch implementation */
	applyPatch?: ApplyPatchExecutor;
	/** Skill invocation implementation */
	skills?: SkillsExecutorWithMetadata;
	/** Follow-up question implementation */
	askQuestion?: AskQuestionExecutor;
	/** Final submission implementation */
	submit?: VerifySubmitExecutor;
}

// =============================================================================
// Tool Configuration
// =============================================================================

/**
 * Names of available default tools
 */
export type DefaultToolName =
	| "read_files"
	| "search_codebase"
	| "run_commands"
	| "fetch_web_content"
	| "apply_patch"
	| "editor"
	| "grep"
	| "sed"
	| "awk"
	| "extract_document"
	| "skills"
	| "ask_question"
	| "submit_and_exit";

/**
 * Configuration for enabling/disabling default tools
 */
export interface DefaultToolsConfig {
	/**
	 * QA credentials available to `run_commands`, from the host's secret store.
	 * A function when the set can change while a session runs.
	 */
	qaCredentials?: readonly QaCredential[] | (() => readonly QaCredential[]);

	/**
	 * Host telemetry service, injected at tool construction time. Tools that
	 * emit operational telemetry (e.g. run_commands timeouts) close over this
	 * service. It is a live host object and must never travel on the per-call
	 * AgentToolContext, which crosses process boundaries over JSON IPC.
	 */
	telemetry?: ITelemetryService;

	/**
	 * Enable the read_files tool
	 * @default true
	 */
	enableReadFiles?: boolean;

	/**
	 * Enable the search_codebase tool
	 * @default true
	 */
	enableSearch?: boolean;

	/**
	 * Enable the run_commands tool
	 * @default true
	 */
	enableBash?: boolean;

	/**
	 * Enable the fetch_web_content tool
	 * @default true
	 */
	enableWebFetch?: boolean;

	/**
	 * Enable the apply_patch tool
	 * @default true
	 */
	enableApplyPatch?: boolean;

	/**
	 * Enable the editor tool
	 * @default true
	 */
	enableEditor?: boolean;

	/**
	 * Enable the grep tool
	 * @default true
	 */
	enableGrep?: boolean;

	/**
	 * Enable the sed tool
	 * @default true
	 */
	enableSed?: boolean;

	/**
	 * Enable the awk tool
	 * @default true
	 */
	enableAwk?: boolean;

	/**
	 * Enable the extract_document tool. Off unless asked for: it is a niche
	 * reader, and a session pays for its schema on every request.
	 * @default false
	 */
	enableExtractDocument?: boolean;

	/**
	 * Enable the skills tool
	 * @default true
	 */
	enableSkills?: boolean;

	/**
	 * Enable the ask_followup_question tool
	 * @default true
	 */
	enableAskQuestion?: boolean;

	/**
	 * Enable the submit_and_exit tool
	 * @default false
	 */
	enableSubmitAndExit?: boolean;

	/**
	 * Current working directory for tools that need it
	 */
	cwd?: string;

	/**
	 * Shell executable (name or full path) the run_commands executor will use.
	 * The tool description tells the model which shell syntax to write, so this
	 * must match the shell configured on the executor.
	 * @default getDefaultShell(process.platform) — "/bin/bash" on Unix, "powershell" on Windows
	 */
	shell?: string;

	/**
	 * Timeout for file read operations in milliseconds
	 * @default 10000
	 */
	fileReadTimeoutMs?: number;

	/**
	 * Timeout for bash command execution in milliseconds
	 * @default 30000
	 */
	bashTimeoutMs?: number;

	/**
	 * Timeout for web fetch operations in milliseconds
	 * @default 30000
	 */
	webFetchTimeoutMs?: number;

	/**
	 * Timeout for search operations in milliseconds
	 * @default 30000
	 */
	searchTimeoutMs?: number;

	/**
	 * Timeout for apply_patch operations in milliseconds
	 * @default 30000
	 */
	applyPatchTimeoutMs?: number;

	/**
	 * Timeout for editor operations in milliseconds
	 * @default 30000
	 */
	editorTimeoutMs?: number;

	/**
	 * Timeout for the grep / sed / awk tools, in milliseconds.
	 *
	 * One value for all three: they are the same kind of work — a pattern over
	 * a set of local files — and splitting it into three knobs would invite a
	 * host to set one and leave the others at a default it did not choose.
	 *
	 * @default 30000
	 */
	textToolsTimeoutMs?: number;

	/**
	 * Timeout for extract_document, in milliseconds. Long, because a
	 * several-hundred-page PDF with pictures is minutes of work, and each
	 * scanned page read by a vision model is a request.
	 *
	 * @default 600000
	 */
	extractDocumentTimeoutMs?: number;

	/**
	 * Timeout for skills operations in milliseconds
	 * @default 15000
	 */
	skillsTimeoutMs?: number;

	/**
	 * Timeout for submit_and_exit operations in milliseconds
	 * @default 15000
	 */
	submitTimeoutMs?: number;
}

/**
 * Options for creating default tools
 */
export interface CreateDefaultToolsOptions extends DefaultToolsConfig {
	/**
	 * Executor implementations for the tools
	 * Only tools with provided executors will be available
	 */
	executors: ToolExecutors;
}
