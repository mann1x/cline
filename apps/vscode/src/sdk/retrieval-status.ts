import { readFile, writeFile } from "node:fs/promises"
import { basename } from "node:path"
import {
	createEmbedPacer,
	type EmbedPacer,
	embedGateState,
	isLanceDbLoaded,
	lanceDbStatus,
	memoryWorkspaceKey,
	readServerLoad,
	recentEmbedRequests,
	resolveLanceDbRuntimeDirectory,
	resolveRetrievalBaseUrl,
	sharedCodeIndex,
	sharedLibrary,
	sharedMemory,
} from "@cline/core"
import { isCodeIndexWorkspace } from "@cline/shared"
import type {
	MemoryNoteView,
	RetrievalAction,
	RetrievalActionResult,
	RetrievalEmbedderMonitor,
	RetrievalEmbedJob,
	RetrievalEmbedPerformance,
	RetrievalEmbedRequest,
	RetrievalStatus,
} from "@shared/retrieval-status"
import { Logger } from "@shared/services/Logger"
import { getCwd } from "@utils/path"
import { HostProvider } from "@/hosts/host-provider"
import { readCodeIndexStatus, vscodeCodeSearch } from "./code-search"
import {
	checkEmbeddingEndpoint,
	checkRerankingEndpoint,
	describeEmbeddingEndpoint,
	listConfiguredEmbeddingModels,
	listConfiguredRerankingModels,
} from "./embedding-endpoint"
import { listImageModels, readImageSupport } from "./image-support"
import { readLibraryCatalogue, readScrapeState, runLibraryAction } from "./library-catalogue"
import {
	installLibraryVectors,
	libraryVectorsInstallState,
	readEmbeddingEndpoint,
	readLibrarySettings,
	readMemorySettings,
} from "./library-config"

/**
 * What the Library and Memory panels show about the engine under them, and
 * the things they do that a setting cannot: download LanceDB, make and
 * delete a memory, write one to a file and read one back.
 *
 * One call with an `action`, answered with the status after it, so a panel
 * never shows a state older than the thing it just did.
 */

const embedJobs: { library?: RetrievalEmbedJob; memory?: RetrievalEmbedJob } = {}
/** The running Library job's pacer, for the panel's line on its pace. */
const embedPacers: { library?: EmbedPacer } = {}
/** The running jobs' stops, for Pause. */
const embedStops: { library?: AbortController; memory?: AbortController } = {}
/** Paused from the panel: Automatic indexing leaves them until Embed is pressed. */
const pausedByUser = new Set<"library" | "memory">()
/** When an automatic run last failed: the next waits a while (an endpoint down). */
const autoFailedAt: { library?: number; memory?: number } = {}
const AUTO_RETRY_AFTER_MS = 10 * 60_000
/** Runs stopped because the embedding model or endpoint changed under them. */
const stoppedForChange = new Set<AbortController>()

/**
 * A run on a model or endpoint the settings no longer name is stopped: it
 * would go on filling the old model's vectors from the old server, under the
 * panel's new name (pandorum, 2026-12-02: the endpoint moved to xOllama and
 * the Library kept embedding on solidPC). The next tick starts one on the new
 * settings, which probes the model first, so a known model under a new name
 * carries on with its vectors.
 */
function stopRunsOnOldSettings(): boolean {
	const now = readEmbeddingEndpoint()
	let stopped = false
	for (const target of ["library", "memory"] as const) {
		const job = embedJobs[target]
		const stop = embedStops[target]
		if (!job?.running || !stop || job.model === undefined) continue
		if (now && job.model === now.model && job.baseUrl === now.baseUrl) continue
		stoppedForChange.add(stop)
		stop.abort(new Error("The embedding settings changed"))
		Logger.log(
			`[Library] ${target === "library" ? "Library" : "Memory"} embedding stopped: the embedding model or endpoint changed (was ${job.model} at ${job.baseUrl})`,
		)
		stopped = true
	}
	return stopped
}

/**
 * Give vectors to everything in a store that has none for the embedding
 * model now set. Started from a panel and followed through the status: for
 * a library of books it runs for a long while, and it is the user who
 * decides when, not a task that happens to add a document.
 */
function startEmbedding(target: "library" | "memory", options: { auto?: boolean } = {}): string | undefined {
	if (embedJobs[target]?.running) {
		return undefined
	}
	const configured = readEmbeddingEndpoint()
	if (!configured) {
		throw new Error(describeEmbeddingEndpoint().problem ?? "No embedding model is set.")
	}
	// The connection limits follow the setting while the run goes: the gate
	// reads them at each request, and a run kept the ones it started with
	// (pandorum, 2026-12-02: 3 per service set, the run still held to 2).
	const embedding = {
		...configured,
		get connections() {
			return readEmbeddingEndpoint()?.connections ?? configured.connections
		},
	}
	if (!options.auto) pausedByUser.delete(target)
	const stop = new AbortController()
	embedStops[target] = stop
	const job: RetrievalEmbedJob = {
		target,
		running: true,
		done: 0,
		total: 0,
		model: embedding.model,
		baseUrl: embedding.baseUrl,
		...(options.auto ? { auto: true } : {}),
	}
	embedJobs[target] = job
	const librarySettings = readLibrarySettings()
	const pacer =
		target === "library"
			? createEmbedPacer(embedding.baseUrl, () => readLibrarySettings().embeddingPriority, {
					// The run's share of the endpoint: its connections per service.
					parallel: () => readEmbeddingEndpoint()?.connections?.perService ?? 1,
					model: embedding.model,
					...(embedding.apiKey ? { headers: { Authorization: `Bearer ${embedding.apiKey}` } } : {}),
				})
			: undefined
	if (target === "library") embedPacers.library = pacer
	const run =
		target === "library"
			? sharedLibrary().embedPending({
					embedding,
					settings: librarySettings,
					probe: true,
					signal: stop.signal,
					...(pacer ? { pacer } : {}),
					onPassages: (progress) => {
						job.done = progress.documentIndex
						job.total = progress.documentCount
						job.passages = { done: progress.done, total: progress.total }
					},
					onProgress: (progress) => {
						job.done = progress.documentIndex + 1
						job.total = progress.documentCount
						job.passages = undefined
					},
				})
			: sharedMemory().embedPending({
					embedding,
					probe: true,
					signal: stop.signal,
					onProgress: (progress) => {
						job.done = progress.done
						job.total = progress.total
					},
				})
	const what = target === "library" ? "document" : "note"
	if (options.auto) {
		Logger.log(
			`[Library] Automatic indexing started: embedding with ${embedding.model} at ${librarySettings.embeddingPriority} priority`,
		)
	}
	void run
		.then((result) => {
			if (options.auto) {
				Logger.log(
					`[Library] Automatic indexing finished: ${result.skipped ? `nothing embedded (${result.skipped})` : `${result.documents} ${what}${result.documents === 1 ? "" : "s"} embedded`}`,
				)
			}
			job.result = result.skipped
				? `Nothing was embedded: ${result.skipped}`
				: result.documents === 0
					? `Every ${what} already has vectors for ${embedding.model}.`
					: `Embedded ${result.documents} ${what}${result.documents === 1 ? "" : "s"} with ${embedding.model}.`
		})
		.catch((error) => {
			if (stop.signal.aborted && stoppedForChange.has(stop)) {
				stoppedForChange.delete(stop)
				job.result = `Stopped after ${job.done} ${what}${job.done === 1 ? "" : "s"}: the embedding model or endpoint changed. What was embedded is kept; a run on the new settings follows.`
				return
			}
			if (stop.signal.aborted) {
				Logger.log(`[Library] Embedding paused after ${job.done} ${what}${job.done === 1 ? "" : "s"}`)
				job.paused = true
				job.result = `Paused after ${job.done} ${what}${job.done === 1 ? "" : "s"}. What was embedded is kept; Embed carries on from there.`
				return
			}
			if (options.auto) autoFailedAt[target] = Date.now()
			job.error = `Embedding stopped after ${job.done} ${what}${job.done === 1 ? "" : "s"}: ${error instanceof Error ? error.message : String(error)}. What was done is kept; ${options.auto ? "it is tried again in 10 minutes, or" : "run it again to carry on, or"} press Embed.`
			Logger.warn(`[Library] ${job.error}`)
		})
		.finally(() => {
			job.running = false
			if (embedStops[target] === stop) embedStops[target] = undefined
			pacer?.dispose()
			if (target === "library" && embedPacers.library === pacer) embedPacers.library = undefined
		})
	return undefined
}

/**
 * Automatic indexing: the Library's documents without vectors for the model
 * now set are embedded by themselves, after a restart (an unfinished run
 * carries on), a model change or new documents. Not while paused from the
 * panel, not with the setting off, and not again for a while after a failure.
 */
export function autoIndexTick(now: number = Date.now()): boolean {
	// Before anything else: a run on settings that changed goes, auto or not.
	if (stopRunsOnOldSettings()) return false
	const settings = readLibrarySettings()
	if (!settings.enabled || !settings.autoIndex) return false
	if (embedJobs.library?.running || pausedByUser.has("library")) return false
	if (autoFailedAt.library !== undefined && now - autoFailedAt.library < AUTO_RETRY_AFTER_MS) return false
	const embedding = readEmbeddingEndpoint()
	if (!embedding) return false
	const lance = lanceDbStatus({ directory: resolveLanceDbRuntimeDirectory() })
	if (!lance.installed || !lance.working) return false
	const counts = sharedLibrary().store.counts(embedding.model)
	if (counts.documents <= counts.embeddedDocuments) return false
	try {
		startEmbedding("library", { auto: true })
		return true
	} catch (error) {
		Logger.warn(`[Library] Automatic indexing did not start: ${error instanceof Error ? error.message : String(error)}`)
		return false
	}
}

/** Runs autoIndexTick shortly after activation and then every minute. */
export function startAutoIndexing(): { dispose(): void } {
	const tick = () => {
		try {
			autoIndexTick()
		} catch (error) {
			Logger.warn(`[Library] Automatic indexing check failed: ${error instanceof Error ? error.message : String(error)}`)
		}
	}
	const first = setTimeout(tick, 20_000)
	const timer = setInterval(tick, 60_000)
	return {
		dispose: () => {
			clearTimeout(first)
			clearInterval(timer)
		},
	}
}

/** What the requests of the last five minutes add up to; undefined with none. */
export function summarizeEmbedRequests(
	requests: readonly RetrievalEmbedRequest[],
	now: number = Date.now(),
): RetrievalEmbedPerformance | undefined {
	const window = requests.filter((request) => now - request.at <= 5 * 60_000)
	if (window.length === 0) return undefined
	const done = window.filter((request) => request.ok)
	const times = done.map((request) => request.tookMs).sort((a, b) => a - b)
	const at = (share: number) => times[Math.min(times.length - 1, Math.floor(share * times.length))] ?? 0
	const busyMs = done.reduce((sum, request) => sum + request.tookMs, 0)
	const chars = done.reduce((sum, request) => sum + request.chars, 0)
	const told = done.filter((request) => request.tokens !== undefined)
	const tokens = told.reduce((sum, request) => sum + (request.tokens ?? 0), 0)
	const toldMs = told.reduce((sum, request) => sum + request.tookMs, 0)
	const first = window[0]
	const spanMs = Math.max(1, now - (first.at - first.tookMs))
	return {
		count: window.length,
		failed: window.length - done.length,
		medianMs: at(0.5),
		p90Ms: at(0.9),
		charsPerSecond: busyMs > 0 ? Math.round((chars * 1000) / busyMs) : 0,
		...(told.length > 0 && toldMs > 0 ? { tokensPerSecond: Math.round((tokens * 1000) / toldMs) } : {}),
		textsPerSecond: Math.round((done.reduce((sum, request) => sum + request.texts, 0) * 1000 * 10) / spanMs) / 10,
		meanWaitMs: Math.round(window.reduce((sum, request) => sum + request.waitedMs, 0) / window.length),
		spanMs,
	}
}

/** The embedding server as it stands now, for the Embedding tab's monitor. */
export async function readEmbedderMonitor(fetcher: typeof fetch = fetch): Promise<RetrievalEmbedderMonitor> {
	const embedding = readEmbeddingEndpoint()
	const job = embedJobs.library
	const library =
		job?.running === true
			? {
					done: job.done,
					total: job.total,
					...(embedPacers.library ? { pace: embedPacers.library.describe() } : {}),
					...(job.auto ? { auto: true } : {}),
				}
			: undefined
	if (!embedding) {
		return {
			reachable: false,
			source: "none",
			ours: { inFlight: 0, texts: 0, queued: 0, byService: {} },
			requests: [],
			error: describeEmbeddingEndpoint().problem ?? "No embedding model is set.",
		}
	}
	const server = resolveRetrievalBaseUrl(embedding.baseUrl).replace(/\/v1$/, "")
	const gate = embedGateState(server)
	const requests = recentEmbedRequests(server)
	const performance = summarizeEmbedRequests(requests)
	const headers = embedding.apiKey ? { Authorization: `Bearer ${embedding.apiKey}` } : undefined
	const startedAt = Date.now()
	const load = await readServerLoad(embedding.baseUrl, {
		fetch: fetcher,
		model: embedding.model,
		...(headers ? { headers } : {}),
	}).catch(() => undefined)
	const answerMs = Date.now() - startedAt
	let reachable = load !== undefined
	let error: string | undefined
	if (!load) {
		// Not telling its load is not the same as not answering.
		const answer = await fetcher(`${server}/v1/models`, { headers, signal: AbortSignal.timeout(3000) }).catch(
			(cause: unknown) => {
				error = cause instanceof Error ? cause.message : String(cause)
				return undefined
			},
		)
		reachable = answer !== undefined
		if (answer && !answer.ok) error = `answered ${answer.status}`
	}
	return {
		baseUrl: server,
		model: embedding.model,
		reachable,
		source: load?.source ?? "none",
		...(load?.source === "llama.cpp"
			? { processing: load.processing, deferred: load.deferred, ...(load.slots ? { slots: load.slots } : {}) }
			: {}),
		...(load?.source === "xollama" ? { gpuUtil: load.gpuUtil, modelLoaded: load.loaded } : {}),
		...(load ? { answerMs } : {}),
		ours: {
			inFlight: gate?.inFlight ?? 0,
			texts: gate?.inFlightTexts ?? 0,
			queued: gate?.queued ?? 0,
			byService: gate?.byService ?? {},
		},
		...(embedding.connections ? { limits: embedding.connections } : {}),
		...(library ? { library } : {}),
		requests: requests.slice(-30),
		...(performance ? { performance } : {}),
		...(error ? { error } : {}),
	}
}

/** The last status read, for actions polled too often to read it again. */
let lastStatus: RetrievalStatus | undefined

/**
 * Whether anything here uses LanceDB: the Library, Memory, or a code index
 * for this folder (which needs an embedding model as well).
 *
 * Settings reads the status as soon as it opens, the provider page included,
 * and the native library, once loaded, stays in the extension host with its
 * thread pool until the host ends. On pandorum (2026-12-08) it was loaded
 * that way with all three off, and was still there when the host ran out of
 * memory. A status read loads it only when one of them is on.
 */
export function lanceDbInUse(folder: string, hasEmbedding: boolean): boolean {
	const library = readLibrarySettings()
	return library.enabled || readMemorySettings().enabled || (hasEmbedding && isCodeIndexWorkspace(library, folder))
}

export async function readRetrievalStatus(): Promise<RetrievalStatus> {
	const path = await getCwd()
	const embedding = readEmbeddingEndpoint()
	const install = libraryVectorsInstallState()
	const libraryCounts = sharedLibrary().store.counts(embedding?.model)
	const memory = sharedMemory()
	const memoryCounts = memory.counts(embedding?.model)
	const lanceDirectory = resolveLanceDbRuntimeDirectory()
	const vectorsUsed = lanceDbInUse(path, embedding !== undefined) || isLanceDbLoaded({ directory: lanceDirectory })
	// Opening LanceDB is what listing its sets takes; where it does not load,
	// there are none to list and the box above says why. Where nothing uses
	// it, it is not opened just to list them: see lanceDbInUse.
	const [libraryVectorSets, memoryVectorSets] = vectorsUsed
		? await Promise.all([
				sharedLibrary()
					.vectorSets(embedding?.model)
					.catch(() => []),
				memory.vectorSets(embedding?.model).catch(() => []),
			])
		: [[], []]
	const status: RetrievalStatus = {
		lancedb: {
			...lanceDbStatus({ directory: lanceDirectory, load: vectorsUsed }),
			installing: install.installing,
			...(install.progress ? { progress: install.progress } : {}),
			...(install.lastError ? { lastInstallError: install.lastError } : {}),
		},
		...(embedding ? { embeddingModel: embedding.model } : {}),
		embedding: describeEmbeddingEndpoint(),
		library: {
			enabled: readLibrarySettings().enabled,
			collections: libraryCounts.collections,
			documents: libraryCounts.documents,
			passages: libraryCounts.chunks,
			embeddedDocuments: libraryCounts.embeddedDocuments,
			vectorSets: libraryVectorSets,
			autoIndex: readLibrarySettings().autoIndex,
		},
		memory: {
			enabled: readMemorySettings().enabled,
			memories: memory.listMemories(),
			notes: memoryCounts.notes,
			embeddedNotes: memoryCounts.embeddedNotes,
			vectorSets: memoryVectorSets,
		},
		embedJobs: {
			...embedJobs,
			...(embedJobs.library
				? {
						library: {
							...embedJobs.library,
							...(embedJobs.library.running && embedPacers.library ? { pace: embedPacers.library.describe() } : {}),
						},
					}
				: {}),
		},
		catalogue: await readLibraryCatalogue(),
		scrape: readScrapeState(),
		codeIndex: readCodeIndexStatus(path),
		// The folder's name from either kind of separator: the host's own basename knows only its own.
		workspace: {
			path,
			key: memoryWorkspaceKey(path),
			name:
				path
					.replace(/[\\/]+$/, "")
					.split(/[\\/]/)
					.pop() ?? "",
		},
	}
	lastStatus = status
	return status
}

const fileName = (name: string) => `${name.replace(/[^\p{L}\p{N}._-]+/gu, "-").replace(/^-+|-+$/g, "") || "memory"}.memory.json`

type Outcome = Pick<
	RetrievalActionResult,
	"models" | "check" | "books" | "book" | "imageSupport" | "imageModels" | "notes" | "embedder"
>

/** A memory's notes for the panel, newest first. */
function noteViews(memory: ReturnType<typeof sharedMemory>, name: string): MemoryNoteView[] {
	return memory.list({ memories: [name] }).map((item) => ({
		id: item.id,
		text: item.text,
		tags: item.tags,
		createdAt: item.createdAt,
		kind: item.kind ?? "fact",
		status: item.status ?? "noted",
		...(item.reason ? { reason: item.reason } : {}),
		places: (item.places ?? []).map((place) => (place.line ? `${place.path}:${place.line}` : place.path)),
		...(item.origin?.by ? { by: item.origin.by } : {}),
		evidence: (item.evidence ?? []).map((entry) => entry.text),
		history: item.history ?? [],
		...(item.settled?.reason ? { settledReason: item.settled.reason } : {}),
		...(item.settled?.at ? { settledAt: item.settled.at } : {}),
		merged: item.merged ?? [],
		recalled: item.recalled?.count ?? 0,
		...(item.expiresAt ? { expiresAt: item.expiresAt } : {}),
		...(item.board ? { board: item.board } : {}),
	}))
}

/** What the Memory panel's board actions need from the running extension. */
export interface RetrievalHost {
	/** Start the next new conversation from this saved board. */
	useBoard?: (seed: {
		events: unknown[]
		by: string
		noteId: string
		memory: string
		keepUpdated: boolean
		about?: string
	}) => void
}

async function act(request: RetrievalAction, outcome: Outcome, host: RetrievalHost = {}): Promise<string | undefined> {
	const memory = sharedMemory()
	switch (request.action) {
		case "status":
			return undefined
		case "embeddingModels":
			outcome.models = await listConfiguredEmbeddingModels()
			return undefined
		case "rerankingModels":
			outcome.models = await listConfiguredRerankingModels()
			return undefined
		case "embedderMonitor":
			outcome.embedder = await readEmbedderMonitor()
			return undefined
		case "imageSupport":
			outcome.imageSupport = await readImageSupport()
			return undefined
		case "imageModels":
			outcome.imageModels = await listImageModels(request.providerId, request.baseUrl)
			return undefined
		case "checkEmbedding":
			outcome.check = await checkEmbeddingEndpoint()
			return undefined
		case "embedNow":
			return startEmbedding(request.target)
		case "pauseEmbedding":
			pausedByUser.add(request.target)
			embedStops[request.target]?.abort(new Error("Paused"))
			return undefined
		case "deleteVectors": {
			const store = request.target === "library" ? sharedLibrary() : memory
			if (!(await store.deleteVectorSet(request.table))) {
				throw new Error("There is no such set of vectors.")
			}
			return "Deleted that set of vectors. Its documents are embedded again if its model is set again."
		}
		case "checkReranking":
			outcome.check = await checkRerankingEndpoint()
			return undefined
		case "installVectors":
			// Not awaited: it is a download of hundreds of megabytes, and the
			// panel follows it through the status.
			void installLibraryVectors()
			return undefined
		case "codeIndexRefresh": {
			const root = await getCwd()
			if (!vscodeCodeSearch().available(root)) {
				throw new Error(
					describeEmbeddingEndpoint().problem ??
						(readEmbeddingEndpoint() ? "This folder's code index is not turned on." : "No embedding model is set."),
				)
			}
			// Not awaited: a large folder takes minutes, and the panel follows it.
			void vscodeCodeSearch().refresh(root)
			return undefined
		}
		case "codeIndexDelete": {
			const root = await getCwd()
			if (vscodeCodeSearch().state(root).running) {
				throw new Error("The index is being built. Delete it once that has finished.")
			}
			return (await sharedCodeIndex().remove(root)) ? "Deleted this folder's code index." : "This folder has no code index."
		}
		case "createMemory": {
			const workspace = request.forWorkspace ? await getCwd() : undefined
			const made = memory.createMemory({ name: request.name, ...(workspace ? { workspace } : {}) })
			return `Made the memory "${made.name}".`
		}
		case "renameMemory": {
			const renamed = memory.renameMemory(request.name, request.to)
			return renamed.name === request.name ? undefined : `Renamed "${request.name}" to "${renamed.name}".`
		}
		case "deleteMemory": {
			const notes = await memory.deleteMemory(request.name)
			return `Deleted the memory "${request.name}" and its ${notes} note${notes === 1 ? "" : "s"}.`
		}
		case "exportMemory": {
			const data = memory.exportMemory(request.name)
			const chosen = await HostProvider.window.showSaveDialog({
				options: { defaultPath: fileName(request.name), filters: { "Cerebriline memory": { extensions: ["json"] } } },
			})
			if (!chosen.selectedPath) {
				return undefined
			}
			await writeFile(chosen.selectedPath, `${JSON.stringify(data, null, 2)}\n`, "utf8")
			return `Wrote ${data.notes.length} note${data.notes.length === 1 ? "" : "s"} of "${request.name}" to ${chosen.selectedPath}.`
		}
		case "memoryNotes":
			outcome.notes = noteViews(memory, request.name)
			return undefined
		case "settleNote": {
			// The user's verdict: the one way a note is confirmed or set aside.
			const settled = memory.settle(
				request.id,
				{ status: request.status, ...(request.reason ? { reason: request.reason } : {}) },
				{ memories: [request.name] },
			)
			outcome.notes = noteViews(memory, request.name)
			return request.status === "noted"
				? `${settled.id} is noted again, as the model left it.`
				: `Marked ${settled.id} ${request.status}.`
		}
		case "useBoard": {
			const saved = memory.readBoard(request.id, { memories: [request.name] })
			if (!saved) throw new Error(`There is no saved board ${request.id} in "${request.name}".`)
			if (!host.useBoard) throw new Error("A board can be used only from the Cerebriline panel.")
			host.useBoard({
				events: saved.board.events,
				by: `memory:${request.id}`,
				noteId: request.id,
				memory: request.name,
				keepUpdated: saved.board.keepUpdated,
				about: [
					request.id,
					saved.board.title ? `"${saved.board.title}"` : "",
					saved.board.savedAt ? `saved ${saved.board.savedAt.slice(0, 10)}` : "",
				]
					.filter(Boolean)
					.join(", "),
			})
			return `The next new conversation starts from board ${request.id} (${saved.board.tasks} task${saved.board.tasks === 1 ? "" : "s"}, ${saved.board.open} open).`
		}
		case "boardKeepUpdated": {
			const updated = memory.setBoardKeepUpdated(request.id, request.keepUpdated, { memories: [request.name] })
			outcome.notes = noteViews(memory, request.name)
			return updated.board?.keepUpdated
				? `${request.id} is rewritten by every change in a conversation working from it.`
				: `${request.id} stays as saved.`
		}
		case "forgetNote": {
			const removed = await memory.forget(request.id, { memories: [request.name] })
			outcome.notes = noteViews(memory, request.name)
			if (!removed) throw new Error(`There is no note ${request.id} in "${request.name}".`)
			return `Forgot ${request.id}.`
		}
		case "consolidateMemory": {
			const result = await memory.consolidate({ memories: [request.name] })
			outcome.notes = noteViews(memory, request.name)
			return result.merged === 0
				? `No two notes in "${request.name}" say the same.`
				: `Merged ${result.merged} note${result.merged === 1 ? "" : "s"} into ${result.into.join(", ")}; their ids now reach the note they went into.`
		}
		case "importMemory": {
			const chosen = await HostProvider.window.showOpenDialogue({
				canSelectMany: false,
				openLabel: "Import memory",
				namedFilters: {},
				filters: { files: ["json"] },
			})
			const path = chosen.paths[0]
			if (!path) {
				return undefined
			}
			let data: unknown
			try {
				data = JSON.parse(await readFile(path, "utf8"))
			} catch {
				throw new Error(`${basename(path)} is not a JSON file.`)
			}
			const embedding = readEmbeddingEndpoint()
			const result = await memory.importMemory(data, {
				...(request.into ? { into: request.into } : {}),
				...(embedding ? { endpoints: { embedding } } : {}),
			})
			return `Read ${basename(path)} into "${result.memory}"${result.created ? ", a new memory" : ""}: ${result.added} added, ${result.unchanged} already there${result.skipped ? `, ${result.skipped} skipped (empty or too long)` : ""}.`
		}
		default:
			return runLibraryAction(request, outcome)
	}
}

/** Do one thing and say where everything stands afterwards. A failure is an answer, not a throw. */
export async function runRetrievalAction(raw: string, host: RetrievalHost = {}): Promise<RetrievalActionResult> {
	let message: string | undefined
	let error: string | undefined
	const outcome: Outcome = {}
	try {
		const request = JSON.parse(raw || "{}") as RetrievalAction
		message = await act(request, outcome, host)
	} catch (cause) {
		error = cause instanceof Error ? cause.message : String(cause)
	}
	return {
		ok: error === undefined,
		...(message ? { message } : {}),
		...(error ? { error } : {}),
		...outcome,
		// The monitor is polled every few seconds: the status (which opens
		// LanceDB to list its vector sets) is the last one read.
		status: outcome.embedder && lastStatus !== undefined ? lastStatus : await readRetrievalStatus(),
	}
}
