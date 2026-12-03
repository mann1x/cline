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

describe("the /new card's other hubs", () => {
	const peer = {
		id: "a5e5",
		name: "solidpc-test2",
		template: "s-9",
		cwd: "/srv/work",
		model: "gemma4",
	};

	it("lists each reachable hub under Where and starts there with its latest setup", () => {
		const draft = createNewCardDraft("t3", {
			choices: { where: { kind: "hub" }, tools: "ask" },
			windows: [],
			peers: [peer],
			profiles: [],
			hubFolder: "C:/h",
		});
		pressNewCard("t3", `${draft.id}:v:where`);
		expect(JSON.stringify(renderNewCard(draft))).toContain(
			"New on solidpc-test2 · /srv/work",
		);
		pressNewCard("t3", `${draft.id}:h:0`);
		expect(draft.choices.where).toEqual({ kind: "peer", ...peer });
		const summary = JSON.stringify(renderNewCard(draft));
		expect(summary).toContain("solidpc-test2 (another hub) · /srv/work");
		expect(summary).toContain("as its latest conversation there (gemma4)");
		// Profile and tools are that hub's, not chosen here.
		expect(summary).not.toContain("v:profile");
	});

	it("keeps a remembered hub with its current template, and falls back when it is gone", () => {
		const remembered = {
			where: { kind: "peer" as const, ...peer, template: "old", cwd: "/old" },
			tools: "ask" as const,
		};
		const kept = createNewCardDraft("t4", {
			choices: remembered,
			windows: [],
			peers: [peer],
			profiles: [],
			hubFolder: "C:/h",
		});
		expect(kept.choices.where).toEqual({ kind: "peer", ...peer });
		const gone = createNewCardDraft("t5", {
			choices: remembered,
			windows: [],
			profiles: [],
			hubFolder: "C:/h",
		});
		expect(gone.choices.where).toEqual({ kind: "hub" });
	});
});
