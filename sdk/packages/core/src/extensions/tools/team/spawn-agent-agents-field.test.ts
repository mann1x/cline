import { describe, expect, it } from "vitest";
import {
	acceptPromptAsTask,
	missingTaskMessage,
	readAgentsField,
	toSwarmInput,
} from "./spawn-agent-tool";

describe("readAgentsField", () => {
	it("takes an array as it is", () => {
		const input = { agents: [{ task: "a" }] };
		expect(readAgentsField(input as never)).toEqual(input);
	});

	it("reads a list sent as JSON text", () => {
		expect(
			readAgentsField({ agents: '[{"task": "a"}]' } as never).agents,
		).toEqual([{ task: "a" }]);
	});

	it("reads the list with the call's other fields run on after it, and keeps them", () => {
		// pandorum 2026-09-23 (5rybo), twice: this string reached the batch,
		// which failed with `a.map is not a function`.
		const read = readAgentsField({
			task: "shared",
			agents: '[{"name": "CV-1", "task": "a"}], "merge": true, "count": 2',
		} as never);
		expect(read.agents).toEqual([{ name: "CV-1", task: "a" }]);
		expect(read.merge).toBe(true);
		expect(read.count).toBe(2);
		expect(read.task).toBe("shared");
	});

	it("lets a field the call set win over one that bled into the text", () => {
		const read = readAgentsField({
			merge: false,
			agents: '[{"task": "a"}], "merge": true',
		} as never);
		expect(read.merge).toBe(false);
	});

	it("takes nothing else from the text but the known fields", () => {
		const read = readAgentsField({
			agents: '[{"task": "a"}], "cwd": "/etc"',
		} as never) as Record<string, unknown>;
		expect(read.cwd).toBeUndefined();
	});

	it("refuses text that does not parse, saying how to send it", () => {
		expect(() => readAgentsField({ agents: '[{"task": "a"' } as never)).toThrow(
			/arrived as text.*array of objects/s,
		);
	});

	it("refuses an entry without a task, by index", () => {
		expect(() =>
			readAgentsField({ agents: [{ task: "a" }, { name: "b" }] } as never),
		).toThrow(/agents\[1\]` has no `task`/);
	});
});

describe("an agents entry with a count", () => {
	it("becomes that many agents, named apart, in place", () => {
		const read = readAgentsField({
			agents: [
				{ type: "code-verifier", task: "a", count: 3 },
				{ name: "solo", task: "b" },
			],
		} as never);
		expect(read.agents?.map((agent) => agent.name)).toEqual([
			"code-verifier-1",
			"code-verifier-2",
			"code-verifier-3",
			"solo",
		]);
		expect(read.agents?.every((agent) => !("count" in agent))).toBe(true);
		expect(read.agents?.[0]?.type).toBe("code-verifier");
	});
});

describe("a merged swarm entry naming a configured agent", () => {
	const configs = new Map([
		[
			"code_verifier",
			{
				name: "code-verifier",
				description: "",
				systemPrompt: "You verify code.",
				tools: ["read_files"],
			},
		],
		[
			"pinned",
			{
				name: "pinned",
				description: "",
				systemPrompt: "x",
				profile: "big-model",
			},
		],
	]);

	it("runs with that agent's role and tools", () => {
		const swarm = toSwarmInput(
			{
				merge: true,
				knowledge: { text: "The file is a.html." },
				agents: [{ type: "Code-Verifier", task: "check it" }],
			} as never,
			configs as never,
		) as { tasks: Array<Record<string, unknown>> };
		expect(swarm.tasks[0]?.systemPrompt).toMatch(
			/^You verify code\.[\s\S]*a\.html/,
		);
		expect(swarm.tasks[0]?.tools).toEqual(["read_files"]);
	});

	it("refuses an agent pinned to its own model, saying how to run it", () => {
		expect(() =>
			toSwarmInput(
				{ merge: true, agents: [{ type: "pinned", task: "t" }] } as never,
				configs as never,
			),
		).toThrow(/profile big-model.*without `merge`/s);
	});

	it("refuses a type nobody configured, by name", () => {
		expect(() =>
			toSwarmInput(
				{ merge: true, agents: [{ type: "ghost", task: "t" }] } as never,
				configs as never,
			),
		).toThrow(/No configured agent named "ghost".*code-verifier/s);
	});
});

// pandorum h0o2o (2026-09-28): 25 entries under 5 names, and a call-level
// `count: "max"` the batch never read.
describe("readAgentsField: names and the call's count", () => {
	it("names duplicate agents apart and says so", () => {
		const read = readAgentsField({
			agents: [
				{ name: "review", task: "a" },
				{ name: "fix", task: "b" },
				{ name: "review", task: "a" },
			],
		} as never);
		expect(read.agents?.map((agent) => agent.name)).toEqual([
			"review-1",
			"fix",
			"review-2",
		]);
		expect(read.setupNotes?.join(" ")).toContain('"review" x2');
	});

	it("says a call-level count does nothing without merge", () => {
		const read = readAgentsField({
			count: "max",
			agents: [
				{ name: "a", task: "a" },
				{ name: "b", task: "b" },
			],
		} as never);
		expect(read.agents).toHaveLength(2);
		expect(read.setupNotes?.join(" ")).toContain(
			"it was ignored: 2 agents run",
		);
	});

	it("says when several entries carry no count", () => {
		// pandorum xs8kv: planned 5 x count 3, sent no count, blamed the tool.
		const read = readAgentsField({
			agents: [
				{ name: "a", task: "a" },
				{ name: "b", task: "b" },
			],
		} as never);
		expect(read.setupNotes?.join(" ")).toContain(
			"2 entries, no `count` on any: one agent each, 2 in all",
		);
		const counted = readAgentsField({
			agents: [
				{ name: "a", task: "a", count: 3 },
				{ name: "b", task: "b" },
			],
		} as never);
		expect(counted.agents).toHaveLength(4);
		expect(counted.setupNotes).toBeUndefined();
	});

	it("adds no notes to a call that needs none", () => {
		const read = readAgentsField({
			agents: [{ name: "a", task: "a", count: 2 }],
		} as never);
		expect(read.agents?.map((agent) => agent.name)).toEqual(["a-1", "a-2"]);
		expect(read.setupNotes).toBeUndefined();
	});
});

describe("prompt read as task", () => {
	// 2026-11-30: `{name, prompt}` showed on the card as the agent's task and
	// was refused for having none.
	it("takes `prompt` when `task` is missing", () => {
		expect(acceptPromptAsTask({ name: "probe", prompt: "list tools" })).toEqual(
			{ name: "probe", task: "list tools" },
		);
	});

	it("keeps `task` when both are given", () => {
		const input = { task: "the task", prompt: "other" };
		expect(acceptPromptAsTask(input)).toBe(input);
	});

	it("reads `prompt` on each entry of `agents`", () => {
		const read = readAgentsField({
			agents: [{ name: "a", prompt: "one" }, { task: "two" }],
		} as never);
		expect(read.agents?.map((agent) => agent.task)).toEqual(["one", "two"]);
	});

	it("says which fields a refused call sent", () => {
		expect(missingTaskMessage({ name: "probe", query: "x" })).toBe(
			"spawn_agent needs a `task` for one agent, or `agents` for several. It got: `name`, `query`.",
		);
		expect(() =>
			readAgentsField({ agents: [{ name: "b", text: "x" }] } as never),
		).toThrow("It got: `name`, `text`.");
	});
});
