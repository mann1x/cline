import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isLanceDbLoaded, lanceDbStatus } from "./lancedb-runtime";
import { LANCEDB_RUNTIME_MANIFEST } from "./lancedb-runtime.manifest";

/** An installed LanceDB to check against, when the machine has one. */
const RUNTIME = process.env.CEREBRILINE_LANCEDB_RUNTIME?.trim();

describe("where LanceDB stands", () => {
	it("says not downloaded for an empty folder, with the version it would install", () => {
		const directory = mkdtempSync(join(tmpdir(), "lancedb-status-"));
		try {
			const status = lanceDbStatus({ directory });
			expect(status).toMatchObject({
				version: LANCEDB_RUNTIME_MANIFEST.version,
				installed: false,
				working: false,
				root: join(directory, LANCEDB_RUNTIME_MANIFEST.version),
			});
			expect(status.error).toBeUndefined();
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("does not load an installed LanceDB when told nothing uses it", () => {
		// Installed as far as the marker says, with no package to load: an
		// attempt to load it fails, so an error means it was tried.
		const directory = mkdtempSync(join(tmpdir(), "lancedb-status-"));
		try {
			const root = join(directory, LANCEDB_RUNTIME_MANIFEST.version);
			mkdirSync(root, { recursive: true });
			writeFileSync(
				join(root, ".installed.json"),
				JSON.stringify({ version: LANCEDB_RUNTIME_MANIFEST.version }),
			);
			const idle = lanceDbStatus({ directory, load: false });
			expect(idle).toMatchObject({
				installed: true,
				working: false,
				idle: true,
			});
			expect(idle.error).toBeUndefined();
			expect(isLanceDbLoaded({ directory })).toBe(false);

			const tried = lanceDbStatus({ directory });
			expect(tried).toMatchObject({ installed: true, working: false });
			expect(tried.idle).toBeUndefined();
			expect(tried.error).toMatch(/could not be loaded/);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it.skipIf(!RUNTIME)(
		"says working once the native library has loaded in this process",
		() => {
			expect(lanceDbStatus({ directory: RUNTIME as string })).toMatchObject({
				installed: true,
				working: true,
			});
		},
	);
});
