import * as path from "node:path"
export const E2E_REGISTERED_MOCK_ENDPOINTS = {
	"/api/v1": {
		GET: [
			"/generation",
			"/ai/cline/models",
			"/ai/cline/recommended-models",
			"/organizations/{orgId}/balance",
			"/organizations/{orgId}/members/{memberId}/usages",
			"/organizations/{orgId}/api-keys",
			"/organizations/{orgId}/remote-config",
			"/users/me",
			"/users/me/featurebase-token",
			"/users/{userId}/balance",
			"/users/{userId}/usages",
			"/users/{userId}/payments",
		],
		POST: ["/chat/completions", "/auth/token", "/auth/register", "/users/me/budget/request"],
		PUT: ["/users/active-account"],
	},
	"/.test": {
		GET: [],
		POST: ["/auth", "/setUserBalance", "/setUserHasOrganization", "/setOrgBalance", "/setSpendLimitExceeded"],
		PUT: [],
	},
	"/health": {
		POST: [],
		GET: ["/", "/ping"],
		PUT: [],
	},
}

/**
 * Structured `editor` tool call streamed in response to the `edit_request`
 * prompt. The mock server streams it as OpenAI-format
 * `choices[].delta.tool_calls[]` deltas followed by
 * `finish_reason: "tool_calls"`, which is the only tool-call syntax the SDK
 * runtime executes.
 *
 * The `path` is workspace-relative; the SDK editor executor resolves relative
 * paths against the session cwd, which is the first workspace folder in both
 * the single-root and multi-root e2e workspaces (`fixtures/workspace`).
 */
/**
 * The read that has to come before the edit.
 *
 * The SDK's editor refuses a text-matched edit to a file nothing has read in
 * this session -- "editing a file sight-unseen is the same mistake at a coarser
 * grain" -- so a mock that jumps straight to `editor` gets a refusal instead of
 * an edit, and the ask row the test waits for never appears.
 */
export const E2E_MOCK_READ_TOOL_CALL = {
	id: "call_e2e_read_1",
	name: "read_files",
	arguments: {
		files: [{ path: "test.ts" }],
	},
}

export const E2E_MOCK_EDITOR_TOOL_CALL = {
	id: "call_e2e_edit_1",
	name: "editor",
	arguments: {
		path: "test.ts",
		old_text: 'export const name = "john"',
		new_text: 'export const name = "cline"',
	},
}

/**
 * The multi-root probe: one tool call per turn into the second folder of
 * `multiroots.code-workspace`, by absolute path, while the session's cwd is
 * the first. The test reads what each call returned from the recorded
 * requests, so it says what works across roots rather than assuming it.
 */
const SECOND_ROOT = path.resolve(__dirname, "..", "workspace_2")
export const MULTIROOT_PROBE_CREATED_FILE = path.join(SECOND_ROOT, "created-by-multiroot-probe.txt")
export const E2E_MULTIROOT_PROBE_TOOL_CALLS = [
	{ id: "call_mr_read", name: "read_files", arguments: { files: [{ path: path.join(SECOND_ROOT, "README.md") }] } },
	{ id: "call_mr_list", name: "list_files", arguments: { path: SECOND_ROOT } },
	{
		id: "call_mr_create",
		name: "editor",
		arguments: { path: MULTIROOT_PROBE_CREATED_FILE, new_text: "written by the multi-root probe\n" },
	},
] as const

/** Windows PowerShell diagnostic executed by the real background shell tool. */
export const E2E_MOCK_POWERSHELL_TOOL_CALL = {
	id: "call_e2e_powershell_1",
	name: "run_commands",
	arguments: {
		commands: [
			"Write-Output ('VERSION=' + $PSVersionTable.PSVersion); Write-Output ('PSHOME=' + $PSHOME); Write-Output 'UNICODE=中文'",
		],
	},
}

const edit_request_complete = `I successfully replaced "john" with "cline" in the test.ts file. The change has been completed and the file now contains:

\`\`\`typescript
export const name = "cline"
\`\`\`

The change has been applied and saved to the file.`

export const E2E_MOCK_API_RESPONSES = {
	DEFAULT: "Hello! I'm a mock Cline API response.",
	MULTIROOT_PROBE_STEP: "Multi-root probe, next step.",
	MULTIROOT_PROBE_DONE: "MULTIROOT_PROBE_DONE",
	CHECKPOINT_REBUILD_PROBE: "Checkpoint rebuild probe remains in flight while settings change.",
	CHECKPOINT_QUEUED: "Queued message answered after the checkpoint probe.",
	CHECKPOINT_FOLLOWUP: "Checkpoint-enabled follow-up reached the rebuilt session.",
	/** Assistant text streamed before the structured editor tool call. */
	/** Assistant text streamed before the read that the edit depends on. */
	EDIT_REQUEST_READ_LEAD_IN: `Let me read test.ts before I change it.`,
	EDIT_REQUEST_LEAD_IN: `I'll replace "john" with "cline" in the test.ts file.`,
	/** Turn-ending text streamed after the SDK reports the editor tool result. */
	EDIT_REQUEST_COMPLETE: edit_request_complete,
	POWERSHELL_REQUEST_LEAD_IN: "I'll inspect the PowerShell process used for background execution.",
	POWERSHELL_REQUEST_COMPLETE: "PowerShell background execution diagnostic completed.",
	/** Replies to the hooks e2e probe depending on whether the run-start hook's injected context reached the model request. */
	HOOK_CONTEXT_RECEIVED: "Hook context received: the codename is ZEBRA-7.",
	HOOK_CONTEXT_MISSING: "Hook context missing from the model request.",
}

export const E2E_MOCK_CLINE_RECOMMENDED_MODELS = {
	free: [
		{
			id: "z-ai/glm-5",
			name: "z-ai/glm-5",
			description: "Free model for e2e onboarding",
			tags: [],
		},
	],
	recommended: [
		{
			id: "anthropic/claude-sonnet-4.6",
			name: "anthropic/claude-sonnet-4.6",
			description: "Recommended model for e2e onboarding",
			tags: ["BEST"],
		},
	],
}

export const E2E_MOCK_CLINE_MODELS = [
	{
		id: "z-ai/glm-5",
		name: "z-ai/glm-5",
		description: "Free model for e2e onboarding",
		context_length: 131_072,
		top_provider: {
			max_completion_tokens: 8_192,
			context_length: 131_072,
			is_moderated: false,
		},
		architecture: {
			modality: "text->text",
		},
		pricing: {
			prompt: "0",
			completion: "0",
		},
		supported_parameters: [],
	},
	{
		id: "anthropic/claude-sonnet-4.6",
		name: "anthropic/claude-sonnet-4.6",
		description: "Recommended model for e2e onboarding",
		context_length: 200_000,
		top_provider: {
			max_completion_tokens: 64_000,
			context_length: 200_000,
			is_moderated: false,
		},
		architecture: {
			modality: "text->text",
		},
		pricing: {
			prompt: "0.000003",
			completion: "0.000015",
			input_cache_read: "0.0000003",
			input_cache_write: "0.00000375",
		},
		supported_parameters: ["include_reasoning"],
	},
]
