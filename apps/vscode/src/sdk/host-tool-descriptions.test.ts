import {
	ASK_LSP_OPERATIONS,
	ASK_LSP_TOOL_DESCRIPTION,
	ASK_LSP_TOOL_INPUT_SCHEMA,
	ASK_LSP_TOOL_NAME,
	BROWSER_ACTIONS,
	BROWSER_TOOL_DESCRIPTION,
	BROWSER_TOOL_INPUT_SCHEMA,
	BROWSER_TOOL_NAME,
	DEBUG_SNAPSHOT_TOOL_DESCRIPTION,
	DEBUG_SNAPSHOT_TOOL_NAME,
	EDIT_IMAGE_TOOL_DESCRIPTION,
	EDIT_IMAGE_TOOL_NAME,
	GENERATE_ICON_TOOL_DESCRIPTION,
	GENERATE_ICON_TOOL_NAME,
	GENERATE_IMAGE_TOOL_DESCRIPTION,
	GENERATE_IMAGE_TOOL_NAME,
	GENERATE_SOUND_EFFECT_TOOL_DESCRIPTION,
	GENERATE_SOUND_EFFECT_TOOL_NAME,
	GENERATE_VIDEO_TOOL_DESCRIPTION,
	GENERATE_VIDEO_TOOL_NAME,
	getBuiltinPromptTemplates,
	HOST_TOOL_INPUT_SCHEMAS,
	JEV_TOOL_DESCRIPTION,
	JEV_TOOL_NAME,
	LIST_FILES_TOOL_INPUT_SCHEMA,
	LIST_FILES_TOOL_NAME,
	RENDER_IMAGE_TOOL_DESCRIPTION,
	RENDER_IMAGE_TOOL_NAME,
	SYNTHESIZE_SPEECH_TOOL_DESCRIPTION,
	SYNTHESIZE_SPEECH_TOOL_NAME,
	summarizeToolCallSignatures,
	TRANSCRIBE_AUDIO_TOOL_DESCRIPTION,
	TRANSCRIBE_AUDIO_TOOL_NAME,
	TRANSFORM_IMAGE_TOOL_DESCRIPTION,
	TRANSFORM_IMAGE_TOOL_NAME,
} from "@cline/core"
import { describe, expect, it } from "vitest"
import { CHECK_FILE_TOOL_DESCRIPTION, CHECK_FILE_TOOL_INPUT_SCHEMA, CHECK_FILE_TOOL_NAME } from "./check-file-tool"

import { SWITCH_TO_ACT_MODE_TOOL_DESCRIPTION, SWITCH_TO_ACT_MODE_TOOL_NAME } from "./sdk-session-config-builder"

/**
 * Keep `default.md` honest about the tools this host contributes.
 *
 * The core package has the same guard for its own tools, by constructing each
 * one and comparing. It cannot do that for these two: they are built here, and
 * core does not know they exist. So the check lives on this side of the
 * boundary, where both the constants and the shipped template are reachable.
 *
 * Without it, `default.md` would still parse, still resolve and still be
 * applied — it would just be quietly describing a tool that no longer works
 * that way, which is the failure mode the file exists to prevent.
 */
describe("host tool descriptions in default.md", () => {
	const shipped = getBuiltinPromptTemplates().find((template) => template.name === "default")

	it("reproduces check_file verbatim", () => {
		expect(shipped?.tools[CHECK_FILE_TOOL_NAME]).toBe(CHECK_FILE_TOOL_DESCRIPTION.trim())
	})

	it("reproduces ask_lsp verbatim", () => {
		expect(shipped?.tools[ASK_LSP_TOOL_NAME]).toBe(ASK_LSP_TOOL_DESCRIPTION.trim())
	})

	it("reproduces debug_snapshot verbatim", () => {
		expect(shipped?.tools[DEBUG_SNAPSHOT_TOOL_NAME]).toBe(DEBUG_SNAPSHOT_TOOL_DESCRIPTION.trim())
	})

	it("reproduces switch_to_act_mode verbatim", () => {
		expect(shipped?.tools[SWITCH_TO_ACT_MODE_TOOL_NAME]).toBe(SWITCH_TO_ACT_MODE_TOOL_DESCRIPTION.trim())
	})

	it("reproduces browser verbatim", () => {
		expect(shipped?.tools[BROWSER_TOOL_NAME]).toBe(BROWSER_TOOL_DESCRIPTION.trim())
	})

	// `generate_image` is the odd one here: it is contributed by this host but
	// its text lives in core, so the description could have been checked on
	// either side. It is checked here with the rest of the host's tools,
	// because what makes it drift is a change to this host's tool set.
	it("reproduces generate_image verbatim", () => {
		expect(shipped?.tools[GENERATE_IMAGE_TOOL_NAME]).toBe(GENERATE_IMAGE_TOOL_DESCRIPTION.trim())
	})

	it("reproduces edit_image verbatim", () => {
		expect(shipped?.tools[EDIT_IMAGE_TOOL_NAME]).toBe(EDIT_IMAGE_TOOL_DESCRIPTION.trim())
	})

	it("reproduces generate_icon verbatim", () => {
		expect(shipped?.tools[GENERATE_ICON_TOOL_NAME]).toBe(GENERATE_ICON_TOOL_DESCRIPTION.trim())
	})

	it("reproduces render_image verbatim", () => {
		expect(shipped?.tools[RENDER_IMAGE_TOOL_NAME]).toBe(RENDER_IMAGE_TOOL_DESCRIPTION.trim())
	})

	it("reproduces transform_image verbatim", () => {
		expect(shipped?.tools[TRANSFORM_IMAGE_TOOL_NAME]).toBe(TRANSFORM_IMAGE_TOOL_DESCRIPTION.trim())
	})

	it("reproduces the audio tools verbatim", () => {
		expect(shipped?.tools[TRANSCRIBE_AUDIO_TOOL_NAME]).toBe(TRANSCRIBE_AUDIO_TOOL_DESCRIPTION.trim())
		expect(shipped?.tools[SYNTHESIZE_SPEECH_TOOL_NAME]).toBe(SYNTHESIZE_SPEECH_TOOL_DESCRIPTION.trim())
	})

	it("reproduces generate_sound_effect verbatim", () => {
		expect(shipped?.tools[GENERATE_SOUND_EFFECT_TOOL_NAME]).toBe(GENERATE_SOUND_EFFECT_TOOL_DESCRIPTION.trim())
	})

	it("reproduces generate_video verbatim", () => {
		expect(shipped?.tools[GENERATE_VIDEO_TOOL_NAME]).toBe(GENERATE_VIDEO_TOOL_DESCRIPTION.trim())
	})

	// Same position as generate_image: offered by this host, text in core.
	it("reproduces jev verbatim", () => {
		expect(shipped?.tools[JEV_TOOL_NAME]).toBe(JEV_TOOL_DESCRIPTION.trim())
	})
})

/**
 * The core package restates these three schemas because it cannot build the
 * tools, and the review script — which runs there — needs their call shapes to
 * audit a generated template. A copy is only safe while something fails when
 * it stops matching. This is that something.
 *
 * `ask_lsp` is the one that matters: it is the only tool with a closed set
 * of operations, and an operation added here but not there would silently stop
 * being required of every rewrite.
 */
describe("host tool schemas restated in core", () => {
	const restated = new Map(HOST_TOOL_INPUT_SCHEMAS.map((entry) => [entry.name, entry.inputSchema]))

	function signatureOf(name: string, schema: unknown) {
		return summarizeToolCallSignatures([{ name, inputSchema: schema }])[0]
	}

	it("matches browser, actions included", () => {
		const mirrored = signatureOf(BROWSER_TOOL_NAME, restated.get(BROWSER_TOOL_NAME))
		expect(mirrored).toEqual(signatureOf(BROWSER_TOOL_NAME, BROWSER_TOOL_INPUT_SCHEMA))
		expect(mirrored?.enumValues).toEqual([...BROWSER_ACTIONS])
	})

	it("matches list_files", () => {
		expect(signatureOf(LIST_FILES_TOOL_NAME, restated.get(LIST_FILES_TOOL_NAME))).toEqual(
			signatureOf(LIST_FILES_TOOL_NAME, LIST_FILES_TOOL_INPUT_SCHEMA),
		)
	})

	it("matches check_file", () => {
		expect(signatureOf(CHECK_FILE_TOOL_NAME, restated.get(CHECK_FILE_TOOL_NAME))).toEqual(
			signatureOf(CHECK_FILE_TOOL_NAME, CHECK_FILE_TOOL_INPUT_SCHEMA),
		)
	})

	it("matches ask_lsp, operations included", () => {
		const mirrored = signatureOf(ASK_LSP_TOOL_NAME, restated.get(ASK_LSP_TOOL_NAME))
		const real = signatureOf(ASK_LSP_TOOL_NAME, ASK_LSP_TOOL_INPUT_SCHEMA)
		expect(mirrored).toEqual(real)
		expect(mirrored?.enumValues).toEqual([...ASK_LSP_OPERATIONS])
	})
})
