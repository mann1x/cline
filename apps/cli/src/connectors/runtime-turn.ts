import type { ChatRunTurnRequest, HubSessionClient } from "@cline/core";
import { type GeneratedMedia, isGeneratedMedia } from "@cline/shared";
import type { CliLoggerAdapter } from "../logging/adapter";
import {
	type PendingConnectorQuestion,
	parseConnectorQuestionRequest,
} from "./connector-questions";

export type PendingConnectorApproval = {
	approvalId: string;
	sessionId: string;
	toolCallId: string;
	toolName: string;
	input?: unknown;
	/** The hub it came from (another hub's for a conversation there): the answer goes back to it. */
	via?: HubSessionClient;
};

type QueueItem =
	| { type: "chunk"; value: string }
	| { type: "error"; error: Error }
	| { type: "end" };

export function truncateConnectorText(value: string, maxLength = 160): string {
	const singleLine = value.replace(/\s+/g, " ").trim();
	if (singleLine.length <= maxLength) {
		return singleLine;
	}
	return `${singleLine.slice(0, maxLength - 3)}...`;
}

export function parseToolApprovalInput(inputJson: unknown): unknown {
	if (typeof inputJson !== "string" || !inputJson.trim()) {
		return undefined;
	}
	try {
		return JSON.parse(inputJson);
	} catch {
		return undefined;
	}
}

function formatToolInput(toolName: string | undefined, input: unknown): string {
	if (input === undefined) {
		return toolName?.trim() || "";
	}
	try {
		const serialized = JSON.stringify(input);
		if (!serialized) {
			return toolName?.trim() || "";
		}
		return toolName?.trim() ? `${toolName.trim()} ${serialized}` : serialized;
	} catch {
		return toolName?.trim() || "";
	}
}

export function formatConnectorToolStatus(input: {
	toolName: string | undefined;
	status: "start" | "error";
	toolInput?: unknown;
	errorMessage?: string;
}): string {
	const resolvedName = input.toolName?.trim() || "unknown_tool";
	if (input.status === "start") {
		return `Executing ${resolvedName}...`;
	}
	const detail = input.errorMessage?.trim();
	return detail
		? `${resolvedName} failed: ${truncateConnectorText(detail, 240)}`
		: `${resolvedName} failed`;
}

export function formatConnectorApprovalPrompt(
	input: PendingConnectorApproval,
): string {
	const summary = formatToolInput(input.toolName, input.input);
	return summary
		? [
				`Approval required for "${input.toolName}"`,
				`Request: ${truncateConnectorText(summary, 220)}`,
				'Reply "Y" to approve or "N" to deny.',
			].join("\n")
		: [
				`Approval required for "${input.toolName}"`,
				'Reply "Y" to approve or "N" to deny.',
			].join("\n");
}

export function parseConnectorApprovalDecision(
	text: string,
	deniedReason = "Denied by user",
): { approved: boolean; reason?: string } | undefined {
	const normalized = text.trim().toLowerCase();
	if (
		normalized === "y" ||
		normalized === "yes" ||
		normalized === "approve" ||
		normalized === "approved"
	) {
		return { approved: true };
	}
	if (
		normalized === "n" ||
		normalized === "no" ||
		normalized === "deny" ||
		normalized === "denied"
	) {
		return { approved: false, reason: deniedReason };
	}
	return undefined;
}

function resolveTextDelta(
	payload: Record<string, unknown>,
	previous: string,
): { delta: string; nextText: string; newSegment?: boolean } {
	const accumulated =
		typeof payload.accumulated === "string" ? payload.accumulated : undefined;
	if (typeof accumulated === "string") {
		if (accumulated.startsWith(previous)) {
			return {
				delta: accumulated.slice(previous.length),
				nextText: accumulated,
			};
		}
		if (previous.startsWith(accumulated)) {
			return {
				delta: "",
				nextText: previous,
			};
		}
		// Neither continues the other: a new assistant message started, and
		// its own text is all new.
		return { delta: accumulated, nextText: accumulated, newSegment: true };
	}
	const text = typeof payload.text === "string" ? payload.text : "";
	return {
		delta: text,
		nextText: `${previous}${text}`,
	};
}

/** What goes between two assistant messages of one turn: a blank line. */
export function segmentSeparator(delivered: string): string {
	if (!delivered.trim()) return "";
	if (delivered.endsWith("\n\n")) return "";
	return delivered.endsWith("\n") ? "\n" : "\n\n";
}

export function createConnectorRuntimeTurnStream(input: {
	client: HubSessionClient;
	sessionId: string;
	request: ChatRunTurnRequest;
	clientId: string;
	logger: CliLoggerAdapter;
	transport: string;
	conversationId: string;
	onToolStatus?: (message: string) => Promise<void>;
	/** A capability request to this chat was withdrawn before it answered. */
	onRequestWithdrawn?: (requestId: string, reason?: string) => Promise<void>;
	/** The model's thinking as it streams (a reasoning delta). */
	onReasoning?: (text: string) => void;
	/** Thinking is over for now: text or a tool call began, or the turn ended. */
	onThinkingEnd?: () => void;
	onApprovalRequested?: (approval: PendingConnectorApproval) => Promise<void>;
	/** An ask_question call for this client; without it the call is refused. */
	onQuestionRequested?: (question: PendingConnectorQuestion) => Promise<void>;
	onMedia?: (media: GeneratedMedia) => Promise<void> | void;
	onCompleted?: (result: {
		text: string;
		finishReason?: string;
		iterations?: number;
	}) => Promise<void>;
	onFailed?: (error: Error) => Promise<void>;
	/**
	 * Starts the turn; the hub's `session.send_input` when unset. A
	 * conversation open in a VS Code window starts it there instead.
	 */
	runTurn?: () => Promise<{
		result?: { text?: string; finishReason?: string; iterations?: number };
	}>;
}): AsyncIterable<string> {
	let lastStatusMessage = "";

	return {
		[Symbol.asyncIterator]: async function* () {
			const queue: QueueItem[] = [];
			let notify: (() => void) | undefined;
			let streamedText = "";
			let deliveredText = "";
			let segmentBreakPending = false;
			let closed = false;
			let failed = false;

			const push = (item: QueueItem) => {
				queue.push(item);
				notify?.();
				notify = undefined;
			};

			const postStatus = async (message: string): Promise<void> => {
				if (!message || message === lastStatusMessage) {
					return;
				}
				lastStatusMessage = message;
				try {
					await input.onToolStatus?.(message);
				} catch (error) {
					input.logger.core.log("Connector tool status delivery failed", {
						severity: "warn",
						transport: input.transport,
						conversationId: input.conversationId,
						sessionId: input.sessionId,
						error,
					});
				}
			};

			const stopStreaming = input.client.streamEvents(
				{
					clientId: input.clientId,
					sessionIds: [input.sessionId],
				},
				{
					onEvent: (event) => {
						if (event.eventType === "runtime.chat.media") {
							const media = event.payload.media;
							if (isGeneratedMedia(media)) {
								void input.onMedia?.(media);
							}
							return;
						}
						if (event.eventType === "capability.resolved") {
							// A question taken back by whoever asked (answered at the desk).
							if (
								event.payload.cancelled === true &&
								event.payload.targetClientId === input.clientId &&
								typeof event.payload.requestId === "string"
							) {
								void input.onRequestWithdrawn?.(
									event.payload.requestId,
									typeof event.payload.error === "string"
										? event.payload.error
										: undefined,
								);
							}
							return;
						}
						if (event.eventType === "capability.requested") {
							const question = parseConnectorQuestionRequest(
								event.payload,
								input.clientId,
								input.sessionId,
							);
							if (!question) {
								return;
							}
							if (input.onQuestionRequested) {
								void input.onQuestionRequested(question);
							} else {
								void input.client
									.respondCapability({
										sessionId: input.sessionId,
										requestId: question.requestId,
										ok: false,
										error: "This chat cannot answer questions.",
									})
									.catch(() => undefined);
							}
							return;
						}
						if (event.eventType === "approval.requested") {
							const approvalId =
								typeof event.payload.approvalId === "string"
									? event.payload.approvalId.trim()
									: "";
							const toolCallId =
								typeof event.payload.toolCallId === "string"
									? event.payload.toolCallId.trim()
									: "";
							const toolName =
								typeof event.payload.toolName === "string"
									? event.payload.toolName.trim()
									: "";
							if (!approvalId || !toolCallId || !toolName) {
								return;
							}
							// Waiting for the person is not thinking: the view's
							// clock counted every approval (pandorum, 2026-12-02:
							// "Thought for 53 s" over two Get-Date approvals).
							input.onThinkingEnd?.();
							void input.onApprovalRequested?.({
								approvalId,
								sessionId: input.sessionId,
								toolCallId,
								toolName,
								input: parseToolApprovalInput(event.payload.inputJson),
							});
							return;
						}
						if (event.eventType === "runtime.chat.iteration_start") {
							segmentBreakPending = true;
							return;
						}
						if (event.eventType === "runtime.chat.reasoning_delta") {
							const text = event.payload.text;
							if (typeof text === "string" && text) {
								input.onReasoning?.(text);
							}
							return;
						}
						if (event.eventType === "runtime.chat.tool_call_start") {
							input.onThinkingEnd?.();
							segmentBreakPending = true;
							void postStatus(
								formatConnectorToolStatus({
									toolName:
										typeof event.payload.toolName === "string"
											? event.payload.toolName
											: undefined,
									status: "start",
									toolInput: event.payload.input,
								}),
							);
							return;
						}
						if (event.eventType === "runtime.chat.tool_call_end") {
							if (
								typeof event.payload.error === "string" &&
								event.payload.error.trim()
							) {
								void postStatus(
									formatConnectorToolStatus({
										toolName:
											typeof event.payload.toolName === "string"
												? event.payload.toolName
												: undefined,
										status: "error",
										errorMessage: event.payload.error,
									}),
								);
							}
							return;
						}
						if (event.eventType !== "runtime.chat.text_delta") {
							if (event.eventType === "runtime.chat.failed") {
								failed = true;
								const message =
									typeof event.payload.error === "string" &&
									event.payload.error.trim()
										? event.payload.error.trim()
										: "Runtime turn failed";
								const error = new Error(message);
								void input.onFailed?.(error);
								push({ type: "error", error });
							}
							return;
						}
						input.onThinkingEnd?.();
						const resolved = resolveTextDelta(event.payload, streamedText);
						streamedText = resolved.nextText;
						if (resolved.newSegment) {
							segmentBreakPending = true;
						}
						if (resolved.delta) {
							// One turn is several assistant messages (around tool calls,
							// after a nudge). Delivered back to back they read as one
							// paragraph: "…create the file.Done — …" (pandorum,
							// 2026-11-29). A blank line keeps them apart.
							const separator = segmentBreakPending
								? segmentSeparator(deliveredText)
								: "";
							segmentBreakPending = false;
							deliveredText += separator + resolved.delta;
							push({ type: "chunk", value: separator + resolved.delta });
						}
					},
					onError: (error) => {
						input.logger.core.log(
							"Connector runtime event stream failed mid-turn",
							{
								severity: "warn",
								transport: input.transport,
								conversationId: input.conversationId,
								sessionId: input.sessionId,
								error,
							},
						);
						push({ type: "error", error });
					},
				},
			);

			const runTurn = (
				input.runTurn
					? input.runTurn()
					: input.client.sendRuntimeSession(input.sessionId, input.request, {
							timeoutMs: null,
						})
			)
				.then(async (response) => {
					if (!response.result) {
						input.logger.core.log("Connector runtime turn queued", {
							transport: input.transport,
							conversationId: input.conversationId,
							sessionId: input.sessionId,
						});
						return;
					}
					if (failed) {
						return;
					}
					const finalText = response.result.text ?? "";
					await input.onCompleted?.({
						text: finalText,
						finishReason: response.result.finishReason,
						iterations: response.result.iterations,
					});
					if (finalText?.startsWith(streamedText)) {
						const remainder = finalText.slice(streamedText.length);
						if (remainder) {
							push({ type: "chunk", value: remainder });
						}
					}
				})
				.catch(async (error) => {
					if (failed) {
						return;
					}
					const resolved =
						error instanceof Error ? error : new Error(String(error));
					await input.onFailed?.(resolved);
					push({ type: "error", error: resolved });
				})
				.finally(() => {
					stopStreaming();
					push({ type: "end" });
				});

			try {
				while (!closed) {
					if (queue.length === 0) {
						await new Promise<void>((resolve) => {
							notify = resolve;
						});
					}
					const item = queue.shift();
					if (!item) {
						continue;
					}
					if (item.type === "chunk") {
						yield item.value;
						continue;
					}
					if (item.type === "error") {
						throw item.error;
					}
					closed = true;
				}
			} finally {
				stopStreaming();
				await runTurn.catch(() => {});
			}
		},
	};
}
