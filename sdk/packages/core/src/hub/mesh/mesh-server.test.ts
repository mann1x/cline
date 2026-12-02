import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { createHubIdentity } from "./identity";
import { pairWithHub, pinnedTls } from "./mesh-client";
import { startMeshServer } from "./mesh-server";
import { createPairCode, type PairCode, readHubPeers } from "./pairing";

describe("the mesh listener", () => {
	const cleanup: Array<() => Promise<void> | void> = [];
	afterEach(async () => {
		for (const step of cleanup.splice(0).reverse()) await step();
	});

	async function target() {
		const dir = mkdtempSync(join(tmpdir(), "mesh-"));
		cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
		const identity = createHubIdentity();
		let code: PairCode | undefined = createPairCode();
		const accepted: string[] = [];
		const server = await startMeshServer({
			identity,
			dir,
			name: "solidpc",
			host: "127.0.0.1",
			port: 0,
			pathname: "/hub",
			pairCode: () => code,
			onPaired: () => {
				code = undefined;
			},
			accept: (_req, socket, _head, peer) => {
				accepted.push(peer.name);
				socket.write(
					"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n",
				);
				socket.destroy();
			},
		});
		cleanup.push(() => server.close());
		return { dir, identity, server, code: () => code, accepted };
	}

	it("pairs with the right code, once, and lets the paired hub in with its token", async () => {
		const t = await target();
		const joining = createHubIdentity();
		const shown = t.code()?.code ?? "";
		const paired = await pairWithHub({
			host: "127.0.0.1",
			port: t.server.port,
			code: shown,
			identity: joining,
			name: "pandorum",
		});
		expect(paired.peer.id).toBe(t.identity.fingerprint);
		expect(paired.peer.name).toBe("solidpc");
		expect(readHubPeers(t.dir).map((p) => p.name)).toEqual(["pandorum"]);
		expect(t.code()).toBeUndefined();
		await expect(
			pairWithHub({
				host: "127.0.0.1",
				port: t.server.port,
				code: shown,
				identity: createHubIdentity(),
				name: "x",
			}),
		).rejects.toThrow(/no pairing code/);

		const status = (token: string) =>
			new Promise<string>((resolve) => {
				const ws = new WebSocket(`wss://127.0.0.1:${t.server.port}/hub`, {
					...pinnedTls(paired.peer.certPem),
					headers: { Authorization: `Bearer ${token}` },
				});
				ws.on("unexpected-response", (_req, res) =>
					resolve(String(res.statusCode)),
				);
				ws.on("error", () => resolve("error"));
				ws.on("open", () => resolve("open"));
				ws.on("close", () => resolve("closed"));
			});
		await status(paired.token);
		expect(t.accepted).toEqual(["pandorum"]);
		expect(await status("not-a-token")).toBe("401");
	});

	it("refuses a wrong code and keeps nothing", async () => {
		const t = await target();
		await expect(
			pairWithHub({
				host: "127.0.0.1",
				port: t.server.port,
				code: "00000000",
				identity: createHubIdentity(),
				name: "x",
			}),
		).rejects.toThrow(/Wrong code|void/);
		expect(readHubPeers(t.dir)).toEqual([]);
	});
});
