import type { LanguageModelV4 } from "@ai-sdk/provider";
import type {
	AgentMessage,
	AgentModelEvent,
	AgentModelFinishReason,
	GatewayProviderContext,
	GatewayProviderFactory,
	GatewayResolvedProviderConfig,
	GatewayStreamRequest,
	GeneratedMedia,
	ImageMediaValidationFailure,
	ImageMediaValidationSuccess,
	MediaBudgetState,
	ModelToolExecution,
	ModelToolName,
	ProviderErrorClass,
	ReasoningHistoryMode,
	ReasoningHistoryPlan,
	ToolCallRejection,
	ToolResultFormat,
} from "@cline/shared";
import {
	type AiSdkFormatterMessage,
	type AiSdkFormatterPart,
	captureSdkError,
	createMediaBudgetState,
	flattenPromptEnvironment,
	formatMessagesForAiSdk,
	GeneratedMediaSchema,
	generatedMediaModalityFromMediaType,
	modelProducesImages,
	modelSupportsToolCalling,
	nativeReasoningHistoryPlan,
	parseJsonStream,
	sanitizeSurrogates,
	toolResultForModel,
	usesImageGenerationOperation,
	validateAndReserveBase64Media,
	validateAndReserveImageMedia,
	validateImageMedia,
	withRecentToolImages,
} from "@cline/shared";
import {
	type CallSettings,
	generateImage,
	jsonSchema,
	NoSuchToolError,
	stepCountIs,
	streamText,
	type ToolSet,
	wrapLanguageModel,
} from "ai";
import { nanoid } from "nanoid";
import type { AiSdkTelemetryDecision } from "../services/langfuse-telemetry";
import type { PolykvOptions } from "./config";
import {
	classifyProviderError,
	extractToolCallRejection,
	isRetryableBeyondSdkRetries,
} from "./error-classification";
import { extractErrorMessage } from "./format";
import {
	createRetryEmptyResponseMiddleware,
	RETRY_METADATA_NAMESPACE,
} from "./middleware/retry-empty-response";
import { createRetryRateLimitMiddleware } from "./middleware/retry-rate-limit";
import {
	describeReasoningHistoryPlanForRequest,
	isAnthropicCompatibleModel,
	modelSupportsImageInput,
	resolveModelFamily,
	resolveReasoningHistoryPlanForRequest,
} from "./model-facts";
import {
	recordProviderRequestCapture,
	wrapFetchForProviderRequestCapture,
} from "./provider-request-capture";
import { mergeRequestTimings, readEngineTimings } from "./request-timings";
import {
	applyPromptCacheToLastTextPart,
	shouldApplyPromptCache,
} from "./routing/anthropic-compatible";
import {
	applyBedrockCachePointToLastUserMessage,
	shouldApplyBedrockCachePoint,
} from "./routing/bedrock-cache-point";
import {
	reconcilePortableReasoning,
	resolvePortableReasoning,
} from "./routing/portable-reasoning";
import {
	type AiSdkProviderOptionsTarget,
	composeAiSdkProviderOptions,
} from "./routing/provider-options";
import {
	closeStreamSideParts,
	repeatsStreamSideParts,
	type StreamSideParts,
	streamSidePartsOf,
	withStreamSideParts,
} from "./stream-side-parts";
import type {
	AiSdkStreamPart,
	AiSdkStreamResult,
	AiSdkStreamTotalUsage,
	AiSdkStreamUsage,
	BuiltModelTools,
	ProviderFactoryResult,
	ProviderGeneratedMedia,
} from "./vendors/types";

interface GatewayNormalizedUsage {
	inputTokens: number;
	/**
	 * The prompt of the request that was actually accepted, when a turn made
	 * more than one.
	 *
	 * `inputTokens` is the billed sum across every attempt, because a
	 * discarded attempt was charged. It is not the size of the context, and
	 * the token calibration, the compaction trigger and the context meter all
	 * read the size of the context. See `withAggregatedUsage` in
	 * `middleware/retry-empty-response.ts` for what the two numbers cost when
	 * they are conflated.
	 *
	 * Absent on a turn that did not retry, where the two are the same number.
	 */
	requestInputTokens?: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	reasoningTokenCount?: number;
	totalCost?: number;
}
type ProviderModuleKind = AiSdkProviderOptionsTarget;
type ImageGenerationInput = string | Uint8Array | ArrayBuffer;
type ImageGenerationPrompt =
	| string
	| {
			images: ImageGenerationInput[];
			text?: string;
	  };

function normalizeImageGenerationInput(
	part: Extract<AgentMessage["content"][number], { type: "image" }>,
): ImageGenerationInput {
	if (part.image instanceof URL) {
		return part.image.href;
	}
	if (typeof part.image !== "string") {
		return part.image;
	}
	if (part.image.startsWith("http://") || part.image.startsWith("https://")) {
		return part.image;
	}
	const validation = validateImageMedia(part.mediaType, part.image);
	if (!validation.ok) {
		throw new Error(validation.message);
	}
	return `data:${validation.mediaType};base64,${validation.base64}`;
}

function normalizeGeneratedImageInput(
	part: Extract<AgentMessage["content"][number], { type: "media" }>,
): ImageGenerationInput | undefined {
	if (part.media.modality !== "image") return undefined;
	switch (part.media.source.type) {
		case "url":
			return part.media.source.url;
		case "artifact":
			return undefined;
		case "base64": {
			const validation = validateImageMedia(
				part.media.mediaType,
				part.media.source.data,
			);
			return validation.ok
				? `data:${validation.mediaType};base64,${validation.base64}`
				: undefined;
		}
	}
}

function resolveImageGenerationPrompt(
	request: GatewayStreamRequest,
	context: GatewayProviderContext,
): ImageGenerationPrompt {
	let latestUserMessageIndex = -1;
	for (let index = request.messages.length - 1; index >= 0; index -= 1) {
		if (request.messages[index]?.role === "user") {
			latestUserMessageIndex = index;
			break;
		}
	}
	if (latestUserMessageIndex < 0) {
		throw new Error("Image generation requires a text prompt or input image");
	}

	const message = request.messages[latestUserMessageIndex];
	if (!message || message.role !== "user") {
		throw new Error("Image generation requires a text prompt or input image");
	}
	const text = message.content
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("\n")
		.trim();
	const supportsImageInput =
		context.model.modalities?.input.includes("image") === true;
	if (supportsImageInput) {
		const explicitImages = message.content
			.filter((part) => part.type === "image")
			.map(normalizeImageGenerationInput);
		if (explicitImages.length > 0) {
			return {
				images: explicitImages,
				...(text ? { text } : {}),
			};
		}
	}
	if (!text) {
		throw new Error("Image generation requires a text prompt or input image");
	}
	if (!supportsImageInput) {
		return text;
	}

	// Only infer an edit from the immediately preceding assistant turn. Looking
	// farther back can silently turn a new generation request into an edit of a
	// stale image from an unrelated part of the conversation.
	const previousMessage = request.messages[latestUserMessageIndex - 1];
	if (previousMessage?.role === "assistant") {
		const firstGeneratedImage = previousMessage.content.find(
			(part) =>
				part.type === "image" ||
				(part.type === "media" && part.media.modality === "image"),
		);
		if (firstGeneratedImage?.type === "image") {
			return {
				text,
				images: [normalizeImageGenerationInput(firstGeneratedImage)],
			};
		}
		if (firstGeneratedImage?.type === "media") {
			const input = normalizeGeneratedImageInput(firstGeneratedImage);
			if (input) return { text, images: [input] };
		}
	}
	return text;
}

type GeneratedImageExtraction =
	| { kind: "accepted"; image: ImageMediaValidationSuccess }
	| { kind: "rejected"; error: ImageMediaValidationFailure }
	| { kind: "unsupported" };

function toGeneratedImageMedia(
	image: ImageMediaValidationSuccess,
): GeneratedMedia {
	return {
		id: `media_${nanoid()}`,
		modality: "image",
		mediaType: image.mediaType,
		source: { type: "base64", data: image.base64 },
		sizeBytes: image.decodedBytes,
	};
}

function extractGeneratedImage(
	file: unknown,
	budgetState: MediaBudgetState,
): GeneratedImageExtraction {
	if (!file || typeof file !== "object") return { kind: "unsupported" };
	const record = file as Record<string, unknown>;
	if (
		typeof record.mediaType !== "string" ||
		!record.mediaType.startsWith("image/") ||
		typeof record.base64 !== "string"
	) {
		return { kind: "unsupported" };
	}
	// Generated images use the same bounded media envelope as attachments and
	// persisted history. Accepting an image that hydration later drops would
	// make the live and replayed assistant transcripts disagree.
	const validation = validateAndReserveImageMedia(
		record.mediaType,
		record.base64,
		{},
		budgetState,
	);
	if (!validation.ok) {
		return { kind: "rejected", error: validation };
	}
	return { kind: "accepted", image: validation };
}

type ProjectedMediaNormalization =
	| { ok: true; media: GeneratedMedia }
	| { ok: false; error: string };

function normalizeProjectedModelToolMedia(
	candidate: ProviderGeneratedMedia,
	budgetState: MediaBudgetState,
): ProjectedMediaNormalization {
	if (candidate.modality === "image" && candidate.source.type === "base64") {
		const extracted = extractGeneratedImage(
			{
				base64: candidate.source.data,
				mediaType: candidate.mediaType,
			},
			budgetState,
		);
		if (extracted.kind === "accepted") {
			return { ok: true, media: toGeneratedImageMedia(extracted.image) };
		}
		return {
			ok: false,
			error:
				extracted.kind === "rejected"
					? extracted.error.message
					: "Model tool returned unsupported image media",
		};
	}

	let source = candidate.source;
	let sizeBytes: number | undefined;
	if (candidate.source.type === "base64") {
		const validation = validateAndReserveBase64Media(
			candidate.source.data,
			{},
			budgetState,
		);
		if (!validation.ok) {
			return { ok: false, error: validation.message };
		}
		source = { type: "base64", data: validation.base64 };
		sizeBytes = validation.decodedBytes;
	}

	const media = {
		...candidate,
		id: `media_${nanoid()}`,
		source,
		...(sizeBytes !== undefined ? { sizeBytes } : {}),
	};
	const parsed = GeneratedMediaSchema.safeParse(media);
	return parsed.success
		? { ok: true, media: parsed.data }
		: { ok: false, error: "Model tool returned invalid generated media" };
}

interface ActiveProjectedModelToolCall {
	toolName: ModelToolName;
	input?: unknown;
	execution: ModelToolExecution;
}

interface ProjectedModelToolResult {
	media: GeneratedMedia[];
	activityOutput: unknown;
}

function summarizeProjectedMedia(media: readonly GeneratedMedia[]): unknown {
	return {
		generatedMediaCount: media.length,
		mediaTypes: media.map((item) => item.mediaType),
		byteLength: media.reduce((total, item) => total + (item.sizeBytes ?? 0), 0),
	};
}

/**
 * Map the gateway's reasoning intent onto the AI SDK's own per-request
 * `reasoning` call option.
 *
 * The two vocabularies are the same except for `max`, which the SDK does not
 * have and which means the same thing as `xhigh` here. `enabled: false` is
 * `none` — an explicit instruction to reason as little as possible, which is
 * different from expressing no preference.
 *
 * Returns `undefined` when the request expresses no preference, leaving the
 * SDK on `provider-default` so a model configured with a reasoning setting
 * keeps it.
 */
export function toAiSdkReasoning(
	reasoning: GatewayStreamRequest["reasoning"],
): CallSettings["reasoning"] {
	if (!reasoning) {
		return undefined;
	}
	if (reasoning.enabled === false) {
		return "none";
	}
	switch (reasoning.effort) {
		case "max":
			return "xhigh";
		case "xhigh":
		case "high":
		case "medium":
		case "low":
		case "minimal":
			return reasoning.effort;
		default:
			return undefined;
	}
}

export function buildAiSdkStreamConfig(
	request: GatewayStreamRequest,
	context: GatewayProviderContext,
): Partial<CallSettings> {
	const reasoning = resolvePortableReasoning(request, { context });
	return {
		...(request.maxTokens !== undefined
			? { maxOutputTokens: request.maxTokens }
			: {}),
		...(reasoning !== undefined ? { reasoning } : {}),
		temperature: request.temperature,
		...(reasoning ? { reasoning } : {}),
	};
}

function buildProviderModelTools(
	provider: ProviderFactoryResult,
	request: GatewayStreamRequest,
	context: GatewayProviderContext,
): BuiltModelTools | undefined {
	if (!request.modelTools?.length) {
		return undefined;
	}

	const requestedNames = [
		...new Set(request.modelTools.map((tool) => tool.name)),
	];
	if (!provider.buildModelTools) {
		throw new Error(
			`Provider adapter for "${context.provider.id}" does not implement requested model tool(s): ${requestedNames.join(", ")}.`,
		);
	}

	const modelTools = provider.buildModelTools(request.modelTools);
	const missingNames = requestedNames.filter(
		(toolName) => !Object.hasOwn(modelTools, toolName),
	);
	if (missingNames.length > 0) {
		throw new Error(
			`Provider adapter for "${context.provider.id}" did not build requested model tool(s): ${missingNames.join(", ")}.`,
		);
	}

	return modelTools;
}

function toAiSdkModelToolSet(
	modelTools: BuiltModelTools | undefined,
): ToolSet | undefined {
	if (!modelTools) return undefined;
	const entries = Object.entries(modelTools).flatMap(([name, adapter]) =>
		adapter ? [[name, adapter.tool] as const] : [],
	);
	return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

/** The plan last written to each logger, so it is stated once and again only when it changes. */
const loggedReasoningReplay = new WeakMap<object, string>();

/**
 * Say what this request does with the model's earlier reasoning.
 *
 * The plan goes out at `log` once per logger and whenever it changes, with what
 * decided it; the amount goes out at `debug` on every request. "Why did it
 * stop thinking" starts with "what was it shown", and that used to be answered
 * by reading the server's log for the probe.
 */
function logReasoningReplay(
	request: GatewayStreamRequest,
	context: GatewayProviderContext,
	plan: ReasoningHistoryPlan,
): void {
	const logger = context.logger;
	if (!logger) {
		return;
	}
	const described = describeReasoningHistoryPlanForRequest(request, context);
	if (loggedReasoningReplay.get(logger) !== described) {
		loggedReasoningReplay.set(logger, described);
		logger.log(`[reasoning-replay] ${context.model.id}: sending ${described}`);
	}
	let turns = 0;
	let total = 0;
	let newest = 0;
	for (const message of request.messages) {
		let chars = 0;
		for (const part of message.content) {
			if (part.type === "reasoning") {
				chars += part.text.length;
			}
		}
		if (chars > 0) {
			turns += 1;
			total += chars;
			newest = chars;
		}
	}
	const sent =
		plan.scope === "all" ? total : plan.scope === "last" ? newest : 0;
	logger.debug(
		`[reasoning-replay] this request: ${sent} of ${total} reasoning characters, ${turns} of ${request.messages.length} messages reasoned (pinned turns not counted)`,
	);
}

function buildAiSdkRequestMessages(
	request: GatewayStreamRequest,
	context: GatewayProviderContext,
	systemPrompt?: string,
) {
	const reasoningHistory = resolveReasoningHistoryPlanForRequest(
		request,
		context,
	);
	logReasoningReplay(request, context, reasoningHistory);
	// Older tool screenshots stay in the transcript, not in the request.
	const aiMessages = toAiSdkMessages(
		withRecentToolImages(request.messages),
		systemPrompt,
		{
			reasoningHistory,
			...(context.config.toolResultFormat
				? { toolResultFormat: context.config.toolResultFormat }
				: {}),
			supportedInputModalities:
				context.model.modalities?.input ??
				(context.model.capabilities
					? modelSupportsImageInput(context)
						? ["text", "image"]
						: ["text"]
					: undefined),
		},
	) as Array<Record<string, unknown>>;

	if (shouldApplyBedrockCachePoint(request, context)) {
		applyBedrockCachePointToLastUserMessage(aiMessages);
		return aiMessages;
	}

	if (!shouldApplyPromptCache(request, context)) {
		return aiMessages;
	}

	const includeAnthropic = isAnthropicCompatibleModel({
		modelId: request.modelId,
		family: resolveModelFamily(context),
	});

	for (let i = aiMessages.length - 1; i >= 0; i--) {
		if (aiMessages[i]?.role === "user") {
			applyPromptCacheToLastTextPart(
				aiMessages[i],
				request.providerId,
				includeAnthropic,
			);
			break;
		}
	}

	return aiMessages;
}

function resolveStickySession(
	request: GatewayStreamRequest,
	context: GatewayProviderContext,
):
	| {
			transport: "json-body" | "header";
			field: string;
			value: string;
	  }
	| undefined {
	const stickySession = context.provider.metadata?.stickySession;
	if (!stickySession) {
		return undefined;
	}
	const metadata = request.metadata;
	const value =
		metadata && typeof metadata === "object"
			? metadata[stickySession.metadataKey]
			: undefined;
	if (typeof value !== "string") {
		return undefined;
	}
	const trimmed = value.trim();
	if (!trimmed) {
		return undefined;
	}
	return {
		transport: stickySession.transport,
		field: stickySession.field,
		value: trimmed,
	};
}

type FetchBodyText =
	| { source: "init-body"; text: string }
	| { request: Request; source: "request"; text: string };

async function bodyTextFromFetchInput(
	input: Parameters<typeof fetch>[0],
	init: Parameters<typeof fetch>[1],
): Promise<FetchBodyText | undefined> {
	const body = init?.body;
	if (body === null) {
		return undefined;
	}
	if (typeof body === "string") {
		return { source: "init-body", text: body };
	}
	if (body instanceof URLSearchParams) {
		return { source: "init-body", text: body.toString() };
	}
	if (body instanceof ArrayBuffer) {
		return { source: "init-body", text: Buffer.from(body).toString("utf8") };
	}
	if (ArrayBuffer.isView(body)) {
		return {
			source: "init-body",
			text: Buffer.from(body.buffer, body.byteOffset, body.byteLength).toString(
				"utf8",
			),
		};
	}
	if (body !== undefined) {
		return undefined;
	}
	if (input instanceof Request) {
		try {
			return {
				request: input,
				source: "request",
				text: await input.clone().text(),
			};
		} catch {
			return undefined;
		}
	}
	return undefined;
}

async function injectJsonBodyStickySession(
	input: Parameters<typeof fetch>[0],
	init: Parameters<typeof fetch>[1],
	stickySession: { field: string; value: string },
): Promise<Parameters<typeof fetch>> {
	const bodyText = await bodyTextFromFetchInput(input, init);
	if (!bodyText?.text.trim().startsWith("{")) {
		return [input, init];
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(bodyText.text);
	} catch {
		return [input, init];
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return [input, init];
	}
	const body = parsed as Record<string, unknown>;
	const existingValue = body[stickySession.field];
	if (typeof existingValue !== "string" || !existingValue.trim()) {
		body[stickySession.field] = stickySession.value;
	}
	const nextBody = JSON.stringify(body);
	if (bodyText.source === "init-body") {
		return [input, { ...init, body: nextBody }];
	}
	return [new Request(bodyText.request, { body: nextBody }), init];
}

function injectHeaderStickySession(
	input: Parameters<typeof fetch>[0],
	init: Parameters<typeof fetch>[1],
	stickySession: { field: string; value: string },
): Parameters<typeof fetch> {
	const headers = new Headers(
		input instanceof Request ? input.headers : undefined,
	);
	new Headers(init?.headers).forEach((value, key) => {
		headers.set(key, value);
	});
	if (!headers.get(stickySession.field)?.trim()) {
		headers.set(stickySession.field, stickySession.value);
	}
	return [input, { ...init, headers }];
}

function wrapFetchForStickySession(
	baseFetch: typeof fetch | undefined,
	request: GatewayStreamRequest,
	context: GatewayProviderContext,
): typeof fetch | undefined {
	const stickySession = resolveStickySession(request, context);
	if (!stickySession) {
		return baseFetch;
	}
	const delegate = baseFetch ?? globalThis.fetch;
	if (!delegate) {
		return baseFetch;
	}
	const sessionFetch = (async (input, init) => {
		const [nextInput, nextInit] =
			stickySession.transport === "json-body"
				? await injectJsonBodyStickySession(input, init, stickySession)
				: injectHeaderStickySession(input, init, stickySession);
		return delegate(nextInput, nextInit);
	}) as typeof fetch;
	const delegateWithPreconnect = delegate as typeof fetch & {
		preconnect?: (...args: unknown[]) => unknown;
	};
	if (typeof delegateWithPreconnect.preconnect === "function") {
		(
			sessionFetch as typeof fetch & {
				preconnect?: (...args: unknown[]) => unknown;
			}
		).preconnect = delegateWithPreconnect.preconnect.bind(delegate);
	}
	return sessionFetch;
}

async function resolveGatewayAiSdkTelemetry(
	providerId: string,
	request: GatewayStreamRequest,
): Promise<AiSdkTelemetryDecision> {
	try {
		const runtime = await import("../services/langfuse-telemetry");
		return await runtime.resolveAiSdkTelemetry(
			providerId,
			resolveTraceSamplingKey(request),
		);
	} catch {
		return { isEnabled: false };
	}
}

/**
 * Whole-task sampling key: prefer the session/task id so every request in a
 * task gets the same sampling decision and traces stay complete.
 */
function resolveTraceSamplingKey(
	request: GatewayStreamRequest,
): string | undefined {
	const metadata =
		request.metadata && typeof request.metadata === "object"
			? (request.metadata as Record<string, unknown>)
			: {};
	for (const key of ["sessionId", "conversationId", "distinctId"]) {
		const value = metadata[key];
		if (typeof value === "string" && value.trim().length > 0) {
			return value;
		}
	}
	return undefined;
}

async function withAiSdkLangfuseTraceContext<T>(
	enabled: boolean,
	request: GatewayStreamRequest,
	callback: () => T | Promise<T>,
): Promise<T> {
	const metadata =
		request.metadata && typeof request.metadata === "object"
			? request.metadata
			: {};
	const tags = Array.isArray(metadata.tags)
		? metadata.tags.filter(
				(value): value is string =>
					typeof value === "string" && value.trim().length > 0,
			)
		: undefined;
	const distinctId =
		typeof metadata.distinctId === "string" ? metadata.distinctId : undefined;
	const sessionId =
		typeof metadata.sessionId === "string" ? metadata.sessionId : undefined;

	if (!enabled) {
		return await callback();
	}

	// Operator env tags/metadata are merged inside the runtime, which also
	// skips propagation when nothing at all is set.
	const runtime = await import("../services/langfuse-telemetry");
	return await runtime.withLangfuseTraceAttributes(
		true,
		{
			...(distinctId ? { userId: distinctId } : {}),
			...(sessionId ? { sessionId } : {}),
			...(tags?.length ? { tags } : {}),
			metadata: {
				...(typeof metadata.conversationId === "string"
					? { conversationId: metadata.conversationId }
					: {}),
				...(typeof metadata.runId === "string"
					? { runId: metadata.runId }
					: {}),
			},
		},
		callback,
	);
}

function buildAiSdkRuntimeContext(
	request: GatewayStreamRequest,
	context: GatewayProviderContext,
): Record<string, unknown> {
	const requestMetadata = request.metadata;
	const metadata =
		requestMetadata && typeof requestMetadata === "object"
			? requestMetadata
			: {};
	const tags = Array.isArray(metadata.tags)
		? metadata.tags.filter(
				(value): value is string =>
					typeof value === "string" && value.trim().length > 0,
			)
		: undefined;
	const distinctId =
		typeof metadata.distinctId === "string" ? metadata.distinctId : undefined;

	return {
		// `distinctId` is Cline's canonical identity field. Langfuse's data
		// model calls the same value `userId`, so expose both in runtime
		// context and explicitly map distinctId to Langfuse's userId below.
		...(distinctId ? { distinctId, userId: distinctId } : {}),
		...(typeof metadata.sessionId === "string"
			? { sessionId: metadata.sessionId }
			: {}),
		...(typeof metadata.clientName === "string"
			? { clientName: metadata.clientName }
			: {}),
		...(typeof metadata.clientVersion === "string"
			? { clientVersion: metadata.clientVersion }
			: {}),
		...(typeof metadata.clineCoreVersion === "string"
			? { clineCoreVersion: metadata.clineCoreVersion }
			: {}),
		...(tags && tags.length > 0 ? { tags } : {}),
		// Keep Cline correlation fields available even when the integration
		// does not promote them to first-class Langfuse fields.
		...(typeof metadata.conversationId === "string"
			? { conversationId: metadata.conversationId }
			: {}),
		...(typeof metadata.runId === "string" ? { runId: metadata.runId } : {}),
		...(typeof metadata.iteration === "number"
			? { iteration: metadata.iteration }
			: {}),
		providerId: request.providerId,
		modelId: request.modelId,
		resolvedModelId: context.model.id,
	};
}

export function toAiSdkMessages(
	messages: readonly AgentMessage[],
	systemPrompt?: string,
	options?: {
		reasoningHistory?: ReasoningHistoryMode | ReasoningHistoryPlan;
		supportedInputModalities?: readonly string[];
		toolResultFormat?: ToolResultFormat;
	},
) {
	const plan: ReasoningHistoryPlan =
		typeof options?.reasoningHistory === "string"
			? nativeReasoningHistoryPlan(options.reasoningHistory)
			: (options?.reasoningHistory ?? nativeReasoningHistoryPlan("all"));
	const reasoningHistory = plan.scope;
	// Which message keeps its reasoning under `last`. Found by scanning for the
	// final message that actually carries a reasoning part, not by taking the
	// final message: the last turn is often a tool result, and "keep the last
	// one" has to mean the last reasoning there is.
	let lastReasoningIndex = -1;
	if (reasoningHistory === "last") {
		for (let i = messages.length - 1; i >= 0; i--) {
			if (messages[i]?.content.some((part) => part.type === "reasoning")) {
				lastReasoningIndex = i;
				break;
			}
		}
	}
	const normalizedMessages: AiSdkFormatterMessage[] = [];

	for (const [messageIndex, message] of messages.entries()) {
		// A turn whose reasoning the harness wrote and wants kept -- the
		// retrospective after a compaction. Under `last` on the transport's
		// own field it is sent as reasoning although it is not the newest;
		// under anything else it goes out as the turn's text, so it is never
		// dropped and never offered as unsigned reasoning to an API that did
		// not ask for reasoning back.
		const pinnedReasoning =
			(message.metadata as { pinnedReasoning?: unknown } | undefined)
				?.pinnedReasoning === true;
		const pinnedAsText =
			pinnedReasoning &&
			!(reasoningHistory === "last" && plan.channel !== "inline");
		const includeReasoning =
			reasoningHistory === "all" ||
			pinnedReasoning ||
			(reasoningHistory === "last" && messageIndex === lastReasoningIndex);
		const content: AiSdkFormatterPart[] = [];
		let skippedReasoning = false;
		// The goose route: reasoning the transport would carry in its own field,
		// folded into the assistant's text instead, because this endpoint's chat
		// template renders the field and then throws it away.
		const inlined: string[] = [];
		// Never into a turn that calls a tool. A template renders an assistant's
		// text where its own layout puts it -- Gemma-4's after the tool
		// response, and as the text that closes the model turn -- so the block
		// lands out of the order it was generated in, and every turn after a
		// tool result then starts without a turn header (automaticum #1845).
		// Such a turn's reasoning is dropped, as the template itself drops it.
		const callsTool = message.content.some((part) => part.type === "tool-call");
		for (const part of message.content) {
			if (part.type === "text") {
				content.push({ type: "text", text: sanitizeSurrogates(part.text) });
				continue;
			}

			if (part.type === "reasoning") {
				if (!includeReasoning) {
					skippedReasoning = true;
					continue;
				}
				if (pinnedAsText) {
					const text = sanitizeSurrogates(part.text).trim();
					if (text.length > 0) {
						content.push({ type: "text", text: `${text}\n\n` });
					}
					continue;
				}
				if (plan.channel === "inline") {
					if (callsTool) {
						skippedReasoning = true;
						continue;
					}
					const text = sanitizeSurrogates(part.text).trim();
					if (text.length > 0) {
						inlined.push(text);
					}
					continue;
				}
				const metadata = part.metadata as Record<string, unknown> | undefined;
				const signature = metadata?.signature;
				const redactedData = metadata?.redactedData;
				content.push({
					type: "reasoning",
					text: sanitizeSurrogates(part.text),
					...(typeof signature === "string" || typeof redactedData === "string"
						? {
								providerOptions: {
									anthropic: {
										...(typeof signature === "string" ? { signature } : {}),
										...(typeof redactedData === "string"
											? { redactedData }
											: {}),
									},
								},
							}
						: {}),
				});
				continue;
			}

			if (part.type === "file") {
				content.push({
					type: "file",
					path: part.path,
					content: part.content,
				});
				continue;
			}

			if (part.type === "image") {
				content.push({
					type: "image",
					image: part.image,
					mediaType: part.mediaType,
				});
				continue;
			}

			if (part.type === "media") {
				content.push({ type: "media", media: part.media });
				continue;
			}

			if (part.type === "tool-call") {
				const metadata = part.metadata as Record<string, unknown> | undefined;
				const thoughtSignature =
					metadata?.thoughtSignature ??
					metadata?.signature ??
					metadata?.thought_signature;
				content.push({
					type: "tool-call",
					toolCallId: part.toolCallId,
					toolName: part.toolName,
					input: part.input,
					...(typeof thoughtSignature === "string"
						? {
								providerOptions: {
									google: { thoughtSignature },
								},
							}
						: {}),
				});
				continue;
			}

			if (part.type === "tool-result") {
				content.push({
					type: "tool-result",
					toolCallId: part.toolCallId,
					toolName: part.toolName,
					output: toolResultForModel(part.output, part.note, {
						...(options?.toolResultFormat
							? { format: options.toolResultFormat }
							: {}),
						...(part.serialized ? { serialized: part.serialized } : {}),
					}),
					isError: part.isError ?? false,
				});
			}
		}

		if (inlined.length > 0) {
			// Onto the front of the text the message already has, rather than as
			// a second text part beside it: an assistant turn with two text parts
			// is rendered differently by different templates, and some collapse
			// it, so the one that has to survive intact is the one the model
			// wrote.
			const block = `<think>${inlined.join("\n")}</think>`;
			const firstText = content.findIndex((part) => part.type === "text");
			if (firstText >= 0) {
				const existing = content[firstText] as { type: "text"; text: string };
				content[firstText] = {
					type: "text",
					text: `${block}\n${existing.text}`,
				};
			} else {
				content.unshift({ type: "text", text: block });
			}
		}

		// A message left empty only because its reasoning was dropped is
		// omitted entirely instead of forwarded as an empty turn.
		const emptiedByDroppedReasoning = !includeReasoning && skippedReasoning;
		if (content.length > 0) {
			normalizedMessages.push({ role: message.role, content });
		} else if (
			!emptiedByDroppedReasoning &&
			(message.role === "user" || message.role === "assistant")
		) {
			normalizedMessages.push({ role: message.role, content: "" });
		}
	}

	return formatMessagesForAiSdk(systemPrompt, normalizedMessages, {
		assistantToolCallArgKey: "input",
		supportedInputModalities: options?.supportedInputModalities,
	});
}

function toAiSdkTools(request: GatewayStreamRequest): ToolSet | undefined {
	if (!request.tools?.length) {
		return undefined;
	}

	// No validate callback on purpose: schema validation belongs to the tools
	// themselves (core executors validate with lenient union schemas that
	// accept common weak-model shapes like a bare string for a string[]
	// property). Rejecting here would return an error to the model without
	// the tool's own input handling ever seeing the call.
	const tools: ToolSet = {};
	for (const definition of request.tools) {
		tools[definition.name] = {
			description: definition.description,
			inputSchema: jsonSchema(
				normalizeAiSdkToolInputSchema(definition.inputSchema),
			),
		};
	}
	return tools;
}

function mergeAiSdkTools(
	runtimeTools: ToolSet | undefined,
	providerTools: ToolSet | undefined,
): ToolSet | undefined {
	// Runtime tools carry the caller's executor contract, so they retain
	// ownership when a provider happens to register the same public name.
	const tools = {
		...(providerTools ?? {}),
		...(runtimeTools ?? {}),
	};
	return Object.keys(tools).length > 0 ? tools : undefined;
}

function hasAiSdkTool(tools: ToolSet | undefined, toolName: string): boolean {
	return tools !== undefined && Object.hasOwn(tools, toolName);
}

interface RepairableToolCall {
	toolCallId: string;
	toolName: string;
	input: string;
}

/**
 * Markers a provider's own parser uses to open a tool call.
 *
 * Present here because they can arrive *inside* the tool name: when the
 * provider mis-slices the model's output, everything from the start of the
 * turn up to the marker is handed over as the name, and the name the model
 * actually wrote is what follows it.
 */
const TOOL_CALL_NAME_MARKERS = [
	"<tool_call>",
	"<|tool_call|>",
	"<function_call>",
];

/**
 * The tool name hiding at the end of a name the provider mis-sliced.
 *
 * Measured (mann1x/cline#60, GLM 5.3-Flash through Ollama Cloud): a ~2,000
 * character "tool name" consisting of a code block the model had written,
 * then the sentence `Let me re-read the current state of modifySkill and the
 * rest:`, then `<tool_call>`, then `read_files` — a real tool, called
 * correctly, that the turn was failed over.
 *
 * Only the tail after the last marker is considered, and only when it is a
 * bare identifier that names a tool this run actually has. Anything else and
 * we have not found the call, we have found more of the same text.
 */
export function recoverToolNameFromMarker(
	toolName: string,
	isAvailable: (name: string) => boolean,
): string | undefined {
	let afterMarker: number | undefined;
	for (const marker of TOOL_CALL_NAME_MARKERS) {
		const at = toolName.lastIndexOf(marker);
		if (at >= 0) {
			const end = at + marker.length;
			if (afterMarker === undefined || end > afterMarker) {
				afterMarker = end;
			}
		}
	}
	if (afterMarker === undefined) {
		return undefined;
	}
	const tail = toolName.slice(afterMarker).trim();
	if (!/^[A-Za-z0-9_.-]+$/.test(tail)) {
		return undefined;
	}
	return isAvailable(tail) ? tail : undefined;
}

/**
 * Recover a call whose *name* the provider mangled, leaving the rest intact.
 *
 * Distinct from the argument repair below, and safe where that one is not.
 * Repairing a truncated value invents content nothing downstream can tell
 * from content the model meant; this changes no value at all -- it takes a
 * name the model wrote, that this run has a tool for, out of text the
 * provider wrongly prepended to it.
 *
 * The arguments still have to parse. A mangled name *and* unparseable
 * arguments means nothing about the call is understood, and two guesses do
 * not make an answer.
 */
function repairLeakedToolName<T extends RepairableToolCall>(
	toolCall: T,
	tools: Record<string, unknown> | undefined,
): T | null {
	if (!tools) {
		return null;
	}
	const recovered = recoverToolNameFromMarker(toolCall.toolName, (name) =>
		Object.hasOwn(tools, name),
	);
	if (recovered === undefined) {
		return null;
	}
	if (typeof toolCall.input !== "string") {
		return null;
	}
	if (toolCall.input.trim() !== "") {
		try {
			JSON.parse(toolCall.input);
		} catch {
			return null;
		}
	}
	return { ...toolCall, toolName: recovered };
}

/**
 * Last-chance repair for tool calls whose arguments are not valid JSON
 * (truncated payloads, single quotes, unescaped newlines — common with
 * weaker models). Runs the raw argument text through the shared jsonrepair
 * strategies; already-valid JSON is not repairable here, and returning null
 * preserves the AI SDK's original error behavior.
 *
 * An unknown tool name gets one narrower treatment first — see
 * {@link repairLeakedToolName} — and is otherwise still left to fail.
 */
export async function repairMalformedToolCall<T extends RepairableToolCall>({
	toolCall,
	tools,
	error,
}: {
	toolCall: T;
	tools?: Record<string, unknown>;
	error: unknown;
}): Promise<T | null> {
	if (NoSuchToolError.isInstance(error)) {
		return repairLeakedToolName(toolCall, tools);
	}
	if (typeof toolCall.input !== "string" || toolCall.input.trim() === "") {
		return null;
	}
	try {
		JSON.parse(toolCall.input);
		// Valid JSON means the failure was a schema mismatch, not a parse
		// error. That is left to the tool executor's own lenient union
		// schemas; there is nothing to repair here.
		return null;
	} catch {
		// Not valid JSON — attempt repair below.
	}
	// A payload cut off inside a value is not malformed, it is incomplete, and
	// the two want opposite treatment. Closing the quote makes a *valid* call
	// carrying a truncated value, and nothing downstream can tell that from one
	// the model meant — so a whole-file write applies the fragment and the file
	// is gone.
	//
	// Measured: a 14,127-byte file was replaced by 572 bytes ending mid-rule at
	// `top: 50`, with no `<script>` left in it, after the model's rewrite hit
	// the output cap. Nothing in the log said so, because repairing is silent.
	// The synthetic case behaves identically — 98B of a 181B document, `ends
	// "olute; top: 50"`, `has <script>: false`.
	//
	// Refusing here returns the SDK's own error for the call, which the model
	// sees and retries. That costs a turn. Guessing costs the file.
	if (endsInsideStringLiteral(toolCall.input)) {
		return null;
	}
	const repaired = parseJsonStream(toolCall.input);
	if (repaired === toolCall.input || typeof repaired === "string") {
		return null;
	}
	return { ...toolCall, input: JSON.stringify(repaired) };
}

/**
 * Whether the text stops in the middle of a JSON string literal.
 *
 * Only double quotes are tracked, so the malformed shapes repair exists for
 * still reach it: single-quoted keys never open a string here, and an
 * unescaped newline inside one does not close it. What this catches is the
 * one case where a value is missing its end — the shape truncation makes.
 */
function endsInsideStringLiteral(input: string): boolean {
	let inString = false;
	let escaped = false;
	for (const char of input) {
		if (escaped) {
			escaped = false;
			continue;
		}
		if (char === "\\") {
			escaped = inString;
			continue;
		}
		if (char === '"') {
			inString = !inString;
		}
	}
	return inString;
}

function normalizeAiSdkToolInputSchema(
	inputSchema: Record<string, unknown>,
): Record<string, unknown> {
	if (inputSchema.type === "object") {
		return inputSchema;
	}

	return {
		type: "object",
		...inputSchema,
	};
}

function providerDisablesExternalToolExecution(
	context: GatewayProviderContext,
): boolean {
	return context.provider.capabilities?.includes("provider-tools") ?? false;
}

function mergeToolCallMetadata(
	current: unknown,
	patch: Record<string, unknown>,
): Record<string, unknown> {
	if (!current || typeof current !== "object" || Array.isArray(current)) {
		return patch;
	}
	return {
		...(current as Record<string, unknown>),
		...patch,
	};
}

function buildToolCallMetadata(input: {
	metadata: unknown;
	request: GatewayStreamRequest;
	context: GatewayProviderContext;
}): Record<string, unknown> {
	return mergeToolCallMetadata(input.metadata, {
		toolSource: {
			providerId: input.request.providerId,
			modelId: input.request.modelId,
			executionMode: providerDisablesExternalToolExecution(input.context)
				? "provider"
				: "runtime",
		},
	});
}

/**
 * A diagnostic field, bounded.
 *
 * A mis-sliced tool name is not a name, it is the turn's transcript: one
 * report carried ~2,000 characters of the model's own code and prose as the
 * "tool name", and this metadata reproduced it three times over. Diagnostics
 * do not carry transcript content, and a reader who needs the rest has the
 * conversation itself.
 */
function boundDiagnosticText(text: string, limit: number): string {
	const collapsed = text.replace(/\s+/g, " ").trim();
	return collapsed.length > limit
		? `${collapsed.slice(0, limit)}… (${collapsed.length} chars)`
		: collapsed;
}

function buildRecoverableToolErrorMetadata(input: {
	part: AiSdkStreamPart;
	errorMessage: string;
	request: GatewayStreamRequest;
	context: GatewayProviderContext;
	toolName: string;
}): Record<string, unknown> {
	return buildToolCallMetadata({
		metadata: mergeToolCallMetadata(extractGoogleThoughtMetadata(input.part), {
			inputParseError: `Tool call ${boundDiagnosticText(input.toolName, 80)} was rejected before execution: ${boundDiagnosticText(input.errorMessage, 600)}`,
			aiSdkToolError: boundDiagnosticText(input.errorMessage, 600),
		}),
		request: input.request,
		context: input.context,
	});
}

/**
 * How often a streaming tool call's progress is reported. Each report travels
 * to every agent row and the hub's event stream, so per-token would be a flood;
 * this is often enough that a live call never reads as idle.
 */
export const TOOL_INPUT_PROGRESS_MS = 500;

function resolveAiSdkSystemPrompt(
	request: GatewayStreamRequest,
): string | undefined {
	if (request.providerId === "openai-codex") {
		return undefined;
	}
	// Only opencoti and xOllama lift the environment spans into a turn of
	// their own (their fetches do it, on the wire; xOllama's folds them back
	// on any turn it does not pool). Anywhere else -- a session that switched
	// provider mid-conversation, say -- they are flattened into the one
	// system text the prompt would otherwise have been.
	return request.providerId === "opencoti" ||
		request.providerId === "xollama" ||
		!request.systemPrompt
		? request.systemPrompt
		: flattenPromptEnvironment(request.systemPrompt);
}

function mapFinishReason(
	value: unknown,
	rawValue?: unknown,
): AgentModelFinishReason {
	// Consume the AI SDK unified reason; raw provider values belong in diagnostics.
	switch (value) {
		case "stop":
			return "stop";
		case "tool-calls":
			return "tool-calls";
		case "length":
			return "max-tokens";
		case "content-filter":
			return "content-filter";
		case "error":
			return "error";
		default:
			// Upstream (#14869) reads every unrecognized reason as a response
			// that may have been cut off: one hidden continuation, then the run
			// fails. This fork keeps that for a stream that named no reason at
			// all, and reads a reason the server did state but the SDK has no
			// name for as the completed turn it was before. Local
			// OpenAI-compatible servers state their own (`eos_token`, `eos`,
			// `end_turn`), every one of which the SDK maps to `other`, and a
			// server that says so on every reply would fail every run.
			return typeof rawValue === "string" && rawValue.trim().length > 0
				? "stop"
				: "unknown";
	}
}

function getUsageValue(
	usage: Record<string, unknown>,
	...keys: string[]
): number {
	for (const key of keys) {
		const value = usage[key];
		if (typeof value === "number" && Number.isFinite(value)) {
			return value;
		}
		if (
			typeof value === "string" &&
			value.trim().length > 0 &&
			Number.isFinite(Number(value))
		) {
			return Number(value);
		}
	}
	return 0;
}

function getNumericValue(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) {
		return value;
	}
	if (
		typeof value === "string" &&
		value.trim().length > 0 &&
		Number.isFinite(Number(value))
	) {
		return Number(value);
	}
	return undefined;
}

function getNestedUsageValue(
	usage: Record<string, unknown>,
	...path: string[]
): number {
	let current: unknown = usage;
	for (const key of path) {
		if (!current || typeof current !== "object") {
			return 0;
		}
		current = (current as Record<string, unknown>)[key];
	}
	return getNumericValue(current) ?? 0;
}

/**
 * AI SDK request-level retries for each model call (the SDK default is 2). The
 * SDK retries the *initial* request on transient failures — 429/5xx/network —
 * with exponential backoff that honors `retry-after` headers. It never sees an
 * error the provider emits *mid-stream* (OpenRouter's "Provider returned error"
 * arrives as a stream part after a 200), so the agent loop keeps its own
 * turn-level retry for those.
 *
 * Each failure class has exactly one retrying layer, so the counts never
 * multiply: request-start failures belong to this setting (a `RetryError` is
 * terminal for the turn-level retry, see `isRetryableBeyondSdkRetries`);
 * pre-output socket deaths and empty responses belong to
 * `withEmptyResponseRetry`, which never sees request-start rejections; and
 * mid-stream provider errors belong to the turn-level retry alone.
 *
 * Upstream sets 5 here (2+4+8+16+32 s of backoff). This fork keeps the SDK's
 * own default of 2: a refused or evicted request on a local engine has to
 * reach the runtime's fault recovery, which knows what the refusal means, and
 * a minute of blind re-dialing in front of it is a minute the server is told
 * nothing new.
 */
const MODEL_REQUEST_MAX_RETRIES = 2;

type UsagePath = readonly [string] | readonly [string, string];

const REASONING_TOKEN_PATHS: UsagePath[] = [
	["outputTokenDetails", "reasoningTokens"],
	["output_tokens_details", "reasoning_tokens"],
	["completion_tokens_details", "reasoning_tokens"],
	// AI SDK v4's nested outputTokens shape ({ total, text, reasoning, ... }).
	["outputTokens", "reasoning"],
	["reasoningTokens"],
	["reasoning_tokens"],
];

function getUsageValueByPath(source: unknown, path: UsagePath): number {
	let current: unknown = source;
	for (const key of path) {
		if (!current || typeof current !== "object") {
			return 0;
		}
		current = (current as Record<string, unknown>)[key];
	}
	return getNumericValue(current) ?? 0;
}

function firstUsageValue(sources: unknown[], paths: UsagePath[]): number {
	for (const source of sources) {
		for (const path of paths) {
			const value = getUsageValueByPath(source, path);
			if (value > 0) {
				return value;
			}
		}
	}
	return 0;
}

function extractProviderNestedUsage(
	value: unknown,
): Record<string, unknown> | undefined {
	if (!value || typeof value !== "object") {
		return undefined;
	}

	const providerMetadata = value as Record<string, unknown>;
	for (const nestedValue of Object.values(providerMetadata)) {
		if (!nestedValue || typeof nestedValue !== "object") {
			continue;
		}

		const nestedMetadata = nestedValue as Record<string, unknown>;
		if (nestedMetadata.usage && typeof nestedMetadata.usage === "object") {
			return nestedMetadata.usage as Record<string, unknown>;
		}
	}

	return undefined;
}

function calculateUsageCostFromPricing(
	usage: Omit<GatewayNormalizedUsage, "totalCost">,
	pricingValue: unknown,
): number | undefined {
	if (!pricingValue || typeof pricingValue !== "object") {
		return undefined;
	}

	const pricing = pricingValue as Record<string, unknown>;
	const inputPrice = getNumericValue(pricing.input);
	const outputPrice = getNumericValue(pricing.output);

	if (inputPrice === undefined || outputPrice === undefined) {
		return undefined;
	}

	const cacheReadPrice = getNumericValue(pricing.cacheRead) ?? 0;
	const cacheWritePrice =
		getNumericValue(pricing.cacheWrite) ?? inputPrice * 1.25;
	const billableInputTokens = Math.max(
		0,
		usage.inputTokens - usage.cacheReadTokens - usage.cacheWriteTokens,
	);

	return (
		(billableInputTokens / 1_000_000) * inputPrice +
		(usage.outputTokens / 1_000_000) * outputPrice +
		(usage.cacheReadTokens / 1_000_000) * cacheReadPrice +
		(usage.cacheWriteTokens / 1_000_000) * cacheWritePrice
	);
}

/**
 * Normalizes usage from various provider formats into a standard structure.
 * Accepts both AI SDK's normalized shapes (AiSdkStreamTotalUsage, AiSdkStreamUsage)
 * and raw provider responses. Handles multiple naming conventions (camelCase vs snake_case),
 * extracts costs from provider-specific fields, and falls back to pricing-based calculation.
 * Provider-reported billed cost takes precedence over market cost so gateway discounts
 * are reflected in user-facing totals. Market cost remains a fallback when no billed
 * cost is available.
 *
 * @param usageValue - AI SDK normalized usage or raw provider response object
 * @param providerMetadata - Provider-specific metadata for cost extraction
 * @param pricingValue - Fallback pricing config (per 1M tokens) when no explicit cost found
 */
/**
 * The accepted attempt's own prompt, as the empty-response retry middleware
 * recorded it on the finish part's provider metadata. Absent on every turn
 * that did not retry, which is the point: the field exists to be preferred
 * over a sum, and a sum only happens when something was discarded.
 */
function readRetriedRequestInputTokens(
	providerMetadata: unknown,
): number | undefined {
	if (!providerMetadata || typeof providerMetadata !== "object") {
		return undefined;
	}
	const namespaced = (providerMetadata as Record<string, unknown>)[
		RETRY_METADATA_NAMESPACE
	];
	if (!namespaced || typeof namespaced !== "object") {
		return undefined;
	}
	const value = (namespaced as Record<string, unknown>).requestInputTokens;
	return typeof value === "number" && value > 0 ? value : undefined;
}

export function normalizeUsage(
	usageValue:
		| AiSdkStreamUsage
		| AiSdkStreamTotalUsage
		| Record<string, unknown>
		| undefined,
	providerMetadata?: unknown,
	pricingValue?: unknown,
	selection?: Pick<GatewayStreamRequest, "providerId" | "modelId">,
): GatewayNormalizedUsage {
	const usage =
		usageValue && typeof usageValue === "object"
			? (usageValue as Record<string, unknown>)
			: {};
	const providerUsage = extractProviderNestedUsage(providerMetadata);
	const providerMetadataRecord =
		providerMetadata && typeof providerMetadata === "object"
			? (providerMetadata as Record<string, unknown>)
			: {};
	const gatewayMetadata =
		providerMetadataRecord.gateway &&
		typeof providerMetadataRecord.gateway === "object"
			? (providerMetadataRecord.gateway as Record<string, unknown>)
			: {};
	const rawUsage =
		usage.raw && typeof usage.raw === "object"
			? (usage.raw as Record<string, unknown>)
			: usage;
	const upstreamInferenceCost =
		getNumericValue(
			(rawUsage.cost_details as Record<string, unknown> | undefined)
				?.upstream_inference_cost,
		) ?? getNumericValue(rawUsage.upstream_inference_cost);
	const marketCost =
		getNumericValue(rawUsage.market_cost) ??
		getNumericValue(rawUsage.marketCost) ??
		getNumericValue(gatewayMetadata.marketCost);
	const baseCost =
		getNumericValue(rawUsage.cost) ?? getNumericValue(gatewayMetadata.cost);
	const hasExplicitCost =
		marketCost !== undefined ||
		baseCost !== undefined ||
		upstreamInferenceCost !== undefined;
	const isByokUsage =
		rawUsage.is_byok === true ||
		rawUsage.isByok === true ||
		gatewayMetadata.is_byok === true ||
		gatewayMetadata.isByok === true;
	const shouldAddUpstreamCost =
		isByokUsage &&
		baseCost !== undefined &&
		upstreamInferenceCost !== undefined;
	const costOrUpstream =
		baseCost !== undefined && baseCost > 0
			? baseCost
			: (upstreamInferenceCost ?? baseCost);
	const billedCost = shouldAddUpstreamCost
		? baseCost + upstreamInferenceCost
		: costOrUpstream;
	const totalCost =
		billedCost !== undefined && billedCost !== 0
			? billedCost
			: (marketCost ?? billedCost);
	const normalizedUsage = {
		inputTokens:
			getNestedUsageValue(usage, "inputTokens", "total") ||
			getUsageValue(usage, "inputTokens", "input_tokens", "prompt_tokens") ||
			getUsageValue(rawUsage, "promptTokenCount", "prompt_token_count"),
		outputTokens:
			getNestedUsageValue(usage, "outputTokens", "total") ||
			getUsageValue(
				usage,
				"outputTokens",
				"output_tokens",
				"completion_tokens",
			) ||
			getUsageValue(rawUsage, "candidatesTokenCount", "candidates_token_count"),
		cacheReadTokens:
			getNestedUsageValue(usage, "inputTokens", "cacheRead") ||
			getNestedUsageValue(usage, "inputTokenDetails", "cacheReadTokens") ||
			getUsageValue(
				usage,
				"cachedInputTokens",
				"cacheReadTokens",
				"cache_read_tokens",
				"cache_read_input_tokens",
			) ||
			getNestedUsageValue(usage, "prompt_tokens_details", "cached_tokens") ||
			getNestedUsageValue(rawUsage, "prompt_tokens_details", "cached_tokens") ||
			getUsageValue(rawUsage, "cachedContentTokenCount") ||
			getUsageValue(
				providerUsage ?? {},
				"cachedInputTokens",
				"cacheReadTokens",
				"cache_read_tokens",
				"cache_read_input_tokens",
			),
		cacheWriteTokens:
			getNestedUsageValue(usage, "inputTokens", "cacheWrite") ||
			getNestedUsageValue(usage, "inputTokenDetails", "cacheWriteTokens") ||
			getNestedUsageValue(
				usage,
				"prompt_tokens_details",
				"cache_write_tokens",
			) ||
			getUsageValue(
				usage,
				"cacheWriteTokens",
				"cache_write_tokens",
				"cache_creation_input_tokens",
			) ||
			getNestedUsageValue(
				rawUsage,
				"prompt_tokens_details",
				"cache_write_tokens",
			) ||
			getUsageValue(
				rawUsage,
				"cacheWriteTokens",
				"cache_write_tokens",
				"cache_creation_input_tokens",
			) ||
			getUsageValue(
				providerUsage ?? {},
				"cacheWriteTokens",
				"cache_write_tokens",
				"cache_creation_input_tokens",
			),
	};
	const reasoningTokenCount = firstUsageValue(
		[usage, rawUsage, providerUsage ?? {}],
		REASONING_TOKEN_PATHS,
	);
	const pricing = pricingValue as Record<string, unknown> | undefined;
	// Cline's included models have no per-request charge, even when the
	// response includes the upstream inference or market cost.
	const includedClineUsage =
		selection?.providerId === "cline-pass" ||
		(selection?.providerId === "cline" &&
			(selection.modelId.startsWith("cline-pass/") ||
				selection.modelId.startsWith("cline-free/") ||
				selection.modelId.endsWith(":free") ||
				(pricing?.input === 0 &&
					pricing?.output === 0 &&
					(pricing.cacheRead ?? 0) === 0 &&
					(pricing.cacheWrite ?? 0) === 0)));
	const resolvedTotalCost = includedClineUsage
		? 0
		: totalCost !== undefined
			? totalCost
			: hasExplicitCost
				? undefined
				: calculateUsageCostFromPricing(normalizedUsage, pricingValue);

	// Carried through untouched: the middleware that sums the attempts is the
	// only thing that knows which one was kept, so nothing here may recompute
	// it or fill it in.
	const requestInputTokens = getNumericValue(usage.requestInputTokens);

	return {
		...normalizedUsage,
		...(typeof requestInputTokens === "number" && requestInputTokens > 0
			? { requestInputTokens }
			: {}),
		// `outputTokens` stays whole here, reasoning included. Upstream
		// (#14426) subtracts `reasoningTokenCount` so the two do not overlap;
		// this fork does not, because everything it measures reads the
		// provider's own total: the tok/s shown per request, the thinking
		// budget as a share of the output cap, compaction on output, and
		// `OutputTokenSplit`, which divides that total by channel. A consumer
		// that wants the answer alone subtracts `reasoningTokenCount` itself.
		...(reasoningTokenCount > 0 ? { reasoningTokenCount } : {}),
		...(typeof resolvedTotalCost === "number"
			? { totalCost: resolvedTotalCost }
			: {}),
	};
}

/**
 * Suppress unhandled rejections from AI SDK stream promises (usage, finishReason, etc.)
 * that reject with NoOutputGeneratedError when the stream encounters an error.
 *
 * The AI SDK's streamText result exposes lazy promise getters (finishReason, totalUsage,
 * steps, text, usage, etc.) backed by internal DelayedPromise instances. When the stream
 * errors with 0 recorded steps, the flush callback rejects all of them. We must access
 * each getter to obtain the promise and attach a no-op rejection handler before Bun/Node
 * surfaces them as unhandled rejections.
 */
function suppressDanglingStreamPromises(
	stream: AiSdkStreamResult | undefined,
): void {
	if (!stream) return;
	const noop = () => {};
	const suppress = (val: unknown) => {
		if (val && typeof (val as Promise<unknown>).catch === "function") {
			(val as Promise<unknown>).catch(noop);
		}
	};

	// Access known lazy promise getters on the AI SDK StreamTextResult object.
	const s = stream as Record<string, unknown>;

	// Catch-all for any remaining promise-valued own properties.
	for (const key of Object.keys(stream)) {
		try {
			suppress(s[key]);
		} catch {
			// ignore
		}
	}
}

function extractGoogleThoughtMetadata(
	part: AiSdkStreamPart,
): Record<string, unknown> | undefined {
	const metadata: Record<string, unknown> = {};

	if (typeof part.thoughtSignature === "string") {
		metadata.thoughtSignature = part.thoughtSignature;
	}
	if (typeof part.thought_signature === "string") {
		metadata.thought_signature = part.thought_signature;
	}

	const providerMetadata =
		part.providerMetadata && typeof part.providerMetadata === "object"
			? (part.providerMetadata as Record<string, unknown>)
			: undefined;
	const googleMetadata =
		providerMetadata?.google && typeof providerMetadata.google === "object"
			? (providerMetadata.google as Record<string, unknown>)
			: undefined;
	const vertexMetadata =
		providerMetadata?.vertex && typeof providerMetadata.vertex === "object"
			? (providerMetadata.vertex as Record<string, unknown>)
			: undefined;

	if (
		typeof metadata.thoughtSignature !== "string" &&
		typeof (
			googleMetadata?.thoughtSignature ?? vertexMetadata?.thoughtSignature
		) === "string"
	) {
		metadata.thoughtSignature =
			googleMetadata?.thoughtSignature ?? vertexMetadata?.thoughtSignature;
	}
	if (
		typeof metadata.thought_signature !== "string" &&
		typeof googleMetadata?.thought_signature === "string"
	) {
		metadata.thought_signature = googleMetadata.thought_signature;
	}

	return Object.keys(metadata).length > 0 ? metadata : undefined;
}

/**
 * A stream error captured while the raw provider error object is still in
 * hand: the flattened display message plus its classification. Both are
 * derived here because the structure needed to classify does not survive
 * `extractErrorMessage`.
 */
interface CapturedStreamError {
	message: string;
	errorClass: ProviderErrorClass;
	/** What the engine said was wrong with a rejected tool call, if it said. */
	toolCallRejection?: ToolCallRejection;
	/**
	 * Whether the agent loop's turn-level retry may re-run this turn, decided
	 * while the structured error is still in hand and forwarded as
	 * `errorRetryable` on the `finish` event (the flattened message the agent
	 * loop receives cannot carry it). Transient by the AI SDK's own typed
	 * `isRetryable` flag, except that a `RetryError` is terminal: the SDK
	 * already spent its request-start retries, and the turn-level retry must
	 * not multiply them.
	 */
	retryable: boolean;
	/**
	 * This layer already recorded `sdk.error` telemetry for the failure.
	 * Forwarded as `errorReported` on the `finish` event so the agent loop
	 * does not report the same failure a second time.
	 */
	reported?: boolean;
}

function captureStreamError(error: unknown): CapturedStreamError {
	return {
		message: extractErrorMessage(error),
		errorClass: classifyProviderError(error),
		toolCallRejection: extractToolCallRejection(error),
		retryable: isRetryableBeyondSdkRetries(error),
	};
}

async function* emitAiSdkEvents(
	stream: AiSdkStreamResult,
	request: GatewayStreamRequest,
	context: GatewayProviderContext,
	pricingValue?: unknown,
	capturedError?: { current: CapturedStreamError | undefined },
	modelToolAdapters?: BuiltModelTools,
	/** Parts a vendor's fetch wrapper adds beside the SDK's own stream. */
	sideParts?: StreamSideParts,
): AsyncIterable<AgentModelEvent> {
	const emittedToolCallIds = new Set<string>();
	// Timed here rather than around the whole call because this is the span the
	// user actually waits through: the stream opening to the stream closing.
	// Every provider gets these two numbers, including the ones that report
	// nothing of their own.
	const startedAt = Date.now();
	let firstContentAt: number | undefined;
	let finishReason: unknown;
	let rawFinishReason: unknown;
	let requestId: string | undefined;
	let streamError: CapturedStreamError | undefined;
	let finishUsage: unknown;
	let finishProviderMetadata: unknown;
	let streamAborted = false;
	let sawVisibleContent = false;
	const mediaBudget = createMediaBudgetState();
	const rejectedMediaErrors: string[] = [];
	const activeProjectedModelToolCalls = new Map<
		string,
		ActiveProjectedModelToolCall
	>();
	const projectedModelToolResults = new Map<string, ProjectedModelToolResult>();
	const pendingProjectedModelToolOutputs = new Map<string, unknown>();
	const projectedModelToolErrors = new Map<string, string>();
	// Tool calls the provider executed inside this inference request (e.g. the
	// Claude Code CLI's own tools). They surface as observational activity and
	// must never enter AgentRuntime's local execution/approval loop. Result and
	// error parts are matched by ID because some providers omit the
	// providerExecuted flag on the result half of the pair.
	const observationalProviderToolCallIds = new Set<string>();
	// A tool call's arguments as they stream, per call: reported as progress
	// so a turn spent writing one long call reads as work, not silence.
	const toolInputProgress = new Map<
		string,
		{
			toolName?: string;
			chars: number;
			deltas: number;
			reportedAt: number;
			/** Argument text since the last report, for a view of the stream. */
			pending: string;
		}
	>();
	const reportToolInput = (
		id: string,
		progress: {
			toolName?: string;
			chars: number;
			deltas: number;
			reportedAt: number;
			pending: string;
		},
		at: number,
	) => {
		progress.reportedAt = at;
		const report = {
			type: "tool-input-progress" as const,
			toolCallId: id,
			...(progress.toolName ? { toolName: progress.toolName } : {}),
			inputChars: progress.chars,
			deltas: progress.deltas,
			...(progress.pending ? { inputText: progress.pending } : {}),
		};
		progress.deltas = 0;
		progress.pending = "";
		return report;
	};

	try {
		if (stream.fullStream) {
			for await (const part of withStreamSideParts(
				stream.fullStream,
				sideParts,
			) as AsyncIterable<
				typeof stream.fullStream extends AsyncIterable<infer P> ? P : never
			>) {
				// The provider's own account of a call whose text already came by
				// the side road: the same call again, so it is not reported twice.
				if (repeatsStreamSideParts(part, sideParts)) {
					continue;
				}
				if (
					part.type === "tool-input-start" ||
					part.type === "tool-input-delta"
				) {
					const id =
						(part.id as string | undefined) ??
						(part.toolCallId as string | undefined);
					if (!id) {
						continue;
					}
					let progress = toolInputProgress.get(id);
					if (!progress) {
						progress = {
							chars: 0,
							deltas: 0,
							reportedAt: Number.NEGATIVE_INFINITY,
							pending: "",
						};
						toolInputProgress.set(id, progress);
					}
					if (typeof part.toolName === "string") {
						progress.toolName = part.toolName;
					}
					const delta =
						part.type === "tool-input-delta"
							? (part.delta as unknown)
							: undefined;
					if (typeof delta === "string" && delta.length > 0) {
						firstContentAt ??= Date.now();
						progress.chars += delta.length;
						progress.deltas += 1;
						progress.pending += delta;
					}
					const at = Date.now();
					if (
						progress.deltas > 0 &&
						at - progress.reportedAt >= TOOL_INPUT_PROGRESS_MS
					) {
						yield reportToolInput(id, progress, at);
					}
					continue;
				}
				// The end of a call's arguments: what streamed since the last
				// report would otherwise never be seen -- the call arrives whole
				// and the tool starts.
				if (part.type === "tool-input-end") {
					const id =
						(part.id as string | undefined) ??
						(part.toolCallId as string | undefined);
					const progress = id ? toolInputProgress.get(id) : undefined;
					if (id && progress && (progress.deltas > 0 || progress.pending)) {
						yield reportToolInput(id, progress, Date.now());
					}
					continue;
				}
				if (part.type === "start-step") {
					requestId = undefined;
					continue;
				}
				if (part.type === "finish-step") {
					requestId = Object.entries(part.response?.headers ?? {}).find(
						([name]) => name.toLowerCase() === "x-request-id",
					)?.[1];
					// No `continue`: the step's provider metadata is read
					// further down, and skipping it here left every streamed
					// request without any.
				}
				if (part.type === "text-delta") {
					const text =
						(part.textDelta as string | undefined) ??
						(part.text as string | undefined) ??
						(part.delta as string | undefined);
					if (text) {
						sawVisibleContent = true;
						firstContentAt ??= Date.now();
						yield { type: "text-delta", text };
					}
					continue;
				}

				if (part.type === "reasoning-delta" || part.type === "reasoning") {
					const text =
						(part.textDelta as string | undefined) ??
						(part.text as string | undefined) ??
						(part.reasoning as string | undefined);
					if (text) {
						sawVisibleContent = true;
						firstContentAt ??= Date.now();
						yield {
							type: "reasoning-delta",
							text,
							metadata: extractGoogleThoughtMetadata(part),
						};
					}
					continue;
				}

				if (part.type === "file") {
					const extracted = extractGeneratedImage(part.file, mediaBudget);
					if (extracted.kind === "accepted") {
						sawVisibleContent = true;
						firstContentAt ??= Date.now();
						yield {
							type: "media",
							media: toGeneratedImageMedia(extracted.image),
						};
						continue;
					}
					if (extracted.kind === "rejected") {
						rejectedMediaErrors.push(extracted.error.message);
						continue;
					}
					// Preserve non-image model files on the generic event path.
					const file = part.file as
						| { base64?: string; mediaType?: string }
						| undefined;
					const data = file?.base64;
					if (typeof data === "string" && data.length > 0) {
						const mediaType = file?.mediaType ?? "application/octet-stream";
						const validation = validateAndReserveBase64Media(
							data,
							{},
							mediaBudget,
						);
						if (!validation.ok) {
							rejectedMediaErrors.push(validation.message);
							continue;
						}
						sawVisibleContent = true;
						firstContentAt ??= Date.now();
						yield {
							type: "media",
							media: {
								id: `media_${nanoid()}`,
								modality: generatedMediaModalityFromMediaType(mediaType),
								mediaType,
								source: { type: "base64", data: validation.base64 },
								sizeBytes: validation.decodedBytes,
							},
						};
					}
					continue;
				}

				if (part.type === "tool-call") {
					const toolName =
						(part.toolName as string | undefined) ??
						(part.name as string | undefined) ??
						"tool";
					// Provider-executed tools complete inside this inference request. They
					// must not enter AgentRuntime's local execution/approval loop. The same
					// applies to provider-defined client tools: streamText executes those
					// and continues the internal model step before returning control.
					const modelTool = request.modelTools?.find(
						(tool) => tool.name === toolName,
					);
					if (modelTool) {
						const explicitToolCallId =
							(part.toolCallId as string | undefined) ??
							(part.id as string | undefined);
						const adapter = modelToolAdapters?.[modelTool.name];
						if (adapter?.projectResult && !explicitToolCallId) {
							throw new Error(
								`Model tool "${modelTool.name}" call is missing a valid tool-call ID`,
							);
						}
						const toolCallId = explicitToolCallId ?? `model_tool_${nanoid()}`;
						const execution =
							part.providerExecuted === true ? "provider" : "client";
						if (adapter?.projectResult) {
							activeProjectedModelToolCalls.set(toolCallId, {
								toolName: modelTool.name,
								input: part.input ?? part.args,
								execution,
							});
						}
						yield {
							type: "tool-call-delta",
							toolCallId,
							toolName: modelTool.name,
							execution,
							input: part.input ?? part.args,
						};
						continue;
					}
					if (part.providerExecuted === true) {
						const toolCallId =
							(part.toolCallId as string | undefined) ??
							(part.id as string | undefined) ??
							`provider_tool_${nanoid()}`;
						observationalProviderToolCallIds.add(toolCallId);
						sawVisibleContent = true;
						firstContentAt ??= Date.now();
						yield {
							type: "tool-call-delta",
							toolCallId,
							toolName,
							execution: "provider",
							input: part.input ?? part.args,
						};
						continue;
					}
					sawVisibleContent = true;
					firstContentAt ??= Date.now();
					const toolCallId =
						(part.toolCallId as string | undefined) ??
						(part.id as string | undefined) ??
						`tool_${nanoid()}`;
					emittedToolCallIds.add(toolCallId);
					const input = (part.input ?? part.args ?? {}) as unknown;
					const inputText =
						typeof input === "string" ? input : JSON.stringify(input);
					yield {
						type: "tool-call-delta",
						toolCallId,
						toolName,
						input: typeof input === "string" ? undefined : input,
						inputText,
						metadata: buildToolCallMetadata({
							metadata: extractGoogleThoughtMetadata(part),
							request,
							context,
						}),
					};
					continue;
				}

				if (part.type === "tool-result") {
					const toolName =
						(part.toolName as string | undefined) ??
						(part.name as string | undefined) ??
						"tool";
					const modelTool = request.modelTools?.find(
						(tool) => tool.name === toolName,
					);
					if (modelTool) {
						const explicitToolCallId =
							(part.toolCallId as string | undefined) ??
							(part.id as string | undefined);
						const adapter = modelToolAdapters?.[modelTool.name];
						if (adapter?.projectResult && !explicitToolCallId) {
							throw new Error(
								`Model tool "${modelTool.name}" result is missing a valid tool-call ID`,
							);
						}
						const toolCallId = explicitToolCallId ?? `model_tool_${nanoid()}`;
						if (adapter?.projectResult) {
							if (part.preliminary !== true) {
								if (!activeProjectedModelToolCalls.has(toolCallId)) {
									throw new Error(
										`Model tool "${modelTool.name}" returned a result without a matching call`,
									);
								}
								// Provider SDKs can repeat a terminal tool result. Buffer the
								// latest value and validate it once so duplicates neither emit
								// duplicate media nor consume the aggregate media budget twice.
								pendingProjectedModelToolOutputs.set(
									toolCallId,
									part.output ?? part.result,
								);
								projectedModelToolErrors.delete(toolCallId);
							}
							continue;
						}
						if (part.preliminary !== true) {
							yield {
								type: "tool-result",
								toolCallId,
								toolName: modelTool.name,
								execution:
									part.providerExecuted === true ? "provider" : "client",
								input: part.input ?? part.args,
								output: part.output ?? part.result,
							};
						}
						continue;
					}
					const toolCallId =
						(part.toolCallId as string | undefined) ??
						(part.id as string | undefined);
					if (
						part.providerExecuted === true ||
						(toolCallId && observationalProviderToolCallIds.has(toolCallId))
					) {
						if (part.preliminary !== true) {
							sawVisibleContent = true;
							firstContentAt ??= Date.now();
							yield {
								type: "tool-result",
								toolCallId: toolCallId ?? `provider_tool_${nanoid()}`,
								toolName,
								execution: "provider",
								input: part.input ?? part.args,
								output: part.output ?? part.result,
							};
						}
						continue;
					}
				}

				if (part.type === "tool-error") {
					const toolName =
						(part.toolName as string | undefined) ??
						(part.name as string | undefined) ??
						"tool";
					const modelTool = request.modelTools?.find(
						(tool) => tool.name === toolName,
					);
					if (modelTool) {
						const explicitToolCallId =
							(part.toolCallId as string | undefined) ??
							(part.id as string | undefined);
						const adapter = modelToolAdapters?.[modelTool.name];
						if (adapter?.projectResult && !explicitToolCallId) {
							throw new Error(
								`Model tool "${modelTool.name}" error is missing a valid tool-call ID`,
							);
						}
						const toolCallId = explicitToolCallId ?? `model_tool_${nanoid()}`;
						if (adapter?.projectResult) {
							pendingProjectedModelToolOutputs.delete(toolCallId);
							projectedModelToolErrors.set(
								toolCallId,
								`Model tool "${modelTool.name}" failed: ${extractErrorMessage(part.error)}`,
							);
							continue;
						}
						yield {
							type: "tool-result",
							toolCallId,
							toolName: modelTool.name,
							execution: part.providerExecuted === true ? "provider" : "client",
							input: part.input ?? part.args,
							output: { error: extractErrorMessage(part.error) },
							isError: true,
						};
						continue;
					}
					{
						const errorToolCallId =
							(part.toolCallId as string | undefined) ??
							(part.id as string | undefined);
						if (
							part.providerExecuted === true ||
							(errorToolCallId &&
								observationalProviderToolCallIds.has(errorToolCallId))
						) {
							yield {
								type: "tool-result",
								toolCallId: errorToolCallId ?? `provider_tool_${nanoid()}`,
								toolName,
								execution: "provider",
								input: part.input ?? part.args,
								output: { error: extractErrorMessage(part.error) },
								isError: true,
							};
							continue;
						}
					}
					const toolCallId =
						(part.toolCallId as string | undefined) ??
						(part.id as string | undefined) ??
						`tool_${nanoid()}`;
					const alreadyEmitted = emittedToolCallIds.has(toolCallId);
					emittedToolCallIds.add(toolCallId);
					const input = (part.input ?? part.args ?? {}) as unknown;
					const inputText =
						typeof input === "string" ? input : JSON.stringify(input);
					const errorMessage =
						part.error === undefined
							? "Tool input was rejected by the model adapter"
							: extractErrorMessage(part.error);
					yield {
						type: "tool-call-delta",
						toolCallId,
						toolName,
						input: alreadyEmitted
							? undefined
							: typeof input === "string"
								? undefined
								: input,
						inputText: alreadyEmitted ? undefined : inputText,
						metadata: buildRecoverableToolErrorMetadata({
							part,
							errorMessage,
							request,
							context,
							toolName,
						}),
					};
					continue;
				}

				// Provider metadata rides `finish-step`, not `finish`.
				//
				// `streamText`'s terminal part carries only `finishReason`,
				// `rawFinishReason` and `totalUsage` -- no `providerMetadata` --
				// while each step's own end carries it. Reading it off `finish`
				// therefore yielded `undefined` for every streamed request, and
				// nothing said so: the field is optional, so an empty one looks
				// exactly like a provider that reports nothing.
				//
				// The last step wins. A run with tool calls has several, and it
				// is the final one that describes the request whose usage is
				// emitted below.
				if (part.type === "finish-step" && part.providerMetadata) {
					finishProviderMetadata = part.providerMetadata;
				}

				if (part.type === "finish") {
					finishUsage = part.usage ?? part.totalUsage;
					// Kept as a fallback rather than removed: a model
					// implementation that is not `streamText` -- and the mocked
					// streams in these tests -- may put it here instead.
					finishProviderMetadata =
						part.providerMetadata ?? finishProviderMetadata;
					finishReason = part.finishReason;
					rawFinishReason = part.rawFinishReason;
				}

				if (part.type === "error") {
					streamError =
						capturedError?.current ?? captureStreamError(part.error);
					break;
				}

				if (part.type === "abort") {
					streamAborted = true;
					break;
				}
			}
		} else if (stream.textStream) {
			for await (const text of stream.textStream) {
				yield { type: "text-delta", text };
			}
		}
	} catch (error) {
		// Prefer the real provider error from onError over the generic
		// NoOutputGeneratedError the AI SDK throws when 0 steps are recorded.
		streamError = capturedError?.current ?? captureStreamError(error);
	}

	if (!streamError) {
		for (const [toolCallId, output] of pendingProjectedModelToolOutputs) {
			const active = activeProjectedModelToolCalls.get(toolCallId);
			const adapter = active ? modelToolAdapters?.[active.toolName] : undefined;
			if (!active || !adapter?.projectResult) continue;
			try {
				const projection = adapter.projectResult(output);
				const media: GeneratedMedia[] = [];
				const errors: string[] = [];
				for (const candidate of projection.media) {
					const normalized = normalizeProjectedModelToolMedia(
						candidate,
						mediaBudget,
					);
					if (normalized.ok) media.push(normalized.media);
					else errors.push(normalized.error);
				}
				if (media.length === 0) {
					projectedModelToolErrors.set(
						toolCallId,
						errors[0] ??
							`Model tool "${active.toolName}" returned no supported media`,
					);
					continue;
				}
				projectedModelToolResults.set(toolCallId, {
					media,
					activityOutput:
						projection.activityOutput ?? summarizeProjectedMedia(media),
				});
				projectedModelToolErrors.delete(toolCallId);
			} catch (error) {
				projectedModelToolErrors.set(toolCallId, extractErrorMessage(error));
			}
		}
	}

	if (!streamError && !streamAborted) {
		for (const toolCallId of activeProjectedModelToolCalls.keys()) {
			if (
				!projectedModelToolResults.has(toolCallId) &&
				!projectedModelToolErrors.has(toolCallId)
			) {
				const active = activeProjectedModelToolCalls.get(toolCallId);
				projectedModelToolErrors.set(
					toolCallId,
					`Model tool "${active?.toolName ?? "unknown"}" completed without a final result`,
				);
			}
		}
	}

	if (!streamError) {
		for (const [toolCallId, projection] of projectedModelToolResults) {
			const active = activeProjectedModelToolCalls.get(toolCallId);
			if (!active) continue;
			sawVisibleContent = true;
			firstContentAt ??= Date.now();
			for (const media of projection.media) {
				yield { type: "media", media };
			}
			yield {
				type: "tool-result",
				toolCallId,
				toolName: active.toolName,
				execution: active.execution,
				input: active.input,
				output: projection.activityOutput,
			};
		}
		for (const [toolCallId, error] of projectedModelToolErrors) {
			const active = activeProjectedModelToolCalls.get(toolCallId);
			if (!active) continue;
			yield {
				type: "tool-result",
				toolCallId,
				toolName: active.toolName,
				execution: active.execution,
				input: active.input,
				output: { error },
				isError: true,
			};
		}
		if (
			!sawVisibleContent &&
			(projectedModelToolErrors.size > 0 || rejectedMediaErrors.length > 0)
		) {
			streamError = captureStreamError(
				new Error(
					projectedModelToolErrors.values().next().value ??
						rejectedMediaErrors[0] ??
						"Model returned no supported media",
				),
			);
		}
	}

	// Prefer stream.usage (has raw cost data) over finish part usage.
	// stream.usage may be undefined in mocked/test scenarios, fall back to finish part + its providerMetadata.
	let usageToEmit: unknown;
	let metadataToUse: unknown;
	if (streamError) {
		usageToEmit = finishUsage;
		metadataToUse = finishProviderMetadata;
	} else if (stream.usage) {
		try {
			usageToEmit = await stream.usage;
		} catch (error) {
			if (!streamError) {
				streamError = capturedError?.current ?? captureStreamError(error);
			}
			usageToEmit = finishUsage;
			metadataToUse = finishProviderMetadata;
		}
	} else {
		usageToEmit = finishUsage;
		metadataToUse = finishProviderMetadata;
	}

	// The prompt of the attempt that was kept, when an empty response was
	// retried. Only the retry middleware knows which attempt that was, and it
	// cannot say so through the usage object: `streamText` recomputes usage
	// from its own steps, so a field added to the provider's finish part is
	// gone by the time anything here looks at it. It travels through
	// `providerMetadata`, which the SDK passes through untouched.
	//
	// Without this the billed sum becomes the calibration anchor. Measured on
	// pandorum 2026-09-21: a turn that retried once reported 113,620 tokens
	// for a 56,810-token prompt, and the next request was estimated at 114,761
	// against a 128,000 window, resolved to no output cap and compacted.
	const acceptedRequestTokens = readRetriedRequestInputTokens(
		finishProviderMetadata,
	);
	if (usageToEmit && acceptedRequestTokens !== undefined) {
		usageToEmit = {
			...(usageToEmit as object),
			requestInputTokens: acceptedRequestTokens,
		};
	}

	if (usageToEmit) {
		// Read from the finish part's metadata directly rather than from
		// `metadataToUse`, which is only populated on the fallback paths above
		// and is deliberately left alone here: it feeds cost extraction, and a
		// timing display is not a reason to change how anything is billed.
		const engineTimings = readEngineTimings(finishProviderMetadata);
		const completedAt = Date.now();
		const usage = normalizeUsage(
			usageToEmit,
			metadataToUse,
			pricingValue,
			request,
		);
		yield {
			type: "usage",
			usage,
			timings: mergeRequestTimings(
				{
					requestMs: completedAt - startedAt,
					...(firstContentAt !== undefined
						? { firstTokenMs: firstContentAt - startedAt }
						: {}),
				},
				engineTimings,
				(usage as { outputTokens?: number }).outputTokens,
			),
		};
	}

	yield {
		type: "finish",
		reason: streamError
			? "error"
			: mapFinishReason(finishReason, rawFinishReason),
		...(requestId ? { requestId } : {}),
		error: streamError?.message,
		errorClass: streamError?.errorClass,
		toolCallRejection: streamError?.toolCallRejection,
		errorRetryable: streamError?.retryable,
		errorReported: streamError?.reported,
	};
}

async function createProviderModule(
	kind: ProviderModuleKind,
	config: GatewayResolvedProviderConfig,
	context: GatewayProviderContext,
): Promise<ProviderFactoryResult> {
	switch (kind) {
		case "cline": {
			const { createClineProviderModule } = await import("./vendors/cline");
			return createClineProviderModule(config, context);
		}
		case "openai": {
			const { createOpenAIProviderModule } = await import("./vendors/openai");
			return createOpenAIProviderModule(config, context);
		}
		case "openai-compatible": {
			const { createOpenAICompatibleProviderModule } = await import(
				"./vendors/openai-compatible"
			);
			return createOpenAICompatibleProviderModule(config, context);
		}
		case "anthropic": {
			const { createAnthropicProviderModule } = await import(
				"./vendors/anthropic"
			);
			return createAnthropicProviderModule(config, context);
		}
		case "google": {
			const { createGoogleProviderModule } = await import("./vendors/google");
			return createGoogleProviderModule(config, context);
		}
		case "vertex": {
			const { createVertexProviderModule } = await import("./vendors/vertex");
			return createVertexProviderModule(config, context);
		}
		case "bedrock": {
			const { createBedrockProviderModule } = await import("./vendors/bedrock");
			return createBedrockProviderModule(config);
		}
		case "mistral": {
			const { createMistralProviderModule } = await import("./vendors/mistral");
			return createMistralProviderModule(config);
		}
		case "claude-code": {
			const { createClaudeCodeProviderModule } = await import(
				"./vendors/community"
			);
			return createClaudeCodeProviderModule(config);
		}
		case "openai-codex": {
			const { createOpenAICodexProviderModule } = await import(
				"./vendors/community"
			);
			return createOpenAICodexProviderModule(config);
		}
		case "opencode": {
			const { createOpenCodeProviderModule } = await import(
				"./vendors/community"
			);
			return createOpenCodeProviderModule(config);
		}
		case "dify": {
			const { createDifyProviderModule } = await import("./vendors/community");
			return createDifyProviderModule(config);
		}
		case "ollama": {
			const { createOllamaProviderModule } = await import("./vendors/ollama");
			return createOllamaProviderModule(config, context);
		}
		case "opencoti": {
			const { createOpencotiProviderModule } = await import(
				"./vendors/opencoti"
			);
			return createOpencotiProviderModule(config, context);
		}
		case "sapaicore": {
			const { createSapAiCoreProviderModule } = await import(
				"./vendors/community"
			);
			return createSapAiCoreProviderModule(config);
		}
	}
}

/**
 * Wrap a vendor-constructed model with the transient-failure retry
 * middleware (empty responses + pre-content network interruptions).
 *
 * All-empty turns (no text, no reasoning, no tool call) are a cross-provider
 * phenomenon: production telemetry shows them on hosted backends (openrouter,
 * cline, generic OpenAI-compatible endpoints), not just local Ollama. An
 * empty assistant turn is a hard failure in the agent runtime ("Model
 * returned empty response"), so a single transient flake kills the task.
 * The same telemetry shows mid-stream network deaths (UND_ERR_SOCKET,
 * body/headers timeouts, ECONNRESET) as the dominant network-class run
 * killer — the AI SDK's own retry covers only request initiation, so once a
 * stream has started nothing else retries. Retrying here — the one
 * composition point every AI SDK vendor flows through — turns those flakes
 * into non-events while leaving the runtime's loud failure in place for
 * models that are persistently empty or connections that are truly down.
 *
 * Applied as the *outermost* wrap so each retry re-runs the vendor's full
 * request pipeline, including any vendor-level middleware attached inside
 * `provider.operations.language(...)`. Vendors opt out or tune attempts through
 * `ProviderFactoryResult.retryEmptyResponses`.
 */
export function withEmptyResponseRetry(
	model: unknown,
	retryEmptyResponses: ProviderFactoryResult["retryEmptyResponses"],
	logger: GatewayProviderContext["logger"],
): unknown {
	if (retryEmptyResponses === false) {
		return model;
	}
	return wrapLanguageModel({
		model: model as LanguageModelV4,
		middleware: createRetryEmptyResponseMiddleware({
			...retryEmptyResponses,
			logger,
		}),
	});
}

/**
 * Wrap a model so an admission refusal waits rather than failing the turn.
 *
 * Applied *inside* `withEmptyResponseRetry`, so a refusal that lands on one of
 * that middleware's own re-dials is paced too. Inert unless the server refuses:
 * a provider that never sends `429` sees a request byte-identical to the one it
 * saw before, and the wrapper costs one function call.
 *
 * `maxRetryAfterMs` is read from the provider's PolyKV section because that is
 * where the user can see and change it, but the middleware itself is not
 * opencoti-specific -- `429` + `Retry-After` is ordinary HTTP, and every
 * llama.cpp endpoint reaches us through the same `openai-compatible` vendor,
 * which sets no `isRetryable` and so gets no retry from the AI SDK at all.
 */
export function withRateLimitRetry(
	model: unknown,
	config: GatewayResolvedProviderConfig | undefined,
	logger: GatewayProviderContext["logger"],
): unknown {
	const polykv = config?.options?.polykv;
	const maxRetryAfterMs =
		polykv && typeof polykv === "object"
			? (polykv as PolykvOptions).maxRetryAfterMs
			: undefined;
	return wrapLanguageModel({
		model: model as LanguageModelV4,
		middleware: createRetryRateLimitMiddleware({
			...(typeof maxRetryAfterMs === "number" ? { maxRetryAfterMs } : {}),
			logger,
		}),
	});
}

/**
 * The upstream request, aborted whenever its response is abandoned unfinished.
 *
 * Reading a response to its end or its error is not the same as closing the
 * connection it came on. `streamText` tees its base stream for every consumer,
 * and a tee cancels its source only when BOTH branches are cancelled: when
 * {@link emitAiSdkEvents} stops at an error part -- or the agent loop stops
 * reading, on a failed turn or a watchdog -- the branch it read is cancelled
 * and the other one, which nobody reads, keeps the HTTP response open. The
 * server never sees a disconnect and generates to the end. Measured on a
 * 75-agent swarm (4.100.195): five slots decoding 13k+ tokens at ~30 tok/s
 * for agents already marked failed, each holding a 262k-cell KV booking that
 * starved every other agent.
 *
 * So each turn gets its own signal, following the caller's, and aborted here
 * when the turn ends in anything but a clean `finish`: an error finish, a
 * throw, or a consumer that returns early. Aborting the fetch is what closes
 * the connection (undici destroys the socket), which is what stops the server.
 * Every provider built here gets it, and every opencoti request path with it
 * -- lead, worker, keepalive or not -- since each passes `init.signal` on.
 */
export async function* abortWhenAbandoned(
	request: GatewayStreamRequest,
	run: (
		request: GatewayStreamRequest,
	) => AsyncIterable<AgentModelEvent> | Promise<AsyncIterable<AgentModelEvent>>,
): AsyncGenerator<AgentModelEvent> {
	const upstream = new AbortController();
	const caller = request.signal;
	const follow = () => upstream.abort(caller?.reason);
	if (caller?.aborted) {
		follow();
	} else {
		caller?.addEventListener("abort", follow, { once: true });
	}
	let completed = false;
	let ended = false;
	let iterator: AsyncIterator<AgentModelEvent> | undefined;
	try {
		iterator = (
			await run({
				...request,
				signal: upstream.signal,
			})
		)[Symbol.asyncIterator]();
		while (true) {
			const next = await iterator.next();
			if (next.done) {
				ended = true;
				break;
			}
			if (next.value.type === "finish") {
				completed = next.value.reason !== "error";
			}
			yield next.value;
		}
	} finally {
		caller?.removeEventListener("abort", follow);
		// The abort comes first and waits on nothing. Closing the stream below
		// can wait on a part the server has not written yet, and a `for await`
		// would have awaited that close before reaching this line.
		if (!completed && !upstream.signal.aborted) {
			upstream.abort(
				new Error(
					"the response was abandoned unfinished; the request is closed so the server stops generating",
				),
			);
		}
		if (!ended) {
			void Promise.resolve(iterator?.return?.(undefined)).catch(
				() => undefined,
			);
		}
	}
}

function createAiSdkProvider(kind: ProviderModuleKind): GatewayProviderFactory {
	const unsupervised = createUnsupervisedAiSdkProvider(kind);
	return async (config) => {
		const provider = await unsupervised(config);
		return {
			stream: (request, context) =>
				abortWhenAbandoned(request, (owned) => provider.stream(owned, context)),
		};
	};
}

function createUnsupervisedAiSdkProvider(
	defaultKind: ProviderModuleKind,
): GatewayProviderFactory {
	return async (config) => ({
		async *stream(request, context) {
			// Multi-protocol HTTP gateways declare model adapters in models.dev.
			// Keep native and local CLI transports authoritative for their models.
			const kind = resolveModelProviderKind(defaultKind, context);
			const log = context.logger;
			let stream: AiSdkStreamResult | undefined;
			const capturedError: { current: CapturedStreamError | undefined } = {
				current: undefined,
			};
			try {
				const provider = await createProviderModule(
					kind,
					{
						...config,
						fetch: wrapFetchForStickySession(
							wrapFetchForProviderRequestCapture(config.fetch, request),
							request,
							context,
						),
					},
					// The request's own signal, which `abortWhenAbandoned` also
					// fires when the stream is dropped: a vendor that probes the
					// server before its first request stops waiting on either.
					{ ...context, signal: request.signal ?? context.signal },
				);
				const composedProviderOptions = composeAiSdkProviderOptions(
					request,
					context,
					kind,
				);
				const googleImageProviderKey =
					kind === "google"
						? "google"
						: kind === "vertex"
							? "vertex"
							: undefined;
				const providerOptions =
					context.provider.metadata?.imageTransport === "openrouter" &&
					modelProducesImages(context.model)
						? {
								...composedProviderOptions,
								openrouter: {
									...((composedProviderOptions[
										request.providerId as keyof typeof composedProviderOptions
									] ??
										composedProviderOptions.openaiCompatible ??
										{}) as Record<string, unknown>),
									// OpenRouter-compatible image generation uses chat
									// completions under the hood and requires explicit output
									// modalities.
									modalities: ["image", "text"],
								},
							}
						: googleImageProviderKey !== undefined &&
								modelProducesImages(context.model) &&
								!usesImageGenerationOperation(context.model)
							? {
									...composedProviderOptions,
									[googleImageProviderKey]: {
										...((composedProviderOptions[googleImageProviderKey] ??
											{}) as Record<string, unknown>),
										responseModalities: ["TEXT", "IMAGE"],
									},
								}
							: composedProviderOptions;
				const modelOperation = context.model.operation ?? "language";
				if (
					modelOperation !== "language" &&
					modelOperation !== "image-generation"
				) {
					throw new Error(
						`Provider "${context.provider.id}" does not implement the "${modelOperation}" model operation`,
					);
				}
				if (usesImageGenerationOperation(context.model)) {
					if (!provider.operations.imageGeneration) {
						throw new Error(
							`Provider "${context.provider.id}" does not support image generation models`,
						);
					}
					const prompt = resolveImageGenerationPrompt(request, context);
					recordProviderRequestCapture({
						stage: "ai_sdk_prompt",
						request,
						payload: {
							operation: "generate_image",
							prompt:
								typeof prompt === "string"
									? prompt
									: {
											text: prompt.text,
											imageCount: prompt.images.length,
										},
							providerOptions,
						},
					});
					const result = await generateImage({
						model: provider.operations.imageGeneration(
							context.model.id,
						) as never,
						prompt,
						abortSignal: request.signal,
						providerOptions: providerOptions as never,
					});
					let emittedImages = 0;
					let rejectedImageError: string | undefined;
					const mediaBudget = createMediaBudgetState();
					for (const file of result.images) {
						const extracted = extractGeneratedImage(file, mediaBudget);
						if (extracted.kind === "rejected") {
							rejectedImageError = extracted.error.message;
							continue;
						}
						if (extracted.kind !== "accepted") continue;
						emittedImages += 1;
						yield {
							type: "media",
							media: toGeneratedImageMedia(extracted.image),
						};
					}
					if (emittedImages === 0) {
						throw new Error(
							rejectedImageError ?? "Image model returned no supported images",
						);
					}
					if (result.usage) {
						yield {
							type: "usage",
							usage: normalizeUsage(
								result.usage as Record<string, unknown>,
								result.providerMetadata,
								context.model.metadata?.pricing,
								request,
							),
						};
					}
					yield { type: "finish", reason: "stop" };
					return;
				}
				const aiSdkTelemetry = await resolveGatewayAiSdkTelemetry(
					config.providerId,
					request,
				);
				const externalToolExecutionDisabled =
					providerDisablesExternalToolExecution(context);
				const toolCallingDisabled =
					externalToolExecutionDisabled ||
					!modelSupportsToolCalling(context.model);
				const runtimeTools = toolCallingDisabled
					? undefined
					: toAiSdkTools(request);
				const activeModelTools = toolCallingDisabled
					? []
					: (request.modelTools ?? []).filter(
							(tool) => !hasAiSdkTool(runtimeTools, tool.name),
						);
				const modelToolRequest = {
					...request,
					modelTools: activeModelTools,
				};
				const modelToolAdapters = buildProviderModelTools(
					provider,
					modelToolRequest,
					context,
				);
				const modelTools = toAiSdkModelToolSet(modelToolAdapters);
				const tools = mergeAiSdkTools(runtimeTools, modelTools);
				const systemPrompt = resolveAiSdkSystemPrompt(request);
				const useSystemOption =
					typeof systemPrompt === "string" && systemPrompt.trim().length > 0;
				const messagesSystemPrompt = useSystemOption ? undefined : systemPrompt;
				const messages = buildAiSdkRequestMessages(
					request,
					context,
					messagesSystemPrompt,
				);
				const portableReasoning = reconcilePortableReasoning(
					resolvePortableReasoning(request, { adapter: kind, context }),
					providerOptions,
				);
				// Reasoning is decided once above, after provider options are known.
				const { reasoning: _configReasoning, ...requestConfig } =
					provider.buildStreamConfig
						? provider.buildStreamConfig(request, context)
						: buildAiSdkStreamConfig(request, context);
				recordProviderRequestCapture({
					stage: "ai_sdk_prompt",
					request,
					payload: {
						messages,
						...(useSystemOption ? { system: systemPrompt } : {}),
						tools,
						providerOptions,
						...requestConfig,
						...(portableReasoning ? { reasoning: portableReasoning } : {}),
					},
				});
				stream = await withAiSdkLangfuseTraceContext(
					aiSdkTelemetry.isEnabled,
					request,
					() =>
						streamText({
							model: withEmptyResponseRetry(
								withRateLimitRetry(
									provider.operations.language(context.model.id),
									context.config,
									context.logger,
								),
								provider.retryEmptyResponses,
								context.logger,
							) as never,
							messages: messages as never,
							...(useSystemOption ? { system: systemPrompt } : {}),
							...(tools ? { tools } : {}),
							...(tools && request.toolChoice
								? { toolChoice: request.toolChoice }
								: {}),
							abortSignal: request.signal,
							maxRetries: MODEL_REQUEST_MAX_RETRIES,
							experimental_repairToolCall: repairMalformedToolCall as never,
							telemetry: {
								...aiSdkTelemetry,
								functionId: "cline-agent-turn",
								includeRuntimeContext: {
									distinctId: true,
									userId: true,
									sessionId: true,
									clientName: true,
									clientVersion: true,
									clineCoreVersion: true,
									tags: true,
									conversationId: true,
									runId: true,
									iteration: true,
									providerId: true,
									modelId: true,
									resolvedModelId: true,
								},
							},
							runtimeContext: buildAiSdkRuntimeContext(request, context),
							providerOptions: providerOptions as never,
							...(provider.executesModelTools && activeModelTools.length
								? { stopWhen: stepCountIs(8) }
								: {}),
							...requestConfig,
							...(portableReasoning ? { reasoning: portableReasoning } : {}),
							onError: ({ error: streamError }) => {
								const captured = captureStreamError(streamError);
								const msg = captured.message;
								capturedError.current = captured;
								if (log?.error) {
									log.error("[ai-sdk] stream error", {
										providerId: request.providerId,
										error: streamError,
										severity: "error",
									});
								} else if (log) {
									log.log(`[ai-sdk] stream error: ${msg}`, {
										providerId: request.providerId,
										severity: "error",
									});
								}
								captured.reported = captureSdkError(context.telemetry, {
									component: "llms",
									operation: "provider.stream",
									error: streamError,
									errorMessage: msg,
									severity: "error",
									handled: true,
									context: {
										providerId: request.providerId,
										modelId: request.modelId,
										providerKind: kind,
									},
								});
							},
						}) as unknown as AiSdkStreamResult,
				);

				// Suppress dangling promise rejections (finishReason, totalUsage, steps, etc.)
				// BEFORE iterating. The AI SDK rejects these DelayedPromises inside the stream's
				// flush callback, which runs during iteration, so we must attach .catch() handlers
				// upfront or Bun/Node will surface them as unhandled rejections.
				suppressDanglingStreamPromises(stream);

				const sideParts = streamSidePartsOf(
					(requestConfig as { headers?: Record<string, string | undefined> })
						.headers,
				);
				try {
					yield* emitAiSdkEvents(
						stream,
						modelToolRequest,
						context,
						context.model.metadata?.pricing,
						capturedError,
						modelToolAdapters,
						sideParts,
					);
				} finally {
					closeStreamSideParts(sideParts);
				}
			} catch (error) {
				suppressDanglingStreamPromises(stream);
				// Prefer the real provider error captured in onError over the generic
				// NoOutputGeneratedError that the AI SDK throws when 0 steps are recorded.
				const captured = capturedError.current ?? captureStreamError(error);
				const msg = captured.message;
				if (log?.error) {
					log.error("[ai-sdk] provider error", {
						providerId: request.providerId,
						error,
						severity: "error",
					});
				} else if (log) {
					log.log(`[ai-sdk] provider error: ${msg}`, {
						providerId: request.providerId,
						severity: "error",
					});
				}
				const reported = captureSdkError(context.telemetry, {
					component: "llms",
					operation: "provider.create_or_stream",
					error,
					errorMessage: msg,
					severity: "error",
					handled: true,
					context: {
						providerId: request.providerId,
						modelId: request.modelId,
						providerKind: kind,
					},
				});
				yield {
					type: "finish",
					reason: "error",
					error: msg,
					errorClass: captured.errorClass,
					toolCallRejection: captured.toolCallRejection,
					errorRetryable: captured.retryable,
					errorReported: reported || captured.reported,
				};
			}
		},
	});
}

function resolveModelProviderKind(
	defaultKind: ProviderModuleKind,
	context: GatewayProviderContext,
): ProviderModuleKind {
	if (
		defaultKind !== "openai-compatible" ||
		!context.provider.metadata?.routing?.modelApiProtocol
	)
		return defaultKind;
	switch (context.model.metadata?.apiProtocol) {
		case "openai-responses":
			return "openai";
		case "anthropic":
			return "anthropic";
		case "gemini":
			return "google";
		default:
			return defaultKind;
	}
}

export const createOpenAIProvider = createAiSdkProvider("openai");
export const createClineProvider = createAiSdkProvider("cline");
export const createOpenAICompatibleProvider =
	createAiSdkProvider("openai-compatible");
export const createAnthropicProvider = createAiSdkProvider("anthropic");
export const createGoogleProvider = createAiSdkProvider("google");
export const createVertexProvider = createAiSdkProvider("vertex");
export const createBedrockProvider = createAiSdkProvider("bedrock");
export const createMistralProvider = createAiSdkProvider("mistral");
export const createClaudeCodeProvider = createAiSdkProvider("claude-code");
export const createOpenAICodexProvider = createAiSdkProvider("openai-codex");
export const createOpenCodeProvider = createAiSdkProvider("opencode");
export const createDifyProvider = createAiSdkProvider("dify");
export const createOllamaProvider = createAiSdkProvider("ollama");
export const createOpencotiProvider = createAiSdkProvider("opencoti");
export const createSapAiCoreProvider = createAiSdkProvider("sapaicore");
