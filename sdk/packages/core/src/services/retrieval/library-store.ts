/**
 * The Library's text store: collections, their documents, and the chunks
 * each document was cut into, in one SQLite file with a full-text index.
 *
 * This is the part of the Library that needs no model. Keyword search works
 * from the moment a document is added; vectors, when an embedding model is
 * set, are kept elsewhere and refer to a chunk by the id it has here.
 *
 * The index is FTS5's external-content form, so the text of a library of
 * books is stored once, in `chunks`, and not a second time in the index.
 */

import { loadSqliteDb, type SqliteDb } from "@cline/shared/db";
import type { TextChunk } from "./chunker";

export interface LibraryCollection {
	id: number;
	name: string;
	createdAt: string;
	documents: number;
	chunks: number;
}

export interface LibraryDocumentInput {
	/** Where it came from: a path or a URL. One document per source in a collection. */
	source: string;
	title?: string;
	/** A hash of the content. A source added again with the same hash is left alone. */
	contentHash: string;
	bytes?: number;
	/** Anything else worth keeping: author, language, pages. */
	metadata?: Record<string, unknown>;
}

export interface LibraryDocument {
	id: number;
	collectionId: number;
	source: string;
	title?: string;
	contentHash: string;
	bytes?: number;
	chunks: number;
	addedAt: string;
	metadata: Record<string, unknown>;
}

export interface AddDocumentResult {
	document: LibraryDocument;
	/** "unchanged" when the same content was already there and nothing was written. */
	outcome: "added" | "replaced" | "unchanged";
	/** The ids given to the chunks, in order. Empty for "unchanged". */
	chunkIds: number[];
	/**
	 * For "replaced": the id the document had before. Its chunks are gone, and
	 * whatever else was kept under that id (its vectors) is the caller's to remove.
	 */
	replacedDocumentId?: number;
}

export interface KeywordSearchOptions {
	/** Collections to search. All of them when left out. */
	collectionIds?: readonly number[];
	/** Hits returned. Default 10. */
	limit?: number;
	/**
	 * Also match the document's file name, title and section headers, at this
	 * weight against the text's 1. 0 searches the text alone. Default 0.5.
	 */
	contextWeight?: number;
}

export interface LibraryHit {
	chunkId: number;
	documentId: number;
	collectionId: number;
	/** Higher is better. BM25 for keyword hits; not comparable across queries. */
	score: number;
	text: string;
	start: number;
	end: number;
	headings: string[];
	source: string;
	title?: string;
}

const SCHEMA = [
	`CREATE TABLE IF NOT EXISTS collections (
		id INTEGER PRIMARY KEY,
		name TEXT NOT NULL UNIQUE,
		created_at TEXT NOT NULL
	)`,
	`CREATE TABLE IF NOT EXISTS documents (
		id INTEGER PRIMARY KEY,
		collection_id INTEGER NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
		source TEXT NOT NULL,
		title TEXT,
		content_hash TEXT NOT NULL,
		bytes INTEGER,
		chunk_count INTEGER NOT NULL DEFAULT 0,
		added_at TEXT NOT NULL,
		metadata TEXT NOT NULL DEFAULT '{}',
		UNIQUE (collection_id, source)
	)`,
	`CREATE TABLE IF NOT EXISTS chunks (
		id INTEGER PRIMARY KEY,
		document_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
		collection_id INTEGER NOT NULL,
		ord INTEGER NOT NULL,
		text TEXT NOT NULL,
		context TEXT NOT NULL DEFAULT '',
		start_offset INTEGER NOT NULL,
		end_offset INTEGER NOT NULL,
		headings TEXT NOT NULL DEFAULT '[]'
	)`,
	"CREATE INDEX IF NOT EXISTS chunks_by_document ON chunks(document_id, ord)",
	// Which documents have their vectors written, per embedding model. The
	// vectors themselves are elsewhere; a row here is written only after all
	// of a document's vectors are, so an interrupted run is simply resumed.
	`CREATE TABLE IF NOT EXISTS document_embeddings (
		document_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
		model TEXT NOT NULL,
		dimension INTEGER NOT NULL,
		embedded_at TEXT NOT NULL,
		PRIMARY KEY (document_id, model)
	)`,
	// How far a large document's embedding got: its vectors are written a
	// few batches at a time, and a run cut short (a reload, a closed window)
	// carries on from here. The last passage written tells a document
	// replaced since (new passages, new ids) from the same one.
	`CREATE TABLE IF NOT EXISTS embedding_progress (
		document_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
		model TEXT NOT NULL,
		dimension INTEGER NOT NULL,
		chunks_done INTEGER NOT NULL,
		last_chunk_id INTEGER NOT NULL,
		updated_at TEXT NOT NULL,
		PRIMARY KEY (document_id, model)
	)`,
	// Another name for a model already embedded with: a server that names
	// the same model otherwise (\`qwen3-embedding-0.6b\`, then
	// \`qwen3-embedding-0.6b.gguf\`) writes to, searches and counts the set of
	// the name it answers like. Found by the probe text, never by spelling.
	`CREATE TABLE IF NOT EXISTS model_aliases (
		alias TEXT PRIMARY KEY,
		model TEXT NOT NULL,
		created_at TEXT NOT NULL
	)`,
	// The size of the vectors each embedding model was last seen to return.
	// "Embedded" means embedded at that size: the same model name coming back
	// with another size is a set of vectors that has yet to be made.
	`CREATE TABLE IF NOT EXISTS embedding_dimensions (
		model TEXT PRIMARY KEY,
		dimension INTEGER NOT NULL,
		seen_at TEXT NOT NULL
	)`,
	// The highest document id ever given. SQLite gives the next row the
	// highest id there is plus one, so deleting the newest document handed
	// its id to the next one, and a reference to it (a note's m12) named
	// another document. Every id is now above this.
	`CREATE TABLE IF NOT EXISTS id_floor (
		name TEXT PRIMARY KEY,
		value INTEGER NOT NULL
	)`,
	// unicode61 and no stemmer: a library is not all in one language.
	`CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
		text, context,
		content='chunks', content_rowid='id',
		tokenize="unicode61 remove_diacritics 2"
	)`,
	`CREATE VIRTUAL TABLE IF NOT EXISTS chunks_vocab USING fts5vocab(chunks_fts, 'row')`,
	`CREATE TRIGGER IF NOT EXISTS chunks_fts_insert AFTER INSERT ON chunks BEGIN
		INSERT INTO chunks_fts(rowid, text, context) VALUES (new.id, new.text, new.context);
	END`,
	`CREATE TRIGGER IF NOT EXISTS chunks_fts_delete AFTER DELETE ON chunks BEGIN
		INSERT INTO chunks_fts(chunks_fts, rowid, text, context) VALUES ('delete', old.id, old.text, old.context);
	END`,
];

/**
 * A query term found in more than this share of all chunks says nothing
 * about which chunk is wanted, and makes the search read most of the index.
 */
const COMMON_TERM_SHARE = 0.2;
/** Below this many chunks every term is kept: shares mean nothing yet. */
const COMMON_TERM_MIN_CHUNKS = 200;

/** The words of a query, as the index's tokenizer would see them. */
export function queryTerms(query: string): string[] {
	const seen = new Set<string>();
	for (const match of query
		.normalize("NFKD")
		.replace(/\p{M}/gu, "")
		.toLowerCase()
		.matchAll(/[\p{L}\p{N}]+/gu)) {
		seen.add(match[0]);
	}
	return [...seen];
}

/**
 * Sources that are a key and not a name: a note is `memory:<hash>`. Indexed
 * as a file name, every note held the word "memory", and any search with it
 * matched them all.
 */
export const KEYED_SOURCE = /^memory:/;

/** What the index also matches on for a chunk: file name, title, headers. */
export function chunkContext(
	document: Pick<LibraryDocumentInput, "source" | "title">,
	headings: readonly string[],
): string {
	const name = KEYED_SOURCE.test(document.source)
		? ""
		: (document.source.split(/[\\/]/).pop() ?? document.source);
	return [name.replace(/[._-]+/g, " "), document.title ?? "", ...headings]
		.map((part) => part.trim())
		.filter(Boolean)
		.join(" | ");
}

function parseJson<T>(value: unknown, fallback: T): T {
	try {
		return typeof value === "string" ? (JSON.parse(value) as T) : fallback;
	} catch {
		return fallback;
	}
}

export class LibraryStore {
	private readonly db: SqliteDb;

	constructor(filePath: string) {
		this.db = loadSqliteDb(filePath);
		this.db.exec("PRAGMA journal_mode = WAL;");
		this.db.exec("PRAGMA busy_timeout = 5000;");
		this.db.exec("PRAGMA foreign_keys = ON;");
		for (const statement of SCHEMA) {
			this.db.exec(statement);
		}
		// Added after the first build: the vector a model gave for a fixed
		// text, by which a model re-pulled under the same name is told apart.
		const columns = this.db
			.prepare("PRAGMA table_info(embedding_dimensions)")
			.all()
			.map((row) => String(row.name));
		if (!columns.includes("probe")) {
			this.db.exec("ALTER TABLE embedding_dimensions ADD COLUMN probe TEXT");
		}
	}

	close(): void {
		this.db.close?.();
	}

	/** The database itself, for the catalogue kept in the same file. */
	get database(): SqliteDb {
		return this.db;
	}

	transaction<T>(run: () => T): T {
		this.db.exec("BEGIN IMMEDIATE");
		try {
			const result = run();
			this.db.exec("COMMIT");
			return result;
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
	}

	/** The collection of that name, created if it is not there. */
	ensureCollection(name: string): LibraryCollection {
		const trimmed = name.trim();
		if (!trimmed) {
			throw new Error("A collection needs a name.");
		}
		this.db
			.prepare(
				"INSERT INTO collections(name, created_at) VALUES (?, ?) ON CONFLICT(name) DO NOTHING",
			)
			.run(trimmed, new Date().toISOString());
		const found = this.listCollections().find(
			(collection) => collection.name === trimmed,
		);
		if (!found) {
			throw new Error(`Collection '${trimmed}' could not be created.`);
		}
		return found;
	}

	/** Give a collection another name. The documents and vectors stay as they are. */
	renameCollection(collectionId: number, name: string): void {
		const trimmed = name.trim();
		if (!trimmed) {
			throw new Error("A collection needs a name.");
		}
		this.db
			.prepare("UPDATE collections SET name = ? WHERE id = ?")
			.run(trimmed, collectionId);
	}

	listCollections(): LibraryCollection[] {
		return this.db
			.prepare(
				`SELECT c.id, c.name, c.created_at,
					(SELECT COUNT(*) FROM documents d WHERE d.collection_id = c.id) AS documents,
					(SELECT COALESCE(SUM(d.chunk_count), 0) FROM documents d WHERE d.collection_id = c.id) AS chunks
				FROM collections c ORDER BY c.name`,
			)
			.all()
			.map((row) => ({
				id: Number(row.id),
				name: String(row.name),
				createdAt: String(row.created_at),
				documents: Number(row.documents),
				chunks: Number(row.chunks),
			}));
	}

	/** Removes the collection with its documents and chunks. */
	deleteCollection(collectionId: number): void {
		this.transaction(() => {
			this.raiseIdFloor();
			// Chunks first and by statement: the index is kept by a trigger on
			// `chunks`, and a cascade's deletes fire it only with recursive
			// triggers on.
			this.db
				.prepare("DELETE FROM chunks WHERE collection_id = ?")
				.run(collectionId);
			this.db.prepare("DELETE FROM collections WHERE id = ?").run(collectionId);
		});
	}

	private toDocument(row: Record<string, unknown>): LibraryDocument {
		return {
			id: Number(row.id),
			collectionId: Number(row.collection_id),
			source: String(row.source),
			title: typeof row.title === "string" ? row.title : undefined,
			contentHash: String(row.content_hash),
			bytes: typeof row.bytes === "number" ? row.bytes : undefined,
			chunks: Number(row.chunk_count),
			addedAt: String(row.added_at),
			metadata: parseJson<Record<string, unknown>>(row.metadata, {}),
		};
	}

	listDocuments(collectionId: number): LibraryDocument[] {
		return this.db
			.prepare(
				"SELECT * FROM documents WHERE collection_id = ? ORDER BY source",
			)
			.all(collectionId)
			.map((row) => this.toDocument(row));
	}

	findDocument(
		collectionId: number,
		source: string,
	): LibraryDocument | undefined {
		const row = this.db
			.prepare("SELECT * FROM documents WHERE collection_id = ? AND source = ?")
			.get(collectionId, source);
		return row ? this.toDocument(row) : undefined;
	}

	/**
	 * Adds a document with its chunks, in one transaction. The same source
	 * with the same content is left as it is; with different content, the old
	 * chunks are replaced.
	 */
	addDocument(
		collectionId: number,
		input: LibraryDocumentInput,
		chunks: readonly TextChunk[],
	): AddDocumentResult {
		return this.transaction(() => {
			const existing = this.findDocument(collectionId, input.source);
			if (existing && existing.contentHash === input.contentHash) {
				return { document: existing, outcome: "unchanged", chunkIds: [] };
			}
			if (existing) {
				this.raiseIdFloor();
				this.db
					.prepare("DELETE FROM chunks WHERE document_id = ?")
					.run(existing.id);
				this.db.prepare("DELETE FROM documents WHERE id = ?").run(existing.id);
			}
			const nextId = this.nextDocumentId();
			const inserted = this.db
				.prepare(
					`INSERT INTO documents(id, collection_id, source, title, content_hash, bytes, chunk_count, added_at, metadata)
					VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				)
				.run(
					nextId,
					collectionId,
					input.source,
					input.title ?? null,
					input.contentHash,
					input.bytes ?? null,
					chunks.length,
					new Date().toISOString(),
					JSON.stringify(input.metadata ?? {}),
				);
			const documentId = Number(inserted.lastInsertRowid);
			this.db
				.prepare(
					"INSERT INTO id_floor(name, value) VALUES ('documents', ?) ON CONFLICT(name) DO UPDATE SET value = MAX(value, excluded.value)",
				)
				.run(documentId);
			const insertChunk = this.db.prepare(
				`INSERT INTO chunks(document_id, collection_id, ord, text, context, start_offset, end_offset, headings)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			);
			const chunkIds = chunks.map((chunk) =>
				Number(
					insertChunk.run(
						documentId,
						collectionId,
						chunk.index,
						chunk.text,
						chunkContext(input, chunk.headings),
						chunk.start,
						chunk.end,
						JSON.stringify(chunk.headings),
					).lastInsertRowid,
				),
			);
			const document = this.findDocument(collectionId, input.source);
			if (!document) {
				throw new Error(`Document '${input.source}' was not stored.`);
			}
			return {
				document,
				outcome: existing ? "replaced" : "added",
				chunkIds,
				replacedDocumentId: existing?.id,
			};
		});
	}

	/**
	 * Index the chunks of keyed sources again without their source as
	 * context, for those stored before it was left out. The index has no
	 * update trigger, so each chunk is taken out and put back by hand.
	 * Returns how many chunks changed.
	 */
	reindexKeyedContexts(): number {
		const rows = this.db
			.prepare(
				`SELECT k.id, k.text, k.context, k.headings, d.source, d.title
				FROM chunks k JOIN documents d ON d.id = k.document_id
				WHERE d.source LIKE 'memory:%'`,
			)
			.all();
		const stale = rows.flatMap((row) => {
			const context = chunkContext(
				{
					source: String(row.source),
					title: typeof row.title === "string" ? row.title : undefined,
				},
				parseJson<string[]>(row.headings, []),
			);
			return context === String(row.context) ? [] : [{ row, context }];
		});
		if (stale.length === 0) return 0;
		this.transaction(() => {
			const remove = this.db.prepare(
				"INSERT INTO chunks_fts(chunks_fts, rowid, text, context) VALUES ('delete', ?, ?, ?)",
			);
			const update = this.db.prepare(
				"UPDATE chunks SET context = ? WHERE id = ?",
			);
			const insert = this.db.prepare(
				"INSERT INTO chunks_fts(rowid, text, context) VALUES (?, ?, ?)",
			);
			for (const { row, context } of stale) {
				remove.run(row.id, row.text, row.context);
				update.run(context, row.id);
				insert.run(row.id, row.text, context);
			}
		});
		return stale.length;
	}

	/** Give a document another source key. Its id, chunks and vectors stay. */
	renameSource(documentId: number, source: string): void {
		this.db
			.prepare("UPDATE documents SET source = ? WHERE id = ?")
			.run(source, documentId);
	}

	/** Replace what is kept beside a document. Its text and chunks stay. */
	updateMetadata(documentId: number, metadata: Record<string, unknown>): void {
		this.db
			.prepare("UPDATE documents SET metadata = ? WHERE id = ?")
			.run(JSON.stringify(metadata), documentId);
	}

	/** The id the next document gets: above every id there is or was. */
	private nextDocumentId(): number {
		const highest = Number(
			this.db.prepare("SELECT MAX(id) AS n FROM documents").get()?.n ?? 0,
		);
		const floor = Number(
			this.db
				.prepare("SELECT value FROM id_floor WHERE name = 'documents'")
				.get()?.value ?? 0,
		);
		return Math.max(highest, floor) + 1;
	}

	/** Remember the highest id there is, before a delete can take it away. */
	private raiseIdFloor(): void {
		this.db
			.prepare(
				`INSERT INTO id_floor(name, value) SELECT 'documents', COALESCE(MAX(id), 0) FROM documents WHERE true
				ON CONFLICT(name) DO UPDATE SET value = MAX(value, excluded.value)`,
			)
			.run();
	}

	/**
	 * Put new text in a document and keep its id: its chunks are made again,
	 * and its vectors are to be made again (the caller removes the old ones).
	 */
	replaceDocument(
		documentId: number,
		input: LibraryDocumentInput,
		chunks: readonly TextChunk[],
	): LibraryDocument {
		return this.transaction(() => {
			const existing = this.getDocument(documentId);
			if (!existing) {
				throw new Error(`There is no document ${documentId}.`);
			}
			this.db
				.prepare("DELETE FROM chunks WHERE document_id = ?")
				.run(documentId);
			this.db
				.prepare("DELETE FROM document_embeddings WHERE document_id = ?")
				.run(documentId);
			this.db
				.prepare(
					`UPDATE documents SET source = ?, title = ?, content_hash = ?, bytes = ?, chunk_count = ?, metadata = ?
					WHERE id = ?`,
				)
				.run(
					input.source,
					input.title ?? null,
					input.contentHash,
					input.bytes ?? null,
					chunks.length,
					JSON.stringify(input.metadata ?? {}),
					documentId,
				);
			const insertChunk = this.db.prepare(
				`INSERT INTO chunks(document_id, collection_id, ord, text, context, start_offset, end_offset, headings)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			);
			for (const chunk of chunks) {
				insertChunk.run(
					documentId,
					existing.collectionId,
					chunk.index,
					chunk.text,
					chunkContext(input, chunk.headings),
					chunk.start,
					chunk.end,
					JSON.stringify(chunk.headings),
				);
			}
			return this.getDocument(documentId) as LibraryDocument;
		});
	}

	deleteDocument(documentId: number): void {
		this.transaction(() => {
			this.raiseIdFloor();
			this.db
				.prepare("DELETE FROM chunks WHERE document_id = ?")
				.run(documentId);
			this.db.prepare("DELETE FROM documents WHERE id = ?").run(documentId);
		});
	}

	getDocument(documentId: number): LibraryDocument | undefined {
		const row = this.db
			.prepare("SELECT * FROM documents WHERE id = ?")
			.get(documentId);
		return row ? this.toDocument(row) : undefined;
	}

	/** A document's chunks, in order: what is embedded. */
	documentChunks(documentId: number): LibraryHit[] {
		return this.db
			.prepare(
				`SELECT k.*, d.source, d.title FROM chunks k JOIN documents d ON d.id = k.document_id
				WHERE k.document_id = ? ORDER BY k.ord`,
			)
			.all(documentId)
			.map((row) => this.toHit(row, 0));
	}

	/** Documents with chunks and no vectors yet for this model, oldest first. */
	/**
	 * The documents with no vectors for this model at the size it returns
	 * now. The size is the one last seen (`noteDimension`) unless given; a
	 * model never seen has no size to hold a document to.
	 */
	documentsWithoutEmbedding(
		model: string,
		collectionIds: readonly number[] = [],
		dimension: number | undefined = this.knownDimension(model),
	): LibraryDocument[] {
		return this.db
			.prepare(
				`SELECT d.* FROM documents d
				WHERE d.chunk_count > 0
				AND NOT EXISTS (
					SELECT 1 FROM document_embeddings e
					WHERE e.document_id = d.id AND e.model = ?
					${dimension !== undefined ? "AND e.dimension = ?" : ""}
				)
				${collectionIds.length > 0 ? `AND d.collection_id IN (${collectionIds.map(() => "?").join(",")})` : ""}
				ORDER BY d.id`,
			)
			.all(
				model,
				...(dimension !== undefined ? [dimension] : []),
				...collectionIds,
			)
			.map((row) => this.toDocument(row));
	}

	/** Whether the document has its vectors for this model, at the size it returns now. */
	isEmbedded(
		documentId: number,
		model: string,
		dimension: number | undefined = this.knownDimension(model),
	): boolean {
		return Boolean(
			this.db
				.prepare(
					`SELECT 1 AS ok FROM document_embeddings WHERE document_id = ? AND model = ?
					${dimension !== undefined ? "AND dimension = ?" : ""}`,
				)
				.get(
					documentId,
					model,
					...(dimension !== undefined ? [dimension] : []),
				),
		);
	}

	/** Record the vector size a model returned. True when it differs from the last one seen. */
	noteDimension(model: string, dimension: number): boolean {
		const known = this.knownDimension(model);
		if (known === dimension) return false;
		this.db
			.prepare(
				`INSERT INTO embedding_dimensions(model, dimension, seen_at) VALUES (?, ?, ?)
				ON CONFLICT(model) DO UPDATE SET dimension = excluded.dimension, seen_at = excluded.seen_at`,
			)
			.run(model, dimension, new Date().toISOString());
		return known !== undefined;
	}

	/** The vector the model last gave for the probe text, if it was ever asked. */
	knownProbe(model: string): number[] | undefined {
		const row = this.db
			.prepare("SELECT probe FROM embedding_dimensions WHERE model = ?")
			.get(model);
		const probe = parseJson<unknown>(row?.probe, undefined);
		return Array.isArray(probe) ? probe.map(Number) : undefined;
	}

	/** Keep the vector the model gave for the probe text, with its size. */
	noteProbe(model: string, vector: readonly number[]): void {
		this.noteDimension(model, vector.length);
		this.db
			.prepare("UPDATE embedding_dimensions SET probe = ? WHERE model = ?")
			.run(JSON.stringify(vector), model);
	}

	knownDimension(model: string): number | undefined {
		const row = this.db
			.prepare("SELECT dimension FROM embedding_dimensions WHERE model = ?")
			.get(model);
		return row ? Number(row.dimension) : undefined;
	}

	/** Every model and size documents are recorded as embedded with, and how many. */
	embeddingSets(): { model: string; dimension: number; documents: number }[] {
		return this.db
			.prepare(
				`SELECT model, dimension, COUNT(*) AS n FROM document_embeddings
				GROUP BY model, dimension ORDER BY model, dimension`,
			)
			.all()
			.map((row) => ({
				model: String(row.model),
				dimension: Number(row.dimension),
				documents: Number(row.n),
			}));
	}

	/** Forget that documents were embedded with this model at this size: their vectors are gone. */
	forgetEmbeddings(model: string, dimension: number): void {
		this.db
			.prepare(
				"DELETE FROM document_embeddings WHERE model = ? AND dimension = ?",
			)
			.run(model, dimension);
		this.db
			.prepare(
				"DELETE FROM embedding_progress WHERE model = ? AND dimension = ?",
			)
			.run(model, dimension);
	}

	/** The name a model's vectors and books are kept under: its alias's target, or itself. */
	modelKey(model: string): string {
		const row = this.db
			.prepare("SELECT model FROM model_aliases WHERE alias = ?")
			.get(model);
		return row ? String(row.model) : model;
	}

	setModelAlias(alias: string, model: string): void {
		if (alias === model) return;
		this.db
			.prepare(
				`INSERT INTO model_aliases(alias, model, created_at) VALUES (?, ?, ?)
				ON CONFLICT(alias) DO UPDATE SET model = excluded.model, created_at = excluded.created_at`,
			)
			.run(alias, model, new Date().toISOString());
		// What pointed at the alias points at its target now.
		this.db
			.prepare("UPDATE model_aliases SET model = ? WHERE model = ?")
			.run(model, alias);
	}

	/** Names with a probe vector, for telling a model under a new name. */
	probedModels(): { model: string; dimension: number; probe: number[] }[] {
		return this.db
			.prepare(
				"SELECT model, dimension, probe FROM embedding_dimensions WHERE probe IS NOT NULL",
			)
			.all()
			.map((row) => ({
				model: String(row.model),
				dimension: Number(row.dimension),
				probe: parseJson<number[]>(row.probe, []),
			}))
			.filter((row) => row.probe.length > 0);
	}

	/** How far an unfinished document got with this model, if it started. */
	embeddingProgress(
		documentId: number,
		model: string,
	):
		| { dimension: number; chunksDone: number; lastChunkId: number }
		| undefined {
		const row = this.db
			.prepare(
				"SELECT dimension, chunks_done, last_chunk_id FROM embedding_progress WHERE document_id = ? AND model = ?",
			)
			.get(documentId, model);
		return row
			? {
					dimension: Number(row.dimension),
					chunksDone: Number(row.chunks_done),
					lastChunkId: Number(row.last_chunk_id),
				}
			: undefined;
	}

	noteEmbeddingProgress(
		documentId: number,
		model: string,
		dimension: number,
		chunksDone: number,
		lastChunkId: number,
	): void {
		this.db
			.prepare(
				`INSERT INTO embedding_progress(document_id, model, dimension, chunks_done, last_chunk_id, updated_at)
				VALUES (?, ?, ?, ?, ?, ?)
				ON CONFLICT(document_id, model) DO UPDATE SET dimension = excluded.dimension,
					chunks_done = excluded.chunks_done, last_chunk_id = excluded.last_chunk_id,
					updated_at = excluded.updated_at`,
			)
			.run(
				documentId,
				model,
				dimension,
				chunksDone,
				lastChunkId,
				new Date().toISOString(),
			);
	}

	clearEmbeddingProgress(documentId: number, model?: string): void {
		if (model === undefined) {
			this.db
				.prepare("DELETE FROM embedding_progress WHERE document_id = ?")
				.run(documentId);
			return;
		}
		this.db
			.prepare(
				"DELETE FROM embedding_progress WHERE document_id = ? AND model = ?",
			)
			.run(documentId, model);
	}

	/** The documents marked as embedded with this model at this size. */
	embeddedDocumentIds(model: string, dimension: number): number[] {
		return this.db
			.prepare(
				"SELECT document_id FROM document_embeddings WHERE model = ? AND dimension = ?",
			)
			.all(model, dimension)
			.map((row) => Number(row.document_id));
	}

	/**
	 * Moves another name's marks to this one: the same model under another
	 * name (\`qwen3-embedding:0.6b\` and \`qwen3-embedding-0.6b\`), whose
	 * vectors are in the same set. Returns how many documents it brought.
	 */
	adoptEmbeddings(from: string, to: string, dimension: number): number {
		const moved = this.db
			.prepare(
				`INSERT OR IGNORE INTO document_embeddings(document_id, model, dimension, embedded_at)
				SELECT document_id, ?, dimension, embedded_at FROM document_embeddings
				WHERE model = ? AND dimension = ?`,
			)
			.run(to, from, dimension);
		this.forgetEmbeddings(from, dimension);
		return Number(moved.changes ?? 0);
	}

	markEmbedded(documentId: number, model: string, dimension: number): void {
		this.db
			.prepare(
				`INSERT INTO document_embeddings(document_id, model, dimension, embedded_at) VALUES (?, ?, ?, ?)
				ON CONFLICT(document_id, model) DO UPDATE SET dimension = excluded.dimension, embedded_at = excluded.embedded_at`,
			)
			.run(documentId, model, dimension, new Date().toISOString());
	}

	/** Whether these collections (or any, without ids) hold a passage. */
	hasChunks(collectionIds?: readonly number[]): boolean {
		if (collectionIds && collectionIds.length === 0) return false;
		const row = collectionIds
			? this.db
					.prepare(
						`SELECT 1 AS n FROM chunks WHERE collection_id IN (${collectionIds.map(() => "?").join(",")}) LIMIT 1`,
					)
					.get(...collectionIds)
			: this.db.prepare("SELECT 1 AS n FROM chunks LIMIT 1").get();
		// No row is null from one driver and undefined from another.
		return row != null;
	}

	/** Totals, and how many documents have vectors for this model. */
	counts(
		named?: string,
		dimension: number | undefined = named
			? this.knownDimension(this.modelKey(named))
			: undefined,
	): {
		collections: number;
		documents: number;
		chunks: number;
		embeddedDocuments: number;
	} {
		const model = named ? this.modelKey(named) : undefined;
		const one = (sql: string, ...args: unknown[]) =>
			Number(this.db.prepare(sql).get(...args)?.n ?? 0);
		return {
			collections: one("SELECT COUNT(*) AS n FROM collections"),
			documents: one("SELECT COUNT(*) AS n FROM documents"),
			chunks: one("SELECT COUNT(*) AS n FROM chunks"),
			embeddedDocuments: model
				? dimension !== undefined
					? one(
							"SELECT COUNT(*) AS n FROM document_embeddings WHERE model = ? AND dimension = ?",
							model,
							dimension,
						)
					: one(
							"SELECT COUNT(*) AS n FROM document_embeddings WHERE model = ?",
							model,
						)
				: 0,
		};
	}

	private toHit(row: Record<string, unknown>, score: number): LibraryHit {
		return {
			chunkId: Number(row.id),
			documentId: Number(row.document_id),
			collectionId: Number(row.collection_id),
			score,
			text: String(row.text),
			start: Number(row.start_offset),
			end: Number(row.end_offset),
			headings: parseJson<string[]>(row.headings, []),
			source: String(row.source),
			title: typeof row.title === "string" ? row.title : undefined,
		};
	}

	/** The collection of each chunk, by id. Unknown ids are left out. */
	chunkCollections(chunkIds: readonly number[]): Map<number, number> {
		const out = new Map<number, number>();
		for (let start = 0; start < chunkIds.length; start += 500) {
			const batch = chunkIds.slice(start, start + 500);
			const rows = this.db
				.prepare(
					`SELECT id, collection_id FROM chunks WHERE id IN (${batch.map(() => "?").join(",")})`,
				)
				.all(...batch);
			for (const row of rows)
				out.set(Number(row.id), Number(row.collection_id));
		}
		return out;
	}

	/** Chunks by id, in the order asked for. Unknown ids are left out. */
	getChunks(chunkIds: readonly number[]): LibraryHit[] {
		if (chunkIds.length === 0) {
			return [];
		}
		const rows = this.db
			.prepare(
				`SELECT k.*, d.source, d.title FROM chunks k JOIN documents d ON d.id = k.document_id
				WHERE k.id IN (${chunkIds.map(() => "?").join(",")})`,
			)
			.all(...chunkIds);
		const byId = new Map(rows.map((row) => [Number(row.id), row]));
		return chunkIds.flatMap((id) => {
			const row = byId.get(id);
			return row ? [this.toHit(row, 0)] : [];
		});
	}

	/**
	 * The query's terms worth searching for: those that are not in a large
	 * share of all chunks. If that leaves none, all of them are kept.
	 */
	private selectiveTerms(terms: string[]): string[] {
		const total = Number(
			this.db.prepare("SELECT COUNT(*) AS n FROM chunks").get()?.n ?? 0,
		);
		if (total < COMMON_TERM_MIN_CHUNKS || terms.length < 2) {
			return terms;
		}
		const lookup = this.db.prepare(
			"SELECT doc FROM chunks_vocab WHERE term = ?",
		);
		const kept = terms.filter(
			(term) => Number(lookup.get(term)?.doc ?? 0) / total <= COMMON_TERM_SHARE,
		);
		return kept.length > 0 ? kept : terms;
	}

	/**
	 * Keyword search, ranked by BM25. A chunk matches when it holds any of
	 * the query's terms; the more of them and the rarer they are, the higher.
	 */
	searchKeywords(
		query: string,
		options: KeywordSearchOptions = {},
	): LibraryHit[] {
		const terms = this.selectiveTerms(queryTerms(query));
		if (terms.length === 0) {
			return [];
		}
		const contextWeight = Math.max(0, options.contextWeight ?? 0.5);
		const quoted = terms.map((term) => `"${term}"`).join(" OR ");
		const match = contextWeight > 0 ? quoted : `text : (${quoted})`;
		const collections = options.collectionIds ?? [];
		const rows = this.db
			.prepare(
				`SELECT k.*, d.source, d.title, bm25(chunks_fts, 1.0, ?) AS rank
				FROM chunks_fts
				JOIN chunks k ON k.id = chunks_fts.rowid
				JOIN documents d ON d.id = k.document_id
				WHERE chunks_fts MATCH ?
				${collections.length > 0 ? `AND k.collection_id IN (${collections.map(() => "?").join(",")})` : ""}
				ORDER BY rank LIMIT ?`,
			)
			.all(
				contextWeight,
				match,
				...collections,
				Math.max(1, options.limit ?? 10),
			);
		// bm25() is smaller for a better match; turn it round.
		return rows.map((row) => this.toHit(row, -Number(row.rank)));
	}
}
