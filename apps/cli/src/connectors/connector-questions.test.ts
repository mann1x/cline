import { describe, expect, it } from "vitest";
import {
	answerFromReply,
	CONNECTOR_QUESTION_CAPABILITY,
	connectorOptionLabel,
	connectorOptionRows,
	formatConnectorQuestion,
	parseConnectorQuestionRequest,
} from "./connector-questions";

describe("connector questions", () => {
	const request = {
		requestId: "capreq_1",
		targetClientId: "telegram-1",
		capabilityName: CONNECTOR_QUESTION_CAPABILITY,
		payload: { executor: "askQuestion", args: ["Which?", ["a", " b ", 3]] },
	};

	it("reads an askQuestion call meant for this client, and nothing else", () => {
		expect(parseConnectorQuestionRequest(request, "telegram-1", "s1")).toEqual({
			requestId: "capreq_1",
			sessionId: "s1",
			question: "Which?",
			options: ["a", "b"],
		});
		expect(
			parseConnectorQuestionRequest(request, "vscode-1", "s1"),
		).toBeUndefined();
		expect(
			parseConnectorQuestionRequest(
				{ ...request, capabilityName: "tool_executor.bash" },
				"telegram-1",
				"s1",
			),
		).toBeUndefined();
	});

	it("numbers the options in text, and maps a typed number back", () => {
		const question = {
			requestId: "r",
			sessionId: "s",
			question: "Which?",
			options: ["a", "b"],
		};
		expect(formatConnectorQuestion(question)).toBe(
			"❓ Which?\n\n1. a\n2. b\n\nReply with a number, or write your own answer.",
		);
		expect(answerFromReply(question, " 2 ")).toBe("b");
		expect(answerFromReply(question, "3")).toBe("3");
		expect(answerFromReply(question, "c instead")).toBe("c instead");
		expect(connectorOptionLabel("x".repeat(80))).toHaveLength(60);
	});

	it("gives each option its row, unless every option is short", () => {
		// pandorum, 2026-11-29: five options in one row read "JSON (.js…".
		expect(
			connectorOptionRows([
				"JSON (.json)",
				"YAML (.yml / .yaml)",
				"TOML (.toml)",
			]),
		).toEqual([[0], [1], [2]]);
		expect(connectorOptionRows(["Yes", "No", "Maybe", "Later"])).toEqual([
			[0, 1, 2],
			[3],
		]);
	});
});
