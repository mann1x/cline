/**
 * How many embedding requests go to one server at once, and how fast a long
 * run sends them.
 *
 * A single embedding server is shared: the Library catching up on a shelf of
 * books, Memory keeping and recalling notes, the code index, the searches of
 * a running task, and other programs (pandorum, 2026-12-02: the Library's
 * four parallel requests made the solidPC embedder lag for everyone).
 *
 * - The gate: per server (its base URL), at most `max` requests in flight,
 *   and at most `perService` of them for one service, so the Library never
 *   takes more than its share and Memory is never starved. A search's query
 *   counts towards `max` only and goes first in the queue: it is one short
 *   request someone is waiting on.
 * - The pacer: after each request of a long run, a wait in proportion to how
 *   long the request took (a duty cycle), by priority. High waits nothing;
 *   Normal sends half the time, Low a quarter, Background a little less. Where
 *   the server tells its load (llama.cpp's /metrics), it is read every 5 s:
 *   a server with requests queued slows every paced run to almost nothing, and
 *   Background speeds up to almost High on a server nobody else uses.
 */

import { withoutPastedRoute } from "../../extensions/tools/media-endpoint";

export type EmbedService = "library" | "memory" | "code" | "query";
export type EmbedPriority = "background" | "low" | "normal" | "high";

export interface ConnectionLimits {
	/** Requests one service may have in flight to the server. */
	perService: number;
	/** Requests in flight to the server, all services together. */
	max: number;
}

export const DEFAULT_CONNECTION_LIMITS: ConnectionLimits = {
	perService: 1,
	max: 2,
};

interface Waiter {
	service: EmbedService;
	grant: () => void;
}

interface GateState {
	inFlight: number;
	/** Texts in the requests in flight: llama.cpp counts each as a task. */
	inFlightTexts: number;
	byService: Map<EmbedService, number>;
	queue: Waiter[];
	limits: ConnectionLimits;
	/** When a request of ours last ended (a GPU's use lags behind it). */
	lastEndedAt?: number;
}

const gates = new Map<string, GateState>();

function clampLimits(limits: ConnectionLimits): ConnectionLimits {
	const max = Math.max(1, Math.floor(limits.max) || 1);
	return {
		max,
		perService: Math.min(max, Math.max(1, Math.floor(limits.perService) || 1)),
	};
}

function fits(gate: GateState, service: EmbedService): boolean {
	if (gate.inFlight >= gate.limits.max) return false;
	if (service === "query") return true;
	return (gate.byService.get(service) ?? 0) < gate.limits.perService;
}

function take(gate: GateState, service: EmbedService) {
	gate.inFlight += 1;
	gate.byService.set(service, (gate.byService.get(service) ?? 0) + 1);
}

function pump(gate: GateState) {
	// In queue order, the first waiter that fits; a full service does not
	// hold back another one behind it.
	for (let i = 0; i < gate.queue.length; ) {
		const waiter = gate.queue[i];
		if (fits(gate, waiter.service)) {
			gate.queue.splice(i, 1);
			take(gate, waiter.service);
			waiter.grant();
		} else {
			i += 1;
		}
	}
}

/**
 * A slot for one request to `server`. Resolves with the release, which must
 * be called once the request is answered (or failed).
 */
export async function acquireEmbedSlot(
	server: string,
	service: EmbedService,
	limits: ConnectionLimits,
	signal?: AbortSignal,
	/** Texts in the request, for reading a server that counts each as a task. */
	texts = 1,
): Promise<() => void> {
	let gate = gates.get(server);
	if (!gate) {
		gate = {
			inFlight: 0,
			inFlightTexts: 0,
			byService: new Map(),
			queue: [],
			limits: clampLimits(limits),
		};
		gates.set(server, gate);
	} else {
		// A changed setting applies from the next request.
		gate.limits = clampLimits(limits);
	}
	const state = gate;
	let released = false;
	const release = () => {
		if (released) return;
		released = true;
		state.lastEndedAt = Date.now();
		state.inFlight -= 1;
		state.inFlightTexts -= texts;
		state.byService.set(service, (state.byService.get(service) ?? 1) - 1);
		pump(state);
	};
	if (fits(state, service) && state.queue.length === 0) {
		take(state, service);
		state.inFlightTexts += texts;
		return release;
	}
	signal?.throwIfAborted();
	await new Promise<void>((resolve, reject) => {
		const waiter: Waiter = {
			service,
			grant: () => {
				signal?.removeEventListener("abort", onAbort);
				resolve();
			},
		};
		const onAbort = () => {
			const at = state.queue.indexOf(waiter);
			if (at >= 0) state.queue.splice(at, 1);
			reject(signal?.reason ?? new Error("Aborted"));
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		if (service === "query") state.queue.unshift(waiter);
		else state.queue.push(waiter);
		pump(state);
	});
	state.inFlightTexts += texts;
	return release;
}

/** What the gate holds for a server, for tests and the panel. */
export function embedGateState(server: string):
	| {
			inFlight: number;
			inFlightTexts: number;
			queued: number;
			byService: Partial<Record<EmbedService, number>>;
			lastEndedAt?: number;
	  }
	| undefined {
	const gate = gates.get(server);
	if (!gate) return undefined;
	return {
		inFlight: gate.inFlight,
		inFlightTexts: gate.inFlightTexts,
		queued: gate.queue.length,
		...(gate.lastEndedAt !== undefined
			? { lastEndedAt: gate.lastEndedAt }
			: {}),
		byService: Object.fromEntries(gate.byService) as Partial<
			Record<EmbedService, number>
		>,
	};
}

// ---------------------------------------------------------------------------
// Recent requests

/** One embedding request, as it went. */
export interface EmbedRequestRecord {
	/** When it was answered (or failed), ms since the epoch. */
	at: number;
	service: EmbedService;
	texts: number;
	chars: number;
	/** Waiting for a connection before it was sent. */
	waitedMs: number;
	/** Sent to answered. */
	tookMs: number;
	ok: boolean;
	/** The server's token count, when it gave one. */
	tokens?: number;
	error?: string;
}

const RECENT_REQUESTS = 60;
const recent = new Map<string, EmbedRequestRecord[]>();

/** Notes a request to `server` (its root, no /v1); the last 60 are kept. */
export function noteEmbedRequest(
	server: string,
	record: EmbedRequestRecord,
): void {
	let list = recent.get(server);
	if (!list) {
		list = [];
		recent.set(server, list);
	}
	list.push(record);
	if (list.length > RECENT_REQUESTS)
		list.splice(0, list.length - RECENT_REQUESTS);
}

/** The last requests to `server`, oldest first. */
export function recentEmbedRequests(server: string): EmbedRequestRecord[] {
	return [...(recent.get(server) ?? [])];
}

// ---------------------------------------------------------------------------
// Load

/** What a server says of its load. */
export type ServerLoad =
	| {
			/** llama.cpp (and the opencoti embedders): its request counters. */
			source: "llama.cpp";
			/** Requests it is working on, ours included. */
			processing: number;
			/** Requests waiting for a slot. */
			deferred: number;
			/** How many it works on at once, when it says. */
			slots?: number;
	  }
	| {
			/**
			 * xOllama: how busy the GPUs the model sits on are. Ollama keeps its
			 * queue to itself, so this is the nearest it tells.
			 */
			source: "xollama";
			/** The busiest of the model's GPUs, 0 to 100. */
			gpuUtil: number;
			/** False: the model is not loaded (the first request loads it). */
			loaded: boolean;
	  };

const LOAD_PROBE_MS = 5000;

interface LoadMonitor {
	users: number;
	timer?: ReturnType<typeof setInterval>;
	/** 0 (stressed: requests queued) to 1 (nobody else using it); undefined: unknown. */
	room?: number;
	last?: ServerLoad;
	/** When a reading last counted (xOllama: one taken with nothing of ours running). */
	cleanAt?: number;
	failures: number;
	/** Our pacing's share of the time, for telling our load from others'. */
	ourDuty: () => number;
}

const monitors = new Map<string, LoadMonitor>();

/**
 * The server's own address: what the endpoint is typed as, less a pasted
 * route (\`/embeddings\`, \`/v1/embeddings\`) and \`/v1\` (pandorum,
 * 2026-12-02: \`http://host:38092/embeddings\` asked for
 * \`.../embeddings/metrics\`, and an opencoti embedder read as telling
 * nothing).
 */
export function serverRoot(baseUrl: string): string {
	return withoutPastedRoute(baseUrl).replace(/\/+$/, "").replace(/\/v1$/, "");
}

function metric(text: string, name: string): number | undefined {
	const match = new RegExp(
		`^${name.replace(/[:]/g, "\\:")}\\s+([0-9.eE+-]+)`,
		"m",
	).exec(text);
	return match ? Number(match[1]) : undefined;
}

function sameModel(a: string, b: string): boolean {
	const plain = (name: string) =>
		name
			.trim()
			.toLowerCase()
			.replace(/:latest$/, "");
	return plain(a) === plain(b);
}

async function readLlamaCppLoad(
	root: string,
	send: typeof fetch,
	headers: Record<string, string> | undefined,
): Promise<ServerLoad | undefined> {
	const response = await send(`${root}/metrics`, {
		headers,
		signal: AbortSignal.timeout(2000),
	}).catch(() => undefined);
	if (!response?.ok) return undefined;
	const text = await response.text().catch(() => "");
	const processing = metric(text, "llamacpp:requests_processing");
	const deferred = metric(text, "llamacpp:requests_deferred");
	if (processing === undefined || deferred === undefined) return undefined;
	let slots: number | undefined;
	const slotsAnswer = await send(`${root}/slots`, {
		headers,
		signal: AbortSignal.timeout(2000),
	}).catch(() => undefined);
	if (slotsAnswer?.ok) {
		const list = (await slotsAnswer.json().catch(() => undefined)) as unknown;
		if (Array.isArray(list) && list.length > 0) slots = list.length;
	}
	return {
		source: "llama.cpp",
		processing,
		deferred,
		...(slots ? { slots } : {}),
	};
}

interface XollamaSystem {
	devices?: { id?: string; pci_id?: string; util_pct?: number | null }[];
	models?: { name?: string; devices?: { id?: string; pci_id?: string }[] }[];
}

async function readXollamaLoad(
	root: string,
	model: string | undefined,
	send: typeof fetch,
	headers: Record<string, string> | undefined,
): Promise<ServerLoad | undefined> {
	const response = await send(`${root}/api/xollama/system`, {
		headers,
		signal: AbortSignal.timeout(2000),
	}).catch(() => undefined);
	if (!response?.ok) return undefined;
	const system = (await response.json().catch(() => undefined)) as
		| XollamaSystem
		| undefined;
	const devices = (system?.devices ?? []).filter(
		(device) => typeof device.util_pct === "number",
	);
	if (devices.length === 0) return undefined;
	const loaded = model
		? system?.models?.find(
				(entry) => entry.name !== undefined && sameModel(entry.name, model),
			)
		: undefined;
	// The model's own GPUs when it is loaded; otherwise every GPU, since it
	// is loaded where there is room and the busiest is the cautious guess.
	const placed = loaded?.devices?.length
		? devices.filter((device) =>
				loaded.devices?.some(
					(at) =>
						(at.id !== undefined && at.id === device.id) ||
						(at.pci_id !== undefined && at.pci_id === device.pci_id),
				),
			)
		: devices;
	const pool = placed.length > 0 ? placed : devices;
	const gpuUtil = Math.max(...pool.map((device) => device.util_pct ?? 0));
	return { source: "xollama", gpuUtil, loaded: Boolean(loaded) };
}

/**
 * What the server says of its load, where it says it: llama.cpp's /metrics
 * (and /slots), or xOllama's /api/xollama/system. Stock Ollama tells nothing
 * (its /api/ps lists loaded models, not requests): the pacer's own timings
 * are all there is for it. Undefined: not told.
 */
export async function readServerLoad(
	baseUrl: string,
	options: {
		fetch?: typeof fetch;
		headers?: Record<string, string>;
		/** The embedding model, to find its GPUs on xOllama. */
		model?: string;
	} = {},
): Promise<ServerLoad | undefined> {
	const send = options.fetch ?? fetch;
	const root = serverRoot(baseUrl);
	return (
		(await readLlamaCppLoad(root, send, options.headers)) ??
		(await readXollamaLoad(root, options.model, send, options.headers))
	);
}

/**
 * How much room the server has for us, 0 to 1, from its load and our own
 * part in it: requests queued is none; slots, or GPU time, taken by others'
 * work take their share. `ours` is our texts in flight at the reading (our
 * requests, for xOllama),
 * `ourDuty` the share of the time our run sends.
 */
export function roomFromLoad(
	load: ServerLoad,
	ours: number,
	ourDuty = 0,
): number {
	if (load.source === "xollama") {
		// A GPU busy only with us reads as busy: our part is taken off before
		// the rest counts as others' (all of it while a request of ours runs,
		// else our duty's share of the sampling window).
		const ourShare = ours > 0 ? 100 : ourDuty * 100;
		const others = Math.max(0, load.gpuUtil - ourShare);
		// Under 10% is idle; 90% and more is a GPU with no room.
		return Math.max(0, Math.min(1, (90 - others) / 80));
	}
	// llama.cpp counts every text of a request as a task: one batch of ours
	// is a few running and the rest deferred (pandorum, 2026-12-02: a 64-text
	// batch read as 60 others queued, and the run crawled at 3%). Our texts
	// in flight are taken off running and deferred together.
	const others = Math.max(0, load.processing + load.deferred - ours);
	if (others === 0) return 1;
	const slots = load.slots ?? Math.max(1, load.processing);
	// Others' tasks beyond the slots are a queue: no room.
	return Math.max(0, Math.min(1, 1 - others / slots));
}

function startMonitor(
	server: string,
	baseUrl: string,
	options: {
		fetch?: typeof fetch;
		headers?: Record<string, string>;
		model?: string;
	},
	ourDuty: () => number,
): LoadMonitor {
	let monitor = monitors.get(server);
	if (!monitor) {
		monitor = { users: 0, failures: 0, ourDuty };
		monitors.set(server, monitor);
	}
	monitor.users += 1;
	monitor.ourDuty = ourDuty;
	if (!monitor.timer) {
		const state = monitor;
		const probe = async () => {
			const load = await readServerLoad(baseUrl, options).catch(
				() => undefined,
			);
			if (!load) {
				state.failures += 1;
				// A server that does not tell is asked less: once a minute.
				if (state.failures >= 3) state.room = undefined;
				return;
			}
			state.failures = 0;
			state.last = load;
			const gate = embedGateState(server);
			if (load.source === "xollama") {
				// A GPU's use does not say whose it is. Read while a request of
				// ours runs, or just after (the figure lags), it is skipped:
				// counting it all as ours hid a benchmark at 99% (pandorum,
				// 2026-12-02: three requests at Background beside Kombustor),
				// counting it as others' throttled us on our own load. A paced
				// run leaves gaps; the readings in them are the clean ones.
				const ours =
					(gate?.inFlight ?? 0) > 0 ||
					(gate?.lastEndedAt !== undefined &&
						Date.now() - gate.lastEndedAt < RECENT_OURS_MS);
				if (ours) return;
			}
			state.cleanAt = Date.now();
			const target = roomFromLoad(
				load,
				load.source === "llama.cpp" ? (gate?.inFlightTexts ?? 0) : 0,
			);
			// Smooth: a moment's burst moves the pace a little, a lasting one all
			// the way. Stress is followed faster than calm.
			const previous = state.room ?? target;
			const weight = target < previous ? 0.6 : 0.3;
			state.room = previous + (target - previous) * weight;
		};
		void probe();
		state.timer = setInterval(() => {
			if (state.failures >= 3 && state.failures % 12 !== 0) {
				state.failures += 1;
				return;
			}
			void probe();
		}, LOAD_PROBE_MS);
		(state.timer as { unref?: () => void }).unref?.();
	}
	return monitor;
}

// ---------------------------------------------------------------------------
// Our own timings

/**
 * Room read from how long our own requests take, for any server, stock
 * Ollama included: the time per character against the best seen in this
 * run. As fast as the best is full room; two and a half times as slow, none.
 * The best creeps up slowly (0.2% a request, so a lasting crowd is not
 * taken for the norm within a run), and a run that started on a crowded
 * server learns what fast is once it is quiet.
 */
/** How long after a request of ours a GPU reading still counts as ours. */
const RECENT_OURS_MS = 3000;
/** Less room than this from the server's own figure: a paced run waits. */
const HOLD_ROOM = 0.15;
/** A paced run's GPU reading older than this: it pauses for a clean one. */
const CLEAN_READING_MS = 60_000;
/** Room enough for a paced run to use all its connections. */
const ROOM_FOR_ALL = 0.8;

export class LatencyRoom {
	/** Per number of our requests that ran together: their timings. */
	private levels = new Map<
		number,
		{ best: number; recent: number; samples: number }
	>();
	private last?: number;

	/**
	 * `overlap`: how many of our requests ran together with this one. Each is
	 * compared only with requests sent the same way: a GPU batches parallel
	 * requests, so they are neither as fast as one alone nor `overlap` times
	 * slower. One best for all read our own parallel requests as a busy
	 * embedder (pandorum, 2026-12-02: "1.9× slower than its best"); divided by
	 * the overlap, a best learned from three together left one alone forever
	 * "2.4× slower" on an idle GPU, and the run never got its connections back.
	 */
	note(tookMs: number, size: number, overlap = 1): void {
		if (!(tookMs > 0) || !(size > 0)) return;
		const perUnit = tookMs / size;
		const key = Math.max(1, Math.round(overlap));
		const level = this.levels.get(key);
		this.levels.set(
			key,
			level
				? {
						best: Math.min(level.best * 1.002, perUnit),
						recent: level.recent + (perUnit - level.recent) * 0.3,
						samples: level.samples + 1,
					}
				: { best: perUnit, recent: perUnit, samples: 1 },
		);
		this.last = key;
	}

	private current() {
		return this.last === undefined ? undefined : this.levels.get(this.last);
	}

	/** 0 to 1; undefined until a few requests are timed the same way. */
	get room(): number | undefined {
		const level = this.current();
		if (!level || level.samples < 3) return undefined;
		const slower = level.recent / level.best;
		return Math.max(0, Math.min(1, (2.5 - slower) / 1.5));
	}

	/** How much slower than its best the server answers now. */
	get slowdown(): number | undefined {
		const level = this.current();
		return level ? level.recent / level.best : undefined;
	}
}

function stopMonitor(server: string) {
	const monitor = monitors.get(server);
	if (!monitor) return;
	monitor.users -= 1;
	if (monitor.users <= 0) {
		if (monitor.timer) clearInterval(monitor.timer);
		monitors.delete(server);
	}
}

// ---------------------------------------------------------------------------
// Pacing

/** The share of the time a run sends, by priority, when the load is not known. */
const BASE_DUTY: Record<EmbedPriority, number> = {
	high: 1,
	normal: 0.5,
	low: 0.25,
	background: 0.2,
};
/** The least a paced run sends: a stressed server still sees it move. */
const IDLE_DUTY = 0.03;
/** Background on a server with room to spare: almost High. */
const BACKGROUND_TOP_DUTY = 0.9;
/** No wait is ever longer than this. */
const MAX_WAIT_MS = 30_000;

/** The duty cycle for a priority and the server's room (undefined: not known). */
export function dutyFor(
	priority: EmbedPriority,
	room: number | undefined,
): number {
	if (priority === "high") return 1;
	if (room === undefined) return BASE_DUTY[priority];
	if (priority === "background") {
		return IDLE_DUTY + (BACKGROUND_TOP_DUTY - IDLE_DUTY) * room;
	}
	// Normal and Low keep their pace on a quiet server and slow down, as far as
	// idle, as it fills.
	return IDLE_DUTY + (BASE_DUTY[priority] - IDLE_DUTY) * room;
}

/** How long to wait after a request that took `tookMs`, at a duty cycle. */
export function pacedWait(tookMs: number, duty: number): number {
	if (duty >= 1) return 0;
	return Math.min(
		MAX_WAIT_MS,
		Math.round(tookMs * (1 / Math.max(duty, 0.01) - 1)),
	);
}

/** A paced turn gave up: others kept the embedder busy past its hold limit. */
export class EmbedHeldError extends Error {
	constructor(readonly gpuUtil?: number) {
		super(
			gpuUtil !== undefined
				? `the embedder's GPU is ${Math.round(gpuUtil)}% busy with other work`
				: "the embedder is full with other work",
		);
		this.name = "EmbedHeldError";
	}
}

export interface EmbedPacer {
	/** The priority now (it may follow a setting). */
	readonly priority: EmbedPriority;
	/**
	 * The run's turn to send: at most `parallel` requests of the run at once
	 * (its connections per service), none before the pace allows. Resolves
	 * with the end of the turn, to call once the request is done or failed.
	 * A run sends from several workers, and a wait each kept for itself let
	 * the others send meanwhile (pandorum, 2026-12-02: Normal sent back to
	 * back); one at a time, though, left the connections set unused, High
	 * included (the same day: 2 per service, always 1 in flight).
	 */
	turn(signal?: AbortSignal): Promise<() => void>;
	/**
	 * Notes a request's duration: the next turn waits by it. `size` (the
	 * characters sent) lets the pacer read the server's load from how long
	 * requests take.
	 */
	after(tookMs: number, size?: number): void;
	/** Where the pace stands, in words, for the panel. */
	describe(): string;
	/** Stops reading the server's load. */
	dispose(): void;
}

export function createEmbedPacer(
	baseUrl: string,
	/** A priority, or where to read it each time: a changed setting applies at once. */
	priorityOf: EmbedPriority | (() => EmbedPriority),
	options: {
		fetch?: typeof fetch;
		headers?: Record<string, string>;
		/** The embedding model, to find its GPUs on xOllama. */
		model?: string;
		/** For tests: no load monitor. */
		monitor?: boolean;
		/**
		 * How many of the run's requests may be out at once: its connections
		 * per service, read at each turn so a changed setting applies. 1 when
		 * unset.
		 */
		parallel?: () => number;
		/**
		 * How long a turn may wait while others fill the embedder before it
		 * gives up with `EmbedHeldError`: for a task that must answer, not
		 * wait for a game to end. Unset: as long as it takes.
		 */
		holdLimitMs?: number;
		sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
	} = {},
): EmbedPacer {
	const server = serverRoot(baseUrl);
	const current = () =>
		typeof priorityOf === "function" ? priorityOf() : priorityOf;
	const watched = priorityOf !== "high" && options.monitor !== false;
	const latency = new LatencyRoom();
	/** The run's requests out now, the turns waiting, and when the next may send. */
	let inFlight = 0;
	const waiting: Array<() => void> = [];
	let nextAt = 0;
	// High uses every connection of the run; the paced ones only while the
	// embedder has room, one when others keep it busy.
	const parallel = () => {
		const all = Math.max(1, Math.floor(options.parallel?.() ?? 1));
		if (current() === "high") return all;
		return (room() ?? 1) >= ROOM_FOR_ALL ? all : 1;
	};
	const wake = () => {
		while (waiting.length > 0 && inFlight < parallel()) {
			inFlight += 1;
			waiting.shift()?.();
		}
	};
	// The server's word where it gives one, and our timings always: the
	// tighter of the two decides.
	const gpuDecides = () =>
		monitor?.room !== undefined &&
		monitor.last?.source === "xollama" &&
		Date.now() - (monitor.cleanAt ?? 0) <= CLEAN_READING_MS;
	const room = (): number | undefined => {
		const told = monitor?.room;
		// xOllama's GPU figure, read with nothing of ours running, is the
		// direct measure: our timings only stand in where the server does
		// not tell, or its last clean reading is old.
		if (gpuDecides()) return told;
		const timed = latency.room;
		if (told === undefined) return timed;
		if (timed === undefined) return told;
		return Math.min(told, timed);
	};
	const monitor = watched
		? startMonitor(server, baseUrl, options, () => dutyFor(current(), room()))
		: undefined;
	let disposed = false;
	let held = false;
	const sleep =
		options.sleep ??
		((ms: number, signal?: AbortSignal) =>
			new Promise<void>((resolve, reject) => {
				if (signal?.aborted) {
					reject(signal.reason);
					return;
				}
				const timer = setTimeout(() => {
					signal?.removeEventListener("abort", onAbort);
					resolve();
				}, ms);
				const onAbort = () => {
					clearTimeout(timer);
					reject(signal?.reason ?? new Error("Aborted"));
				};
				signal?.addEventListener("abort", onAbort, { once: true });
			}));
	return {
		get priority() {
			return current();
		},
		async turn(signal) {
			// A connection of the run's own first, in order of asking.
			if (inFlight < parallel() && waiting.length === 0) {
				inFlight += 1;
			} else {
				await new Promise<void>((resolve, reject) => {
					const go = () => {
						signal?.removeEventListener("abort", onAbort);
						resolve();
					};
					const onAbort = () => {
						const at = waiting.indexOf(go);
						if (at >= 0) waiting.splice(at, 1);
						reject(signal?.reason ?? new Error("Aborted"));
					};
					if (signal?.aborted) {
						onAbort();
						return;
					}
					signal?.addEventListener("abort", onAbort, { once: true });
					waiting.push(go);
				});
			}
			let finished = false;
			const finish = () => {
				if (finished) return;
				finished = true;
				inFlight -= 1;
				wake();
			};
			try {
				// Others fill the embedder: a paced run stops until they are
				// done (the Library yields; Memory has no pacer and goes on).
				// Only the server's own figure holds it: our timings need our
				// requests to move, so a hold on them would never lift.
				// A run busy enough leaves no clean GPU reading: once a minute it
				// pauses until one comes, so a benchmark started meanwhile is seen.
				const stale = () =>
					monitor?.last?.source === "xollama" &&
					Date.now() - (monitor.cleanAt ?? 0) > CLEAN_READING_MS;
				const heldSince = Date.now();
				while (
					current() !== "high" &&
					((monitor?.room ?? 1) < HOLD_ROOM || stale())
				) {
					if (
						options.holdLimitMs !== undefined &&
						(monitor?.room ?? 1) < HOLD_ROOM &&
						Date.now() - heldSince >= options.holdLimitMs
					) {
						throw new EmbedHeldError(
							monitor?.last?.source === "xollama"
								? monitor.last.gpuUtil
								: undefined,
						);
					}
					held = true;
					await sleep(1000, signal);
				}
				held = false;
				// Then the pace: the next request starts no sooner than the
				// last finished one allows.
				const wait = nextAt - Date.now();
				if (wait > 0) await sleep(wait, signal);
			} catch (error) {
				finish();
				throw error;
			}
			return finish;
		},
		after(tookMs, size) {
			if (size) latency.note(tookMs, size, inFlight);
			nextAt = Date.now() + pacedWait(tookMs, dutyFor(current(), room()));
		},
		describe() {
			const priority = current();
			const name = priority[0].toUpperCase() + priority.slice(1);
			if (priority === "high") return `${name}: unpaced`;
			if (held && (monitor?.room ?? 1) >= HOLD_ROOM) {
				return `${name}: pausing to read the embedder's GPU`;
			}
			if (held) {
				const gpu =
					monitor?.last?.source === "xollama"
						? monitor.last.gpuUtil
						: undefined;
				return `${name}: waiting, ${gpu !== undefined ? `the embedder's GPU is ${Math.round(gpu)}% busy with other work` : "the embedder is full with other work"}`;
			}
			const now = room();
			const duty = Math.round(dutyFor(priority, now) * 100);
			if (now === undefined) return `${name}: sending ${duty}% of the time`;
			const last = monitor?.last;
			const slowdown = latency.slowdown;
			const told =
				last?.source === "llama.cpp" && (monitor?.room ?? 1) < 0.2
					? "the embedder is full with other work"
					: last?.source === "xollama" && (monitor?.room ?? 1) < 0.8
						? `the embedder's GPU is ${Math.round(last.gpuUtil)}% busy`
						: undefined;
			const state =
				told ??
				(!gpuDecides() &&
				latency.room !== undefined &&
				latency.room < 0.8 &&
				slowdown
					? `the embedder answers ${slowdown.toFixed(1)}× slower than its best`
					: now > 0.8
						? "the embedder is idle"
						: `the embedder is ${Math.round((1 - now) * 100)}% busy with other work`);
			return `${name}: sending ${duty}% of the time, ${state}`;
		},
		dispose() {
			if (disposed) return;
			disposed = true;
			if (watched) stopMonitor(server);
		},
	};
}

export const __test__ = { gates, monitors, serverRoot, recent };
