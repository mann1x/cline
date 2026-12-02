import { afterEach, describe, expect, it } from "vitest";
import {
	__test__,
	createNewCardDraft,
	describeNewChoices,
	pressNewCard,
	renderNewCard,
} from "./new-card";

afterEach(() => __test__.drafts.clear());

describe("the /new card's More step", () => {
	it("toggles helper agents, teammates and each MCP server, and summarizes them", () => {
		const draft = createNewCardDraft("t1", {
			choices: { where: { kind: "hub" }, tools: "ask", mcpOff: ["gone"] },
			windows: [],
			profiles: [],
			mcpServers: ["github", "fetch"],
			hubFolder: "C:/h",
		});
		// A server since removed from the settings is not kept off.
		expect(draft.choices.mcpOff).toEqual([]);
		expect(JSON.stringify(renderNewCard(draft))).toContain("More…");
		expect(pressNewCard("t1", `${draft.id}:v:more`)).toEqual({
			kind: "redraw",
		});
		pressNewCard("t1", `${draft.id}:a:agents`);
		pressNewCard("t1", `${draft.id}:a:teams`);
		pressNewCard("t1", `${draft.id}:m:0`);
		const card = JSON.stringify(renderNewCard(draft));
		expect(card).toContain("Helper agents: off");
		expect(card).toContain("Teammates: on");
		expect(card).toContain("✗ github");
		expect(card).toContain("✓ fetch");
		expect(describeNewChoices(draft.choices, "C:/h")).toContain(
			"Agents: helpers off, teammates on\nMCP off: github",
		);
		// Pressed again, the server is back on.
		pressNewCard("t1", `${draft.id}:m:0`);
		expect(draft.choices.mcpOff).toEqual([]);
	});

	it("offers no More step with tools off", () => {
		const draft = createNewCardDraft("t2", {
			choices: { where: { kind: "hub" }, tools: "off" },
			windows: [],
			profiles: [],
			hubFolder: "C:/h",
		});
		expect(JSON.stringify(renderNewCard(draft))).not.toContain("More…");
	});
});
