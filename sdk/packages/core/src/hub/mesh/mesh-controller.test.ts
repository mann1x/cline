import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HubMesh } from "./mesh-controller";

describe("the hub's mesh controller", () => {
	let root = "";
	const previous = process.env.CEREBRILINE_DATA_DIR;
	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), "mesh-ctl-"));
		process.env.CEREBRILINE_DATA_DIR = join(root, "data");
	});
	afterAll(() => {
		if (previous === undefined) delete process.env.CEREBRILINE_DATA_DIR;
		else process.env.CEREBRILINE_DATA_DIR = previous;
		rmSync(root, { recursive: true, force: true });
	});

	it("listens when turned on, pairs with a code, and forgets a peer both ways", async () => {
		const settingsB = { enabled: false, port: 0, name: "solidpc" };
		const b = new HubMesh({
			pathname: "/hub",
			accept: (_r, socket) => socket.destroy(),
			dir: join(root, "b"),
			settings: () => settingsB,
		});
		const a = new HubMesh({
			pathname: "/hub",
			accept: (_r, socket) => socket.destroy(),
			dir: join(root, "a"),
			settings: () => ({ enabled: false, port: 0, name: "pandorum" }),
		});
		try {
			await b.apply();
			expect(b.status().listening).toBe(false);
			expect(() => b.pairCode()).toThrow(/Turn on/);
			settingsB.enabled = true;
			await b.apply();
			const listening = b.status();
			expect(listening.listening).toBe(true);
			const code = b.pairCode().pairCode?.code ?? "";
			expect(code).toMatch(/^\d{4} \d{4}$/);

			const afterPair = await a.pair({
				host: "127.0.0.1",
				port: listening.port,
				code,
			});
			expect(afterPair.peers).toEqual([
				expect.objectContaining({
					name: "solidpc",
					outbound: true,
					inbound: false,
					address: "127.0.0.1",
				}),
			]);
			expect(b.status().peers).toEqual([
				expect.objectContaining({
					name: "pandorum",
					inbound: true,
					outbound: false,
				}),
			]);
			expect(b.status().pairCode).toBeUndefined();
			const id = afterPair.peers[0]?.id ?? "";
			expect(a.reachable(id)?.token).toBeTruthy();

			expect(a.remove(id).peers).toEqual([]);
			expect(a.reachable(id)).toBeUndefined();
		} finally {
			await a.close();
			await b.close();
		}
	});

	it("pairing again with a hub that has a new key replaces the old record on both sides", async () => {
		const dirB = join(root, "rb");
		const settingsB = { enabled: true, port: 0, name: "solidpc" };
		let b = new HubMesh({
			pathname: "/hub",
			accept: (_r, socket) => socket.destroy(),
			dir: dirB,
			settings: () => settingsB,
		});
		const a = new HubMesh({
			pathname: "/hub",
			accept: (_r, socket) => socket.destroy(),
			dir: join(root, "ra"),
			settings: () => ({ enabled: false, port: 0, name: "pandorum" }),
		});
		try {
			await b.apply();
			const port = b.status().port;
			const first = await a.pair({
				host: "127.0.0.1",
				port,
				code: b.pairCode().pairCode?.code ?? "",
			});
			const oldId = first.peers[0]?.id ?? "";

			// The other hub starts over with a new key, at the same address.
			await b.close();
			rmSync(join(dirB, "hub-key.pem"));
			rmSync(join(dirB, "hub-cert.pem"));
			settingsB.port = port;
			b = new HubMesh({
				pathname: "/hub",
				accept: (_r, socket) => socket.destroy(),
				dir: dirB,
				settings: () => settingsB,
			});
			await b.apply();
			const second = await a.pair({
				host: "127.0.0.1",
				port,
				code: b.pairCode().pairCode?.code ?? "",
			});
			expect(second.peers).toHaveLength(1);
			expect(second.peers[0]?.id).not.toBe(oldId);
			expect(a.reachable(oldId)).toBeUndefined();
			// And again with the same key: still one each side.
			const third = await a.pair({
				host: "127.0.0.1",
				port,
				code: b.pairCode().pairCode?.code ?? "",
			});
			expect(third.peers).toHaveLength(1);
			expect(b.status().peers).toHaveLength(1);
		} finally {
			await a.close();
			await b.close();
		}
	});
});
