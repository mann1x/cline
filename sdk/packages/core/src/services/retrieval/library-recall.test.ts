import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_LIBRARY_SETTINGS, stripModeNotices } from "@cline/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Library } from "./library";
import {
	createLibraryRecaller,
	isPassageAboutTheQuery,
	libraryPassageIds,
	lookupQuery,
} from "./library-recall";
import { rerankerGate } from "./retrieve";

/**
 * A small copy of pandorum's Library (2026-12-05): a Godot shelf with a book
 * for Godot 3 and one for Godot 4, and a security book that shares words
 * with anything about git.
 */
describe("createLibraryRecaller", () => {
	let root: string;
	let workspace: string;
	let library: Library;
	let enabled = true;
	let autoRecall = true;
	const logs: string[] = [];

	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "library-recall-"));
		workspace = join(root, "TheWarden");
		await import("node:fs/promises").then((fs) => fs.mkdir(workspace));
		await writeFile(
			join(workspace, "project.godot"),
			'config_version=5\nconfig/features=PackedStringArray("4.7", "Forward Plus")\n',
		);
		library = new Library({
			directory: join(root, "library"),
			runtimeDirectory: join(root, "no-runtime"),
		});
		const catalogue = library.catalogue;
		const development = catalogue.ensureSection("Development");
		const godot = catalogue.ensureShelf(development.id, "Godot");
		const security = catalogue.ensureSection("Security");
		const hacking = catalogue.ensureShelf(
			security.id,
			"Exploit Development & Hacking",
		);
		const add = async (
			shelfId: number,
			title: string,
			versions: Record<string, string> | undefined,
			text: string,
		) => {
			const book = catalogue.createBook({
				shelfId,
				title,
				description: title,
				metadata: versions ? { versions } : {},
			});
			await catalogue.addSource(book.id, {
				kind: "text",
				name: `${title}.md`,
				text,
			});
			return book;
		};
		await add(
			godot.id,
			"Godot Engine Game Development in 24 Hours",
			{ Godot: "3.0" },
			"# Hour 1\n\nSetting the main scene of the project: when the main scene is not defined, Godot asks you to select a main scene before playing. Project Settings, Application, Run, Main Scene.\n",
		);
		await add(
			godot.id,
			"Godot 4 Game Development Cookbook",
			{ Godot: "4.x" },
			"# Project settings\n\nThe main scene is defined under application/run/main_scene in project.godot. If the main scene is not defined, the editor asks for one when the project runs.\n",
		);
		await add(
			hacking.id,
			"Black Hat Python",
			undefined,
			"# Git\n\nWe commit and push the trojan's modules to the repo, and the trojan pulls them from the repo on its next run.\n",
		);
		enabled = true;
		autoRecall = true;
		logs.length = 0;
	});
	afterEach(async () => {
		await library.close();
		await rm(root, { recursive: true, force: true });
	});

	const recaller = () =>
		createLibraryRecaller({
			library,
			getConfig: () => ({
				settings: { ...DEFAULT_LIBRARY_SETTINGS, enabled, autoRecall },
			}),
			log: (message) => logs.push(message),
		});

	it("passes the project's own version first, and marks the other", async () => {
		const result = await recaller()({
			query:
				"it doesnt open, it says main scene not defined. fix it so it loads",
			trigger: "message",
			cwd: workspace,
			sessionId: "s1",
		});
		expect(result?.ids.length).toBe(2);
		const context = result?.context ?? "";
		expect(context.indexOf("Godot 4 Game Development Cookbook")).toBeLessThan(
			context.indexOf("Godot Engine Game Development in 24 Hours"),
		);
		expect(context).toContain(
			"(written for Godot 3.0; this project uses Godot 4.7, so names and calls may differ)",
		);
		expect(result?.summary).toMatch(
			/^Passed 2 Library passages with your message: Godot 4 Game Development Cookbook/,
		);
		// Hidden wherever the message is shown, as Memory's notes are.
		expect(stripModeNotices(`fix it\n\n${context}`)).toBe("fix it");
		expect(libraryPassageIds([context]).sort()).toEqual(
			[...(result?.ids ?? [])].sort(),
		);
	});

	it("tells the model on the first message which shelf fits the workspace", async () => {
		const result = await recaller()({
			query: "status of the project?",
			trigger: "message",
			cwd: workspace,
			sessionId: "s2",
			firstMessage: true,
		});
		expect(result?.context).toContain(
			'This workspace is a Godot 4.7 project (project.godot). The user\'s Library has a shelf on it: "Godot" (2 books, 1 written for Godot 4).',
		);
		expect(result?.summary).toContain(
			"Told the model the Library has the Godot shelf for this workspace.",
		);
	});

	it("passes nothing for a message no book is about, though a book on another shelf shares its words", async () => {
		const result = await recaller()({
			query: "commit and push the repo",
			trigger: "message",
			cwd: workspace,
			sessionId: "s3",
		});
		expect(result).toBeUndefined();
		// No workspace shelf: keywords alone pass nothing anywhere.
		const elsewhere = await recaller()({
			query: "commit and push the repo",
			trigger: "message",
			cwd: root,
			sessionId: "s4",
		});
		expect(elsewhere).toBeUndefined();
	});

	it("does not pass a passage twice to a task, unless the conversation lost it", async () => {
		const recall = recaller();
		const input = {
			query: "main scene not defined in project.godot",
			trigger: "lookup" as const,
			cwd: workspace,
			sessionId: "s5",
		};
		const first = await recall(input);
		expect(first?.ids.length).toBeGreaterThan(0);
		expect(first?.summary).toMatch(/with the web lookup/);
		expect(await recall(input)).toBeUndefined();
		const again = await recall({ ...input, inConversation: [] });
		expect(again?.ids).toEqual(first?.ids);
	});

	it("does nothing while the Library or its recall is off", async () => {
		const input = {
			query: "main scene not defined",
			trigger: "message" as const,
			cwd: workspace,
		};
		autoRecall = false;
		expect(await recaller()(input)).toBeUndefined();
		autoRecall = true;
		enabled = false;
		expect(await recaller()(input)).toBeUndefined();
	});
});

describe("lookupQuery", () => {
	it("reads the prompts of a fetch and a search's query", () => {
		expect(
			lookupQuery({
				requests: [
					{
						url: "https://docs.godotengine.org/a",
						prompt: "Which key sets the main scene?",
					},
					{
						url: "https://docs.godotengine.org/b",
						prompt: "Which key sets the main scene?",
					},
					{
						url: "https://docs.godotengine.org/c",
						prompt: "InputMap methods?",
					},
				],
			}),
		).toBe("Which key sets the main scene?\nInputMap methods?");
		expect(lookupQuery([{ url: "u", prompt: "flattened" }])).toBe("flattened");
		expect(lookupQuery({ query: "godot label font size" })).toBe(
			"godot label font size",
		);
		expect(lookupQuery({ url: "only a url" })).toBeUndefined();
	});
});

describe("isPassageAboutTheQuery", () => {
	const hit = {
		text: "commit and push to the repo",
		headings: [],
		title: "Black Hat Python",
	};
	it("takes a high score anywhere, keywords only on a matching shelf", () => {
		expect(
			isPassageAboutTheQuery(
				"commit and push the repo",
				{ ...hit, rerankScore: 0.8 },
				false,
			),
		).toBe(true);
		expect(
			isPassageAboutTheQuery(
				"commit and push the repo",
				{ ...hit, similarity: 0.6 },
				false,
			),
		).toBe(true);
		expect(isPassageAboutTheQuery("commit and push the repo", hit, false)).toBe(
			false,
		);
		// Under a Qwen3 reranker, 0.8 is the best of a poor lot.
		expect(
			isPassageAboutTheQuery(
				"commit and push the repo",
				{ ...hit, rerankScore: 0.8 },
				false,
				rerankerGate("Qwen3-Reranker-4B"),
			),
		).toBe(false);
		expect(isPassageAboutTheQuery("commit and push the repo", hit, true)).toBe(
			true,
		);
		expect(
			isPassageAboutTheQuery(
				"status of the project?",
				{ ...hit, text: "project status" },
				true,
			),
		).toBe(false);
	});
});
