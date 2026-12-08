/**
 * What the Library and Memory panels are told about the engine under them,
 * and what they can ask of it. Types only, shared by the host that answers
 * and the panels that ask, so the two cannot disagree about a field.
 */

export interface RetrievalLanceDbStatus {
	/** The version this build installs. */
	version: string
	platform: string
	installed: boolean
	/** Installed, and the native library loaded in the extension host. */
	working: boolean
	error?: string
	/** Installed and not loaded, because the Library, Memory and the code index are all off. */
	idle?: boolean
	/** Why it cannot run on this machine at all. */
	unsupported?: string
	installBytes?: number
	root: string
	installing: boolean
	progress?: { packageIndex: number; packageCount: number }
	lastInstallError?: string
}

export interface RetrievalMemoryInfo {
	name: string
	main: boolean
	notes: number
	/** The key of the workspace it was made for (see `memoryWorkspaceKey`). */
	workspace?: string
	createdAt: string
}

/** The embedding endpoint as the Embedding tab has it, and what stops it when something does. */
export interface RetrievalEmbeddingState {
	/** “Use an embedding model” is ticked. */
	enabled: boolean
	useProvider: boolean
	model: string
	/** The address requests go to, once one can be worked out. */
	baseUrl?: string
	/** Where that address is from. */
	source?: "provider" | "typed"
	providerId?: string
	/** The one thing that stops embedding, in words. Absent when nothing does. */
	problem?: string
}

/** The models a server has that can embed, or all of its models when it cannot say. */
export interface RetrievalEmbeddingModels {
	kind: "ollama" | "openai" | "unknown"
	/** True when the list holds embedding models only. */
	filtered: boolean
	models: string[]
	baseUrl?: string
	error?: string
}

/** One real request to an endpoint, and what came of it. */
export interface RetrievalEndpointCheck {
	ok: boolean
	detail: string
}

/** One set of vectors on disk: an embedding model at one vector size. */
export interface RetrievalVectorSet {
	table: string
	model: string
	dimension: number
	vectors: number
	documents: number
	bytes: number
	/** The set the embedding model now set writes to and searches. */
	current: boolean
}

/** A run that gives vectors to what has none, started from a panel. */
export interface RetrievalEmbedJob {
	target: "library" | "memory"
	running: boolean
	done: number
	total: number
	/** Paused from the panel: not started again by itself until Embed is pressed. */
	paused?: boolean
	/** The document being embedded: its passages done, of all. */
	passages?: { done: number; total: number }
	/** How the run is paced, in words (the Library's priority and the embedder's load). */
	pace?: string
	/** Started by itself (Automatic indexing), not from the button. */
	auto?: boolean
	/** The model and endpoint the run embeds with (the settings may have moved on). */
	model?: string
	baseUrl?: string
	/** How the last run ended, when it has. */
	result?: string
	error?: string
}

/** The index of the open folder's code, searched by meaning through search_codebase. */
export interface RetrievalCodeIndexStatus {
	/** Ticked for this folder. Searching it also takes an embedding model. */
	enabled: boolean
	files: number
	passages: number
	/** Being brought up to date now. */
	running: boolean
	progress?: { phase: "reading" | "embedding"; done: number; total: number }
	/** Why the last run stopped short. */
	problem?: string
	/** When the last run finished, in epoch milliseconds. */
	finishedAt?: number
}

export interface RetrievalStatus {
	lancedb: RetrievalLanceDbStatus
	/** The embedding model in use, when one is configured. */
	embeddingModel?: string
	embedding: RetrievalEmbeddingState
	library: {
		enabled: boolean
		collections: number
		documents: number
		passages: number
		embeddedDocuments: number
		vectorSets: RetrievalVectorSet[]
		/** Automatic indexing (the Library settings' autoIndex). */
		autoIndex: boolean
	}
	memory: {
		enabled: boolean
		memories: RetrievalMemoryInfo[]
		notes: number
		embeddedNotes: number
		vectorSets: RetrievalVectorSet[]
	}
	/** The embedding runs started from the panels, one per store. */
	embedJobs: { library?: RetrievalEmbedJob; memory?: RetrievalEmbedJob }
	/** The workspace the panel is open in. */
	workspace: { path: string; key: string; name: string }
	codeIndex: RetrievalCodeIndexStatus
	/** The Library's sections and shelves. */
	catalogue: LibraryCatalogueView
	scrape: ScrapeState
}

/** Whether a model reads images: what its server says, or that it does not say. */
export type ImageSupport = "yes" | "no" | "unknown"

export interface ImageModelChoice {
	provider: string
	model: string
	images: ImageSupport
}

/** What each place a picture-describing model can be named would run. */
export interface RetrievalImageSupport {
	/** The Vision tab's model, when the tab names one. */
	visionTab?: ImageModelChoice
	/** Every saved profile, in the order they are stored. */
	profiles: Array<ImageModelChoice & { name: string }>
}

/** One server's models, split by what it reports about each. */
export interface RetrievalImageModels {
	/** False when the server does not say; nothing may be hidden then. */
	reported: boolean
	vision: string[]
	notVision: string[]
}

/** One note, as the Memory panel lists it. */
export interface MemoryNoteView {
	id: string
	text: string
	tags: string[]
	createdAt: string
	kind: "fact" | "decision" | "preference"
	status: "noted" | "confirmed" | "outdated"
	reason?: string
	/** `path` or `path:line`. */
	places: string[]
	/** Who kept it: the model, the user, or a file it was imported from. */
	by?: "model" | "user" | "import"
	evidence: string[]
	/** What it said before each revision, oldest first. */
	history: Array<{ at: string; text: string }>
	/** The user's reason, for an outdated note. */
	settledReason?: string
	settledAt?: string
	/** Ids folded into it by a merge. */
	merged: string[]
	/** How many times it was given to a task. */
	recalled: number
	expiresAt?: string
	/** Set on a saved task board: the conversation it came from and its counts. */
	board?: {
		sessionId: string
		title?: string
		savedAt: string
		keepUpdated: boolean
		tasks: number
		open: number
	}
}

/** The embedding server as it stands now: the Embedding tab's monitor. */
export interface RetrievalEmbedderMonitor {
	/** Where requests go and with which model; undefined: no embedding model set. */
	baseUrl?: string
	model?: string
	/** Answered at all (the load, or failing that its model list). */
	reachable: boolean
	/** What the server told of its load: llama.cpp's counters, xOllama's GPUs, or nothing. */
	source: "llama.cpp" | "xollama" | "none"
	/** llama.cpp: texts being embedded and texts waiting, all clients together; its slots. */
	processing?: number
	deferred?: number
	slots?: number
	/** xOllama: the busiest GPU holding the model (any GPU while it is not loaded), 0-100. */
	gpuUtil?: number
	modelLoaded?: boolean
	/** How long the load reading took, a rough round trip. */
	answerMs?: number
	/** This window's own requests to it, through the connection limits. */
	ours: {
		inFlight: number
		texts: number
		queued: number
		byService: Partial<Record<"library" | "memory" | "code" | "query", number>>
	}
	/** The connection limits in use; undefined on the session's provider (none). */
	limits?: { perService: number; max: number }
	/** The Library's run, when one goes: how far, and how it is paced. */
	library?: { done: number; total: number; pace?: string; auto?: boolean }
	/** This window's last requests to it, oldest first, and what they add up to. */
	requests: RetrievalEmbedRequest[]
	performance?: RetrievalEmbedPerformance
	error?: string
}

export interface RetrievalEmbedRequest {
	at: number
	service: "library" | "memory" | "code" | "query"
	texts: number
	chars: number
	waitedMs: number
	tookMs: number
	ok: boolean
	tokens?: number
	error?: string
}

/** The recent requests summed up: is the embedder slow, failing, or held back by our limits? */
export interface RetrievalEmbedPerformance {
	/** Requests in the summary (the last few minutes, at most 60). */
	count: number
	failed: number
	/** Sent to answered: the middle one and the slowest tenth. */
	medianMs: number
	p90Ms: number
	/** The embedder's speed per request: characters (and tokens, when told) a second. */
	charsPerSecond: number
	tokensPerSecond?: number
	/** Texts embedded a second over the span, waits and pacing included: the real throughput. */
	textsPerSecond: number
	/** Waiting for a connection before sending, on average: our limits holding requests back. */
	meanWaitMs: number
	/** The span the summary covers. */
	spanMs: number
}

export interface RetrievalActionResult {
	ok: boolean
	/** What happened, for the panel to show. */
	message?: string
	error?: string
	/** What an asking action answered with: a model list, or a check's result. */
	models?: RetrievalEmbeddingModels
	check?: RetrievalEndpointCheck
	imageSupport?: RetrievalImageSupport
	imageModels?: RetrievalImageModels
	/** What a listing action answered with. */
	books?: LibraryBookView[]
	book?: LibraryBookDetails
	notes?: MemoryNoteView[]
	/** What the embedder monitor answered with. */
	embedder?: RetrievalEmbedderMonitor
	status: RetrievalStatus
}

export type RetrievalAction =
	| { action: "status" }
	| { action: "installVectors" }
	| { action: "embeddingModels" }
	/** The models the reranking endpoint lists, to choose the name from. */
	| { action: "rerankingModels" }
	/** The embedding server's load and this window's requests to it; cheap, for polling. */
	| { action: "embedderMonitor" }
	| { action: "checkEmbedding" }
	| { action: "checkReranking" }
	| { action: "imageSupport" }
	| { action: "imageModels"; providerId: string; baseUrl?: string }
	| { action: "embedNow"; target: "library" | "memory" }
	/** Stops a running embedding; what was embedded is kept. */
	| { action: "pauseEmbedding"; target: "library" | "memory" }
	| { action: "deleteVectors"; target: "library" | "memory"; table: string }
	| { action: "createMemory"; name: string; forWorkspace?: boolean }
	| { action: "renameMemory"; name: string; to: string }
	| { action: "deleteMemory"; name: string }
	| { action: "exportMemory"; name: string }
	| { action: "importMemory"; into?: string }
	| { action: "memoryNotes"; name: string }
	| { action: "settleNote"; name: string; id: string; status: "noted" | "confirmed" | "outdated"; reason?: string }
	| { action: "forgetNote"; name: string; id: string }
	/** A saved task board: start the next new conversation from it. */
	| { action: "useBoard"; name: string; id: string }
	/** A saved task board: rewrite it on every change in a conversation working from it. */
	| { action: "boardKeepUpdated"; name: string; id: string; keepUpdated: boolean }
	| { action: "consolidateMemory"; name: string }
	/** Bring the open folder's code index up to date; followed through the status. */
	| { action: "codeIndexRefresh" }
	/** Forget the open folder's code index: its files, passages and vectors. */
	| { action: "codeIndexDelete" }
	| LibraryAction

// ---- the Library's shelves, for the panel that browses them ----

export interface LibraryShelfView {
	id: number
	sectionId: number
	name: string
	description: string
	books: number
	passages: number
}

export interface LibrarySectionView {
	id: number
	name: string
	description: string
	shelves: LibraryShelfView[]
}

export interface LibraryBookView {
	id: number
	title: string
	description: string
	shelfId?: number
	authors?: string[]
	edition?: string
	year?: number
	sources: number
	passages: number
	/** Made from web pages. */
	web: boolean
	updatedAt: string
	trashedAt?: string
	/** Where a trashed book stood, as "Section / Shelf". */
	trashedFrom?: string
	/** The day the trash lets go of it. */
	purgedOn?: string
}

export interface LibrarySourceView {
	id: number
	kind: "file" | "web" | "text"
	name: string
	url?: string
	bytes: number
	addedAt: string
	removedAt?: string
}

export interface LibraryBookDetails extends LibraryBookView {
	/** The book's folder on disk. */
	directory: string
	metadata: Record<string, unknown>
	sourceList: LibrarySourceView[]
	pictures: number
	describedPictures: number
}

export interface LibraryCatalogueView {
	sections: LibrarySectionView[]
	books: number
	trash: number
	problems: string[]
	/** The librarian skill is on, so the model can add to and reorganise the Library. */
	librarian: boolean
	trashDays: number
}

/** The scraping endpoint as it is set up, and what stops it when something does. */
export interface ScrapeState {
	enabled: boolean
	/** The tick in the API configuration. */
	allowed: boolean
	baseUrl: string
	maxPages: number
	maxDepth: number
	/** Scraping is the librarian's only; off, every task gets `web_scrape`. */
	librarianOnly: boolean
	/** What a site crawl may fetch besides its pages. */
	maxFiles: number
	maxFileMb: number
	maxTotalMb: number
	keySet: boolean
	problem?: string
}

export type LibraryAction =
	| { action: "libraryBooks"; shelfId: number }
	| { action: "libraryTrash" }
	| { action: "libraryBook"; bookId: number }
	| { action: "librarySection"; op: "create" | "update" | "delete"; id?: number; name?: string; description?: string }
	| {
			action: "libraryShelf"
			op: "create" | "update" | "delete"
			id?: number
			sectionId?: number
			name?: string
			description?: string
	  }
	| { action: "libraryBookEdit"; bookId: number; title?: string; description?: string; shelfId?: number }
	| { action: "libraryBookDelete"; bookId: number }
	| { action: "libraryBookRestore"; bookId: number }
	| { action: "libraryBookPurge"; bookId: number }
	| { action: "libraryEmptyTrash" }
	/** Cancels the librarian calls that are reading files; each fails with its report. */
	| { action: "libraryCancelImport" }
	| { action: "librarySource"; op: "remove" | "restore"; sourceId: number }
	| {
			action: "libraryExport"
			sectionId?: number
			shelfId?: number
			bookId?: number
			/** Ticked in the browser: whole sections and shelves, and single books. Empty or absent is the whole Library. */
			selection?: { sectionIds?: number[]; shelfIds?: number[]; bookIds?: number[] }
	  }
	| { action: "libraryImport"; existing?: "skip" | "replace" | "copy"; shelfId?: number }
	| { action: "setLibrarian"; enabled: boolean }
	| {
			action: "setScrape"
			enabled?: boolean
			allowed?: boolean
			baseUrl?: string
			maxPages?: number
			maxDepth?: number
			librarianOnly?: boolean
			maxFiles?: number
			maxFileMb?: number
			maxTotalMb?: number
			apiKey?: string
	  }
	| { action: "checkScrape" }
