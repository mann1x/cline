import { DEFAULT_ATOMIC_PROTOCOL_SETTINGS } from "@shared/AtomicProtocolSettings"
import { BROWSER_VIEWPORT_PRESETS } from "@shared/BrowserSettings"
import { UpdateSettingsRequest } from "@shared/proto/cline/state"
import { VSCodeButton } from "@vscode/webview-ui-toolkit/react"
import { memo, type ReactNode } from "react"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { DebouncedTextArea } from "../common/DebouncedTextArea"
import { LoadDefaultPromptButton } from "../common/LoadDefaultPromptButton"
import PromptTemplatesSection from "../PromptTemplatesSection"
import QaCredentialsField from "../QaCredentialsField"
import Section from "../Section"
import { featureSettingControlId, featureSettingElementId } from "../settingsTargets"
import { updateSetting } from "../utils/settingsHandlers"
import { DocumentReaderOptions } from "./DocumentReaderOptions"
import ReverseEngineeringSettings from "./ReverseEngineeringSettings"
import ScrapeSettings from "./ScrapeSettings"

// Reusable checkbox component for feature settings
interface FeatureCheckboxProps {
	id?: string
	checked: boolean | undefined
	onChange: (checked: boolean) => void
	label: string
	description: ReactNode
	disabled?: boolean
	isRemoteLocked?: boolean
	remoteTooltip?: string
	isVisible?: boolean
}

// Interface for feature toggle configuration
interface FeatureToggle {
	id: string
	label: string
	description: ReactNode
	settingKey: keyof UpdateSettingsRequest
	stateKey: string
}

const agentFeatures: FeatureToggle[] = [
	{
		// Upstream c3671de7d ("fix(vscode): disable subagents") deleted this row
		// and hardcoded `enableSpawnAgent: false` in the session factory. The
		// factory reads the setting again, but the row was never put back, so
		// `subagentsEnabled` has been resolving to its `?? false` default with no
		// control anywhere that could change it — the machinery is all present and
		// the model is offered none of it.
		//
		// The description says what the toggle alone buys, because it is not all
		// of it: the open-ended spawn and the team tools are additionally withheld
		// on a one-slot endpoint (see slotsAllowParallelDelegation), and that
		// withholding is otherwise visible only in the extension log.
		id: "subagents",
		label: "Subagents",
		description:
			"Let the model hand a piece of work to a subagent. Agents defined in .cline/agents are offered as soon as this is on; the open-ended spawn (and the team tools, when Teammates is on) also need the profile's parallel sessions above 1, because an endpoint that serves one request at a time would run them one after another rather than beside each other.",
		stateKey: "subagentsEnabled",
		settingKey: "subagentsEnabled",
	},
	{
		// Sits under Subagents because it only means anything once delegation is
		// on. Off by default, and off is the safe reading: a delegated agent's
		// commands run in a sandbox rooted at a native launcher, and on a platform
		// with no launcher — or with this off — the agent is given no shell at all
		// rather than one pointed at the real workspace. It applies to every
		// delegated agent, whether it runs on the lead's model or a different one.
		id: "subagent-commands",
		label: "Agents can run commands",
		description:
			"Let a subagent run terminal commands. Each agent's commands run against its own private copy of the workspace, not the real one, and its changes come back to you as revisions you can review and keep. Leave this off and agents can still read and edit in isolation but cannot run commands. Where the command sandbox has no native launcher for your platform, commands stay off whatever this says.",
		stateKey: "subagentCommandsEnabled",
		settingKey: "subagentCommandsEnabled",
	},
	{
		// Directly under "Agents can run commands", and like it only meaningful
		// with Subagents on. Off by default: the team tools are a large surface
		// that few sessions use, and every request carries them when offered.
		// The count is TEAM_TOOL_NAMES in core; the token figure was measured on
		// their wire schemas with the Qwen tokenizer.
		id: "teammates",
		label: "Teammates",
		description:
			"Let the model keep durable, named teammates that take tasks one at a time and coordinate through a mailbox and a task board. Adds 18 tools, about 2,800 tokens, to every request, so leave it off unless you use it; subagents work without it.",
		stateKey: "teammatesEnabled",
		settingKey: "teammatesEnabled",
	},
	{
		// Off by default, like Teammates and for the same reason: its schema is
		// in every request that offers it, and most sessions never open a PDF.
		// The description names what it reads because "documents" alone does
		// not say whether a .doc or a Kindle book counts.
		id: "extract-document",
		label: "Document Reader",
		description:
			"Let the model read documents that are not plain text: PDF, Word (DOCX and DOC), PowerPoint (PPTX and PPT), Excel (XLSX and XLS), OpenDocument, RTF, and ebooks (EPUB, MOBI, AZW3, FB2). The text is written to .cline/extracted/ in the workspace, with the pictures from the document saved beside it. Scanned PDF pages are read with text recognition (OCR). Applies to subagents too.",
		stateKey: "extractDocumentEnabled",
		settingKey: "extractDocumentEnabled",
	},
	{
		// Off by default, like Teammates: a schema on every request, and a
		// surface only strong models (a cloud model, a 27B dense) use well.
		// Each provider's Tools section can drop it again once this is on.
		id: "pipelines",
		label: "Pipelines",
		description:
			"Let the model write, test and run pipelines: reusable chains of commands, tool calls, checks, waits and approvals, kept as JSON in .cerebriline/pipelines/ and run in the background while you work. Only a version you approve runs. Adds one tool to every request. A provider's Tools section can switch it off for that connection.",
		stateKey: "pipelinesEnabled",
		settingKey: "pipelinesEnabled",
	},
	{
		// Default on: every build since 4.100.292 has had the task graph, and
		// it had no switch. Each provider's Tools section can drop it again.
		id: "tasks",
		label: "Tasks",
		description:
			"Let the model plan the work as a task board: tasks with dependencies, checks and progress, shown in the task panel and kept with the conversation. Adds three tools to every request (task_plan, task_update, task_view). A provider's Tools section can switch them off for that connection.",
		stateKey: "taskGraphEnabled",
		settingKey: "taskGraphEnabled",
	},
	{
		// Default on: it is what every build did before the switch existed, and
		// inside a coding task it is the right reading -- a turn that called
		// nothing is nearly always one that should have acted, a needless nudge
		// costs a turn and a missed one costs the task.
		id: "strong-nudges",
		label: "Strong coding nudges",
		description:
			'When a reply calls no tool, ask the model to carry on rather than ending the task there. Coding models often describe an edit instead of making it - "I\'ll fix the import", then stop - and the task ends with the file untouched; this catches that. Turn it off if you use Cerebriline mostly to ask questions: a plain answer then ends the turn, and only a reply that promises work, leaves an open transaction, or comes after the model has already used a tool is asked to continue.',
		stateKey: "strongNudgesEnabled",
		settingKey: "strongNudgesEnabled",
	},
	{
		// Default on. It is here so that someone looking at a model that
		// behaves oddly around tool calls can switch it off and see whether
		// the guard is the cause.
		id: "tool-intent-guard",
		label: "Cut runaway tool calls",
		description:
			"Every tool call says in one sentence what it does (its intent). A model that stops thinking separately can write its whole reasoning there instead: such a call runs for minutes, cannot be read, and nothing happens. When on, a call whose intent passes 2,000 characters is stopped while it is being written and the model is asked to make it again. It applies to every model and to agents. If the same call is stopped twice in a row, the third attempt is let through. It can only act where the provider shows the call while it is being written: stock Ollama does not, and xOllama does once it supports tool-call progress. A change here applies from the next task.",
		stateKey: "toolIntentGuardEnabled",
		settingKey: "toolIntentGuardEnabled",
	},
	{
		id: "auto-compact",
		label: "Auto Compact",
		description: "Automatically compress conversation history.",
		stateKey: "useAutoCondense",
		settingKey: "useAutoCondense",
	},
]

const editorFeatures: FeatureToggle[] = [
	{
		id: "show-feature-tips",
		label: "Feature Tips",
		description: "Show rotating tips during the thinking phase to help you discover Cerebriline features.",
		stateKey: "showFeatureTips",
		settingKey: "showFeatureTips",
	},
	{
		id: "background-edit",
		label: "Background Edit",
		description: "Allow edits without stealing editor focus",
		stateKey: "backgroundEditEnabled",
		settingKey: "backgroundEditEnabled",
	},
	{
		id: "checkpoints",
		label: "Checkpoints",
		description:
			"Save progress at key points for easy rollback, and keep each file's earlier versions in the conversation so the model can put one back (the restore_file tool, which a provider's Tools section can switch off).",
		stateKey: "enableCheckpointsSetting",
		settingKey: "enableCheckpointsSetting",
	},
	{
		id: "worktrees",
		label: "Worktrees",
		description: "Enables git worktree management for running parallel Cerebriline tasks.",
		stateKey: "worktreesEnabled",
		settingKey: "worktreesEnabled",
	},
]

const advancedFeatures: FeatureToggle[] = [
	{
		id: "hooks",
		label: "Hooks",
		description: "Enable lifecycle and tool hooks during task execution.",
		stateKey: "hooksEnabled",
		settingKey: "hooksEnabled",
	},
]

const FeatureRow = memo(
	({
		id,
		checked = false,
		onChange,
		label,
		description,
		disabled,
		isRemoteLocked,
		isVisible = true,
		remoteTooltip,
	}: FeatureCheckboxProps) => {
		if (!isVisible) {
			return null
		}
		const switchId = id ? featureSettingControlId(id) : label

		const checkbox = (
			<div className="flex items-center justify-between w-full">
				<label htmlFor={switchId}>{label}</label>
				<div>
					<Switch
						checked={checked}
						className="shrink-0"
						disabled={disabled || isRemoteLocked}
						id={switchId}
						onCheckedChange={onChange}
						size="lg"
					/>
					{isRemoteLocked && <i className="codicon codicon-lock text-description text-sm" />}
				</div>
			</div>
		)

		return (
			<div
				className="flex flex-col items-start justify-between gap-4 py-3 px-1 w-full rounded-xs border border-transparent"
				id={id ? featureSettingElementId(id) : undefined}>
				<div className="space-y-0.5 flex-1 w-full">
					{isRemoteLocked ? (
						<Tooltip>
							<TooltipTrigger asChild>{checkbox}</TooltipTrigger>
							<TooltipContent className="max-w-xs" side="top">
								{remoteTooltip}
							</TooltipContent>
						</Tooltip>
					) : (
						checkbox
					)}
				</div>
				<div className="text-xs text-description">{description}</div>
			</div>
		)
	},
)

/**
 * A change-protocol limit, or nothing when the box does not hold one yet.
 *
 * proto3 puts an absent number and a zero on the wire the same way, so a
 * cleared field would arrive at the merge as "reset it to the default" rather
 * than as "leave it alone" — and a half-typed value must not be stored while it
 * is still being typed.
 */
function readLimit(value: string): number | undefined {
	const limit = Number.parseInt(value, 10)
	return Number.isFinite(limit) && limit > 0 ? limit : undefined
}

/**
 * The same read, for a field where zero is a value rather than a refusal.
 *
 * `readLimit` above rejects 0 because every field it serves is a budget, and a
 * budget of nothing is a mistyped box. Here 0 is the off switch, so rejecting
 * it would leave the behaviour permanently on.
 */
function readCompactionIndex(value: string): number | undefined {
	const index = Number.parseInt(value, 10)
	return Number.isFinite(index) && index >= 0 ? index : undefined
}

interface FeatureSettingsSectionProps {
	renderSectionHeader: (tabId: string) => JSX.Element | null
}

const FeatureSettingsSection = ({ renderSectionHeader }: FeatureSettingsSectionProps) => {
	const {
		enableCheckpointsSetting,
		hooksEnabled,
		mcpDisplayMode,
		useAutoCondense,
		compactionPrompt,
		defaultCompactionPrompt,
		keepRecentMessagesAtCompaction,
		forceFullFromCompaction,
		fullCompactionPrompt,
		defaultFullCompactionPrompt,
		thinkingCompactionEnabled,
		councilCompactionEnabled,
		thinkingCompactionPrompt,
		defaultThinkingCompactionPrompt,
		translateCompactionPrompts,
		councilWriterPrompt,
		defaultCouncilWriterPrompt,
		councilCriticPrompt,
		defaultCouncilCriticPrompt,
		councilSynthesizerPrompt,
		defaultCouncilSynthesizerPrompt,
		cappedThinkingEnabled,
		cappedThinkingPrompt,
		defaultCappedThinkingPrompt,
		compactionStrategy,
		editVerificationSettings,
		toolResultFormat,
		resumeAfterRestart,
		browserSettings,
		atomicProtocolSettings,
		webSearchEnabled,
		subagentsEnabled,
		subagentCommandsEnabled,
		teammatesEnabled,
		extractDocumentEnabled,
		pipelinesEnabled,
		taskGraphEnabled,
		extractDocumentOcr,
		extractDocumentOcrLanguages,
		extractDocumentDescribeImages,
		extractDocumentMaxFileMb,
		agentModelOverride,
		strongNudgesEnabled,
		toolIntentGuardEnabled,
		worktreesEnabled,
		backgroundEditEnabled,
		showFeatureTips,
	} = useExtensionState()

	// State lookup for mapped features
	const featureState: Record<string, boolean | undefined> = {
		showFeatureTips,
		enableCheckpointsSetting,
		hooksEnabled,
		useAutoCondense,
		subagentsEnabled,
		subagentCommandsEnabled,
		teammatesEnabled,
		extractDocumentEnabled,
		pipelinesEnabled,
		// `?? true` rather than a bare read: the default is on, and an
		// extension state that predates the key must not render as off.
		strongNudgesEnabled: strongNudgesEnabled ?? true,
		toolIntentGuardEnabled: toolIntentGuardEnabled ?? true,
		taskGraphEnabled: taskGraphEnabled ?? true,
		worktreesEnabled: worktreesEnabled?.user,
		backgroundEditEnabled,
	}

	// Visibility lookup for features with feature flags
	const featureVisibility: Record<string, boolean | undefined> = {
		worktreesEnabled: worktreesEnabled?.featureFlag,
	}

	return (
		<div className="mb-2">
			{renderSectionHeader("features")}
			<Section>
				<div className="mb-5 flex flex-col gap-3">
					{/* Core features */}
					<div>
						<div className="text-xs font-medium text-foreground/80 uppercase tracking-wider mb-3">Agent</div>
						<div
							className="relative p-3 pt-0 my-3 rounded-md border border-editor-widget-border/50"
							id="agent-features">
							{agentFeatures.map((feature) => (
								<div key={feature.id}>
									<FeatureRow
										checked={featureState[feature.stateKey]}
										description={feature.description}
										id={feature.id}
										isVisible={featureVisibility[feature.stateKey] ?? true}
										label={feature.label}
										onChange={(checked) => updateSetting(feature.settingKey, checked)}
									/>
									{feature.id === "extract-document" && extractDocumentEnabled && (
										<DocumentReaderOptions
											describeImages={extractDocumentDescribeImages}
											languages={extractDocumentOcrLanguages}
											maxFileMb={extractDocumentMaxFileMb}
											ocr={extractDocumentOcr}
										/>
									)}
								</div>
							))}
							<ScrapeSettings />
							<ReverseEngineeringSettings />
							<div className="space-y-2 py-3">
								<Label className="text-sm font-medium text-foreground" htmlFor="agent-model-override">
									Agents model
								</Label>
								<p className="text-xs text-muted-foreground">
									A model for delegated agents, used instead of the session's own. One value for every agent,
									whatever the provider — leave it empty to run them on the session's model. It overrides only
									the agents' model; the lead keeps its own model and tools.
								</p>
								<Input
									defaultValue={agentModelOverride ?? ""}
									id="agent-model-override"
									// Persist on blur, not per keystroke: a model id typed a character
									// at a time would store every prefix on its way to the real value.
									onBlur={(event) => updateSetting("agentModelOverride", event.target.value.trim())}
									placeholder="e.g. qwen3-coder:30b — empty uses the session's model"
									type="text"
								/>
							</div>
							<div className="space-y-2 py-3">
								<Label className="text-sm font-medium text-foreground">Compaction Strategy</Label>
								<p className="text-xs text-muted-foreground">
									Controls how context is rewritten, for automatic compactions and ones you run yourself.
								</p>
								<Select
									onValueChange={(value) => updateSetting("compactionStrategy", value)}
									value={compactionStrategy ?? "agentic"}>
									<SelectTrigger className="w-full">
										<SelectValue />
									</SelectTrigger>
									<SelectContent>
										<SelectItem value="basic">Basic</SelectItem>
										<SelectItem value="agentic">Agentic</SelectItem>
									</SelectContent>
								</Select>
							</div>
							<div className="space-y-2 py-3">
								<Label className="text-sm font-medium text-foreground">Check Edited Files</Label>
								{/* A guard rather than an instruction. Measured on a live
								    session: list_files → browser → read_files → check_file →
								    editor → editor → editor → editor. The linter ran once,
								    before anything was touched, then four edits landed with
								    nothing checking them and sixteen problems in the file
								    afterwards. A model that ignores a linter it has already
								    run will ignore a sentence asking it to run one again. */}
								<p className="text-xs text-muted-foreground">
									Whether a task may finish with a file it changed and never checked. Nudge holds the run back
									twice and then lets it through; Require gives the same guard more room to insist.
								</p>
								<Select
									onValueChange={(value) => updateSetting("editVerificationSettings", { mode: value })}
									value={editVerificationSettings?.mode ?? "nudge"}>
									<SelectTrigger className="w-full">
										<SelectValue />
									</SelectTrigger>
									<SelectContent>
										<SelectItem value="off">Off</SelectItem>
										<SelectItem value="nudge">Nudge</SelectItem>
										<SelectItem value="require">Require</SelectItem>
									</SelectContent>
								</Select>
							</div>
							<div className="space-y-2 py-3">
								<Label className="text-sm font-medium text-foreground">Tool Results</Label>
								{/* Fixed per conversation by core, so the description says when
								    a change takes effect rather than leaving a resumed task to
								    look as if it ignored the setting. */}
								<p className="text-xs text-muted-foreground">
									How a tool's result is written for the model. JSON sends it as data, so a file it reads has
									its line breaks as \n and its quotes escaped; Text sends what the tool returned as it reads.
									Applies to new conversations: one already started keeps the format it began with.
								</p>
								<Select
									onValueChange={(value) => updateSetting("toolResultFormat", value)}
									value={toolResultFormat ?? "text"}>
									<SelectTrigger className="w-full">
										<SelectValue />
									</SelectTrigger>
									<SelectContent>
										<SelectItem value="json">JSON</SelectItem>
										<SelectItem value="text">Text</SelectItem>
									</SelectContent>
								</Select>
							</div>
							<div className="space-y-2 py-3">
								<Label className="text-sm font-medium text-foreground">Resume after restart</Label>
								<p className="text-xs text-muted-foreground">
									A run interrupted by Reload Window, a VS Code update or a crash continues by itself when the
									window comes back, as if you had pressed Resume Task. A run that was waiting for your approval
									is reopened but not continued.
								</p>
								<Select
									onValueChange={(value) => updateSetting("resumeAfterRestart", value)}
									value={resumeAfterRestart ?? "restart"}>
									<SelectTrigger className="w-full">
										<SelectValue />
									</SelectTrigger>
									<SelectContent>
										<SelectItem value="restart">After a reload, update or crash</SelectItem>
										<SelectItem value="always">Also after quitting VS Code</SelectItem>
										<SelectItem value="off">Off</SelectItem>
									</SelectContent>
								</Select>
							</div>
							<div className="space-y-2 py-3">
								<Label className="text-sm font-medium text-foreground">Browser page size</Label>
								{/* Its settings page was deleted upstream with nothing in its
								    place, so the size could not be changed at all. GLM read
								    1280×800 screenshots 1:1 and misjudged positions in 900×600
								    ones by about 1.12× (1795897838789_ifdbk). */}
								<p className="text-xs text-muted-foreground">
									The size of the page the browser tool opens, and of its screenshots. Applies the next time the
									browser starts.
								</p>
								<Select
									onValueChange={(value) => {
										const preset = BROWSER_VIEWPORT_PRESETS[value as keyof typeof BROWSER_VIEWPORT_PRESETS]
										if (preset) updateSetting("browserSettings", { viewport: { ...preset } })
									}}
									value={
										Object.entries(BROWSER_VIEWPORT_PRESETS).find(
											([, size]) =>
												size.width === browserSettings?.viewport?.width &&
												size.height === browserSettings?.viewport?.height,
										)?.[0] ?? ""
									}>
									<SelectTrigger className="w-full">
										<SelectValue
											placeholder={`${browserSettings?.viewport?.width ?? "?"}×${browserSettings?.viewport?.height ?? "?"}`}
										/>
									</SelectTrigger>
									<SelectContent>
										{Object.keys(BROWSER_VIEWPORT_PRESETS).map((name) => (
											<SelectItem key={name} value={name}>
												{name}
											</SelectItem>
										))}
									</SelectContent>
								</Select>
							</div>
							<div className="space-y-2 py-3">
								<Label className="text-sm font-medium text-foreground">Change Protocol</Label>
								{/* The rollback is the feature. Measured across the campaign
								    this comes from, transactions that reported success and
								    failed the check were the normal case — the model had
								    fixed the error it was looking at and not the one the
								    program still had — and without a revert each of those
								    left its half-fix behind for the next attempt to build
								    on. */}
								<p className="text-xs text-muted-foreground">
									Runs a task as transactions: a few declared changes, then a check. If the check fails, every
									file goes back to what it was and the next attempt starts fresh with a record of what was
									already tried.
								</p>
								{/* The two modes differ in who decides and where the check
								    comes from, not in how a transaction is judged. On is
								    how a developer meets this — partway through the work,
								    at the bug that turns out to be worth the cost. Static
								    is how a model is measured, and a measured run must not
								    depend on what a panel happened to be showing. */}
								<p className="text-xs text-muted-foreground">
									<strong>On</strong> makes it available and you engage it per task, from the Auto-approve panel
									above the message box, where you also name that task's check. <strong>Static</strong> engages
									it on every task using the check set here, and the chat cannot change it — which is what makes
									a run repeatable.
								</p>
								<Select
									onValueChange={(value) => updateSetting("atomicProtocolSettings", { mode: value })}
									value={atomicProtocolSettings?.mode ?? "off"}>
									<SelectTrigger className="w-full">
										<SelectValue />
									</SelectTrigger>
									<SelectContent>
										<SelectItem value="off">Off</SelectItem>
										<SelectItem value="on">On</SelectItem>
										<SelectItem value="static">Static</SelectItem>
									</SelectContent>
								</Select>
								{atomicProtocolSettings?.mode !== "off" ? (
									<>
										{/* The check fields are Static's. Under On they
										    belong to the task and live next to the engage
										    button, because they are decisions about the bug
										    in front of you rather than about how you work. */}
										{atomicProtocolSettings?.mode === "static" ? (
											<>
												{/* Detection answers "does this workspace still hold
										    together", which a model can leave green with the
										    asked-for thing still broken: a typecheck passes
										    over a game that no longer starts. */}
												<p className="text-xs text-muted-foreground">
													What to run to decide whether the task worked. Yours outranks anything found
													by looking at the workspace — leave it empty and the project's own test,
													typecheck or build is used instead.
												</p>
												{/* Naming it here is the way out of being asked
										    once per run. A page check is otherwise
										    reachable only by approving a proposal, and a
										    user running the same task repeatedly is then
										    approving the same check over and over. */}
												<p className="text-xs text-muted-foreground">
													For a page or a script with nothing to run it, write{" "}
													<code>cline:page index.html</code>: Cerebriline loads the file itself, runs
													it, and fails if it does not parse, throws, or never draws a frame. No browser
													and no shell.
												</p>
												<DebouncedTextArea
													initialValue={atomicProtocolSettings?.oracleCommand ?? ""}
													maxRows={3}
													minRows={1}
													onChange={(value) =>
														updateSetting("atomicProtocolSettings", { oracleCommand: value })
													}
													placeholder="node run_game.js index.html"
												/>
												{/* Plenty of check scripts report a verdict and
										    exit zero regardless. Without this, one of
										    those keeps every transaction it is pointed
										    at — including the one this protocol was
										    measured against. */}
												<p className="text-xs text-muted-foreground">
													Optional: a regular expression the output must match as well. For a check that
													prints whether it worked and exits cleanly either way.
												</p>
												<DebouncedTextArea
													initialValue={atomicProtocolSettings?.oracleExpect ?? ""}
													maxRows={2}
													minRows={1}
													onChange={(value) =>
														updateSetting("atomicProtocolSettings", { oracleExpect: value })
													}
													placeholder={'"ok":\\s*true'}
												/>
											</>
										) : null}
										{/* Targets rather than caps: nothing stops the model
										    mid-edit, and it does not obey the change count —
										    measured on the campaign this comes from, an attempt
										    asked for three made twenty-six. The attempt count is
										    the one that binds, because the protocol enforces it.
										    What the change count controls is how much unjudged
										    work a rollback throws away. */}
										<p className="text-xs text-muted-foreground">
											How much one attempt should take on before the check runs, and how many attempts the
											task gets. A smaller change count means the check runs sooner and a failed attempt
											loses less; when the attempts run out the task stops, having put back everything the
											check never passed.
										</p>
										<div className="grid grid-cols-2 gap-2">
											<div className="space-y-1">
												<Label className="text-xs text-muted-foreground" htmlFor="atomic-max-changes">
													Changes per attempt
												</Label>
												<Input
													defaultValue={
														atomicProtocolSettings?.maxChanges ??
														DEFAULT_ATOMIC_PROTOCOL_SETTINGS.maxChanges
													}
													id="atomic-max-changes"
													min={1}
													onChange={(event) => {
														const changes = readLimit(event.target.value)
														if (changes !== undefined) {
															updateSetting("atomicProtocolSettings", { maxChanges: changes })
														}
													}}
													step={1}
													type="number"
												/>
											</div>
											<div className="space-y-1">
												<Label
													className="text-xs text-muted-foreground"
													htmlFor="atomic-max-transactions">
													Attempts per task
												</Label>
												<Input
													defaultValue={
														atomicProtocolSettings?.maxTransactions ??
														DEFAULT_ATOMIC_PROTOCOL_SETTINGS.maxTransactions
													}
													id="atomic-max-transactions"
													min={1}
													onChange={(event) => {
														const transactions = readLimit(event.target.value)
														if (transactions !== undefined) {
															updateSetting("atomicProtocolSettings", {
																maxTransactions: transactions,
															})
														}
													}}
													step={1}
													type="number"
												/>
											</div>
										</div>
										{/* Only about the case with nothing to run. With a
										    check configured or detected there is nothing to
										    propose, and this changes nothing. Static's copy
										    of the switch; On keeps its own per task. */}
										{atomicProtocolSettings?.mode === "static" ? (
											<FeatureRow
												checked={atomicProtocolSettings?.proposeCheck !== false}
												description="Where nothing can be run, let the model name the check that should decide and ask you to approve it once; it can then run that check itself at any point. Off, the model's own account of its work is the verdict — weaker evidence, and measurably faster."
												label="Model proposes the check"
												onChange={(checked) =>
													updateSetting("atomicProtocolSettings", { proposeCheck: checked })
												}
											/>
										) : null}
										{/* Both are only about a check the model named, so
										    they are hidden with the switch that produces
										    one. A check you wrote is never reconsidered and
										    was never proposed. Shown under On regardless:
										    the switch is per task there, and hiding these
										    behind Static's copy of it would leave them
										    unreachable for a session that turns proposals
										    on. */}
										{atomicProtocolSettings?.mode === "on" ||
										atomicProtocolSettings?.proposeCheck !== false ? (
											<>
												<p className="text-xs text-muted-foreground">
													How many checks you are asked to judge, and when a check that has never passed
													may be replaced. A proposed check is frozen once approved, which stops the
													model weakening it until one passes — but a check that cannot pass at all then
													freezes the task into failure, so after this many discarded attempts with no
													pass at all the model may propose one replacement. Zero leaves it frozen for
													good.
												</p>
												<div className="grid grid-cols-2 gap-2">
													<div className="space-y-1">
														<Label
															className="text-xs text-muted-foreground"
															htmlFor="atomic-max-check-proposals">
															Proposals you judge
														</Label>
														<Input
															defaultValue={
																atomicProtocolSettings?.maxCheckProposals ??
																DEFAULT_ATOMIC_PROTOCOL_SETTINGS.maxCheckProposals
															}
															id="atomic-max-check-proposals"
															min={1}
															onChange={(event) => {
																const proposals = readLimit(event.target.value)
																if (proposals !== undefined) {
																	updateSetting("atomicProtocolSettings", {
																		maxCheckProposals: proposals,
																	})
																}
															}}
															step={1}
															type="number"
														/>
													</div>
													<div className="space-y-1">
														<Label
															className="text-xs text-muted-foreground"
															htmlFor="atomic-check-reconsidered-after">
															Attempts before a rethink
														</Label>
														<Input
															defaultValue={
																atomicProtocolSettings?.checkReconsideredAfter ??
																DEFAULT_ATOMIC_PROTOCOL_SETTINGS.checkReconsideredAfter
															}
															id="atomic-check-reconsidered-after"
															min={0}
															onChange={(event) => {
																// Zero is the off switch here, so it is read
																// directly rather than through `readLimit`,
																// which treats it as no answer.
																const raw = event.target.value.trim()
																const parsed = Number.parseInt(raw, 10)
																if (raw !== "" && Number.isInteger(parsed) && parsed >= 0) {
																	updateSetting("atomicProtocolSettings", {
																		checkReconsideredAfter: parsed,
																	})
																}
															}}
															step={1}
															type="number"
														/>
													</div>
												</div>
											</>
										) : null}
									</>
								) : null}
							</div>
							<QaCredentialsField />
							<FeatureRow
								checked={webSearchEnabled}
								description="Let the model search the web when the selected provider and model support it. Applies to new tasks."
								label="Web Search"
								onChange={(checked) => updateSetting("webSearchEnabled", checked)}
							/>
						</div>
					</div>

					{/* Editor features */}
					<div>
						<div className="text-xs font-medium text-foreground/80 uppercase tracking-wider mb-3">Editor</div>
						<div
							className="relative p-3 pt-0 my-3 rounded-md border border-editor-widget-border/50"
							id="optional-features">
							{editorFeatures.map((feature) => (
								<FeatureRow
									checked={featureState[feature.stateKey]}
									description={feature.description}
									id={feature.id}
									isVisible={featureVisibility[feature.stateKey] ?? true}
									key={feature.id}
									label={feature.label}
									onChange={(checked) => updateSetting(feature.settingKey, checked)}
								/>
							))}
						</div>
					</div>
				</div>

				{/* Advanced */}
				<div>
					<div className="text-xs font-medium text-foreground/80 uppercase tracking-wider mb-3">Advanced</div>
					<div className="relative p-3 my-3 rounded-md border border-editor-widget-border/50" id="advanced-features">
						<div className="space-y-3">
							{advancedFeatures.map((feature) => (
								<FeatureRow
									checked={featureState[feature.stateKey]}
									description={feature.description}
									id={feature.id}
									isVisible={featureVisibility[feature.stateKey] ?? true}
									key={feature.id}
									label={feature.label}
									onChange={(checked) => updateSetting(feature.settingKey, checked)}
								/>
							))}

							{/* MCP Display Mode */}
							<div className="space-y-2">
								<Label className="text-sm font-medium text-foreground">MCP Display Mode</Label>
								<p className="text-xs text-muted-foreground">Controls how MCP responses are displayed</p>
								<Select onValueChange={(v) => updateSetting("mcpDisplayMode", v)} value={mcpDisplayMode}>
									<SelectTrigger className="w-full">
										<SelectValue />
									</SelectTrigger>
									<SelectContent>
										<SelectItem value="plain">Plain Text</SelectItem>
										<SelectItem value="rich">Rich Display</SelectItem>
										<SelectItem value="markdown">Markdown</SelectItem>
									</SelectContent>
								</Select>
							</div>
						</div>
					</div>
				</div>

				<PromptTemplatesSection />

				{/* Under the generator because it changes what Generate asks
				    for. Off by default: a compaction prompt's answer replaces
				    the transcript, so a bad translation costs the session's
				    history, not a turn. What comes back is checked, a section
				    that fails is cut rather than kept, and the file is the
				    user's to review before anything uses it. */}
				<div className="space-y-2 mt-3 mb-4">
					<div className="flex items-center justify-between w-full">
						<Label className="text-sm font-medium text-foreground">Translate Compaction Prompts</Label>
						<Switch
							checked={translateCompactionPrompts ?? false}
							className="shrink-0"
							id="translateCompactionPrompts"
							onCheckedChange={(checked) => updateSetting("translateCompactionPrompts", checked)}
							size="lg"
						/>
					</div>
					<p className="text-xs text-muted-foreground">
						When on, Generate also asks the model to rewrite the compaction prompts &mdash; replay, full,
						retrospective, and the council's writer, reviewers and synthesizer &mdash; as <code># compaction:</code>{" "}
						sections of the template, starting from your custom prompts where you set them. A matched template's
						sections replace the prompts below for that model. A section that drops a placeholder or a marker, or
						shrinks to under half its source, is removed and the built-in prompt is used. Review the generated file
						before relying on it; delete a section to fall back.
					</p>
				</div>

				{/* Last, because it is the longest field on the page and the one
				    most people never touch.

				    The switch comes first because it decides what the field
				    below it is: the two prompts are written for two different
				    cuts and neither works under the other, so the field
				    addresses whichever one is live and keeps the other stored
				    untouched. */}
				<div className="space-y-2 pt-2">
					<div className="flex items-center justify-between w-full">
						<Label className="text-sm font-medium text-foreground">Keep Recent Messages At Compaction</Label>
						<Switch
							checked={keepRecentMessagesAtCompaction ?? true}
							className="shrink-0"
							id="keepRecentMessagesAtCompaction"
							onCheckedChange={(checked) => updateSetting("keepRecentMessagesAtCompaction", checked)}
							size="lg"
						/>
					</div>
					<p className="text-xs text-muted-foreground">
						On, the summary is a preface: the most recent turns survive verbatim underneath it, and the summary is
						written to read as your own memory of the ones that did not. Off, the summary is the whole context &mdash;
						everything is discarded except the request that started the turn, and the summary has to carry the rest on
						its own. Reclaims far more, and asks far more of the model writing it.
					</p>
					<p className="text-xs text-muted-foreground">
						Leaving this on does not rule the other mode out. If a compaction keeps the recent turns and the context
						is still over the limit afterwards, the tail is dropped for that one compaction and you are told it
						happened. That is rare &mdash; it needs the conversation to have run several times past the point where
						compaction should have fired, which happens when a provider misreports its context window, or when auto
						compaction was off and has just been turned on.
					</p>
					{/* The other way the tail gets dropped, and the deliberate one. Only
					    meaningful while the switch above is on: with it off every
					    compaction already keeps nothing. */}
					<div className="space-y-1 pt-1">
						<Label className="text-xs text-muted-foreground" htmlFor="force-full-from-compaction">
							Drop the tail from compaction number
						</Label>
						<Input
							defaultValue={forceFullFromCompaction ?? 0}
							disabled={keepRecentMessagesAtCompaction === false}
							id="force-full-from-compaction"
							min={0}
							onChange={(event) => {
								const index = readCompactionIndex(event.target.value)
								if (index !== undefined) {
									updateSetting("forceFullFromCompaction", index)
								}
							}}
							step={1}
							type="number"
						/>
					</div>
					<p className="text-xs text-muted-foreground">
						Off by default (0), which leaves the switch above in sole charge: whatever tail policy a run starts with,
						it keeps for the whole run. This defaulted to 2 and that was wrong &mdash; it meant the first compaction
						kept the tail and every later one dropped it, so no run ever used one policy. The first compaction was
						then the weak one by construction: measured on 30 first and 24 later compactions, a median &minus;30%
						leaving 20 messages against &minus;65% leaving 4, after which the context refilled and took a second
						compaction within a median of 12 turns. Set 1 to drop the tail at every compaction, or a higher number to
						bring back the old staged behaviour deliberately.
					</p>
				</div>

				<div className="space-y-2 pt-2">
					<Label className="text-sm font-medium text-foreground">
						{keepRecentMessagesAtCompaction === false ? "Full Compaction Prompt" : "Compaction Prompt"}
					</Label>
					<p className="text-xs text-muted-foreground">
						{keepRecentMessagesAtCompaction === false
							? "The instruction the summarizer is given when nothing is kept. Everything the next turn knows comes from what this produces, so it asks for a fixed set of sections rather than for detail. Leave empty for the built-in prompt."
							: "The instruction the summarizer is given when auto compaction runs. What it writes is prepended to the turns that survive, so it decides what is remembered about the ones that did not. Leave empty for the built-in prompt."}{" "}
						<code>{"{{files_read}}"}</code> and <code>{"{{files_edited}}"}</code> are substituted; the transcript is
						appended automatically. Each strategy keeps its own prompt, so switching the tickbox does not discard the
						other one.
					</p>
					{keepRecentMessagesAtCompaction === false ? (
						<>
							<DebouncedTextArea
								initialValue={fullCompactionPrompt ?? ""}
								maxRows={24}
								minRows={4}
								onChange={(value) => updateSetting("fullCompactionPrompt", value)}
								placeholder={defaultFullCompactionPrompt}
							/>
							<div className="flex flex-wrap items-start gap-2">
								<LoadDefaultPromptButton
									currentValue={fullCompactionPrompt}
									defaultValue={defaultFullCompactionPrompt}
									label="Full Compaction Prompt"
									onLoad={(value) => updateSetting("fullCompactionPrompt", value)}
								/>
								{fullCompactionPrompt?.trim() ? (
									<VSCodeButton
										appearance="secondary"
										onClick={() => updateSetting("fullCompactionPrompt", "")}>
										Reset to default
									</VSCodeButton>
								) : null}
							</div>
						</>
					) : (
						<>
							<DebouncedTextArea
								initialValue={compactionPrompt ?? ""}
								maxRows={24}
								minRows={4}
								onChange={(value) => updateSetting("compactionPrompt", value)}
								placeholder={defaultCompactionPrompt}
							/>
							<div className="flex flex-wrap items-start gap-2">
								<LoadDefaultPromptButton
									currentValue={compactionPrompt}
									defaultValue={defaultCompactionPrompt}
									label="Compaction Prompt"
									onLoad={(value) => updateSetting("compactionPrompt", value)}
								/>
								{compactionPrompt?.trim() ? (
									<VSCodeButton appearance="secondary" onClick={() => updateSetting("compactionPrompt", "")}>
										Reset to default
									</VSCodeButton>
								) : null}
							</div>
						</>
					)}
				</div>

				{/* Directly below, because it is the second half of the same
				    operation: the summary says what happened, this says how it
				    went. */}
				<div className="space-y-2 pt-2">
					<div className="flex items-center justify-between w-full">
						<Label className="text-sm font-medium text-foreground">Thinking Compaction Prompt</Label>
						<Switch
							checked={thinkingCompactionEnabled ?? true}
							className="shrink-0"
							id="thinkingCompactionEnabled"
							onCheckedChange={(checked) => updateSetting("thinkingCompactionEnabled", checked)}
							size="lg"
						/>
					</div>
					<p className="text-xs text-muted-foreground">
						Compaction throws away the model&apos;s reasoning along with the turns, and with it every approach it had
						already ruled out. This is a second pass over that reasoning &mdash; what worked, what wasted time, what
						to do differently &mdash; written as the summary&apos;s own thinking block. Costs one extra model call per
						compaction. Leave empty for the built-in prompt.
					</p>
					<DebouncedTextArea
						disabled={thinkingCompactionEnabled === false}
						initialValue={thinkingCompactionPrompt ?? ""}
						maxRows={24}
						minRows={4}
						onChange={(value) => updateSetting("thinkingCompactionPrompt", value)}
						placeholder={defaultThinkingCompactionPrompt}
					/>
					<div className="flex flex-wrap items-start gap-2">
						<LoadDefaultPromptButton
							currentValue={thinkingCompactionPrompt}
							defaultValue={defaultThinkingCompactionPrompt}
							disabled={thinkingCompactionEnabled === false}
							label="Thinking Compaction Prompt"
							onLoad={(value) => updateSetting("thinkingCompactionPrompt", value)}
						/>
						{thinkingCompactionPrompt?.trim() ? (
							<VSCodeButton appearance="secondary" onClick={() => updateSetting("thinkingCompactionPrompt", "")}>
								Reset to default
							</VSCodeButton>
						) : null}
					</div>
				</div>

				{/* Third in the same operation, and the only part of it that
				    reads the transcript back: the two above write, this one
				    checks what they wrote against what happened.

				    Not gated on Auto Compact, unlike the two above. The council
				    belongs to the agentic strategy, and a manual compaction runs
				    that strategy too -- it force-enables the pass and reads this
				    same setting. Greying the switch out with Auto Compact off
				    hid the one control over three extra model calls that were
				    still being made on every manual compaction. */}
				<div className="space-y-2 pt-2">
					<div className="flex items-center justify-between w-full">
						<Label className="text-sm font-medium text-foreground">Compaction Council</Label>
						<Switch
							checked={councilCompactionEnabled ?? true}
							className="shrink-0"
							id="councilCompactionEnabled"
							onCheckedChange={(checked) => updateSetting("councilCompactionEnabled", checked)}
							size="lg"
						/>
					</div>
					<p className="text-xs text-muted-foreground">
						The summary is the one thing never checked against what it describes &mdash; and once written, it{" "}
						<em>is</em> what happened, for every turn after it. This splits the transcript in two and hands each half
						to a reviewer along with the whole summary, to correct what its half contradicts, add what its half shows
						missing, and fix what it misquotes; a third pass merges the two. Costs three extra model calls per
						compaction and cannot fail one. Applies to compactions you run yourself as well as automatic ones, which
						is why it stays available with Auto Compact off.
					</p>
					{/* The council's three instructions, each replaceable like the
					    prompts above. What the harness depends on is appended by it
					    -- the halves, the record, the transcript, the answer format --
					    so a custom prompt changes what is asked and not what is
					    checked. A matched prompt template's `# compaction:` section
					    outranks these. */}
					{(
						[
							{
								key: "councilWriterPrompt",
								label: "Council: Writer Instruction",
								help: "Added to the compaction prompt while the council is on: where the writer puts the line the council splits on. Keep the marker line <<<HALFWAY>>> in it, or the council guesses the split.",
								value: councilWriterPrompt,
								defaultValue: defaultCouncilWriterPrompt,
							},
							{
								key: "councilCriticPrompt",
								label: "Council: Reviewer Prompt",
								help: "What each of the two reviewers is told. {{half}}, {{other_half}} and {{half_length}} are substituted; the two halves, the call record and the transcript are appended automatically.",
								value: councilCriticPrompt,
								defaultValue: defaultCouncilCriticPrompt,
							},
							{
								key: "councilSynthesizerPrompt",
								label: "Council: Synthesizer Prompt",
								help: "What the pass that joins the two halves is told. {{original_length}} and {{max_length}} are substituted; the retrospective step, the answer format and the halves are appended automatically.",
								value: councilSynthesizerPrompt,
								defaultValue: defaultCouncilSynthesizerPrompt,
							},
						] as const
					).map((field) => (
						<div className="space-y-2 pt-1" key={field.key}>
							<Label className="text-sm font-medium text-foreground">{field.label}</Label>
							<p className="text-xs text-muted-foreground">{field.help} Leave empty for the built-in prompt.</p>
							<DebouncedTextArea
								disabled={councilCompactionEnabled === false}
								initialValue={field.value ?? ""}
								maxRows={24}
								minRows={3}
								onChange={(value) => updateSetting(field.key, value)}
								placeholder={field.defaultValue}
							/>
							<div className="flex flex-wrap items-start gap-2">
								<LoadDefaultPromptButton
									currentValue={field.value}
									defaultValue={field.defaultValue}
									disabled={councilCompactionEnabled === false}
									label={field.label}
									onLoad={(value) => updateSetting(field.key, value)}
								/>
								{field.value?.trim() ? (
									<VSCodeButton appearance="secondary" onClick={() => updateSetting(field.key, "")}>
										Reset to default
									</VSCodeButton>
								) : null}
							</div>
						</div>
					))}
				</div>

				{/* The third thing that rewrites reasoning, and the only one that
				    runs without compaction: it fires on a single capped turn,
				    whatever the transcript is doing. */}
				<div className="space-y-2 pt-2">
					<div className="flex items-center justify-between w-full">
						<Label className="text-sm font-medium text-foreground">Capped Thinking Prompt</Label>
						<Switch
							checked={cappedThinkingEnabled ?? true}
							className="shrink-0"
							id="cappedThinkingEnabled"
							onCheckedChange={(checked) => updateSetting("cappedThinkingEnabled", checked)}
							size="lg"
						/>
					</div>
					<p className="text-xs text-muted-foreground">
						A turn that runs out of thinking budget is cut mid-sentence, and the next turn re-derives the same
						reasoning from the beginning rather than continuing it. This replaces the abandoned reasoning, for the
						next request only, with a note of what it had settled. Needs a thinking budget to detect one, and stands
						down where none is known. Leave empty for the built-in prompt.
					</p>
					<DebouncedTextArea
						disabled={cappedThinkingEnabled === false}
						initialValue={cappedThinkingPrompt ?? ""}
						maxRows={24}
						minRows={4}
						onChange={(value) => updateSetting("cappedThinkingPrompt", value)}
						placeholder={defaultCappedThinkingPrompt}
					/>
					<div className="flex flex-wrap items-start gap-2">
						<LoadDefaultPromptButton
							currentValue={cappedThinkingPrompt}
							defaultValue={defaultCappedThinkingPrompt}
							disabled={cappedThinkingEnabled === false}
							label="Capped Thinking Prompt"
							onLoad={(value) => updateSetting("cappedThinkingPrompt", value)}
						/>
						{cappedThinkingPrompt?.trim() ? (
							<VSCodeButton appearance="secondary" onClick={() => updateSetting("cappedThinkingPrompt", "")}>
								Reset to default
							</VSCodeButton>
						) : null}
					</div>
				</div>
			</Section>
		</div>
	)
}
export default memo(FeatureSettingsSection)
