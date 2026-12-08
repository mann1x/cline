import type { RetrievalStatus } from "@shared/retrieval-status"
import { VSCodeButton } from "@vscode/webview-ui-toolkit/react"
import { useState } from "react"
import { SettingsCheckbox } from "../common/SettingsCheckbox"
import type { RetrievalStatusHandle } from "../utils/useRetrievalStatus"

const megabytes = (bytes: number | undefined) => (bytes ? ` (about ${Math.round(bytes / 1024 / 1024)} MB)` : "")

/** A size on disk, in the unit that keeps it to a few digits. */
export function diskSize(bytes: number): string {
	if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`
	if (bytes >= 1024 * 1024) return `${Math.round(bytes / 1024 / 1024)} MB`
	return `${Math.max(1, Math.round(bytes / 1024))} KB`
}

/** LanceDB in one line, as a user would say it. */
export function describeLanceDb(lancedb: RetrievalStatus["lancedb"]): { state: string; tone: "ok" | "off" | "bad" } {
	if (lancedb.installing) {
		const progress = lancedb.progress
		return {
			state: progress
				? `Downloading LanceDB ${lancedb.version}: package ${progress.packageIndex + 1} of ${progress.packageCount}`
				: `Downloading LanceDB ${lancedb.version}`,
			tone: "off",
		}
	}
	if (lancedb.unsupported) {
		return { state: lancedb.unsupported, tone: "bad" }
	}
	if (!lancedb.installed) {
		return { state: `LanceDB ${lancedb.version} is not downloaded`, tone: "off" }
	}
	if (lancedb.idle) {
		return {
			state: `LanceDB ${lancedb.version} is downloaded. It loads when the Library, Memory or a code index needs it.`,
			tone: "off",
		}
	}
	if (!lancedb.working) {
		return {
			state: `LanceDB ${lancedb.version} is downloaded but did not load: ${lancedb.error ?? "no reason given"}`,
			tone: "bad",
		}
	}
	return { state: `LanceDB ${lancedb.version} is downloaded and working`, tone: "ok" }
}

const TONE = {
	ok: "text-(--vscode-testing-iconPassed)",
	off: "text-(--vscode-descriptionForeground)",
	bad: "text-(--vscode-errorForeground)",
} as const

interface RetrievalEngineStatusProps {
	retrieval: RetrievalStatusHandle
	/** Which panel it is shown in: decides the counts under it. */
	kind: "library" | "memory"
	/** The Library's Automatic indexing box, beside the Embed button. */
	autoIndex?: { checked: boolean; onChange: (checked: boolean) => void }
	/** The Library's embedding priority, as a slider under the button. */
	priority?: { value: EmbedPriorityName; onChange: (value: EmbedPriorityName) => void }
}

type EmbedPriorityName = "background" | "low" | "normal" | "high"
const PRIORITIES: EmbedPriorityName[] = ["background", "low", "normal", "high"]
const PRIORITY_TEXT: Record<EmbedPriorityName, string> = {
	background:
		"Background: follows the embedder's load. Almost as fast as High on an embedder nobody else uses, nearly stopped on one with requests queued.",
	low: "Low: sends a quarter of the time, and less as the embedder gets busy with other work.",
	normal: "Normal: sends half the time, and less as the embedder gets busy with other work.",
	high: "High: as fast as the connections allow, whatever else the embedder is doing.",
}

/**
 * Where search by meaning stands: whether LanceDB is there and loads, which
 * embedding model feeds it, and how much of what is stored has vectors.
 * With a button to download it, because ticking "Use an embedding model" is
 * the only other thing that does, and that box is on another panel.
 */
const RetrievalEngineStatus = ({ retrieval, kind, autoIndex, priority }: RetrievalEngineStatusProps) => {
	const { status, busy, run } = retrieval
	const [confirmDelete, setConfirmDelete] = useState<string>()
	if (!status) {
		return <p className="text-xs text-(--vscode-descriptionForeground)">Reading the search engine's status…</p>
	}
	const { lancedb, embeddingModel, embedding } = status
	const described = describeLanceDb(lancedb)
	const canDownload = !lancedb.installed && !lancedb.installing && !lancedb.unsupported
	const stored =
		kind === "library"
			? `${status.library.documents} document${status.library.documents === 1 ? "" : "s"} in ${status.library.collections} collection${status.library.collections === 1 ? "" : "s"}, ${status.library.passages} passage${status.library.passages === 1 ? "" : "s"}`
			: `${status.memory.notes} note${status.memory.notes === 1 ? "" : "s"} in ${status.memory.memories.length} ${status.memory.memories.length === 1 ? "memory" : "memories"}`
	const total = kind === "library" ? status.library.documents : status.memory.notes
	const embedded = kind === "library" ? status.library.embeddedDocuments : status.memory.embeddedNotes
	const things = kind === "library" ? "document" : "note"
	const waiting = Math.max(0, total - embedded)
	const job = status.embedJobs?.[kind]
	const vectorSets = (kind === "library" ? status.library.vectorSets : status.memory.vectorSets) ?? []
	const canEmbed = lancedb.installed && lancedb.working && embeddingModel !== undefined && waiting > 0 && !job?.running
	// The button stays while there is something to embed: Pause while a run
	// goes, Embed otherwise; the Automatic indexing box sits beside it.
	const showControls = canEmbed || Boolean(job?.running)
	return (
		<div className="rounded border border-(--vscode-panel-border) p-2 text-xs flex flex-col gap-1">
			<div className="font-medium text-sm">Search engine</div>
			<div>
				<span className="text-(--vscode-descriptionForeground)">Stored: </span>
				{stored}
			</div>
			<div>
				<span className="text-(--vscode-descriptionForeground)">By keyword: </span>
				working, nothing to download
			</div>
			<div>
				<span className="text-(--vscode-descriptionForeground)">By meaning: </span>
				<span className={TONE[described.tone]}>{described.state}</span>
			</div>
			<div>
				<span className="text-(--vscode-descriptionForeground)">Embedding model: </span>
				{embeddingModel
					? `${embeddingModel}, ${embedded} of ${total} ${kind === "library" ? "documents" : "notes"} have vectors`
					: `none in use. ${embedding.problem ?? "Name one on the Embedding tab of the API configuration."}`}
			</div>
			{lancedb.lastInstallError && !lancedb.installing && !lancedb.installed ? (
				<div className={TONE.bad}>The last download failed: {lancedb.lastInstallError}</div>
			) : null}
			{canDownload ? (
				<div className="mt-1">
					<VSCodeButton appearance="secondary" disabled={busy} onClick={() => void run({ action: "installVectors" })}>
						Download LanceDB{megabytes(lancedb.installBytes)}
					</VSCodeButton>
				</div>
			) : null}
			{job?.running ? (
				<div>
					Embedding with {job.model ?? embeddingModel}
					{job.auto ? " (automatic)" : ""}: {job.total > 0 ? `${job.done} of ${job.total} ${things}s` : "starting"}
					{job.passages ? `, the next one ${job.passages.done} of ${job.passages.total} passages` : ""}…
					{job.pace ? <div className="text-(--vscode-descriptionForeground)">{job.pace}</div> : null}
				</div>
			) : null}
			{showControls || autoIndex ? (
				<div className="mt-1">
					<div className="flex items-center gap-3 flex-wrap">
						{job?.running ? (
							<VSCodeButton
								appearance="secondary"
								disabled={busy}
								onClick={() => void run({ action: "pauseEmbedding", target: kind })}>
								Pause embedding
							</VSCodeButton>
						) : canEmbed ? (
							<VSCodeButton
								appearance="secondary"
								disabled={busy}
								onClick={() => void run({ action: "embedNow", target: kind })}>
								Embed {waiting} {things}
								{waiting === 1 ? "" : "s"} now
							</VSCodeButton>
						) : null}
						{autoIndex ? (
							<SettingsCheckbox checked={autoIndex.checked} onChange={autoIndex.onChange}>
								Automatic indexing
							</SettingsCheckbox>
						) : null}
					</div>
					{priority ? (
						<div className="mt-2 flex flex-col gap-1">
							<label className="flex items-center gap-2">
								<span>Priority</span>
								<input
									aria-label="Embedding priority"
									className="flex-1 max-w-64"
									max={3}
									min={0}
									onChange={(event) => {
										const next = PRIORITIES[Number(event.target.value)]
										if (next) priority.onChange(next)
									}}
									step={1}
									type="range"
									value={PRIORITIES.indexOf(priority.value)}
								/>
								<span className="w-20">{priority.value[0].toUpperCase() + priority.value.slice(1)}</span>
							</label>
							<div className="text-(--vscode-descriptionForeground)">
								{PRIORITY_TEXT[priority.value]} A change applies at once, to a run already going too.
							</div>
						</div>
					) : null}
					{canEmbed ? (
						<p className="mt-1 text-(--vscode-descriptionForeground)">
							{waiting === total
								? `Nothing here has vectors for ${embeddingModel} yet, so it is found by keyword only.`
								: `${waiting} of ${total} ${things}s have no vectors for ${embeddingModel} and are found by keyword only.`}{" "}
							{autoIndex?.checked
								? job?.paused
									? "Paused: Automatic indexing waits until Embed is pressed."
									: "Automatic indexing embeds them within a minute or so."
								: kind === "library"
									? "With Automatic indexing off, only this button embeds them."
									: "Otherwise they are embedded the next time a note is kept."}
						</p>
					) : autoIndex ? (
						<p className="mt-1 text-(--vscode-descriptionForeground)">
							Automatic indexing gives vectors to whatever has none for the embedding model: after a restart, a
							model change or new books. Pause stops a run; what was embedded is kept.
						</p>
					) : null}
				</div>
			) : null}
			{!job?.running && job?.result ? <div className="text-(--vscode-descriptionForeground)">{job.result}</div> : null}
			{!job?.running && job?.error ? <div className={TONE.bad}>{job.error}</div> : null}
			{vectorSets.length > 0 ? (
				<div className="mt-1">
					<div className="text-(--vscode-descriptionForeground)">
						Vectors on disk, one set per embedding model and vector size. A set that is not in use is kept so that
						going back to its model costs nothing.
					</div>
					{vectorSets.map((set) => (
						<div className="flex items-center justify-between gap-2" key={set.table}>
							<span>
								{set.model}, {set.dimension} dimensions, {set.vectors} vector{set.vectors === 1 ? "" : "s"},{" "}
								{diskSize(set.bytes)}
								{set.current ? " (in use)" : ""}
							</span>
							{set.current ? null : confirmDelete === set.table ? (
								<span className="whitespace-nowrap">
									<VSCodeButton
										appearance="secondary"
										disabled={busy}
										onClick={() => {
											setConfirmDelete(undefined)
											void run({ action: "deleteVectors", target: kind, table: set.table })
										}}>
										Delete {set.vectors} vectors
									</VSCodeButton>{" "}
									<VSCodeButton appearance="icon" onClick={() => setConfirmDelete(undefined)}>
										Keep
									</VSCodeButton>
								</span>
							) : (
								<VSCodeButton
									appearance="icon"
									disabled={busy}
									onClick={() => setConfirmDelete(set.table)}
									title={`Delete the vectors made with ${set.model}`}>
									Delete
								</VSCodeButton>
							)}
						</div>
					))}
				</div>
			) : null}
			{lancedb.installed && lancedb.working && !embeddingModel ? (
				<div className="text-(--vscode-descriptionForeground)">
					LanceDB is ready, and nothing uses it until an embedding model is named.
				</div>
			) : null}
		</div>
	)
}

export default RetrievalEngineStatus
