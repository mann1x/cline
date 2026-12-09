import { afterEach, beforeEach, describe, it, mock } from "bun:test"
import "should"
import * as actualDiskModule from "@core/storage/disk"
import fs, * as actualFsPromises from "fs/promises"
import os from "os"
import path from "path"
import sinon from "sinon"

// Same module-level mocking as McpHub.deleteServerRPC.test.ts: bun loads real
// ESM, so the settings path and the file writers have to be replaced on the
// exact specifiers the SUT imports.
const realWriteFile = actualFsPromises.writeFile
const getMcpSettingsFilePathStub: sinon.SinonStub = sinon.stub()
const writeFileStub: sinon.SinonStub = sinon.stub()
const diskMock = () => ({ ...actualDiskModule, getMcpSettingsFilePath: getMcpSettingsFilePathStub })
const fsPromisesNamespace = { ...actualFsPromises, writeFile: writeFileStub }
const fsPromisesMock = () => ({ ...fsPromisesNamespace, default: fsPromisesNamespace })
mock.module("@core/storage/disk", diskMock)
mock.module("@/core/storage/disk", diskMock)
mock.module("fs/promises", fsPromisesMock)
mock.module("node:fs/promises", fsPromisesMock)

// The failure path reports to the user through the host bridge, which no unit
// test stands up. Without this the dialog throws over whatever actually went
// wrong and the test reports the wrong error.
const shownMessages: string[] = []
mock.module("@/hosts/host-provider", () => ({
	HostProvider: { window: { showMessage: async (request: { message: string }) => shownMessages.push(request.message) } },
}))

import { McpHub } from "../McpHub"

/**
 * Changing the credentials of a server that already exists: the headers of a
 * remote one, the environment of a local one (mann1x/cline#120).
 */
describe("McpHub.updateServerCredentialsRPC", () => {
	let sandbox: sinon.SinonSandbox
	let tempDir: string
	let settingsPath: string
	let hub: McpHub

	const writeSettings = async (mcpServers: Record<string, unknown>) => {
		await fs.writeFile(settingsPath, JSON.stringify({ mcpServers }, null, 2))
	}
	const readSettings = async () => JSON.parse(await fs.readFile(settingsPath, "utf-8"))

	beforeEach(async () => {
		sandbox = sinon.createSandbox()
		tempDir = path.join(os.tmpdir(), `mcp-credentials-${Date.now()}-${Math.random().toString(36).slice(2)}`)
		await fs.mkdir(tempDir, { recursive: true })
		settingsPath = path.join(tempDir, "cline_mcp_settings.json")
		getMcpSettingsFilePathStub.reset()
		getMcpSettingsFilePathStub.resolves(settingsPath)
		writeFileStub.reset()
		writeFileStub.callsFake((...args: unknown[]) => (realWriteFile as (...a: unknown[]) => Promise<void>)(...args))
		shownMessages.length = 0

		hub = Object.create(McpHub.prototype) as McpHub
		;(hub as any).getSettingsDirectoryPath = async () => tempDir
		;(hub as any).connections = []
		sandbox.stub(hub as any, "updateServerConnectionsRPC").resolves()
		sandbox.stub(hub as any, "getSortedMcpServers").returns([])
	})

	afterEach(async () => {
		sandbox.restore()
		await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
	})

	it("replaces a remote server's API key, keeping its sign-in and the rest", async () => {
		const oauth = { redirectUrl: "http://127.0.0.1:14561/callback" }
		await writeSettings({
			api: { url: "https://mcp.example/mcp", headers: { Authorization: "Bearer old", "X-Team": "t1" }, oauth },
		})

		await hub.updateServerCredentialsRPC("api", { changes: [{ name: "Authorization", value: "Bearer new" }] })

		const persisted = (await readSettings()).mcpServers.api
		persisted.headers.should.deepEqual({ Authorization: "Bearer new", "X-Team": "t1" })
		persisted.oauth.should.deepEqual(oauth)
		persisted.url.should.equal("https://mcp.example/mcp")
		sinon.assert.calledOnce((hub as any).updateServerConnectionsRPC)
	})

	it("sets a local server's environment, and removes a variable", async () => {
		await writeSettings({ local: { command: "npx", args: ["server"], env: { API_KEY: "old", DEBUG: "1" } } })

		await hub.updateServerCredentialsRPC("local", { changes: [{ name: "API_KEY", value: "new" }, { name: "DEBUG" }] })

		const persisted = (await readSettings()).mcpServers.local
		persisted.env.should.deepEqual({ API_KEY: "new" })
		Object.hasOwn(persisted, "headers").should.be.false()
	})

	it("clears every credential, leaving no empty object behind", async () => {
		await writeSettings({ api: { url: "https://mcp.example/mcp", headers: { Authorization: "Bearer old" } } })

		await hub.updateServerCredentialsRPC("api", { changes: [], clearAll: true })

		Object.hasOwn((await readSettings()).mcpServers.api, "headers").should.be.false()
	})

	it("writes nothing for a bad name, and the message names no value", async () => {
		await writeSettings({ api: { url: "https://mcp.example/mcp", headers: { Authorization: "Bearer keep-me" } } })

		await hub
			.updateServerCredentialsRPC("api", {
				changes: [
					{ name: "Authorization", value: "Bearer sk-should-not-appear" },
					{ name: "Bad Name", value: "x" },
				],
			})
			.should.be.rejectedWith(/cannot be a header name/)

		;(await readSettings()).mcpServers.api.headers.should.deepEqual({ Authorization: "Bearer keep-me" })
		shownMessages.join(" ").should.not.containEql("sk-should-not-appear")
		sinon.assert.notCalled((hub as any).updateServerConnectionsRPC)
	})

	it("refuses a server that is not in the settings", async () => {
		await writeSettings({})
		await hub
			.updateServerCredentialsRPC("ghost", { changes: [{ name: "A", value: "1" }] })
			.should.be.rejectedWith(/not found/)
	})
})
