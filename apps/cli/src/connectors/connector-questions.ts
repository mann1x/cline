import type { HubSessionClient } from "@cline/core";
import { HUB_TOOL_EXECUTOR_CAPABILITY_PREFIX } from "@cline/shared";

/**
 * `ask_question` in a chat: the model's question with its options as buttons
 * (Telegram's inline keyboard; Slack and Discord cards), or numbered in text.
 *
 * The connector serves the session's askQuestion tool executor as a hub
 * client contribution; the hub sends each call as `capability.requested`,
 * and the chat's answer goes back as `capability.respond`. A typed reply
 * answers it too: an option's number, or words of the user's own.
 */

/** The askQuestion executor's capability, as the hub names it. */
export const CONNECTOR_QUESTION_CAPABILITY = `${HUB_TOOL_EXECUTOR_CAPABILITY_PREFIX}askQuestion`;

/** What a connector that answers questions declares when it starts a session. */
export const CONNECTOR_QUESTION_CONTRIBUTION: Record<string, unknown> = {
	kind: "toolExecutor",
	executor: "askQuestion",
	capabilityName: CONNECTOR_QUESTION_CAPABILITY,
};

/** The button id of an option; its value says which question and option. */
export const CONNECTOR_ANSWER_ACTION = "cline-answer";

export interface PendingConnectorQuestion {
	requestId: string;
	sessionId: string;
	question: string;
	options: string[];
	/** The hub it came from (another hub's for a conversation there): the answer goes back to it. */
	via?: HubSessionClient;
}

function record(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

/**
 * The question in a `capability.requested` payload, when it is an askQuestion
 * call meant for `clientId`; undefined for anything else.
 */
export function parseConnectorQuestionRequest(
	payload: Record<string, unknown>,
	clientId: string,
	sessionId: string,
): PendingConnectorQuestion | undefined {
	if (
		payload.capabilityName !== CONNECTOR_QUESTION_CAPABILITY ||
		payload.targetClientId !== clientId
	) {
		return undefined;
	}
	const requestId =
		typeof payload.requestId === "string" ? payload.requestId.trim() : "";
	const args = record(payload.payload)?.args;
	if (!requestId || !Array.isArray(args)) {
		return undefined;
	}
	const question = typeof args[0] === "string" ? args[0].trim() : "";
	const options = Array.isArray(args[1])
		? args[1]
				.filter((option): option is string => typeof option === "string")
				.map((option) => option.trim())
				.filter(Boolean)
		: [];
	return question ? { requestId, sessionId, question, options } : undefined;
}

/** The question with numbered options; the text form and the card's text. */
export function formatConnectorQuestion(
	question: PendingConnectorQuestion,
): string {
	if (question.options.length === 0) {
		return `❓ ${question.question}\n\nReply with your answer.`;
	}
	return [
		`❓ ${question.question}`,
		"",
		...question.options.map((option, index) => `${index + 1}. ${option}`),
		"",
		"Reply with a number, or write your own answer.",
	].join("\n");
}

/** A button's value: the request's tail (callback data is 64 bytes) and the option. */
export function connectorAnswerValue(requestId: string, index: number): string {
	return `${requestId.slice(-16)}:${index}`;
}

/** The option a button value picks for `question`; undefined when stale. */
export function optionForAnswerValue(
	question: PendingConnectorQuestion,
	value: string | undefined,
): string | undefined {
	const match = /^(.*):(\d+)$/.exec(value ?? "");
	if (!match || match[1] !== question.requestId.slice(-16)) {
		return undefined;
	}
	return question.options[Number(match[2])];
}

/** A typed reply as the answer: an option's number picks it, anything else is the answer. */
export function answerFromReply(
	question: PendingConnectorQuestion,
	text: string,
): string {
	const trimmed = text.trim();
	const number = /^\d{1,2}$/.test(trimmed) ? Number(trimmed) : 0;
	return question.options[number - 1] ?? trimmed;
}

/** A button label: Telegram cuts long ones mid-word. */
export function connectorOptionLabel(option: string): string {
	return option.length > 60 ? `${option.slice(0, 59)}…` : option;
}

/** Options at most this long may share a row. */
const SHORT_OPTION = 12;

/**
 * The options' rows, as indexes: one option per row, so a label is read whole,
 * unless every option is short ("Yes", "No", "JSON"), then up to three a row.
 */
export function connectorOptionRows(options: readonly string[]): number[][] {
	const indexes = options.map((_, index) => index);
	if (!options.every((option) => option.length <= SHORT_OPTION)) {
		return indexes.map((index) => [index]);
	}
	const rows: number[][] = [];
	for (let start = 0; start < indexes.length; start += 3) {
		rows.push(indexes.slice(start, start + 3));
	}
	return rows;
}
