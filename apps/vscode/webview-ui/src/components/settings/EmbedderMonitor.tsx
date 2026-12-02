import type {
	RetrievalAction,
	RetrievalActionResult,
	RetrievalEmbedderMonitor,
	RetrievalEmbedRequest,
} from "@shared/retrieval-status"
import { useEffect, useState } from "react"

/** How often the monitor asks while the tab is open. */
const POLL_MS = 2000

const SERVICE_NAME: Record<RetrievalEmbedRequest["service"], string> = {
	library: "Library",
	memory: "Memory",
	code: "code index",
	query: "searches",
}

const seconds = (ms: number) => (ms >= 10_000 ? `${Math.round(ms / 1000)} s` : `${(ms / 1000).toFixed(1)} s`)
const thousands = (value: number) => value.toLocaleString("en-US")

type Tone = "good" | "busy" | "bad" | "quiet"
const TONE: Record<Tone, string> = {
	good: "text-(--vscode-testing-iconPassed)",
	busy: "text-(--vscode-editorWarning-foreground)",
	bad: "text-(--vscode-errorForeground)",
	quiet: "text-(--vscode-descriptionForeground)",
}

/** One word for the embedder's state, and how it shows. */
export function embedderState(monitor: RetrievalEmbedderMonitor): { label: string; tone: Tone } {
	if (!monitor.baseUrl) return { label: "not set", tone: "quiet" }
	if (!monitor.reachable) return { label: "not answering", tone: "bad" }
	if (monitor.source === "llama.cpp") {
		const slots = monitor.slots ?? 1
		const working = monitor.processing ?? 0
		const waiting = monitor.deferred ?? 0
		const ours = monitor.ours.texts
		const others = Math.max(0, working + waiting - ours)
		if (others > slots) return { label: "queued", tone: "bad" }
		if (working + waiting === 0) return { label: "idle", tone: "good" }
		return { label: others > 0 ? "busy" : "working for this window", tone: others > 0 ? "busy" : "good" }
	}
	if (monitor.source === "xollama") {
		const util = monitor.gpuUtil ?? 0
		if (util >= 90) return { label: "GPU full", tone: monitor.ours.inFlight > 0 ? "busy" : "bad" }
		if (util >= 30) return { label: "busy", tone: "busy" }
		return { label: "idle", tone: "good" }
	}
	return { label: "answering", tone: "good" }
}

/** The last requests as bars: sent-to-answered dark, waiting for a connection light, failures red. */
function RequestBars({ requests }: { requests: RetrievalEmbedRequest[] }) {
	if (requests.length === 0) return null
	const width = 6
	const gap = 2
	const height = 36
	const longest = Math.max(1, ...requests.map((request) => request.tookMs + request.waitedMs))
	return (
		<svg
			aria-label="Duration of the last requests"
			className="block"
			height={height}
			role="img"
			width={requests.length * (width + gap)}>
			{requests.map((request, index) => {
				const took = Math.max(1, (request.tookMs / longest) * height)
				const waited = (request.waitedMs / longest) * height
				const x = index * (width + gap)
				return (
					<g key={`${request.at}-${index}`}>
						<title>
							{`${SERVICE_NAME[request.service]}: ${request.texts} text${request.texts === 1 ? "" : "s"}, ${thousands(request.chars)} characters, ${seconds(request.tookMs)}${request.waitedMs > 50 ? ` after waiting ${seconds(request.waitedMs)}` : ""}${request.ok ? "" : ` — failed: ${request.error ?? "error"}`}`}
						</title>
						{waited > 0.5 ? (
							<rect
								fill="var(--vscode-descriptionForeground)"
								height={waited}
								opacity={0.35}
								width={width}
								x={x}
								y={height - took - waited}
							/>
						) : null}
						<rect
							fill={
								request.ok
									? "var(--vscode-charts-blue, var(--vscode-focusBorder))"
									: "var(--vscode-errorForeground)"
							}
							height={took}
							width={width}
							x={x}
							y={height - took}
						/>
					</g>
				)
			})}
		</svg>
	)
}

/** What the numbers point at, when they point at something. */
export function embedderAdvice(monitor: RetrievalEmbedderMonitor): string | undefined {
	const perf = monitor.performance
	if (!monitor.reachable && monitor.baseUrl) {
		return "The embedder does not answer: searches fall back to keywords and nothing new gets vectors until it does."
	}
	if (perf && perf.failed > 0) {
		return `${perf.failed} of the last ${perf.count} requests failed; hover the red bars for why.`
	}
	if (monitor.source === "llama.cpp") {
		const others = Math.max(0, (monitor.processing ?? 0) + (monitor.deferred ?? 0) - monitor.ours.texts)
		if (others > (monitor.slots ?? 1)) {
			return `Other clients have ${others} texts in the embedder's queue: everything here waits behind them. Paced Library runs slow down by themselves.`
		}
	}
	if (monitor.source === "xollama" && (monitor.gpuUtil ?? 0) >= 90 && monitor.ours.inFlight === 0) {
		return "The GPU the embedder runs on is full with other work: requests take longer, and paced Library runs slow down."
	}
	if (perf && perf.count >= 5 && perf.p90Ms > 3 * Math.max(perf.medianMs, 1)) {
		return "The slowest requests take more than three times the usual: the embedder is sometimes held up by other work."
	}
	if (perf && perf.meanWaitMs > Math.max(500, perf.medianMs)) {
		return "Requests wait longer for a connection than the embedder takes to answer: the connection limits are what hold them back. Raise them if the embedder has room."
	}
	return undefined
}

/**
 * The embedding server as it stands: its load where it tells it, this
 * window's requests to it, and how fast the last ones went. Polled while the
 * Embedding tab is open.
 */
export function EmbedderMonitor({ ask }: { ask: (action: RetrievalAction) => Promise<RetrievalActionResult | undefined> }) {
	const [monitor, setMonitor] = useState<RetrievalEmbedderMonitor>()
	useEffect(() => {
		let alive = true
		const poll = async () => {
			const result = await ask({ action: "embedderMonitor" })
			if (alive && result?.embedder) setMonitor(result.embedder)
		}
		void poll()
		const timer = setInterval(() => void poll(), POLL_MS)
		return () => {
			alive = false
			clearInterval(timer)
		}
	}, [ask])

	if (!monitor) {
		return <p className="text-xs text-(--vscode-descriptionForeground)">Looking at the embedder…</p>
	}
	const state = embedderState(monitor)
	const perf = monitor.performance
	const ours = monitor.ours
	const services = Object.entries(ours.byService)
		.filter(([, count]) => (count ?? 0) > 0)
		.map(([service, count]) => `${SERVICE_NAME[service as RetrievalEmbedRequest["service"]]} ${count}`)
	const advice = embedderAdvice(monitor)
	return (
		<div className="rounded border border-(--vscode-panel-border) p-2 text-xs flex flex-col gap-1">
			<div className="flex items-center justify-between gap-2">
				<span className="font-medium text-sm">Embedder</span>
				<span className={`font-medium ${TONE[state.tone]}`}>{state.label}</span>
			</div>
			{monitor.baseUrl ? (
				<div className="text-(--vscode-descriptionForeground) break-all">
					{monitor.model} at {monitor.baseUrl}
				</div>
			) : (
				<div className="text-(--vscode-descriptionForeground)">{monitor.error ?? "No embedding model is set."}</div>
			)}
			{monitor.baseUrl ? (
				<div>
					<span className="text-(--vscode-descriptionForeground)">Load: </span>
					{monitor.source === "llama.cpp"
						? `${monitor.processing ?? 0} text${monitor.processing === 1 ? "" : "s"} being embedded, ${monitor.deferred ?? 0} waiting${monitor.slots ? `, ${monitor.slots} slots` : ""} (every client)`
						: monitor.source === "xollama"
							? `GPU ${Math.round(monitor.gpuUtil ?? 0)}% busy${monitor.modelLoaded ? "" : " (model not loaded: the busiest GPU)"}`
							: monitor.reachable
								? "not reported by this server (it has neither llama.cpp's /metrics nor xOllama's /api/xollama/system; stock Ollama, for one, tells nothing); the speed below is the sign to read"
								: `no answer${monitor.error ? `: ${monitor.error}` : ""}`}
					{monitor.answerMs !== undefined ? ` · answered in ${monitor.answerMs} ms` : ""}
				</div>
			) : null}
			{monitor.baseUrl ? (
				<div>
					<span className="text-(--vscode-descriptionForeground)">This window: </span>
					{ours.inFlight === 0 && ours.queued === 0
						? "no request in flight"
						: `${ours.inFlight} request${ours.inFlight === 1 ? "" : "s"} in flight${services.length ? ` (${services.join(", ")})` : ""}${ours.queued ? `, ${ours.queued} waiting for a connection` : ""}`}
					{monitor.limits
						? ` · limits ${monitor.limits.perService} per service, ${monitor.limits.max} in all`
						: " · no connection limits (the session's provider)"}
				</div>
			) : null}
			{monitor.library ? (
				<div>
					<span className="text-(--vscode-descriptionForeground)">Library: </span>
					{monitor.library.total > 0 ? `${monitor.library.done} of ${monitor.library.total} documents` : "starting"}
					{monitor.library.auto ? " (automatic)" : ""}
					{monitor.library.pace ? ` · ${monitor.library.pace}` : ""}
				</div>
			) : null}
			{perf ? (
				<>
					<div className="mt-1">
						<span className="text-(--vscode-descriptionForeground)">Last {seconds(perf.spanMs)}: </span>
						{perf.count} request{perf.count === 1 ? "" : "s"}
						{perf.failed ? <span className={TONE.bad}>, {perf.failed} failed</span> : ", none failed"} · usually{" "}
						{seconds(perf.medianMs)}, slowest tenth {seconds(perf.p90Ms)}
					</div>
					<div>
						<span className="text-(--vscode-descriptionForeground)">Speed: </span>
						{thousands(perf.charsPerSecond)} characters a second
						{perf.tokensPerSecond !== undefined ? ` (${thousands(perf.tokensPerSecond)} tokens)` : ""} while a request
						runs · {perf.textsPerSecond} texts a second overall, waits and pacing included
						{perf.meanWaitMs > 50 ? ` · ${seconds(perf.meanWaitMs)} waiting for a connection on average` : ""}
					</div>
					<RequestBars requests={monitor.requests} />
				</>
			) : monitor.baseUrl ? (
				<div className="text-(--vscode-descriptionForeground)">No request from this window in the last five minutes.</div>
			) : null}
			{advice ? <div className={TONE.busy}>{advice}</div> : null}
		</div>
	)
}
