/**
 * The call shapes of the shipped tools, for whoever is generating a template.
 *
 * A model asked to rewrite a prompt template writes example calls into it, and
 * an example is copied far more readily than a schema is read — so an example
 * with the wrong envelope does not just fail to help, it actively teaches the
 * wrong thing to every session that template is then applied to. The generator
 * audits examples against these signatures for exactly that reason, and it can
 * only do that if it has them.
 *
 * The tools are constructed with an executor that throws, because nothing here
 * runs them: `inputSchema` is fixed at construction and is all this needs.
 *
 * Host-contributed tools cannot be built here, so their schemas are restated
 * below and guarded by a test on the host side.
 */

import {
	GENERATE_SOUND_EFFECT_TOOL_INPUT_SCHEMA,
	GENERATE_SOUND_EFFECT_TOOL_NAME,
	SYNTHESIZE_SPEECH_TOOL_INPUT_SCHEMA,
	SYNTHESIZE_SPEECH_TOOL_NAME,
	TRANSCRIBE_AUDIO_TOOL_INPUT_SCHEMA,
	TRANSCRIBE_AUDIO_TOOL_NAME,
} from "../tools/audio-tools";
import {
	DEBUG_SNAPSHOT_TOOL_INPUT_SCHEMA,
	DEBUG_SNAPSHOT_TOOL_NAME,
} from "../tools/debug-snapshot";
import {
	createApplyPatchTool,
	createAskQuestionTool,
	createAwkTool,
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
} from "../tools/definitions";
import {
	GENERATE_ICON_TOOL_INPUT_SCHEMA,
	GENERATE_ICON_TOOL_NAME,
} from "../tools/icon-generation";
import {
	EDIT_IMAGE_TOOL_INPUT_SCHEMA,
	EDIT_IMAGE_TOOL_NAME,
} from "../tools/image-edit";
import {
	GENERATE_IMAGE_TOOL_INPUT_SCHEMA,
	GENERATE_IMAGE_TOOL_NAME,
} from "../tools/image-generation";
import { JEV_TOOL_INPUT_SCHEMA, JEV_TOOL_NAME } from "../tools/jev";
import {
	RENDER_IMAGE_TOOL_INPUT_SCHEMA,
	RENDER_IMAGE_TOOL_NAME,
} from "../tools/render-image";
import { createReadAgentReportTool } from "../tools/team/agent-reports";
import { createAgentsStatusTool } from "../tools/team/agent-status";
import { createLeadAgentTools } from "../tools/team/lead-agent-tools";
import { createSpawnAgentTool } from "../tools/team/spawn-agent-tool";
import { createAgentTeamsTools } from "../tools/team/team-tools";
import {
	TRANSFORM_IMAGE_TOOL_INPUT_SCHEMA,
	TRANSFORM_IMAGE_TOOL_NAME,
} from "../tools/transform-image";
import {
	GENERATE_VIDEO_TOOL_INPUT_SCHEMA,
	GENERATE_VIDEO_TOOL_NAME,
} from "../tools/video-generation";
import {
	summarizeToolCallSignatures,
	type ToolCallSignature,
} from "./prompt-template-review";

const stubExecutor = (() => {
	throw new Error("Tool built for its schema only; not executable.");
}) as never;

/**
 * The host tools' schemas, restated, because this package cannot build them.
 *
 * `check_file`, `ask_lsp`, `switch_to_act_mode`, `browser` and
 * `list_files` are
 * contributed by the VS Code extension. The review script runs here and has no way to reach them,
 * and leaving them out would mean the audit never checked the one tool with a
 * closed set of operations — which is precisely the tool a rewrite was
 * observed to gut. `HOST_TOOL_NAMES` in the shipped-templates test is the same
 * compromise for the same reason.
 *
 * A test in `apps/vscode` asserts these match the real schemas, so the copy
 * cannot drift without something failing.
 */
export const HOST_TOOL_INPUT_SCHEMAS: readonly {
	name: string;
	inputSchema: unknown;
}[] = [
	// `generate_image` is contributed by the host like the rest of these, but
	// its schema lives here, so it is imported rather than restated -- there is
	// nothing for it to drift from.
	{
		name: GENERATE_IMAGE_TOOL_NAME,
		inputSchema: GENERATE_IMAGE_TOOL_INPUT_SCHEMA,
	},
	{
		name: EDIT_IMAGE_TOOL_NAME,
		inputSchema: EDIT_IMAGE_TOOL_INPUT_SCHEMA,
	},
	{
		name: GENERATE_ICON_TOOL_NAME,
		inputSchema: GENERATE_ICON_TOOL_INPUT_SCHEMA,
	},
	{
		name: RENDER_IMAGE_TOOL_NAME,
		inputSchema: RENDER_IMAGE_TOOL_INPUT_SCHEMA,
	},
	{
		name: TRANSFORM_IMAGE_TOOL_NAME,
		inputSchema: TRANSFORM_IMAGE_TOOL_INPUT_SCHEMA,
	},
	{
		name: TRANSCRIBE_AUDIO_TOOL_NAME,
		inputSchema: TRANSCRIBE_AUDIO_TOOL_INPUT_SCHEMA,
	},
	{
		name: SYNTHESIZE_SPEECH_TOOL_NAME,
		inputSchema: SYNTHESIZE_SPEECH_TOOL_INPUT_SCHEMA,
	},
	{
		name: GENERATE_SOUND_EFFECT_TOOL_NAME,
		inputSchema: GENERATE_SOUND_EFFECT_TOOL_INPUT_SCHEMA,
	},
	{
		name: GENERATE_VIDEO_TOOL_NAME,
		inputSchema: GENERATE_VIDEO_TOOL_INPUT_SCHEMA,
	},
	// Likewise `jev`: host-contributed, schema defined in core.
	{
		name: JEV_TOOL_NAME,
		inputSchema: JEV_TOOL_INPUT_SCHEMA,
	},
	{
		name: DEBUG_SNAPSHOT_TOOL_NAME,
		inputSchema: DEBUG_SNAPSHOT_TOOL_INPUT_SCHEMA,
	},
	{
		name: "check_file",
		inputSchema: {
			type: "object",
			properties: { paths: { type: "array", items: { type: "string" } } },
			required: ["paths"],
		},
	},
	{
		name: "ask_lsp",
		inputSchema: {
			type: "object",
			properties: {
				operation: {
					type: "string",
					enum: [
						"definition",
						"references",
						"implementations",
						"type_definition",
						"hover",
						"document_symbols",
						"workspace_symbols",
						"callers",
					],
				},
				path: { type: "string" },
				symbol: { type: "string" },
				line: { type: "number" },
				character: { type: "number" },
			},
			required: ["operation"],
		},
	},
	{
		name: "switch_to_act_mode",
		inputSchema: { type: "object", properties: {} },
	},
	{
		name: "list_files",
		inputSchema: {
			type: "object",
			properties: {
				path: { type: "string" },
				pattern: { type: "string" },
				max_results: { type: "number" },
			},
			required: [],
		},
	},
	{
		name: "browser",
		inputSchema: {
			type: "object",
			properties: {
				action: {
					type: "string",
					enum: [
						"open",
						"snapshot",
						"click",
						"type",
						"scroll_down",
						"scroll_up",
						"close",
						"list_browsers",
					],
				},
				browser: { type: "string" },
				url: { type: "string" },
				ref: { type: "string" },
				coordinate: { type: "string" },
				text: { type: "string" },
			},
			required: ["action"],
		},
	},
];

let cached: ToolCallSignature[] | undefined;

export function getShippedToolCallSignatures(): readonly ToolCallSignature[] {
	if (cached) {
		return cached;
	}
	// Each factory takes only the slice of config it uses, and none of the
	// slices overlap, so an empty one is what they all accept. Nothing here
	// depends on a value: a schema is fixed at construction.
	const config = {};
	cached = summarizeToolCallSignatures([
		createReadFilesTool(stubExecutor, config),
		createSearchTool(stubExecutor, config),
		createGrepTool(stubExecutor, config),
		createSedTool(stubExecutor, config),
		createAwkTool(stubExecutor, config),
		createExtractDocumentTool(stubExecutor, config),
		createShellTool(stubExecutor, config),
		createWebFetchTool(stubExecutor, config),
		createEditorTool(stubExecutor, config),
		createApplyPatchTool(stubExecutor, config),
		createSkillsTool(stubExecutor, config),
		createAskQuestionTool(stubExecutor),
		createSubmitAndExitTool(stubExecutor, config),
		createSpawnAgentTool({ configProvider: {} as never }),
		// The lead's tools over its agents. Built for their schemas only: the
		// session id is never read until a tool runs.
		createReadAgentReportTool(),
		createAgentsStatusTool({ sessionId: "" }),
		...createLeadAgentTools({ sessionId: "" }),
		...createAgentTeamsTools({
			runtime: {} as never,
			requesterId: "lead",
			teammateConfigProvider: {} as never,
		}),
		...HOST_TOOL_INPUT_SCHEMAS,
	]);
	return cached;
}
