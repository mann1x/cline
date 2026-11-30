import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { messagingCliAsset, messagingCliPaths, parseSha256Sums, provisionMessagingCli } from "./messaging-cli"

const dirs: string[] = []
function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "messaging-cli-"))
	dirs.push(dir)
	return dir
}
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const archive = Buffer.from("pretend this is a tar.gz")
const asset = messagingCliAsset("linux", "x64")

function deps(sums: string, opts: { packsBinary?: boolean } = {}) {
	const fetched: string[] = []
	return {
		fetched,
		deps: {
			fetch: async (url: string) => {
				fetched.push(url)
				const isSums = url.endsWith("SHA256SUMS.txt")
				return {
					ok: true,
					status: 200,
					text: async () => (isSums ? sums : ""),
					arrayBuffer: async () => archive.buffer.slice(archive.byteOffset, archive.byteOffset + archive.byteLength),
				}
			},
			extract: async (_file: string, into: string) => {
				if (opts.packsBinary !== false) {
					mkdirSync(join(into, "bin"), { recursive: true })
					writeFileSync(join(into, "bin", "cline"), "#!/bin/sh\n")
				}
			},
		},
	}
}

const goodSums = `${createHash("sha256").update(archive).digest("hex")}  ${asset}\n`
const input = (dataDir: string, extra: Record<string, unknown> = {}) => ({
	dataDir,
	version: "4.100.317",
	platform: "linux",
	arch: "x64",
	env: {},
	...extra,
})

describe("provisionMessagingCli", () => {
	it("parses sha256sum output, binary marker included", () => {
		const sums = parseSha256Sums(`${"a".repeat(64)}  one.tar.gz\r\n${"B".repeat(64)} *two.tar.gz\nnoise`)
		expect(sums.get("one.tar.gz")).toBe("a".repeat(64))
		expect(sums.get("two.tar.gz")).toBe("b".repeat(64))
		expect(sums.size).toBe(2)
	})

	it("downloads, checks and stages the release's CLI", async () => {
		const dataDir = tempDir()
		const { deps: d, fetched } = deps(goodSums)
		const result = await provisionMessagingCli(input(dataDir), d)
		expect(result).toEqual({
			ok: true,
			executable: messagingCliPaths(dataDir, "4.100.317", "linux").executable,
			source: "downloaded",
		})
		expect(fetched[1]).toBe(`https://github.com/mann1x/cline/releases/download/v4.100.317/${asset}`)
		expect(existsSync(join(dataDir, "hub", "cli", "4.100.317", asset))).toBe(false)
	})

	it("reuses a staged CLI without fetching", async () => {
		const dataDir = tempDir()
		await provisionMessagingCli(input(dataDir), deps(goodSums).deps)
		const second = deps(goodSums)
		const result = await provisionMessagingCli(input(dataDir), second.deps)
		expect(result.ok && result.source).toBe("staged")
		expect(second.fetched).toEqual([])
	})

	it("never downloads for a status check", async () => {
		const { deps: d, fetched } = deps(goodSums)
		const result = await provisionMessagingCli(input(tempDir(), { download: false }), d)
		expect(result.ok).toBe(false)
		expect(fetched).toEqual([])
	})

	it("refuses an archive whose hash does not match, unpacking nothing", async () => {
		const dataDir = tempDir()
		const result = await provisionMessagingCli(input(dataDir), deps(`${"0".repeat(64)}  ${asset}\n`).deps)
		expect(result.ok).toBe(false)
		expect(!result.ok && result.reason).toContain("SHA-256")
		expect(existsSync(join(dataDir, "hub", "cli", "4.100.317"))).toBe(false)
	})

	it("refuses an archive without bin/cline", async () => {
		const dataDir = tempDir()
		const result = await provisionMessagingCli(input(dataDir), deps(goodSums, { packsBinary: false }).deps)
		expect(!result.ok && result.reason).toContain("bin/cline")
		expect(existsSync(join(dataDir, "hub", "cli", "4.100.317"))).toBe(false)
	})

	it("says when the release has no CLI for the platform", async () => {
		const result = await provisionMessagingCli(input(tempDir(), { arch: "riscv64" }), deps(goodSums).deps)
		expect(!result.ok && result.reason).toContain("no CLI for linux-riscv64")
	})

	it("takes the environment's CLI first", async () => {
		const dir = tempDir()
		const cli = join(dir, "cline")
		writeFileSync(cli, "")
		const { deps: d, fetched } = deps(goodSums)
		const result = await provisionMessagingCli(input(dir, { env: { CEREBRILINE_MESSAGING_CLI: cli } }), d)
		expect(result).toEqual({ ok: true, executable: cli, source: "env" })
		expect(fetched).toEqual([])
	})
})
