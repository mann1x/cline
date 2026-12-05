/**
 * The librarian's tools: everything that changes the Library.
 *
 * They come with the `librarian` skill, which says how the work is done:
 * check whether a book is already here before adding it, ask the user when
 * it is another edition, put it on the shelf it belongs on. The tools keep
 * the rules that must hold whoever is asking: nothing is added over a book
 * that looks the same without being told to, and nothing is deleted, only
 * moved to the trash.
 */

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { gunzipSync } from "node:zlib";
import {
	type AgentTool,
	type AgentToolContext,
	createTool,
} from "@cline/shared";
import {
	type BookMatch,
	type BookMetadata,
	type Catalogue,
	type LibraryBook,
	normalizeTitle,
	TRASH_DAYS,
} from "../../services/retrieval/catalogue";
import {
	createEmbedPacer,
	EmbedHeldError,
} from "../../services/retrieval/embedding-gate";
import {
	fingerprintSimilarity,
	textFingerprint,
} from "../../services/retrieval/fingerprint";
import {
	crawlSite,
	type ScrapedPage,
	type ScrapeFailure,
	scrapePage,
} from "../../services/retrieval/firecrawl";
import { type Library, sharedLibrary } from "../../services/retrieval/library";
import {
	runningHeads,
	sameDocument,
} from "../../services/retrieval/running-heads";
import {
	DOCUMENT_EXTENSIONS,
	documentExtension,
	isGzip,
	type ReadProgress,
} from "./executors/document/formats";
import { VIEWABLE_MEDIA_TYPES } from "./executors/document/images";
import { altTextOf, describePicture } from "./executors/document/recognition";
import {
	type BookDocument,
	describeBookPictures,
	readDocumentForBook,
} from "./executors/document-extract";
import { LibraryImportRun } from "./library-import-run";
import {
	activeConfig,
	type CreateLibraryToolsOptions,
	describeBook,
	describeBookLine,
	describeShelves,
	errorText,
	LIBRARY_OFF,
	type LibraryToolsConfig,
	plural,
	resolveShelf,
	strings,
	text,
} from "./library-tools";
import { cleanLink, createWebScrapeTool, NO_SCRAPER } from "./web-scrape-tool";

export const LIBRARIAN_TOOL_NAMES = [
	"library_check",
	"library_add",
	"library_organize",
	"library_transfer",
	"web_scrape",
	"library_web_book",
] as const;

/** Read as they are; everything in DOCUMENT_EXTENSIONS goes through the Document Reader. */
const TEXT_EXTENSIONS = new Set([
	".md",
	".mdx",
	".markdown",
	".txt",
	".text",
	".rst",
	".adoc",
	".org",
	".tex",
]);
const DOCUMENT_EXTENSION_SET = new Set(DOCUMENT_EXTENSIONS);
const MAX_FILES_PER_CALL = 200;
const MAX_TEXT_FILE_BYTES = 50 * 1024 * 1024;
const SKIPPED_DIRECTORIES = new Set(["node_modules", ".git"]);
/** A book can be large and its pictures many: a call may run this long. */
const LONG_CALL_MS = 60 * 60_000;
/** Text this much the same is the same book; less, another edition of it. */
const SAME_TEXT = 0.9;
/** Less text than this in common, and a shared title is a coincidence. */
const TITLE_NEEDS_TEXT = 0.1;
/** Less than this, and two texts are not compared at all. */
const RELATED_TEXT = 0.3;

export interface ReadSource {
	file: string;
	name: string;
	sha256: string;
	document: BookDocument;
	isbn?: string;
	fingerprint: number[];
	/** The lines on most of its pages: which document it is, see running-heads.ts. */
	runningHeads: string[];
}

const readCache = new Map<string, ReadSource>();

async function sha256OfFile(file: string): Promise<string> {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(file))
		hash.update(chunk as Buffer);
	return hash.digest("hex");
}

/** What a read came to, in a few words: how much of the document it is. */
function readOutcome(source: ReadSource): string {
	const { document } = source;
	const parts: string[] = [];
	if (document.units) {
		parts.push(
			document.units.read === document.units.total
				? plural(document.units.total, document.units.name)
				: `${document.units.read} of ${plural(document.units.total, document.units.name)}`,
		);
	}
	parts.push(
		`${document.markdown.split(/\s+/).length.toLocaleString("en-US")} words`,
	);
	if (document.scanned) {
		parts.push(
			`${document.scanned.recognized} of ${plural(document.scanned.pages, "scanned page")} recognized`,
		);
	}
	return parts.join(", ");
}

/** An ISBN printed in the first pages, when there is one. */
export function findIsbn(markdown: string): string | undefined {
	const found =
		/ISBN(?:-1[03])?[:\s]*((?:97[89][\s-]?)?(?:\d[\s-]?){9}[\dXx])/.exec(
			markdown.slice(0, 40_000),
		);
	return found ? found[1].replace(/[\s-]/g, "").toUpperCase() : undefined;
}

async function filesUnder(
	target: string,
	found: string[],
	skipped: { count: number },
): Promise<void> {
	const entries = await fs.readdir(target, { withFileTypes: true });
	entries.sort((a, b) => a.name.localeCompare(b.name));
	for (const entry of entries) {
		const full = path.join(target, entry.name);
		if (entry.isDirectory()) {
			if (entry.name.startsWith(".") || SKIPPED_DIRECTORIES.has(entry.name)) {
				continue;
			}
			await filesUnder(full, found, skipped);
		} else if (entry.isFile()) {
			// Under any `.gz`: a gzipped book is read as the book inside.
			const extension = documentExtension(entry.name);
			if (
				!TEXT_EXTENSIONS.has(extension) &&
				!DOCUMENT_EXTENSION_SET.has(extension)
			) {
				continue;
			}
			if (found.length >= MAX_FILES_PER_CALL) skipped.count++;
			else found.push(full);
		}
	}
}

async function resolveFiles(
	cwd: string,
	paths: readonly string[],
): Promise<{ files: string[]; notes: string[] }> {
	const files: string[] = [];
	const notes: string[] = [];
	const skipped = { count: 0 };
	for (const given of paths) {
		const full = path.resolve(cwd, given);
		const stat = await fs.stat(full).catch(() => undefined);
		if (!stat) {
			notes.push(`${given}: no such file or folder.`);
		} else if (stat.isDirectory()) {
			const before = files.length;
			await filesUnder(full, files, skipped);
			if (files.length === before && skipped.count === 0) {
				notes.push(`${given}: no documents or text files inside.`);
			}
		} else if (files.length >= MAX_FILES_PER_CALL) {
			skipped.count++;
		} else {
			files.push(full);
		}
	}
	if (skipped.count > 0) {
		notes.push(
			`${skipped.count} more file(s) were left for another call: one call takes at most ${MAX_FILES_PER_CALL}.`,
		);
	}
	return { files, notes };
}

/**
 * A file as text, with its hash and its fingerprint, and with its pictures
 * when they are asked for.
 *
 * Comparing reads the text alone and is kept for the session. Adding reads
 * the pictures too and is not kept: a scanned book is a picture a page, over
 * a gigabyte decoded, and a few of those held at once is the whole process.
 */
async function readSource(
	file: string,
	config: LibraryToolsConfig,
	library: Library,
	pictures: boolean,
	run?: LibraryImportRun,
): Promise<ReadSource> {
	const stat = await fs.stat(file);
	const key = `${file}:${stat.size}:${stat.mtimeMs}`;
	const cached = pictures ? undefined : readCache.get(key);
	if (cached) return cached;
	const extension = documentExtension(file);
	let document: BookDocument;
	if (DOCUMENT_EXTENSION_SET.has(extension)) {
		document = await readDocumentForBook(file, {
			scratchDir: path.join(library.directory, "scratch"),
			reader: config.documentReader,
			pictures,
			...(run
				? {
						signal: run.signal,
						onProgress: (progress: ReadProgress) =>
							run.progress(file, progress),
						onNote: (line: string) => run.note(file, line),
					}
				: {}),
		});
	} else {
		if (stat.size > MAX_TEXT_FILE_BYTES) {
			throw new Error(
				`it is ${Math.round(stat.size / 1024 / 1024)} MB of text, past the ${MAX_TEXT_FILE_BYTES / 1024 / 1024} MB one file may be`,
			);
		}
		const raw = await fs.readFile(file);
		let data: Buffer;
		try {
			data = isGzip(raw)
				? gunzipSync(raw, { maxOutputLength: MAX_TEXT_FILE_BYTES })
				: raw;
		} catch (error) {
			throw new Error(
				error instanceof RangeError
					? `it is gzipped, and past the ${MAX_TEXT_FILE_BYTES / 1024 / 1024} MB one file may be once unpacked`
					: "it is gzipped, but it could not be unpacked",
			);
		}
		if (data.subarray(0, 8192).includes(0)) {
			throw new Error(
				"it is not a text file or a format the Document Reader reads",
			);
		}
		const markdown = data.toString("utf8");
		const heading = /^#\s+(.+)$/m.exec(markdown.slice(0, 2000))?.[1]?.trim();
		document = {
			markdown,
			format: "text" as BookDocument["format"],
			...(heading ? { title: heading } : {}),
			bytes: stat.size,
			notes: [],
			images: [],
			problems: [],
			release: async () => {},
		};
	}
	if (!document.markdown.trim()) {
		throw new Error(
			`there is no text in it${document.notes.length ? ` (${document.notes.join(" ")})` : ""}`,
		);
	}
	const read: ReadSource = {
		file,
		name: path.basename(file),
		sha256: await sha256OfFile(file),
		document,
		isbn: findIsbn(document.markdown),
		fingerprint: textFingerprint(document.markdown),
		runningHeads: runningHeads(document.markdown),
	};
	if (pictures) return read;
	if (readCache.size > 64) readCache.clear();
	readCache.set(key, read);
	return read;
}

type Verdict = "here" | "same book" | "other version" | "new";

interface Judged {
	verdict: Verdict;
	matches: BookMatch[];
	line: string;
}

function where(catalogue: Catalogue, book: LibraryBook): string {
	if (book.trashedAt) return "in the trash";
	const shelf =
		book.shelfId !== undefined ? catalogue.shelf(book.shelfId) : undefined;
	return shelf ? `on ${shelf.section} / ${shelf.name}` : "in the Library";
}

/** Whether what is about to be added is here already, and as what. */
function judge(
	catalogue: Catalogue,
	input: {
		sha256?: string;
		url?: string;
		title?: string;
		authors?: readonly string[];
		isbn?: string;
		fingerprint?: readonly number[];
		runningHeads?: readonly string[];
	},
	exceptBookId?: number,
): Judged {
	const matches = catalogue
		.findSimilar(input)
		.filter((match) => match.book.id !== exceptBookId)
		.filter((match) => countsAsVersion(match, input.runningHeads));
	if (matches.length === 0) {
		return { verdict: "new", matches, line: "not in the Library." };
	}
	const said = (match: BookMatch) =>
		`#${match.book.id} "${match.book.title}"${match.book.metadata.edition ? ` (${match.book.metadata.edition})` : ""}, ${where(catalogue, match.book)}`;
	const same = matches.find(
		(match) => match.reason === "same file" || match.reason === "same link",
	);
	if (same) {
		return {
			verdict: "here",
			matches,
			line: `ALREADY HERE: the ${same.reason === "same file" ? "same file" : "same link"} is in ${said(same)}.${same.book.trashedAt ? " Restore that book instead of adding it again." : " Skip it."}`,
		};
	}
	const similar = matches
		.filter((match) => match.reason === "similar text")
		.sort((a, b) => (b.similarity ?? 0) - (a.similarity ?? 0))[0];
	if (similar && (similar.similarity ?? 0) >= SAME_TEXT) {
		return {
			verdict: "same book",
			matches,
			// A fingerprint estimate, not a measurement: "about" (rest N7).
			line: `SAME BOOK, another file: about ${Math.round((similar.similarity ?? 0) * 100)}% of its text is in ${said(similar)}. Skip it, or add it to that book as another source if the user wants this format kept too.`,
		};
	}
	const named = matches.find((match) => match.reason !== "similar text");
	const other = similar ?? named;
	return {
		verdict: "other version",
		matches,
		line: `ANOTHER VERSION, it seems: ${matches
			.map(
				(match) =>
					`${match.reason}${match.similarity !== undefined ? ` (about ${Math.round(match.similarity * 100)}% in common)` : ""} with ${said(match)}`,
			)
			.join(
				"; ",
			)}. Ask the user whether to keep both (if_exists "new_version") or to replace ${other ? `#${other.book.id}` : "it"} (if_exists "replace").`,
	};
}

/**
 * What the files of one batch have to do with each other: a folder of ebooks
 * often holds the same book twice, and the Library cannot say so about files
 * it does not hold yet.
 */
/**
 * Whether a match by title or by text is evidence of another version. A
 * shared title with almost no text in common is a coincidence of metadata
 * (every volume of AMD's programmer's manual carries the set's title), and
 * text in common between two documents whose running heads name different
 * documents is reuse, not revision (two processors' references, 77% alike).
 * The same file, link or ISBN always counts, and so does near-identical text.
 */
function countsAsVersion(
	match: BookMatch,
	heads: readonly string[] | undefined,
): boolean {
	if (
		match.reason === "similar text" ||
		match.reason.startsWith("same title")
	) {
		if ((match.similarity ?? 0) >= SAME_TEXT) return true;
		if (sameDocument(heads, match.runningHeads) === false) return false;
	}
	if (match.reason.startsWith("same title")) {
		return (
			match.similarity === undefined || match.similarity >= TITLE_NEEDS_TEXT
		);
	}
	return true;
}

/**
 * How two files read in one batch relate, or undefined when they do not
 * enough to say: by the same rules as a file against the Library.
 */
function batchRelation(one: ReadSource, other: ReadSource): string | undefined {
	if (one.sha256 === other.sha256) return "is the same file as";
	const similarity = fingerprintSimilarity(one.fingerprint, other.fingerprint);
	const percent = Math.round(similarity * 100);
	if (similarity >= SAME_TEXT) {
		return `is the same book (about ${percent}% of the text) as`;
	}
	if (sameDocument(one.runningHeads, other.runningHeads) === false) {
		return undefined;
	}
	if (similarity >= RELATED_TEXT) {
		return `shares about ${percent}% of its text, so is probably another version of,`;
	}
	const sameTitle =
		one.document.title !== undefined &&
		other.document.title !== undefined &&
		normalizeTitle(one.document.title) === normalizeTitle(other.document.title);
	if (sameTitle && similarity >= TITLE_NEEDS_TEXT) {
		return `has the same title as, and about ${percent}% of its text in common with,`;
	}
	return undefined;
}

export function compareBatch(
	sources: readonly ReadSource[],
): Map<string, string[]> {
	const notes = new Map<string, string[]>();
	const note = (file: string, line: string) => {
		notes.set(file, [...(notes.get(file) ?? []), line]);
	};
	for (let a = 0; a < sources.length; a++) {
		for (let b = a + 1; b < sources.length; b++) {
			const one = sources[a];
			const other = sources[b];
			const relation = batchRelation(one, other);
			if (relation) {
				note(one.file, `IN THIS BATCH: ${relation} ${other.name}.`);
				note(other.file, `IN THIS BATCH: ${relation} ${one.name}.`);
			}
		}
	}
	return notes;
}

function metadataFrom(request: Record<string, unknown>): BookMetadata {
	const metadata: BookMetadata = {};
	const authors = strings(request.authors ?? request.author);
	if (authors.length > 0) metadata.authors = authors;
	for (const key of ["edition", "language", "isbn", "publisher"] as const) {
		const value = text(request[key]);
		if (value) metadata[key] = value;
	}
	const year = Number(request.year);
	if (Number.isInteger(year) && year > 0) metadata.year = year;
	const tags = strings(request.tags);
	if (tags.length > 0) metadata.tags = tags;
	const versions = versionsFrom(request.versions);
	if (versions) metadata.versions = versions;
	return metadata;
}

/**
 * \`versions\` as given: an object of software to version. A string such as
 * "Godot 4.x" is read as one entry, the last word being the version.
 */
export function versionsFrom(
	value: unknown,
): Record<string, string> | undefined {
	const out: Record<string, string> = {};
	if (typeof value === "string") {
		const match = value.trim().match(/^(.+?)\s+(\S+)$/);
		if (match) out[match[1].trim()] = match[2];
	} else if (value && typeof value === "object" && !Array.isArray(value)) {
		for (const [name, version] of Object.entries(value)) {
			const v = typeof version === "number" ? String(version) : version;
			if (typeof v === "string" && name.trim() && v.trim()) {
				out[name.trim()] = v.trim();
			}
		}
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

const VERSIONS_SCHEMA = {
	type: "object",
	additionalProperties: { type: "string" },
	description:
		'The version of each piece of software the book is written for, by what its code uses rather than its title: {"Godot": "4.x"}, {"Godot": "3.x, 4.x"}.',
} as const;

/** The one book a reference names, or the reason there is not exactly one. */
function oneBook(
	catalogue: Catalogue,
	reference: string,
	options: { trashed?: boolean } = {},
): LibraryBook | string {
	const found = catalogue.findBooks(reference, options);
	if (found.length === 1) return found[0];
	if (found.length === 0) {
		return `No book "${reference}"${options.trashed ? " in the trash" : " on the shelves"}. list_library shows what is there${options.trashed ? ' (view "trash")' : ""}.`;
	}
	return `${found.length} books are called "${reference}": ${found.map((book) => `#${book.id} (${where(catalogue, book)})`).join(", ")}. Name it by its number.`;
}

/** The shelf to put a book on, made if it does not exist yet. */
function placeFor(
	catalogue: Catalogue,
	request: Record<string, unknown>,
): { shelfId: number; label: string; made: string[] } | string {
	const section = text(request.section);
	const shelf = text(request.shelf);
	if (!shelf) return "Say which `shelf` (and `section`) the book goes on.";
	const existing = resolveShelf(catalogue, shelf, section);
	if (existing) {
		return {
			shelfId: existing.id,
			label: `${existing.section} / ${existing.name}`,
			made: [],
		};
	}
	if (!section) {
		return `No shelf "${shelf}" yet. Give the \`section\` it belongs in and it is made.\n${describeShelves(catalogue)}`;
	}
	const made: string[] = [];
	if (!catalogue.findSection(section)) made.push(`section "${section}"`);
	const inSection = catalogue.ensureSection(section);
	const created = catalogue.ensureShelf(
		inSection.id,
		shelf.split("/").pop() ?? shelf,
	);
	made.push(`shelf "${created.name}"`);
	return {
		shelfId: created.id,
		label: `${inSection.name} / ${created.name}`,
		made,
	};
}

/** How long adding a book waits for a busy embedder before answering. */
const BOOK_HOLD_LIMIT_MS = 10_000;
/** The catch-up running per library, so adding books starts only one. */
const catchingUp = new Map<Library, Promise<unknown>>();
/** The held pacer behind an embed error, wrapped or not. */
function heldError(error: unknown): EmbedHeldError | undefined {
	for (let e: unknown = error; e; e = (e as { cause?: unknown }).cause) {
		if (e instanceof EmbedHeldError) return e;
	}
	return undefined;
}

async function embedNew(
	library: Library,
	config: LibraryToolsConfig,
	collectionIds: readonly number[],
	options: CreateLibraryToolsOptions,
	signal?: AbortSignal,
): Promise<string | undefined> {
	if (!config.embedding) return undefined;
	const embedding = config.embedding;
	// Paced like the Library's own runs, at its priority: unpaced, each book
	// added embedded at full speed beside a GPU benchmark, and started one
	// more catch-up of the whole Library (pandorum, 2026-12-02: Kombustor at
	// 100% and several running). The book gives up after a short hold, so
	// the task answers; the catch-up waits as long as it takes.
	const pacer = (holdLimitMs?: number) =>
		createEmbedPacer(embedding.baseUrl, config.settings.embeddingPriority, {
			model: embedding.model,
			parallel: () => embedding.connections?.perService ?? 1,
			...(embedding.apiKey
				? { headers: { Authorization: `Bearer ${embedding.apiKey}` } }
				: {}),
			...(holdLimitMs !== undefined ? { holdLimitMs } : {}),
		});
	const startCatchUp = () => {
		// One at a time: a second book added meanwhile is in the same catch-up.
		if (catchingUp.has(library)) return;
		const catchUpPacer = pacer();
		const run = library
			.catchUpEmbeddings({
				embedding,
				settings: config.settings,
				pacer: catchUpPacer,
			})
			.catch((error) =>
				options.onError?.("[library] catching up stopped", error),
			)
			.finally(() => {
				catchUpPacer.dispose();
				catchingUp.delete(library);
			});
		catchingUp.set(library, run);
	};
	const bookPacer = pacer(BOOK_HOLD_LIMIT_MS);
	try {
		const embedded = await library.embedPending({
			embedding,
			settings: config.settings,
			collectionIds,
			pacer: bookPacer,
			...(signal ? { signal } : {}),
		});
		// The book first, for the answer; then whatever else is missing
		// vectors for this model, in the background: a model changed since
		// the rest was embedded leaves it all to do, not only this book.
		startCatchUp();
		return embedded.skipped
			? `Not embedded: ${embedded.skipped} Search is by keyword until it is.`
			: `Embedded ${plural(embedded.chunks, "passage")} with ${config.embedding.model}, for search by meaning.`;
	} catch (error) {
		const held = heldError(error);
		if (held) {
			startCatchUp();
			return `Not embedded yet: ${held.message}. The book is searchable by keyword now and is embedded once the embedder is free.`;
		}
		options.onError?.("[library] embedding failed", error);
		return `Embedding stopped (${errorText(error)}). The book is searchable by keyword; the rest is embedded the next time something is added.`;
	} finally {
		bookPacer.dispose();
	}
}

function createLibraryCheckTool(options: CreateLibraryToolsOptions): AgentTool {
	return createTool({
		name: "library_check",
		description:
			"Before adding anything to the Library: read the files (or take the links) and say, for each, whether it is already there. It reports the title, author and ISBN found in each file, and one of: not in the Library; already here (the same file or link); the same book in another file; or another version of a book that is here. Changes nothing. Call it for every file before library_add, and tell the user what it found when it is another version.",
		inputSchema: {
			type: "object",
			properties: {
				paths: {
					type: "array",
					items: { type: "string" },
					description:
						"Files or folders to check, absolute or relative to the workspace.",
				},
				links: {
					type: "array",
					items: { type: "string" },
					description: "Web links to check.",
				},
				title: {
					type: "string",
					description: "A title to look for, when there is no file yet.",
				},
			},
		},
		readOnly: true,
		timeoutMs: LONG_CALL_MS,
		retryable: false,
		execute: async (input: unknown, context): Promise<string> => {
			const config = activeConfig(options);
			if (!config) return LIBRARY_OFF;
			const request = (input ?? {}) as Record<string, unknown>;
			const library = options.library ?? sharedLibrary();
			const catalogue = library.catalogue;
			const paths = strings(request.paths ?? request.path);
			const links = strings(request.links);
			const title = text(request.title);
			if (paths.length === 0 && links.length === 0 && !title) {
				return "`library_check` needs `paths`, `links` or a `title`.";
			}
			const lines: string[] = [];
			const { files, notes } = await resolveFiles(options.cwd, paths);
			lines.push(...notes);
			const read: ReadSource[] = [];
			const unread = new Map<string, string>();
			const run = new LibraryImportRun(
				`Checking ${plural(files.length, "file")}`,
				files,
				context,
				options.log,
			);
			try {
				for (const file of files) {
					if (run.isCancelled) break;
					run.start(file);
					try {
						const source = await run.guard(
							readSource(file, config, library, false, run),
						);
						read.push(source);
						// Compared, not imported: the pages past the recognition
						// limit of a comparison are not a loss. Anything else that
						// could not be read is said.
						run.done(
							file,
							readOutcome(source),
							source.document.problems.filter(
								(problem) => !/past the \d+ pages recognized/.test(problem),
							),
						);
					} catch (error) {
						if (run.isCancelled) break;
						unread.set(file, errorText(error));
						run.fail(file, errorText(error));
					}
				}
				if (run.isCancelled) throw run.cancellation();
			} finally {
				run.close();
			}
			const batch = compareBatch(read);
			for (const file of files) {
				const source = read.find((entry) => entry.file === file);
				if (!source) {
					if (unread.has(file)) {
						lines.push(file, `  could not be read: ${unread.get(file)}`);
					}
					continue;
				}
				const judged = judge(catalogue, {
					sha256: source.sha256,
					title: source.document.title,
					authors: source.document.author ? [source.document.author] : [],
					isbn: source.isbn,
					fingerprint: source.fingerprint,
					runningHeads: source.runningHeads,
				});
				const words = source.document.markdown.split(/\s+/).length;
				lines.push(
					file,
					`  ${[
						source.document.title
							? `title "${source.document.title}"`
							: "no title in the file",
						source.document.author ? `by ${source.document.author}` : undefined,
						source.isbn ? `ISBN ${source.isbn}` : undefined,
						`${words.toLocaleString("en-US")} words`,
					]
						.filter(Boolean)
						.join(", ")}`,
					`  ${judged.line}`,
					...(batch.get(file) ?? []).map((line) => `  ${line}`),
					...source.document.notes.map((note) => `  ${note}`),
				);
			}
			if (batch.size > 0) {
				lines.push(
					"Files that are the same book go in one library_add call, as its sources, or only one of them is added. Files that are versions of one book are the user's to decide on: ask before adding more than one.",
				);
			}
			for (const link of links) {
				lines.push(link, `  ${judge(catalogue, { url: link }).line}`);
			}
			if (title) {
				lines.push(`"${title}"`, `  ${judge(catalogue, { title }).line}`);
			}
			if (files.length > 0) lines.push("", ...run.report());
			return lines.join("\n");
		},
	});
}

function createLibraryAddTool(options: CreateLibraryToolsOptions): AgentTool {
	return createTool({
		name: "library_add",
		description: `Add one book to the Library from files: text and markdown as they are, and ${[...new Set(DOCUMENT_EXTENSIONS.map((extension) => extension.slice(1)))].slice(0, 10).join(", ")} and the other formats the Document Reader reads. One call is one book; several files in a call are that book's sources (its volumes, or the same book in two formats). Give a new book its title, a description of two or three sentences, and the section and shelf it belongs on (made if they do not exist). Or name an existing \`book\` to add the files to it. The files are copied into the Library, their pictures taken out and described. If the book looks like one already there, nothing is added and you are told why: ask the user, then call again with if_exists.`,
		inputSchema: {
			type: "object",
			properties: {
				paths: {
					type: "array",
					items: { type: "string" },
					description:
						"The book's files, absolute or relative to the workspace.",
				},
				book: {
					type: "string",
					description:
						"An existing book, by title or number (#12), to add the files to. Leave out for a new book.",
				},
				title: { type: "string", description: "The new book's title." },
				description: {
					type: "string",
					description:
						"What the book is and what it covers, in two or three sentences.",
				},
				section: {
					type: "string",
					description: "The section its shelf is in.",
				},
				shelf: { type: "string", description: "The shelf it goes on." },
				authors: { type: "array", items: { type: "string" } },
				edition: { type: "string", description: 'Such as "2nd" or "v4.3".' },
				year: { type: "integer" },
				language: { type: "string" },
				isbn: { type: "string" },
				publisher: { type: "string" },
				versions: VERSIONS_SCHEMA,
				tags: { type: "array", items: { type: "string" } },
				if_exists: {
					type: "string",
					enum: ["stop", "new_version", "replace", "add_anyway"],
					description:
						'What to do when it looks like a book already there. "stop" (the default) adds nothing and reports. "new_version" keeps both. "replace" moves the old one to the trash. "add_anyway" adds it regardless. Only after the user has said which.',
				},
			},
			required: ["paths"],
		},
		timeoutMs: LONG_CALL_MS,
		retryable: false,
		execute: (input: unknown, context): Promise<string> =>
			addBook(
				options,
				(input ?? {}) as Record<string, unknown>,
				context,
				false,
			),
	});
}

/**
 * Add a book: the work of \`library_add\`, and of the Library panel's Import.
 *
 * From the panel no one names the book or writes its description, so its
 * title is the one the file gives and its description is left for the
 * librarian; a book that looks like one already there is still refused.
 */
async function addBook(
	options: CreateLibraryToolsOptions,
	request: Record<string, unknown>,
	context: AgentToolContext | undefined,
	fromPanel: boolean,
): Promise<string> {
	const config = activeConfig(options);
	if (!config) return LIBRARY_OFF;
	const library = options.library ?? sharedLibrary();
	const catalogue = library.catalogue;
	const paths = strings(request.paths ?? request.path);
	if (paths.length === 0) {
		return "`library_add` needs `paths`: the book's files.";
	}
	const ifExists = text(request.if_exists) || "stop";
	const bookReference = text(request.book);
	let target: LibraryBook | undefined;
	if (bookReference) {
		const found = oneBook(catalogue, bookReference);
		if (typeof found === "string") return found;
		target = found;
	} else if (!fromPanel) {
		if (!text(request.title)) {
			return "A new book needs a `title`. Or name an existing `book` to add the files to.";
		}
		if (!text(request.description)) {
			return "A new book needs a `description`: what it is and what it covers, in two or three sentences.";
		}
	}

	const { files, notes } = await resolveFiles(options.cwd, paths);
	const lines = [...notes];
	const read: Awaited<ReturnType<typeof readSource>>[] = [];
	const run = new LibraryImportRun(
		`Adding ${plural(files.length, "file")}`,
		files,
		context,
		options.log,
	);
	try {
		for (const file of files) {
			if (run.isCancelled) break;
			run.start(file);
			try {
				const source = await run.guard(
					readSource(file, config, library, true, run),
				);
				read.push(source);
				// Read, and not yet in the Library.
				run.stage(file, "read, waiting to be added");
			} catch (error) {
				if (run.isCancelled) break;
				lines.push(`${file}: not read, ${errorText(error)}`);
				run.fail(file, errorText(error));
			}
		}
		if (run.isCancelled) {
			throw run.cancellation(["Nothing was added to the Library."]);
		}
		if (read.length === 0) {
			return [
				"Nothing was added: no file could be read.",
				...lines,
				"",
				...run.report(),
			].join("\n");
		}

		// From the panel nobody has named the book: it is named by itself.
		const title = text(request.title) || (fromPanel ? titleOf(read[0]) : "");

		// Files that are versions of one work are not put in one book
		// unasked: which to keep, and whether together, is the user's.
		if (ifExists === "stop") {
			const versions: string[] = [];
			for (let a = 0; a < read.length; a++) {
				for (let b = a + 1; b < read.length; b++) {
					const similarity = fingerprintSimilarity(
						read[a].fingerprint,
						read[b].fingerprint,
					);
					if (
						read[a].sha256 !== read[b].sha256 &&
						similarity >= RELATED_TEXT &&
						similarity < SAME_TEXT &&
						sameDocument(read[a].runningHeads, read[b].runningHeads) !== false
					) {
						versions.push(
							`${read[a].name} and ${read[b].name} share about ${Math.round(similarity * 100)}% of their text`,
						);
					}
				}
			}
			if (versions.length > 0) {
				return [
					"Nothing was added. These files look like different versions of one work, not one book in several formats:",
					...versions.map((line) => `- ${line}`),
					'Tell the user and ask: keep them as separate books (one library_add call each, the second with if_exists "new_version"), keep only one, or put them together in this one book (call again with if_exists "add_anyway").',
				].join("\n");
			}
		}

		// Is it here already. Each file is judged, and the book by its title.
		const metadata = metadataFrom(request);
		const judgedFiles = read.map((source) => ({
			source,
			judged: judge(
				catalogue,
				{
					sha256: source.sha256,
					isbn: metadata.isbn ?? source.isbn,
					title: target ? undefined : title,
					authors: metadata.authors,
					fingerprint: source.fingerprint,
					runningHeads: source.runningHeads,
				},
				target?.id,
			),
		}));
		const here = judgedFiles.filter((entry) => entry.judged.verdict === "here");
		const doubtful = judgedFiles.filter(
			(entry) =>
				entry.judged.verdict === "same book" ||
				entry.judged.verdict === "other version",
		);
		if (ifExists !== "add_anyway" && here.length === judgedFiles.length) {
			return [
				"Nothing was added: every file is already in the Library.",
				...here.map((entry) => `${entry.source.file}: ${entry.judged.line}`),
			].join("\n");
		}
		if (doubtful.length > 0 && ifExists === "stop") {
			return [
				"Nothing was added. This looks like a book the Library already has:",
				...doubtful.map(
					(entry) => `${entry.source.file}: ${entry.judged.line}`,
				),
				...here.map((entry) => `${entry.source.file}: ${entry.judged.line}`),
				fromPanel
					? "To keep both, or to replace the old one, ask the librarian in a chat to add it."
					: 'Tell the user what was found and ask: keep both (call again with if_exists "new_version"), replace the old one (if_exists "replace"), or leave it.',
			].join("\n");
		}

		const made: string[] = [];
		const replaced: LibraryBook[] = [];
		if (!target) {
			const place = placeFor(catalogue, request);
			if (typeof place === "string") return place;
			made.push(...place.made);
			const older = [
				...new Map(
					doubtful
						.flatMap((entry) => entry.judged.matches)
						.filter((match) => !match.book.trashedAt)
						.map((match) => [match.book.id, match.book]),
				).values(),
			];
			if (ifExists === "new_version" && older.length > 0) {
				metadata.versionOf = older.map((book) => ({
					uid: book.uid,
					title: book.title,
					...(book.metadata.edition ? { edition: book.metadata.edition } : {}),
				}));
			}
			if (ifExists === "replace") {
				for (const book of older) {
					catalogue.trashBook(book.id);
					replaced.push(book);
				}
			}
			const first = read[0];
			if (!metadata.authors && first.document.author) {
				metadata.authors = [first.document.author];
			}
			if (!metadata.isbn && first.isbn) metadata.isbn = first.isbn;
			target = catalogue.createBook({
				shelfId: place.shelfId,
				title,
				description: text(request.description),
				metadata,
			});
			lines.push(
				`New book ${describeBookLine(target).split(":")[0]} on ${place.label}${made.length ? ` (made ${made.join(" and ")})` : ""}.`,
			);
		}

		const describe =
			config.settings.describeImages && config.settings.describeImagesLimit > 0
				? await options.getDescribeImages?.()
				: undefined;
		let added = 0;
		let passages = 0;
		let pictures = 0;
		let described = 0;
		let undescribed = 0;
		for (const { source, judged } of judgedFiles) {
			if (run.isCancelled) break;
			if (judged.verdict === "here" && ifExists !== "add_anyway") {
				lines.push(`${source.name}: left out. ${judged.line}`);
				run.done(source.file, "left out, it is already in the Library");
				continue;
			}
			try {
				const leftOut = [...source.document.problems];
				if (source.document.images.length > 0) {
					if (describe) {
						run.stage(
							source.file,
							`describing ${plural(Math.min(source.document.images.length, config.settings.describeImagesLimit), "picture")}`,
						);
						const result = await run.guard(
							describeBookPictures(source.document, describe, {
								documentName: source.name,
								limit: config.settings.describeImagesLimit,
							}),
						);
						described += result.described;
						undescribed += result.candidates - result.described;
						if (result.candidates > result.described) {
							leftOut.push(
								`${result.candidates - result.described} of ${plural(result.candidates, "picture")} got no description from the vision model`,
							);
						}
					} else {
						undescribed += source.document.images.length;
					}
				}
				run.stage(source.file, "adding to the book");
				const result = await catalogue.addSource(
					target.id,
					{
						kind: "file",
						name: source.name,
						path: source.file,
						text: source.document.markdown,
						title: source.document.title,
						metadata: {
							format: source.document.format,
							...(source.document.author
								? { author: source.document.author }
								: {}),
							...(source.isbn ? { isbn: source.isbn } : {}),
						},
						images: source.document.images,
					},
					config.settings,
				);
				if (result.outcome === "unchanged") {
					lines.push(`${source.name}: already a source of this book.`);
					run.done(source.file, "already a source of this book");
					continue;
				}
				added++;
				passages += result.passages;
				pictures += result.images;
				run.done(
					source.file,
					`added, ${readOutcome(source)}, ${plural(result.passages, "passage")}${result.images ? `, ${plural(result.images, "picture")}` : ""}`,
					leftOut,
				);
				lines.push(
					`${source.name}: added as source ${result.source.id}, ${plural(result.passages, "passage")}${result.images ? `, ${plural(result.images, "picture")}` : ""}${source.document.notes.length ? `. ${source.document.notes.join(" ")}` : ""}`,
				);
			} catch (error) {
				if (run.isCancelled) break;
				lines.push(`${source.name}: not added, ${errorText(error)}`);
				run.fail(source.file, `not added, ${errorText(error)}`);
			}
		}
		if (run.isCancelled) {
			throw run.cancellation([
				added > 0
					? `"${target.title}" (#${target.id}) is in the Library with ${plural(added, "source")} of the ${plural(judgedFiles.length, "file")}; the rest are not in it. Remove the book with library_organize delete_book if it should not stay half added.`
					: `"${target.title}" (#${target.id}) was made and has no source from this call.`,
			]);
		}
		const summary = [
			`"${target.title}" (#${target.id}): ${plural(added, "source")} added, ${plural(passages, "passage")}, searchable by keyword now.`,
		];
		if (pictures > 0) {
			summary.push(
				describe
					? `${plural(pictures, "picture")} kept, ${described} described${undescribed > 0 ? `; ${undescribed} have no description` : ""}.`
					: `${plural(pictures, "picture")} kept, none described: ${config.settings.describeImages ? (fromPanel ? "no model that reads images is set (Settings > Library, or the Vision tab)" : "no model that reads images is set (Settings > Library, or the Vision tab) and this conversation's model is not reported as reading images") : "describing pictures is turned off in Settings > Library"}.`,
			);
		}
		for (const book of replaced) {
			summary.push(
				`Replaced #${book.id} "${book.title}", which is in the trash for ${TRASH_DAYS} days.`,
			);
		}
		if (added > 0) {
			const embedded = await embedNew(
				library,
				config,
				[target.collectionId],
				options,
				context?.signal,
			);
			if (embedded) summary.push(embedded);
		}
		return [...summary, ...lines, "", ...run.report()].join("\n");
	} finally {
		// The pictures were held on disk until filed; filed or not, they go.
		await Promise.all(read.map((source) => source.document.release()));
		run.close();
	}
}

/** A book's title from its file: its own metadata, or its name. */
function titleOf(source: ReadSource): string {
	const own = source.document.title?.trim();
	if (own) return own;
	const name = source.name.replace(/\.gz$/i, "");
	const stem = name.slice(0, name.length - path.extname(name).length) || name;
	return stem.replace(/[._]+/g, " ").trim() || name;
}

/**
 * What the panel's Import offers to open, without the dot: every file a book
 * is read from, gzipped or not, and the Library's own export.
 */
export const LIBRARY_IMPORT_EXTENSIONS: readonly string[] = [
	...new Set(
		[...TEXT_EXTENSIONS, ...DOCUMENT_EXTENSIONS].map((extension) =>
			extension.slice(1),
		),
	),
	"gz",
];

/** Where a book added from the panel goes when no shelf is open. */
export const PANEL_IMPORT_PLACE = { section: "Unsorted", shelf: "Imported" };

/**
 * Add one file to the Library as a book, from the Library panel: on the
 * shelf the panel has open, or on Unsorted / Imported, made when missing.
 * Resolves with what to tell the user.
 */
export async function addBookFromPanel(
	options: CreateLibraryToolsOptions,
	file: string,
	place: { shelfId?: number } = {},
): Promise<string> {
	if (!activeConfig(options)) {
		return "The Library is turned off: turn it on in Settings > Library first.";
	}
	const library = options.library ?? sharedLibrary();
	const open =
		place.shelfId !== undefined
			? library.catalogue.shelf(place.shelfId)
			: undefined;
	return addBook(
		options,
		{
			paths: [file],
			...(open
				? { section: open.section, shelf: open.name }
				: PANEL_IMPORT_PLACE),
		},
		undefined,
		true,
	);
}

/** A picture too small to be one: a rule, a bullet, an icon. */
const DESCRIBE_MIN_SIDE = 48;

/**
 * Describe the pictures of a book that is already in the Library.
 *
 * A book added with no vision model set has its pictures and no words for
 * them. They are in its folder, so the model is asked about each one there,
 * and what it says goes where adding would have put it: with the picture,
 * and into the text beside the picture's link, which is indexed again.
 */
async function describeBookPicturesLater(
	options: CreateLibraryToolsOptions,
	config: LibraryToolsConfig,
	library: Library,
	request: Record<string, unknown>,
	context: AgentToolContext | undefined,
): Promise<string> {
	const catalogue = library.catalogue;
	const book = oneBook(catalogue, text(request.book));
	if (typeof book === "string") return book;
	const describe = await options.getDescribeImages?.();
	if (!describe) {
		return "No model that reads images is available, so no picture can be described: none is set in Settings > Library (the profile whose model describes pictures) or on the Vision tab, and the model of this conversation is not reported as reading images. Nothing was changed.";
	}
	const sources = catalogue.sources(book.id);
	const directory = catalogue.bookDirectory(book);
	const all = catalogue.images(book.id);
	const waiting = all.filter(
		(image) =>
			!image.described &&
			VIEWABLE_MEDIA_TYPES.has(image.mediaType) &&
			!(
				image.width &&
				image.height &&
				image.width < DESCRIBE_MIN_SIDE &&
				image.height < DESCRIBE_MIN_SIDE
			),
	);
	const have = all.filter((image) => image.described).length;
	if (waiting.length === 0) {
		return `"${book.title}" (#${book.id}) has ${plural(all.length, "picture")}, ${have} described, and none left that can be: the rest are too small to be pictures or in a format the model cannot be shown.`;
	}
	const asked = Number(request.limit);
	const limit =
		Number.isFinite(asked) && asked > 0
			? Math.round(asked)
			: Math.max(1, config.settings.describeImagesLimit);
	const chosen = waiting.slice(0, limit);
	const bySource = new Map<number, typeof chosen>();
	for (const image of chosen) {
		bySource.set(image.sourceId, [
			...(bySource.get(image.sourceId) ?? []),
			image,
		]);
	}
	const label = (id: string) =>
		sources.find((source) => String(source.id) === id)?.name ?? `source ${id}`;
	const run = new LibraryImportRun(
		`Describing ${plural(chosen.length, "picture")} of "${book.title}"`,
		[...bySource.keys()].map(String),
		context,
		options.log,
		label,
	);
	let described = 0;
	let passages = 0;
	try {
		for (const [sourceId, images] of bySource) {
			if (run.isCancelled) break;
			const key = String(sourceId);
			run.start(key);
			const done: { imageId: number; description: string; alt: string }[] = [];
			const leftOut: string[] = [];
			let number = 0;
			for (const image of images) {
				if (run.isCancelled) break;
				number++;
				run.stage(
					key,
					`describing picture ${number} of ${images.length}${image.origin ? ` (${image.origin})` : ""}`,
				);
				try {
					const data = await fs.readFile(path.join(directory, image.file));
					// Its caption in the book, when it has one: the model is told
					// it, and it stays in front of what the model says.
					// "Image", "Figure 3": what a converter writes when the book
					// gave the picture no words. Not a caption.
					const given = image.description?.trim();
					const caption =
						given &&
						!/^(image|img|picture|pic|figure|fig|photo|cover|graphic|illustration)\.?\s*[\d.-]*$/i.test(
							given,
						)
							? given
							: undefined;
					const description = await run.guard(
						describePicture(
							describe,
							{
								link: image.file,
								mediaType: image.mediaType,
								data,
								source: [
									image.origin,
									caption ? `captioned "${caption.slice(0, 200)}"` : undefined,
								]
									.filter(Boolean)
									.join(", "),
							},
							label(key),
						),
					);
					if (description) {
						const said = altTextOf(description);
						done.push({
							imageId: image.id,
							description:
								caption && !description.includes(caption)
									? `${caption}\n\n${description}`
									: description,
							alt:
								caption && !said.includes(caption)
									? `${altTextOf(caption)} — ${said}`
									: said,
						});
					} else {
						leftOut.push(
							`${image.file}${image.origin ? ` (${image.origin})` : ""}: the vision model gave no description`,
						);
					}
				} catch (error) {
					if (run.isCancelled) break;
					leftOut.push(
						`${image.file}${image.origin ? ` (${image.origin})` : ""}: ${errorText(error)}`,
					);
				}
			}
			// What was described is kept, whether or not the call goes on.
			if (done.length > 0) {
				run.stage(key, "writing the descriptions into its text");
				const result = await catalogue.describeSourceImages(
					sourceId,
					done,
					config.settings,
				);
				described += result.described;
				passages += result.passages;
			}
			if (run.isCancelled) break;
			run.done(
				key,
				`${done.length} of ${plural(images.length, "picture")} described`,
				leftOut,
			);
		}
		const left = waiting.length - described;
		const summary = [
			`"${book.title}" (#${book.id}): ${plural(described, "picture")} described${passages ? `, its text indexed again as ${plural(passages, "passage")}` : ""}. ${left > 0 ? `${left} more have no description yet: call describe_pictures again to go on.` : "Every picture that can be described now is."}`,
		];
		if (run.isCancelled) {
			throw run.cancellation([
				`${plural(described, "description")} from this call are kept; ${left} pictures of the book still have none.`,
			]);
		}
		if (described > 0) {
			const embedded = await embedNew(
				library,
				config,
				[book.collectionId],
				options,
				run.signal,
			);
			if (embedded) summary.push(embedded);
		}
		return [...summary, "", ...run.report()].join("\n");
	} finally {
		run.close();
	}
}

function createLibraryOrganizeTool(
	options: CreateLibraryToolsOptions,
): AgentTool {
	return createTool({
		name: "library_organize",
		description: `Reorganise the Library: sections, shelves and the books on them. One action a call.
- create_section (section, description) · update_section (section, name?, description?) · delete_section (section)
- create_shelf (section, shelf, description) · update_shelf (shelf, name?, description?, to_section?) · delete_shelf (shelf)
- move_book (book, shelf, section?) · update_book (book, title?, description?, authors?, edition?, year?, language?, isbn?, publisher?, tags?, versions?) · delete_book (book) · restore_book (book, shelf?)
- merge_books (book, into): every source of \`book\` moves into \`into\`
- remove_source (source) · restore_source (source): by the source number list_library gives for a book
- describe_pictures (book, limit?): has the vision model describe the pictures of a book that have no description yet, and puts the descriptions into the book's text so they are found by search. The book is not read again: its pictures are already kept. Call it again to go on where it stopped
Nothing here is final: a deleted book, the books of a deleted shelf or section, and a removed source go to the trash for ${TRASH_DAYS} days, where restore_book and restore_source find them. Emptying the trash is the user's, in Settings.`,
		inputSchema: {
			type: "object",
			properties: {
				action: {
					type: "string",
					enum: [
						"create_section",
						"update_section",
						"delete_section",
						"create_shelf",
						"update_shelf",
						"delete_shelf",
						"move_book",
						"update_book",
						"delete_book",
						"restore_book",
						"merge_books",
						"remove_source",
						"restore_source",
						"describe_pictures",
					],
				},
				section: { type: "string" },
				shelf: {
					type: "string",
					description: 'A shelf, as "Section / Shelf" or its name.',
				},
				book: {
					type: "string",
					description: "A book, by title or number (#12).",
				},
				into: {
					type: "string",
					description: "merge_books: the book that receives.",
				},
				source: { type: "integer", description: "A source's number." },
				limit: {
					type: "integer",
					description:
						"describe_pictures: how many pictures to describe in this call. Each is one request to the vision model.",
				},
				name: { type: "string", description: "The new name." },
				to_section: {
					type: "string",
					description: "update_shelf: the section to move it to.",
				},
				title: { type: "string" },
				description: { type: "string" },
				authors: { type: "array", items: { type: "string" } },
				edition: { type: "string" },
				year: { type: "integer" },
				language: { type: "string" },
				isbn: { type: "string" },
				publisher: { type: "string" },
				versions: VERSIONS_SCHEMA,
				tags: { type: "array", items: { type: "string" } },
			},
			required: ["action"],
		},
		timeoutMs: LONG_CALL_MS,
		retryable: false,
		execute: async (input: unknown, context): Promise<string> => {
			const config = activeConfig(options);
			if (!config) return LIBRARY_OFF;
			const request = (input ?? {}) as Record<string, unknown>;
			const library = options.library ?? sharedLibrary();
			const catalogue = library.catalogue;
			const action = text(request.action);
			if (action === "describe_pictures") {
				return describeBookPicturesLater(
					options,
					config,
					library,
					request,
					context,
				);
			}
			const sectionName = text(request.section);
			const shelfName = text(request.shelf);
			const section = () => {
				if (!sectionName) return "Say which `section`.";
				return (
					catalogue.findSection(sectionName) ??
					`No section "${sectionName}".\n${describeShelves(catalogue)}`
				);
			};
			const shelf = () => {
				if (!shelfName) return "Say which `shelf`.";
				return (
					resolveShelf(catalogue, shelfName, sectionName) ??
					`No shelf "${shelfName}", or more than one of that name: say "Section / Shelf".\n${describeShelves(catalogue)}`
				);
			};
			try {
				switch (action) {
					case "create_section": {
						if (!sectionName) return "Say the `section`'s name.";
						const existed = catalogue.findSection(sectionName);
						const made = catalogue.ensureSection(
							sectionName,
							text(request.description),
						);
						return existed
							? `Section "${made.name}" is already there.`
							: `Section "${made.name}" made.`;
					}
					case "update_section": {
						const found = section();
						if (typeof found === "string") return found;
						catalogue.updateSection(found.id, {
							...(text(request.name) ? { name: text(request.name) } : {}),
							...(typeof request.description === "string"
								? { description: request.description }
								: {}),
						});
						return `Section "${found.name}" is now "${text(request.name) || found.name}"${typeof request.description === "string" ? ", with its new description" : ""}.`;
					}
					case "delete_section": {
						const found = section();
						if (typeof found === "string") return found;
						const trashed = catalogue.deleteSection(found.id);
						return `Section "${found.name}" and its ${plural(found.shelves.length, "shelf", "shelves")} removed. ${plural(trashed, "book")} moved to the trash, kept ${TRASH_DAYS} days.`;
					}
					case "create_shelf": {
						if (!shelfName) return "Say the `shelf`'s name.";
						if (!sectionName) return "Say which `section` the shelf goes in.";
						const inSection = catalogue.ensureSection(sectionName);
						const made = catalogue.ensureShelf(
							inSection.id,
							shelfName,
							text(request.description),
						);
						return `Shelf ${inSection.name} / ${made.name} is there.`;
					}
					case "update_shelf": {
						const found = shelf();
						if (typeof found === "string") return found;
						const destination = text(request.to_section);
						const toSection = destination
							? catalogue.ensureSection(destination)
							: undefined;
						catalogue.updateShelf(found.id, {
							...(text(request.name) ? { name: text(request.name) } : {}),
							...(typeof request.description === "string"
								? { description: request.description }
								: {}),
							...(toSection ? { sectionId: toSection.id } : {}),
						});
						const now = catalogue.shelf(found.id);
						return `Shelf ${found.section} / ${found.name} is now ${now?.section} / ${now?.name}.`;
					}
					case "delete_shelf": {
						const found = shelf();
						if (typeof found === "string") return found;
						const trashed = catalogue.deleteShelf(found.id);
						return `Shelf ${found.section} / ${found.name} removed. ${plural(trashed, "book")} moved to the trash, kept ${TRASH_DAYS} days.`;
					}
					case "move_book": {
						const book = oneBook(catalogue, text(request.book));
						if (typeof book === "string") return book;
						const place = placeFor(catalogue, request);
						if (typeof place === "string") return place;
						catalogue.updateBook(book.id, { shelfId: place.shelfId });
						return `"${book.title}" is now on ${place.label}${place.made.length ? ` (made ${place.made.join(" and ")})` : ""}.`;
					}
					case "update_book": {
						const book = oneBook(catalogue, text(request.book));
						if (typeof book === "string") return book;
						const updated = catalogue.updateBook(book.id, {
							...(text(request.title) ? { title: text(request.title) } : {}),
							...(typeof request.description === "string"
								? { description: request.description }
								: {}),
							metadata: metadataFrom(request),
						});
						return describeBook(catalogue, updated);
					}
					case "delete_book": {
						const book = oneBook(catalogue, text(request.book));
						if (typeof book === "string") return book;
						catalogue.trashBook(book.id);
						return `"${book.title}" (#${book.id}) is in the trash, kept ${TRASH_DAYS} days. restore_book brings it back.`;
					}
					case "restore_book": {
						const book = oneBook(catalogue, text(request.book), {
							trashed: true,
						});
						if (typeof book === "string") return book;
						let shelfId: number | undefined;
						if (shelfName) {
							const place = placeFor(catalogue, request);
							if (typeof place === "string") return place;
							shelfId = place.shelfId;
						}
						const restored = catalogue.restoreBook(book.id, shelfId);
						const at = catalogue.shelf(restored.shelfId ?? -1);
						return `"${restored.title}" is back on ${at?.section} / ${at?.name}.`;
					}
					case "merge_books": {
						const from = oneBook(catalogue, text(request.book));
						if (typeof from === "string") return from;
						const into = oneBook(catalogue, text(request.into));
						if (typeof into === "string") return into;
						const merged = await catalogue.mergeBooks(
							from.id,
							into.id,
							config.settings,
						);
						return `${plural(merged.moved, "source")} of "${from.title}" moved into "${into.title}"${merged.alreadyThere ? `; ${merged.alreadyThere} were already there` : ""}. "${from.title}" is in the trash, kept ${TRASH_DAYS} days.`;
					}
					case "remove_source": {
						const source = catalogue.source(Number(request.source));
						if (!source)
							return "No such source. list_library with a `book` gives their numbers.";
						await catalogue.removeSource(source.id);
						return `Source ${source.id} (${source.url ?? source.name}) taken out of its book, kept ${TRASH_DAYS} days. restore_source brings it back.`;
					}
					case "restore_source": {
						const source = catalogue.source(Number(request.source));
						if (!source) return "No such source.";
						await catalogue.restoreSource(source.id, config.settings);
						return `Source ${source.id} (${source.url ?? source.name}) is back in its book.`;
					}
					default:
						return `No action "${action}". See the tool's description for the actions.`;
				}
			} catch (error) {
				return `Not done: ${errorText(error)}`;
			}
		},
	});
}

function createLibraryTransferTool(
	options: CreateLibraryToolsOptions,
): AgentTool {
	return createTool({
		name: "library_transfer",
		description:
			'Export or import the Library. "export" writes the whole Library, or one section, shelf or book, to a file: the books\' own files, their text, pictures and descriptions, and where each stood. "import" reads such a file in: sections and shelves are made where missing, and a book already here is left alone unless `existing` says otherwise.',
		inputSchema: {
			type: "object",
			properties: {
				action: { type: "string", enum: ["export", "import"] },
				file: {
					type: "string",
					description:
						"The file to write or read, absolute or relative to the workspace. Export names it `.library.tar.gz` when left out.",
				},
				section: { type: "string", description: "export: only this section." },
				shelf: {
					type: "string",
					description:
						"export: only this shelf. import: put every book on this shelf.",
				},
				book: { type: "string", description: "export: only this book." },
				existing: {
					type: "string",
					enum: ["skip", "replace", "copy"],
					description:
						'import: a book already here is left ("skip", the default), replaced, or brought in beside it as a copy.',
				},
			},
			required: ["action"],
		},
		timeoutMs: LONG_CALL_MS,
		retryable: false,
		execute: async (input: unknown): Promise<string> => {
			const config = activeConfig(options);
			if (!config) return LIBRARY_OFF;
			const request = (input ?? {}) as Record<string, unknown>;
			const library = options.library ?? sharedLibrary();
			const catalogue = library.catalogue;
			const action = text(request.action);
			try {
				if (action === "export") {
					let scope: Parameters<Catalogue["export"]>[0] = { library: true };
					let stem = "library";
					if (text(request.book)) {
						const book = oneBook(catalogue, text(request.book));
						if (typeof book === "string") return book;
						scope = { bookId: book.id };
						stem = book.title;
					} else if (text(request.shelf)) {
						const shelf = resolveShelf(
							catalogue,
							text(request.shelf),
							text(request.section),
						);
						if (!shelf)
							return `No shelf "${text(request.shelf)}".\n${describeShelves(catalogue)}`;
						scope = { shelfId: shelf.id };
						stem = shelf.name;
					} else if (text(request.section)) {
						const section = catalogue.findSection(text(request.section));
						if (!section)
							return `No section "${text(request.section)}".\n${describeShelves(catalogue)}`;
						scope = { sectionId: section.id };
						stem = section.name;
					}
					const file = path.resolve(
						options.cwd,
						text(request.file) ||
							`${stem.replace(/[^\p{L}\p{N}._-]+/gu, "-").replace(/^-+|-+$/g, "") || "library"}.library.tar.gz`,
					);
					await fs.mkdir(path.dirname(file), { recursive: true });
					const result = await catalogue.export(scope, file);
					return `Exported ${plural(result.books, "book")} (${plural(result.files, "file")}, ${(result.bytes / 1024 / 1024).toFixed(1)} MB) to ${result.file}. Vectors are not in it; they are made again where it is imported.`;
				}
				if (action === "import") {
					if (!text(request.file)) return "`import` needs the `file` to read.";
					const file = path.resolve(options.cwd, text(request.file));
					let shelfId: number | undefined;
					if (text(request.shelf)) {
						const place = placeFor(catalogue, request);
						if (typeof place === "string") return place;
						shelfId = place.shelfId;
					}
					const existing = text(request.existing);
					const result = await catalogue.import(file, {
						settings: config.settings,
						...(shelfId !== undefined ? { shelfId } : {}),
						...(existing === "replace" || existing === "copy"
							? { existing }
							: {}),
					});
					const lines = [
						`Imported ${plural(result.imported.length, "book")}${result.skipped.length ? `, left ${result.skipped.length} out` : ""}.`,
						...result.imported.map(
							(book) => `- "${book.title}" on ${book.section} / ${book.shelf}`,
						),
						...result.skipped.map(
							(book) => `- "${book.title}" left out: ${book.reason}`,
						),
					];
					if (result.imported.length > 0) {
						const embedded = await embedNew(
							library,
							config,
							catalogue.searchableCollections(),
							options,
						);
						if (embedded) lines.push(embedded);
					}
					return lines.join("\n");
				}
				return 'Say `action`: "export" or "import".';
			} catch (error) {
				options.onError?.(`[library] ${action} failed`, error);
				return `Not done: ${errorText(error)}`;
			}
		},
	});
}

/** The librarian's `web_scrape`: look, to choose what a book is made from. */
function createLibrarianWebScrapeTool(
	options: CreateLibraryToolsOptions,
): AgentTool {
	return createWebScrapeTool({
		cwd: options.cwd,
		getScrape: () => activeConfig(options)?.scrape,
		unavailable: () => (activeConfig(options) ? undefined : LIBRARY_OFF),
		...(options.onError ? { onError: options.onError } : {}),
	});
}

interface Gathered {
	pages: ScrapedPage[];
	failed: ScrapeFailure[];
	notes: string[];
	/** The links that were asked for, read or not. */
	attempted: Set<string>;
	/** False when the page budget or the time limit cut the reading short. */
	complete: boolean;
	/** Per link that was read: the pages it gave, and the pages under it that were not read. */
	perLink: Map<string, { pages: number; problems: string[] }>;
}

/**
 * A page read again is "changed" only when its text is: sites rewrite
 * counters, dates and recommendations on every load, and a book checked for
 * news would otherwise report every such page every time.
 */
const UNCHANGED_TEXT = 0.95;

/** Read the links, and what they link to as deep as asked, within the page budget. */
async function gather(
	config: LibraryToolsConfig,
	links: readonly string[],
	depth: number,
	budget: number,
	signal?: AbortSignal,
	run?: LibraryImportRun,
): Promise<Gathered> {
	const scrape = config.scrape;
	if (!scrape) throw new Error(NO_SCRAPER);
	const gathered: Gathered = {
		pages: [],
		failed: [],
		notes: [],
		attempted: new Set(),
		complete: true,
		perLink: new Map(),
	};
	const guard = <T>(work: Promise<T>): Promise<T> =>
		run ? run.guard(work) : work;
	const seen = new Set<string>();
	const take = (page: ScrapedPage) => {
		if (seen.has(page.url) || gathered.pages.length >= budget) return;
		seen.add(page.url);
		gathered.pages.push(page);
	};
	for (const link of links) {
		signal?.throwIfAborted();
		const left = budget - gathered.pages.length;
		if (left <= 0) {
			gathered.complete = false;
			gathered.notes.push(
				`Stopped at ${budget} pages, the user's limit for one call (Settings > Features); ${link} and what follows were not read.`,
			);
			break;
		}
		gathered.attempted.add(link);
		run?.start(link);
		const before = gathered.pages.length;
		try {
			if (depth <= 0) {
				take(
					await guard(
						scrapePage(scrape, link, { ...(signal ? { signal } : {}) }),
					),
				);
				gathered.perLink.set(link, {
					pages: gathered.pages.length - before,
					problems: [],
				});
			} else {
				const crawled = await guard(
					crawlSite(scrape, link, {
						limit: left,
						depth,
						...(signal ? { signal } : {}),
						onProgress: (done, total) =>
							run?.progress(link, {
								unit: "page",
								at: done,
								total,
								pictures: 0,
							}),
					}),
				);
				for (const page of crawled.pages) take(page);
				gathered.failed.push(...crawled.failed);
				gathered.perLink.set(link, {
					pages: gathered.pages.length - before,
					problems: [
						...crawled.failed.map(
							(failure) => `${failure.url} was not read: ${failure.reason}`,
						),
						...(crawled.unfinished
							? [
									"the crawl was still running at the time limit, so pages it had not reached are missing",
								]
							: []),
					],
				});
				if (crawled.unfinished || crawled.pages.length >= left) {
					gathered.complete = false;
				}
				if (crawled.unfinished) {
					gathered.notes.push(
						`The crawl from ${link} was still running at the time limit; what it had read is kept.`,
					);
				}
			}
			run?.stage(
				link,
				`read, ${plural(gathered.pages.length - before, "page")}; waiting to be stored`,
			);
		} catch (error) {
			if (signal?.aborted || run?.isCancelled) throw error;
			gathered.failed.push({ url: link, reason: errorText(error) });
			run?.fail(link, errorText(error));
		}
	}
	return gathered;
}

function createLibraryWebBookTool(
	options: CreateLibraryToolsOptions,
): AgentTool {
	return createTool({
		name: "library_web_book",
		description: `Make a book from web pages, and keep it up to date. The book records the query it came from and the links it started at, so it can be checked for news later.
- create (title, description, section, shelf, links, query?, depth?, limit?): read the links into a new book. \`depth\` 0 reads just those pages; 1 or more also follows the links on them that far. \`query\` is what the user asked for or what you searched; give it whenever there was one.
- add (book, links, depth?, limit?): read more links into an existing book.
- check (book): read its links again and say what is new or changed. Changes nothing.
- update (book): the same, and bring the new and changed pages in. A page that is gone stays in the book.
If a book already has the same links or title, create adds nothing and says so.`,
		inputSchema: {
			type: "object",
			properties: {
				action: { type: "string", enum: ["create", "add", "check", "update"] },
				book: {
					type: "string",
					description: "An existing book, by title or number (#12).",
				},
				title: { type: "string" },
				description: {
					type: "string",
					description:
						"What the book is and what it covers, in two or three sentences.",
				},
				section: { type: "string" },
				shelf: { type: "string" },
				query: {
					type: "string",
					description: "What was asked for or searched, kept with the book.",
				},
				links: { type: "array", items: { type: "string" } },
				depth: {
					type: "integer",
					description:
						"How many links deep to follow from each link. Default 0.",
				},
				limit: {
					type: "integer",
					description: "Pages to read at most, within the user's own limit.",
				},
				tags: { type: "array", items: { type: "string" } },
				versions: VERSIONS_SCHEMA,
				if_exists: {
					type: "string",
					enum: ["stop", "add_anyway"],
					description:
						'create: "add_anyway" makes the book although one looks the same. Only after the user said so.',
				},
			},
			required: ["action"],
		},
		timeoutMs: LONG_CALL_MS,
		retryable: false,
		execute: async (input: unknown, context): Promise<string> => {
			const config = activeConfig(options);
			if (!config) return LIBRARY_OFF;
			if (!config.scrape) return NO_SCRAPER;
			const request = (input ?? {}) as Record<string, unknown>;
			const library = options.library ?? sharedLibrary();
			const catalogue = library.catalogue;
			const action = text(request.action);
			let run: LibraryImportRun | undefined;
			/** A run for these links, shown on the row; its signal stops the reading. */
			const begin = (what: string, items: readonly string[]) => {
				run = new LibraryImportRun(
					what,
					items,
					context,
					options.log,
					(link) => link,
				);
				return run;
			};
			/** Each link that was read comes to its count, with what was not read under it. */
			const settle = (
				active: LibraryImportRun,
				gathered: Gathered,
				verb: string,
			) => {
				for (const [link, entry] of gathered.perLink) {
					active.done(
						link,
						`${plural(entry.pages, "page")} ${verb}`,
						entry.problems,
					);
				}
			};
			const given = strings(request.links);
			const links = given
				.map(cleanLink)
				.filter((link): link is string => link !== undefined);
			const bad = given.filter((link) => !cleanLink(link));
			const askedDepth = Number(request.depth);
			const askedLimit = Number(request.limit);
			const clampDepth = (value: number) =>
				Math.max(0, Math.min(config.scrape?.maxDepth ?? 0, Math.round(value)));
			const clampLimit = (value: number) =>
				Math.max(1, Math.min(config.scrape?.maxPages ?? 1, Math.round(value)));

			const store = async (book: LibraryBook, gathered: Gathered) => {
				const counts = { added: 0, replaced: 0, unchanged: 0, passages: 0 };
				for (const page of gathered.pages) {
					const result = await catalogue.addSource(
						book.id,
						{
							kind: "web",
							name: page.title ?? page.url,
							url: page.url,
							text: page.markdown,
							title: page.title,
							metadata: {
								...(page.description ? { description: page.description } : {}),
								...(page.language ? { language: page.language } : {}),
								readAt: new Date().toISOString(),
							},
						},
						config.settings,
					);
					counts[result.outcome]++;
					counts.passages += result.passages;
				}
				return counts;
			};
			const failures = (gathered: Gathered) => [
				...gathered.notes,
				...gathered.failed.map(
					(failure) => `Not read: ${failure.url} (${failure.reason})`,
				),
			];

			try {
				if (action === "create" || action === "add") {
					if (links.length === 0) {
						return `\`${action}\` needs \`links\`: full http(s) addresses.${bad.length ? ` Not links: ${bad.join(", ")}.` : ""} web_scrape finds them for a topic.`;
					}
					const depth = clampDepth(
						Number.isFinite(askedDepth) ? askedDepth : 0,
					);
					const limit = clampLimit(
						Number.isFinite(askedLimit) && askedLimit > 0
							? askedLimit
							: depth > 0
								? config.scrape.maxPages
								: links.length,
					);
					let book: LibraryBook;
					const lines: string[] = [];
					if (action === "add") {
						const found = oneBook(catalogue, text(request.book));
						if (typeof found === "string") return found;
						book = found;
					} else {
						const title = text(request.title);
						if (!title) return "A new book needs a `title`.";
						if (!text(request.description)) {
							return "A new book needs a `description`: what it is and what it covers, in two or three sentences.";
						}
						if (text(request.if_exists) !== "add_anyway") {
							const matches = [
								...catalogue.findSimilar({ title }),
								...links.flatMap((link) =>
									catalogue.findSimilar({ url: link }),
								),
							];
							const books = [
								...new Map(
									matches.map((match) => [match.book.id, match.book]),
								).values(),
							];
							if (books.length > 0) {
								return [
									"Nothing was made. The Library already has:",
									...books.map(
										(found) =>
											`- ${describeBookLine(found)}, ${where(catalogue, found)}`,
									),
									'To bring one up to date use action "update" (or "add" for new links). To make this book regardless, ask the user, then call again with if_exists "add_anyway".',
								].join("\n");
							}
						}
						const place = placeFor(catalogue, request);
						if (typeof place === "string") return place;
						const tags = strings(request.tags);
						const versions = versionsFrom(request.versions);
						book = catalogue.createBook({
							shelfId: place.shelfId,
							title,
							description: text(request.description),
							metadata: {
								...(tags.length ? { tags } : {}),
								...(versions ? { versions } : {}),
								web: {
									...(text(request.query)
										? { query: text(request.query) }
										: {}),
									links: [],
									crawl: { depth, limit },
								},
							},
						});
						lines.push(
							`New book #${book.id} "${book.title}" on ${place.label}${place.made.length ? ` (made ${place.made.join(" and ")})` : ""}.`,
						);
					}
					const active = begin(
						`Reading ${plural(links.length, "link")}${depth > 0 ? `, ${depth} deep` : ""}`,
						links,
					);
					let gathered: Gathered;
					let counts: Awaited<ReturnType<typeof store>>;
					try {
						gathered = await gather(
							config,
							links,
							depth,
							limit,
							active.signal,
							active,
						);
						for (const link of gathered.perLink.keys()) {
							active.stage(link, "storing its pages in the book");
						}
						counts = await store(book, gathered);
					} catch (error) {
						if (!active.isCancelled) throw error;
						const kept = catalogue.sources(book.id).length;
						if (action === "create" && kept === 0) catalogue.trashBook(book.id);
						throw active.cancellation([
							action === "create" && kept === 0
								? "No page was stored, so the book was not kept."
								: `"${book.title}" (#${book.id}) has ${plural(kept, "page")} in the Library; the pages of this call that are not listed as read below are not in it.`,
						]);
					}
					settle(active, gathered, "read");
					const web = book.metadata.web ?? { links: [] };
					catalogue.updateBook(book.id, {
						metadata: {
							web: {
								...web,
								...(text(request.query) && !web.query
									? { query: text(request.query) }
									: {}),
								links: [...new Set([...web.links, ...links])],
								crawl: web.crawl ?? { depth, limit },
								checkedAt: new Date().toISOString(),
							},
						},
					});
					const summary = [
						`"${book.title}" (#${book.id}): ${plural(counts.added + counts.replaced, "page")} read in${counts.unchanged ? `, ${counts.unchanged} already there` : ""}, ${plural(counts.passages, "passage")}, from ${plural(links.length, "link")}${depth > 0 ? ` followed ${depth} deep` : ""}.`,
						...lines,
						...failures(gathered),
						...(bad.length ? [`Not links, left out: ${bad.join(", ")}`] : []),
					];
					if (counts.added + counts.replaced === 0 && action === "create") {
						catalogue.trashBook(book.id);
						return [
							"No page could be read, so the book was not kept.",
							...failures(gathered),
							"",
							...active.report(),
						].join("\n");
					}
					const embedded = await embedNew(
						library,
						config,
						[book.collectionId],
						options,
						active.signal,
					);
					if (embedded) summary.push(embedded);
					return [...summary, "", ...active.report()].join("\n");
				}
				if (action === "check" || action === "update") {
					const found = oneBook(catalogue, text(request.book));
					if (typeof found === "string") return found;
					const web = found.metadata.web;
					if (!web || web.links.length === 0) {
						return `"${found.title}" was not made from web links, so there is nothing to check it against. For a book made from files, library_check a newer file against it.`;
					}
					const depth = clampDepth(web.crawl?.depth ?? 0);
					// Given links are all read, whatever the book's first call
					// was limited to; a crawl keeps the size it was made with.
					const limit = clampLimit(
						Number.isFinite(askedLimit) && askedLimit > 0
							? askedLimit
							: depth > 0
								? (web.crawl?.limit ?? config.scrape.maxPages)
								: web.links.length,
					);
					const active = begin(
						`${action === "check" ? "Checking" : "Updating"} "${found.title}": ${plural(web.links.length, "link")}${depth > 0 ? `, ${depth} deep` : ""}`,
						web.links,
					);
					const signal = active.signal;
					let gathered: Gathered;
					try {
						gathered = await gather(
							config,
							web.links,
							depth,
							limit,
							signal,
							active,
						);
					} catch (error) {
						if (!active.isCancelled) throw error;
						throw active.cancellation([
							`"${found.title}" (#${found.id}) is as it was: nothing was brought in.`,
						]);
					}
					settle(active, gathered, "read again");
					const have = new Map(
						catalogue
							.sources(found.id)
							.filter((source) => source.url)
							.map((source) => [source.url as string, source]),
					);
					const fresh = gathered.pages.filter((page) => !have.has(page.url));
					const differing = gathered.pages.filter((page) => {
						const source = have.get(page.url);
						return source !== undefined && source.sha256 !== page.sha256;
					});
					const differs = (page: ScrapedPage) => {
						const source = have.get(page.url);
						if (!source || source.sha256 === page.sha256) return false;
						const before = source.fingerprint ?? [];
						const now = textFingerprint(page.markdown);
						return (
							before.length === 0 ||
							now.length === 0 ||
							fingerprintSimilarity(before, now) < UNCHANGED_TEXT
						);
					};
					// A page that looks changed is read once more before it is
					// called so: a page caught half loaded reads as another text,
					// and the second reading is the one that is kept.
					const changed: ScrapedPage[] = [];
					for (const page of differing.filter(differs)) {
						signal?.throwIfAborted();
						const again = await scrapePage(config.scrape, page.url, {
							...(signal ? { signal } : {}),
						}).catch(() => undefined);
						if (!again) changed.push(page);
						else if (differs(again)) changed.push(again);
					}
					const trivial = differing.length - changed.length;
					const readNow = new Set(gathered.pages.map((page) => page.url));
					const refused = new Set(
						gathered.failed.map((failure) => failure.url),
					);
					// "Gone" is said only of a page that was asked for and did not
					// come back: one the budget never reached is not gone.
					const gone = [...have.keys()].filter(
						(url) =>
							!readNow.has(url) &&
							(refused.has(url) ||
								(gathered.complete &&
									(depth > 0 || gathered.attempted.has(url)))),
					);
					const report = [
						`"${found.title}" (#${found.id}), ${plural(gathered.pages.length, "page")} read from ${plural(web.links.length, "link")}: ${fresh.length} new, ${changed.length} changed, ${gathered.pages.length - fresh.length - changed.length} the same${trivial ? ` (${trivial} of them differ only in details such as dates and counters)` : ""}${gone.length ? `, ${gone.length} no longer found` : ""}.`,
						...fresh.map(
							(page) =>
								`  new: ${page.url}${page.title ? ` — ${page.title}` : ""}`,
						),
						...changed.map((page) => `  changed: ${page.url}`),
						...gone.slice(0, 50).map((url) => `  not found now (kept): ${url}`),
						...failures(gathered),
					];
					if (action === "check") {
						if (fresh.length + changed.length > 0) {
							report.push(
								'Action "update" brings the new and changed pages in.',
							);
						}
						return [...report, "", ...active.report()].join("\n");
					}
					const counts = await store(found, {
						...gathered,
						pages: [...fresh, ...changed],
					});
					catalogue.updateBook(found.id, {
						metadata: { web: { ...web, checkedAt: new Date().toISOString() } },
					});
					report.push(
						`Brought in: ${counts.added} new, ${counts.replaced} replaced, ${plural(counts.passages, "passage")}.`,
					);
					if (counts.added + counts.replaced > 0) {
						const embedded = await embedNew(
							library,
							config,
							[found.collectionId],
							options,
							signal,
						);
						if (embedded) report.push(embedded);
					}
					return [...report, "", ...active.report()].join("\n");
				}
				return 'Say `action`: "create", "add", "check" or "update".';
			} catch (error) {
				// A cancelled call fails as a tool call, with its report.
				if ((run as LibraryImportRun | undefined)?.isCancelled) throw error;
				options.onError?.(`[library] library_web_book ${action} failed`, error);
				return `Not done: ${errorText(error)}`;
			} finally {
				(run as LibraryImportRun | undefined)?.close();
			}
		},
	});
}

/**
 * The librarian's tools. The two web tools are there only when a scraping
 * endpoint is configured and the session's profile allows it.
 */
export function createLibrarianTools(
	options: CreateLibraryToolsOptions,
): AgentTool[] {
	const config = activeConfig(options);
	return [
		createLibraryCheckTool(options),
		createLibraryAddTool(options),
		createLibraryOrganizeTool(options),
		createLibraryTransferTool(options),
		...(config?.scrape
			? [
					// With the general tool offered to the task, that is the one
					// the librarian looks with: one `web_scrape`, not two.
					...(config.scrape.librarianOnly === false
						? []
						: [createLibrarianWebScrapeTool(options)]),
					createLibraryWebBookTool(options),
				]
			: []),
	];
}
