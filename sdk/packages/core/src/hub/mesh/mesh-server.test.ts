import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type ClientOptions, WebSocket } from "ws";
import { createHubIdentity, HUB_TLS_NAME } from "./identity";
import { freshPeerCertificate, pairWithHub, pinnedTls } from "./mesh-client";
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
				// Top level for node's ws, nested for Bun's (as the hub client does).
				const pinned = pinnedTls(paired.peer.certPem);
				const ws = new WebSocket(`wss://127.0.0.1:${t.server.port}/hub`, {
					...pinned,
					tls: pinned,
					headers: { Authorization: `Bearer ${token}` },
				} as unknown as ClientOptions);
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

	it("re-pins a hub that reissued its certificate with the same key, and nothing else", async () => {
		const t = await target();
		// What a peer kept from before the hub's address moved: same key, no 127.0.0.1.
		const before = createHubIdentity(new Date(), {
			keyPem: t.identity.keyPem,
			names: { dns: [HUB_TLS_NAME], ips: [] },
		});
		expect(before.fingerprint).toBe(t.identity.fingerprint);
		expect(
			await freshPeerCertificate(
				before.certPem,
				t.identity.fingerprint,
				"127.0.0.1",
				t.server.port,
			),
		).toBe(t.identity.certPem);
		// Another key at that address is not taken.
		expect(
			await freshPeerCertificate(
				before.certPem,
				createHubIdentity().fingerprint,
				"127.0.0.1",
				t.server.port,
			),
		).toBeUndefined();
		// A kept certificate that names the address is used as it is.
		expect(
			await freshPeerCertificate(
				t.identity.certPem,
				t.identity.fingerprint,
				"127.0.0.1",
				1,
			),
		).toBe(t.identity.certPem);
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
