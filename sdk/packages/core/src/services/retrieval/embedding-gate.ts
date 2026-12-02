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
	byService: Map<EmbedService, number>;
	queue: Waiter[];
	limits: ConnectionLimits;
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
): Promise<() => void> {
	let gate = gates.get(server);
	if (!gate) {
		gate = {
			inFlight: 0,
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
		state.inFlight -= 1;
		state.byService.set(service, (state.byService.get(service) ?? 1) - 1);
		pump(state);
	};
	if (fits(state, service) && state.queue.length === 0) {
		take(state, service);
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
	return release;
}

/** What the gate holds for a server, for tests and the panel. */
export function embedGateState(server: string):
	| {
			inFlight: number;
			queued: number;
			byService: Partial<Record<EmbedService, number>>;
	  }
	| undefined {
	const gate = gates.get(server);
	if (!gate) return undefined;
	return {
		inFlight: gate.inFlight,
		queued: gate.queue.length,
		byService: Object.fromEntries(gate.byService) as Partial<
			Record<EmbedService, number>
		>,
	};
}

// ---------------------------------------------------------------------------
// Load

/** What a server says of its load. */
export interface ServerLoad {
	/** Requests it is working on, ours included. */
	processing: number;
	/** Requests waiting for a slot. */
	deferred: number;
	/** How many it works on at once, when it says. */
	slots?: number;
}

const LOAD_PROBE_MS = 5000;

interface LoadMonitor {
	users: number;
	timer?: ReturnType<typeof setInterval>;
	/** 0 (stressed: requests queued) to 1 (nobody else using it); undefined: unknown. */
	room?: number;
	last?: ServerLoad;
	failures: number;
}

const monitors = new Map<string, LoadMonitor>();

function serverRoot(baseUrl: string): string {
	return baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "");
}

function metric(text: string, name: string): number | undefined {
	const match = new RegExp(
		`^${name.replace(/[:]/g, "\\:")}\\s+([0-9.eE+-]+)`,
		"m",
	).exec(text);
	return match ? Number(match[1]) : undefined;
}

/** llama.cpp's /metrics (and /slots for the slot count). Undefined: not told. */
export async function readServerLoad(
	baseUrl: string,
	options: { fetch?: typeof fetch; headers?: Record<string, string> } = {},
): Promise<ServerLoad | undefined> {
	const send = options.fetch ?? fetch;
	const root = serverRoot(baseUrl);
	const signal = AbortSignal.timeout(2000);
	const response = await send(`${root}/metrics`, {
		headers: options.headers,
		signal,
	}).catch(() => undefined);
	if (!response?.ok) return undefined;
	const text = await response.text().catch(() => "");
	const processing = metric(text, "llamacpp:requests_processing");
	const deferred = metric(text, "llamacpp:requests_deferred");
	if (processing === undefined || deferred === undefined) return undefined;
	let slots: number | undefined;
	const slotsAnswer = await send(`${root}/slots`, {
		headers: options.headers,
		signal: AbortSignal.timeout(2000),
	}).catch(() => undefined);
	if (slotsAnswer?.ok) {
		const list = (await slotsAnswer.json().catch(() => undefined)) as unknown;
		if (Array.isArray(list) && list.length > 0) slots = list.length;
	}
	return { processing, deferred, ...(slots ? { slots } : {}) };
}

/**
 * How much room the server has for us, 0 to 1, from its load and what we
 * have in flight ourselves: requests queued is none; slots busy with others'
 * work take their share.
 */
export function roomFromLoad(load: ServerLoad, ours: number): number {
	if (load.deferred > 0) return 0;
	const others = Math.max(0, load.processing - ours);
	const slots = load.slots ?? Math.max(1, load.processing);
	return Math.max(0, Math.min(1, 1 - others / slots));
}

function startMonitor(
	server: string,
	baseUrl: string,
	options: { fetch?: typeof fetch; headers?: Record<string, string> },
): LoadMonitor {
	let monitor = monitors.get(server);
	if (!monitor) {
		monitor = { users: 0, failures: 0 };
		monitors.set(server, monitor);
	}
	monitor.users += 1;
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
			const target = roomFromLoad(load, embedGateState(server)?.inFlight ?? 0);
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

export interface EmbedPacer {
	/** The priority now (it may follow a setting). */
	readonly priority: EmbedPriority;
	/** Waits after a request, by its duration; aborted with the signal. */
	after(tookMs: number, signal?: AbortSignal): Promise<void>;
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
		/** For tests: no load monitor. */
		monitor?: boolean;
		sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
	} = {},
): EmbedPacer {
	const server = serverRoot(baseUrl);
	const current = () =>
		typeof priorityOf === "function" ? priorityOf() : priorityOf;
	const watched = priorityOf !== "high" && options.monitor !== false;
	const monitor = watched ? startMonitor(server, baseUrl, options) : undefined;
	let disposed = false;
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
		async after(tookMs, signal) {
			const wait = pacedWait(tookMs, dutyFor(current(), monitor?.room));
			if (wait > 0) await sleep(wait, signal);
		},
		describe() {
			const priority = current();
			const name = priority[0].toUpperCase() + priority.slice(1);
			if (priority === "high") return `${name}: unpaced`;
			const room = monitor?.room;
			const duty = Math.round(dutyFor(priority, room) * 100);
			if (room === undefined) return `${name}: sending ${duty}% of the time`;
			const last = monitor?.last;
			const state =
				last && last.deferred > 0
					? `the embedder has ${last.deferred} request${last.deferred === 1 ? "" : "s"} queued`
					: room > 0.8
						? "the embedder is idle"
						: `the embedder is ${Math.round((1 - room) * 100)}% busy with other work`;
			return `${name}: sending ${duty}% of the time, ${state}`;
		},
		dispose() {
			if (disposed) return;
			disposed = true;
			if (watched) stopMonitor(server);
		},
	};
}

export const __test__ = { gates, monitors, serverRoot };
