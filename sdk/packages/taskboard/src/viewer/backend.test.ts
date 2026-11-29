import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { approvePipeline, findPipeline, savePipeline } from "../pipelines";
import { BOARD_VIEWER_REPLY } from "../protocol";
import { type BoardHostUi, createBoardBackend, parseRunInput } from "./backend";
import { BoardSlots } from "./slots";

let root: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "board-backend-"));
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

/** A host with no editor: answers are scripted, notices recorded. */
function fakeUi(answers: { confirm?: string; ask?: string } = {}) {
	const asked: string[] = [];
	const notices: string[] = [];
	const ui: BoardHostUi = {
		pick: async (items) => items[0],
		input: async () => undefined,
		ask: async (options) => {
			asked.push(options.prompt);
			return answers.ask;
		},
		confirm: async (question) => {
			asked.push(question);
			return answers.confirm;
		},
		info: (message) => notices.push(message),
		error: (message) => notices.push(message),
		openFile: async () => undefined,
		saveFile: async () => undefined,
		readFile: async () => "",
		writeFile: async () => {},
	};
	return { ui, asked, notices };
}

const say = {
	name: "Say",
	nodes: [{ id: "say", type: "set", fields: { x: 1 } }],
};

describe("the Board tab's backend", () => {
	it("draws the workspace's pipelines and says when the tab is ready", async () => {
		savePipeline(root, say);
		const backend = createBoardBackend({
			workspaceRoot: () => root,
			ui: fakeUi().ui,
		});
		expect(await backend.handle({ type: "boardViewer/ready" })).toEqual({
			refresh: true,
			ready: true,
		});
		const data = await backend.data();
		expect(data.workspace).toBe(root);
		expect(data.pipelines.map((pipeline) => pipeline.slug)).toEqual(["say"]);
		expect(data.runs).toEqual([]);
	});

	it("answers a request that carries an id, and ignores one that does not", async () => {
		const backend = createBoardBackend({
			workspaceRoot: () => root,
			ui: fakeUi().ui,
		});
		const answer = await backend.handle({
			type: "boardViewer/validate",
			id: 7,
			definition: { name: "Broken", nodes: [] },
		});
		expect(answer.reply?.type).toBe(BOARD_VIEWER_REPLY);
		expect(answer.reply?.id).toBe(7);
		expect(answer.reply?.ok).toBe(false);
		expect(answer.refresh).toBe(false);
		expect(
			(await backend.handle({ type: "boardViewer/validate" })).reply,
		).toBeUndefined();
	});

	it("approves only what the person confirms, through the host's ui", async () => {
		savePipeline(root, say);
		const hash = findPipeline(root, "say")?.hash as string;
		const declined = fakeUi();
		const backend = createBoardBackend({
			workspaceRoot: () => root,
			ui: declined.ui,
		});
		const no = await backend.handle({
			type: "boardViewer/approve",
			id: 1,
			slug: "say",
			hash,
		});
		expect(no.reply?.ok).toBe(false);
		expect(declined.asked[0]).toContain("Approve Say");
		expect(findPipeline(root, "say")?.isApproved).toBe(false);

		const yes = createBoardBackend({
			workspaceRoot: () => root,
			ui: fakeUi({ confirm: "Approve" }).ui,
		});
		const approved = await yes.handle({
			type: "boardViewer/approve",
			id: 2,
			slug: "say",
			hash,
		});
		expect(approved.reply?.ok).toBe(true);
		expect(approved.refresh).toBe(true);
		expect(findPipeline(root, "say")?.isApproved).toBe(true);
	});

	it("saves a board as a pipeline and shows it next", async () => {
		const host = fakeUi({ ask: "From the board" });
		const backend = createBoardBackend({
			workspaceRoot: () => root,
			ui: host.ui,
		});
		const answer = await backend.handle({
			type: "boardViewer/boardToPipeline",
			id: 3,
			tasks: [{ id: "T1", title: "Write it" }],
		});
		expect(answer.reply?.ok).toBe(true);
		expect(host.notices[0]).toContain("Read it and approve it before it runs");
		expect((await backend.data()).focus).toEqual({
			pipeline: "from-the-board",
		});
		// The focus is for the next draw only.
		expect((await backend.data()).focus).toBeUndefined();
	});

	it("changes a draft board without any conversation behind it", async () => {
		let stored: unknown[] | undefined;
		const boards = new BoardSlots({
			workspaceRoot: () => root,
			conversation: () => undefined,
			liveText: () => undefined,
			liveEvents: () => undefined,
			liveEdit: () => ({ ok: false, lines: [] }),
			turnRunning: () => false,
			draftStorage: () => ({
				get: () => stored,
				set: (events) => (stored = events),
			}),
			recent: async () => [],
			saved: () => [],
			savedEvents: () => undefined,
			saveConversation: async () => ({ ok: false, lines: [] }),
			saveEvents: async () => ({ ok: false, lines: [] }),
			deleteSaved: async () => false,
			startConversation: () => {},
		});
		const backend = createBoardBackend({
			workspaceRoot: () => root,
			boards,
			ui: fakeUi().ui,
		});
		const added = await backend.handle({
			type: "boardViewer/addTask",
			id: 4,
			title: "First step",
		});
		expect(added.reply?.ok).toBe(true);
		const data = await backend.data();
		expect(data.boardDraft).toBe(true);
		expect(data.boardText).toContain("First step");
		expect(data.boards?.map((entry) => entry.key)).toEqual([
			"draft:1",
			"draft:2",
			"draft:3",
		]);
	});

	describe("Run (ol-201)", () => {
		const greet = {
			name: "Greet",
			inputs: {
				who: { type: "string", required: true },
				times: { type: "number", default: 2 },
			},
			nodes: [{ id: "say", type: "set", fields: { x: 1 } }],
		};

		it("asks each input, confirms, and starts the approved version with them", async () => {
			savePipeline(root, greet);
			approvePipeline(root, "Greet", "person");
			const answers = ["pandorum", ""];
			const asked: { title?: string; value?: string }[] = [];
			const host = fakeUi({ confirm: "Run" });
			host.ui.ask = async (options) => {
				asked.push({ title: options.title, value: options.value });
				return answers.shift();
			};
			const started: unknown[] = [];
			const backend = createBoardBackend({
				workspaceRoot: () => root,
				ui: host.ui,
				startRun: async (request) => {
					started.push(request);
					return {
						ok: true,
						lines: ["Started greet as greet-1."],
						run: "greet-1",
					};
				},
			});
			const answer = await backend.handle({
				type: "boardViewer/startRun",
				id: 3,
				slug: "greet",
			});
			expect(asked).toEqual([
				{ title: "Run Greet: who", value: undefined },
				{ title: "Run Greet: times", value: "2" },
			]);
			expect(host.asked.at(-1)).toContain("Run Greet");
			expect(started).toEqual([
				{ pipeline: "greet", inputs: { who: "pandorum", times: 2 } },
			]);
			expect(answer.reply).toMatchObject({ ok: true, run: "greet-1" });
		});

		it("refuses an unapproved pipeline before asking anything; Escape or No starts nothing", async () => {
			savePipeline(root, greet);
			const started: unknown[] = [];
			const startRun = async (request: unknown) => {
				started.push(request);
				return { ok: true, lines: [] };
			};
			const host = fakeUi({ confirm: "Run", ask: "x" });
			const refused = await createBoardBackend({
				workspaceRoot: () => root,
				ui: host.ui,
				startRun,
			}).handle({
				type: "boardViewer/startRun",
				id: 1,
				slug: "greet",
			});
			expect(refused.reply?.ok).toBe(false);
			expect(refused.reply?.errors?.[0]).toContain("has not been approved");
			expect(host.asked).toEqual([]);

			approvePipeline(root, "Greet", "person");
			const escaped = await createBoardBackend({
				workspaceRoot: () => root,
				ui: fakeUi({ confirm: "Run" }).ui,
				startRun,
			}).handle({
				type: "boardViewer/startRun",
				id: 2,
				slug: "greet",
			});
			expect(escaped.reply?.ok).toBe(false);
			const declined = await createBoardBackend({
				workspaceRoot: () => root,
				ui: fakeUi({ ask: "me" }).ui,
				startRun,
			}).handle({
				type: "boardViewer/startRun",
				id: 3,
				slug: "greet",
			});
			expect(declined.reply?.ok).toBe(false);
			expect(started).toEqual([]);
		});

		it("reads typed inputs: numbers, booleans, JSON, blanks and defaults", () => {
			expect(parseRunInput("3", { type: "number" })).toEqual({ value: 3 });
			expect(parseRunInput("x", { type: "number" }).error).toBe("not a number");
			expect(parseRunInput("false", { type: "boolean" })).toEqual({
				value: false,
			});
			expect(parseRunInput('["a"]', { type: "array" })).toEqual({
				value: ["a"],
			});
			expect(parseRunInput("{}", { type: "array" }).error).toBe(
				"not a JSON array",
			);
			expect(parseRunInput("", { required: true }).error).toBe("required");
			expect(parseRunInput(" ", { default: 5 })).toEqual({ value: 5 });
			expect(parseRunInput("", {})).toEqual({});
			expect(parseRunInput(" keep spaces ", { type: "string" })).toEqual({
				value: " keep spaces ",
			});
		});
	});
});
