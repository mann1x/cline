import {
	embedTexts,
	knownRerankLimits,
	mediaServerOrigin,
	pairBudget,
	type RetrievalEndpoint,
	rerankDocuments,
	resolveRetrievalBaseUrl,
	sharedLibrary,
	sharedMemory,
} from "@cline/core"
import type { RetrievalEmbeddingModels, RetrievalEmbeddingState, RetrievalEndpointCheck } from "@shared/retrieval-status"
import axios from "axios"
import { StateManager } from "@/core/storage/StateManager"
import { getAxiosSettings } from "@/shared/net"
import { parseRetrievalEndpoints } from "@/shared/retrieval-endpoints"
import { ensureBaseUrlScheme } from "./cline-session-factory"
import { readRerankingEndpoint } from "./library-config"
import { readLeadMediaProvider } from "./media-endpoint-config"

/**
 * The embedding endpoint as the Embedding tab has it, with what is missing
 * said in words: which model, at which address, taken from where, and when
 * it cannot be used, the one thing that stops it.
 *
 * `readEmbeddingEndpoint` answers "can I embed" with an endpoint or nothing;
 * a panel needs the reason behind the nothing.
 */
export function describeEmbeddingEndpoint(): RetrievalEmbeddingState {
	const state = StateManager.get()
	const enabled = state.getGlobalSettingsKey("embeddingEnabled") === true
	const stored = parseRetrievalEndpoints(state.getGlobalSettingsKey("retrievalEndpoints"))
	const useProvider = stored.useProvider === true
	const provider = useProvider ? readLeadMediaProvider() : undefined
	const typed = stored.embedding.baseUrl
	const baseUrl = provider?.baseUrl ? ensureBaseUrlScheme(provider.baseUrl) : typed ? ensureBaseUrlScheme(typed) : undefined
	const source = provider?.baseUrl ? "provider" : typed ? "typed" : undefined
	const model = stored.embedding.model
	const problem = !enabled
		? "“Use an embedding model” is not ticked in the API configuration."
		: !baseUrl
			? useProvider
				? `The session's provider${provider?.providerId ? ` (${provider.providerId})` : ""} has no address of its own, and no embedding endpoint is typed.`
				: "No embedding endpoint is typed on the Embedding tab."
			: !model
				? "No embedding model is named on the Embedding tab: the field is empty."
				: undefined
	return {
		enabled,
		useProvider,
		model,
		...(baseUrl ? { baseUrl } : {}),
		...(source ? { source } : {}),
		...(provider?.providerId ? { providerId: provider.providerId } : {}),
		...(problem ? { problem } : {}),
	}
}

function embeddingApiKey(): string | undefined {
	const typedKey = StateManager.get().getSecretKey("embeddingApiKey")?.trim() || undefined
	const stored = parseRetrievalEndpoints(StateManager.get().getGlobalSettingsKey("retrievalEndpoints"))
	return typedKey ?? (stored.useProvider ? readLeadMediaProvider()?.apiKey : undefined)
}

const MODEL_LIST_TIMEOUT_MS = 6000
const SHOW_CONCURRENCY = 8
/** A name that says "embedding model" when the server does not. */
const EMBEDDING_NAME = /embed|bge|e5-|minilm|arctic|gte-|nomic|mxbai|jina/i

const lists = new Map<string, { at: number; list: Promise<RetrievalEmbeddingModels> }>()
const LIST_TTL_MS = 30_000

/**
 * The embedding models a server has.
 *
 * Ollama (and xOllama, which speaks the same API) says which of its models
 * embed: `/api/show` lists a model's capabilities. Any other server lists
 * its models with nothing to tell a chat model from an embedding one, so
 * that list comes back whole and is marked as such.
 */
export function listEmbeddingModels(baseUrl: string, apiKey: string | undefined): Promise<RetrievalEmbeddingModels> {
	const key = `${baseUrl}\u0000${apiKey ?? ""}`
	const held = lists.get(key)
	if (held && Date.now() - held.at < LIST_TTL_MS) {
		return held.list
	}
	const list = fetchEmbeddingModels(baseUrl, apiKey)
	lists.set(key, { at: Date.now(), list })
	return list
}

async function fetchEmbeddingModels(baseUrl: string, apiKey: string | undefined): Promise<RetrievalEmbeddingModels> {
	const root = mediaServerOrigin(baseUrl)
	const settings = {
		...getAxiosSettings(),
		timeout: MODEL_LIST_TIMEOUT_MS,
		...(apiKey ? { headers: { Authorization: `Bearer ${apiKey}` } } : {}),
	}
	try {
		const tags = await axios.get(`${root}/api/tags`, settings)
		const models: Array<{ name: string; details?: { family?: string; families?: string[] } }> = Array.isArray(
			tags.data?.models,
		)
			? tags.data.models
			: []
		const names = models.map((model) => model.name).filter((name) => typeof name === "string")
		const capable: string[] = []
		let reported = 0
		let next = 0
		const worker = async () => {
			while (next < names.length) {
				const name = names[next++]
				try {
					const show = await axios.post(`${root}/api/show`, { model: name }, settings)
					if (Array.isArray(show.data?.capabilities)) {
						reported += 1
						if (show.data.capabilities.includes("embedding")) {
							capable.push(name)
						}
					}
				} catch {
					// A model that cannot be shown is not offered.
				}
			}
		}
		await Promise.all(Array.from({ length: Math.min(SHOW_CONCURRENCY, names.length) }, worker))
		if (reported > 0) {
			return { kind: "ollama", filtered: true, models: capable.sort(), baseUrl }
		}
		// An older server that reports no capabilities: go by family and name.
		const guessed = models
			.filter(
				(model) =>
					EMBEDDING_NAME.test(model.name) ||
					[model.details?.family, ...(model.details?.families ?? [])].includes("bert"),
			)
			.map((model) => model.name)
		return { kind: "ollama", filtered: true, models: guessed.sort(), baseUrl }
	} catch {
		// Not an Ollama: ask it the OpenAI way.
	}
	try {
		const response = await axios.get(`${resolveRetrievalBaseUrl(baseUrl)}/models`, settings)
		const data: Array<{ id?: unknown }> = Array.isArray(response.data?.data) ? response.data.data : []
		const models = data.map((entry) => entry.id).filter((id): id is string => typeof id === "string")
		return { kind: "openai", filtered: false, models: models.sort(), baseUrl }
	} catch (error) {
		return {
			kind: "unknown",
			filtered: false,
			models: [],
			baseUrl,
			error: `${baseUrl} did not list its models (${error instanceof Error ? error.message : String(error)}).`,
		}
	}
}

/** The embedding models of the endpoint the tab points at, or why there is no list. */
export async function listConfiguredEmbeddingModels(): Promise<RetrievalEmbeddingModels> {
	const described = describeEmbeddingEndpoint()
	if (!described.baseUrl) {
		return { kind: "unknown", filtered: false, models: [], error: described.problem ?? "There is no endpoint to ask." }
	}
	return listEmbeddingModels(described.baseUrl, embeddingApiKey())
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * Embed one short text and say what came back. The only check that answers
 * "does this provider embed with this model": a server can list a model, be
 * reachable, and still refuse the request.
 */
export async function checkEmbeddingEndpoint(): Promise<RetrievalEndpointCheck> {
	const described = describeEmbeddingEndpoint()
	// Checked even while the box is unticked: the user is deciding whether to tick it.
	if (!described.baseUrl || !described.model) {
		return {
			ok: false,
			detail: !described.baseUrl
				? (described.problem ?? "There is no endpoint to ask.")
				: "No embedding model is named: the field is empty.",
		}
	}
	const apiKey = embeddingApiKey()
	const endpoint: RetrievalEndpoint = { baseUrl: described.baseUrl, model: described.model, ...(apiKey ? { apiKey } : {}) }
	const started = Date.now()
	try {
		const result = await embedTexts(endpoint, ["Cerebriline checks that this model embeds."], { maxAttempts: 1 })
		// The size it returns now, recorded as a search would: if it changed,
		// the panels show at once that everything has to be embedded again.
		try {
			sharedLibrary().store.noteDimension(described.model, result.dimension)
			sharedMemory().noteDimension(described.model, result.dimension)
		} catch {
			// The check's own answer stands whether or not it could be recorded.
		}
		const where = described.source === "provider" ? "the session's provider" : "the typed endpoint"
		return {
			ok: true,
			detail: `${described.model} embeds on ${where} (${described.baseUrl}): ${result.dimension}-dimension vectors, ${Date.now() - started} ms.`,
		}
	} catch (error) {
		return { ok: false, detail: `${described.model} did not embed at ${described.baseUrl}: ${message(error)}` }
	}
}

/**
 * The models a reranking server says it serves, from the OpenAI listing that
 * llama.cpp, opencoti and text-embeddings-inference answer. A hosted reranker
 * (Jina, Cohere) may not list them; then there is no list and the name is
 * typed.
 *
 * Needed because a one-model server reranks with its model whatever name it
 * is sent: on pandorum (2026-12-05) "asdsadsa" passed the check against
 * jina-reranker-v2. The name is not only a label: it picks the score cutoff
 * (`rerankerGate`), so a wrong one can apply the wrong cutoff silently.
 */
export function listRerankingModels(baseUrl: string, apiKey: string | undefined): Promise<RetrievalEmbeddingModels> {
	const key = `rerank\u0000${baseUrl}\u0000${apiKey ?? ""}`
	const held = lists.get(key)
	if (held && Date.now() - held.at < LIST_TTL_MS) {
		return held.list
	}
	const list = fetchRerankingModels(baseUrl, apiKey)
	lists.set(key, { at: Date.now(), list })
	return list
}

/**
 * Ollama and xOllama have no rerank route (pandorum, xOllama 0.40.19-xollama.2,
 * 2026-12-05: /v1/rerank, /api/rerank and /rerank all 404), and their model
 * list is every chat model: offering it would offer names that cannot rerank.
 * `/api/version` answers on both and on neither llama.cpp nor opencoti.
 */
async function ollamaFamily(baseUrl: string, settings: object): Promise<string | undefined> {
	const root = mediaServerOrigin(baseUrl)
	try {
		const version = await axios.get(`${root}/api/version`, settings)
		if (typeof version.data?.version !== "string") return undefined
		try {
			const x = await axios.get(`${root}/api/xollama`, settings)
			if (x.data?.xollama === true) return `xOllama ${version.data.version}`
		} catch {
			// A stock Ollama has no /api/xollama.
		}
		return `Ollama ${version.data.version}`
	} catch {
		return undefined
	}
}

async function fetchRerankingModels(baseUrl: string, apiKey: string | undefined): Promise<RetrievalEmbeddingModels> {
	const settings = {
		...getAxiosSettings(),
		timeout: MODEL_LIST_TIMEOUT_MS,
		...(apiKey ? { headers: { Authorization: `Bearer ${apiKey}` } } : {}),
	}
	const ollama = await ollamaFamily(baseUrl, settings)
	if (ollama) {
		return {
			kind: "ollama",
			filtered: true,
			models: [],
			baseUrl,
			error: `${baseUrl} is ${ollama}, which has no rerank route: none of its models can rerank there. Serve the reranker with llama.cpp (llama-server --reranking) or opencoti and give that address.`,
		}
	}
	try {
		const response = await axios.get(`${resolveRetrievalBaseUrl(baseUrl)}/models`, settings)
		const data: Array<{ id?: unknown; aliases?: unknown }> = Array.isArray(response.data?.data) ? response.data.data : []
		const names = new Set<string>()
		for (const entry of data) {
			if (typeof entry.id === "string") names.add(entry.id)
			// llama.cpp answers to an alias as well as to its id.
			if (Array.isArray(entry.aliases)) {
				for (const alias of entry.aliases) if (typeof alias === "string" && alias !== "") names.add(alias)
			}
		}
		return { kind: "openai", filtered: false, models: [...names].sort(), baseUrl }
	} catch (error) {
		return {
			kind: "unknown",
			filtered: false,
			models: [],
			baseUrl,
			error: `${baseUrl} did not list its models (${message(error)}), so the name is not checked against a list.`,
		}
	}
}

function rerankingSettings() {
	const state = StateManager.get()
	const stored = parseRetrievalEndpoints(state.getGlobalSettingsKey("retrievalEndpoints"))
	const apiKey = state.getSecretKey("rerankingApiKey")?.trim() || undefined
	const baseUrl = stored.reranking.baseUrl ? ensureBaseUrlScheme(stored.reranking.baseUrl) : undefined
	return { stored, apiKey, baseUrl, model: stored.reranking.model }
}

/** The reranking models of the endpoint the tab points at, or why there is no list. */
export async function listConfiguredRerankingModels(): Promise<RetrievalEmbeddingModels> {
	const { baseUrl, apiKey } = rerankingSettings()
	if (!baseUrl) {
		return { kind: "unknown", filtered: false, models: [], error: "No reranking endpoint is typed." }
	}
	return listRerankingModels(baseUrl, apiKey)
}

const nameList = (names: string[]) =>
	names.length <= 3 ? names.join(", ") : `${names.slice(0, 3).join(", ")} and ${names.length - 3} more`

/**
 * Rerank two passages against a question and say whether the right one came
 * first, and whether the model named is one the server serves: a server that
 * lists its models and not this one answered with another model.
 */
export async function checkRerankingEndpoint(): Promise<RetrievalEndpointCheck> {
	const { apiKey, baseUrl, model } = rerankingSettings()
	if (!baseUrl) {
		return { ok: false, detail: "No reranking endpoint is typed." }
	}
	const listed = await listRerankingModels(baseUrl, apiKey)
	if (listed.kind === "ollama") {
		return { ok: false, detail: listed.error ?? `${baseUrl} is an Ollama server, which has no rerank route.` }
	}
	if (!model) {
		return {
			ok: false,
			detail:
				listed.models.length > 0
					? `No reranking model is named. ${baseUrl} serves ${nameList(listed.models)}: choose one.`
					: `No reranking model is named: the field is empty.${listed.error ? ` ${listed.error}` : ""}`,
		}
	}
	const endpoint = readRerankingEndpoint() ?? { baseUrl, model, ...(apiKey ? { apiKey } : {}) }
	const started = Date.now()
	try {
		const scores = await rerankDocuments(
			endpoint,
			"How is the coolant pump removed?",
			["The annual report was filed in March.", "Undo the four bolts and pull the coolant pump off its shaft."],
			{ maxAttempts: 1 },
		)
		const ms = Date.now() - started
		if (listed.models.length > 0 && !listed.models.includes(model)) {
			return {
				ok: false,
				detail: `${baseUrl} reranked, but it serves no model named “${model}”: it serves ${nameList(listed.models)} and answered with ${listed.models.length === 1 ? "it" : "one of those"} whatever name it was sent. Choose the model it serves: the name also sets the score a passage needs to be kept.`,
			}
		}
		const right = scores[1] > scores[0]
		// What the model reads, as learned from the server on the way.
		const limits = knownRerankLimits(endpoint)
		const fits = limits ? pairBudget(limits, 200) : undefined
		if (limits?.pooling && limits.pooling !== "rank") {
			return {
				ok: false,
				detail: `${baseUrl} answered, but its model pools by “${limits.pooling}”: it is an embedding or chat server, not a reranker. A reranker is served with --reranking (pooling “rank”).`,
			}
		}
		const reads =
			limits?.windowTokens && fits
				? ` It reads ${limits.windowTokens} tokens of question and passage together (${limits.windowFrom}); with a 200-character question, passages past about ${fits.passageChars.toLocaleString("en")} characters are cut for it.`
				: " The server does not say how much it reads, so nothing is cut until it refuses a size."
		return {
			ok: right,
			detail: right
				? `${model} reranks at ${baseUrl}: it put the right passage first, ${ms} ms.${reads}${listed.models.length === 0 ? " The server does not list its models, so the name itself could not be checked." : ""}`
				: `${model} answered at ${baseUrl} but scored the unrelated passage higher (${scores.map((score) => score.toFixed(2)).join(" vs ")}): it may not be a reranking model.`,
		}
	} catch (error) {
		return {
			ok: false,
			detail: `${model} did not rerank at ${baseUrl}: ${message(error)}. The endpoint has to answer POST /rerank, as llama.cpp (llama-server --reranking), opencoti, Jina, Cohere and text-embeddings-inference do.`,
		}
	}
}
