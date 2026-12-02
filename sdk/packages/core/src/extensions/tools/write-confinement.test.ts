import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	confineFileWrites,
	createWriteConfinement,
	patchPaths,
} from "./write-confinement";

const made: string[] = [];
afterEach(() => {
	for (const dir of made.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

function fixture() {
	// Not under the system temp folder, which is always writable.
	const base = mkdtempSync(path.join(process.cwd(), ".wc-test-"));
	made.push(base);
	const ws = path.join(base, "ws");
	const extra = path.join(base, "extra");
	const outside = path.join(base, "outside");
	for (const dir of [ws, extra, outside]) mkdirSync(dir);
	return { ws, extra, outside };
}

describe("write confinement for file tools", () => {
	it("allows the workspace, the extra folders and temp, refuses the rest", () => {
		const { ws, extra, outside } = fixture();
		const c = createWriteConfinement([ws, extra]);
		expect(c.refuse("src/new.ts", ws)).toBeUndefined();
		expect(c.refuse(path.join(extra, "a", "b.txt"), ws)).toBeUndefined();
		expect(c.refuse(path.join(tmpdir(), "x.txt"), ws)).toBeUndefined();
		expect(c.refuse(path.join(outside, "x.txt"), ws)).toMatch(
			/outside the folders/,
		);
		expect(c.refuse("../outside/x.txt", ws)).toMatch(/outside the folders/);
	});

	it("follows a link inside the workspace that points out", () => {
		const { ws, outside } = fixture();
		symlinkSync(outside, path.join(ws, "escape"), "dir");
		const c = createWriteConfinement([ws]);
		expect(c.refuse("escape/x.txt", ws)).toMatch(/outside the folders/);
	});

	it("reads the paths of a patch", () => {
		expect(
			patchPaths(
				"*** Begin Patch\n*** Add File: a.txt\n+x\n*** Update File: b.txt\n*** Move to: c.txt\n*** Delete File: d.txt\n*** End Patch",
			),
		).toEqual(["a.txt", "b.txt", "c.txt", "d.txt"]);
	});

	it("refuses the editor, a patch and an in-place sed outside, lets a printing sed run", async () => {
		const { ws, outside } = fixture();
		const ran: string[] = [];
		const executors = confineFileWrites(
			{
				editor: async () => {
					ran.push("editor");
					return "ok";
				},
				applyPatch: async () => {
					ran.push("patch");
					return "ok";
				},
				sed: async () => {
					ran.push("sed");
					return [];
				},
			},
			createWriteConfinement([ws]),
		);
		const ctx = {} as never;
		const far = path.join(outside, "f.txt");
		await expect(
			executors.editor?.({ command: "create", path: far } as never, ws, ctx),
		).rejects.toThrow(/outside the folders/);
		await expect(
			executors.applyPatch?.(
				{ input: `*** Add File: ${far}\n+x` } as never,
				ws,
				ctx,
			),
		).rejects.toThrow(/outside/);
		await expect(
			executors.sed?.(
				{ script: "s/a/b/", files: [far], in_place: true } as never,
				ws,
				ctx,
			),
		).rejects.toThrow(/outside/);
		await executors.sed?.({ script: "s/a/b/", files: [far] } as never, ws, ctx);
		await executors.editor?.(
			{ command: "create", path: "in.txt" } as never,
			ws,
			ctx,
		);
		expect(ran).toEqual(["sed", "editor"]);
	});
});
