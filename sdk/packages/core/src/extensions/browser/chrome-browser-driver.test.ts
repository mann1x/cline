import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { storedBrowserViewport } from "./chrome-browser-driver";

describe("storedBrowserViewport", () => {
	const dirs: string[] = [];
	const stateWith = (value: unknown) => {
		const dir = mkdtempSync(join(tmpdir(), "viewport-"));
		dirs.push(dir);
		const path = join(dir, "globalState.json");
		writeFileSync(path, JSON.stringify(value));
		return path;
	};
	afterEach(() => {
		for (const dir of dirs.splice(0))
			rmSync(dir, { recursive: true, force: true });
	});

	it("reads the viewport chosen in the browser settings", () => {
		expect(
			storedBrowserViewport(
				stateWith({
					browserSettings: { viewport: { width: 1280, height: 800 } },
				}),
			),
		).toEqual({ width: 1280, height: 800 });
	});

	it("ignores a missing file, a missing setting and nonsense sizes", () => {
		expect(
			storedBrowserViewport(join(tmpdir(), "no-such-dir", "x.json")),
		).toBeUndefined();
		expect(storedBrowserViewport(stateWith({}))).toBeUndefined();
		expect(
			storedBrowserViewport(
				stateWith({ browserSettings: { viewport: { width: 0, height: "x" } } }),
			),
		).toBeUndefined();
	});
});
