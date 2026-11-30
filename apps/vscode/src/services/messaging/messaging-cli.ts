/**
 * The CLI the Messaging settings run: the bots are `cline connect` processes
 * the hub starts, and the extension carries no CLI. Turning messaging on
 * downloads the one built for this extension's release (owner, 2026-11-30),
 * checked against the release's SHA-256 list, into the data directory.
 *
 * `CEREBRILINE_MESSAGING_CLI` names an existing CLI instead (a development
 * build, or a host with no access to GitHub).
 */

import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

export const MESSAGING_RELEASE_REPO = "mann1x/cline"
export const MESSAGING_CLI_ENV = "CEREBRILINE_MESSAGING_CLI"
const SUMS_ASSET = "cerebriline-cli-SHA256SUMS.txt"

/** The release archive for a platform, named by Node's platform and arch. */
export function messagingCliAsset(platform: string, arch: string): string {
	return `cerebriline-cli-${platform}-${arch}.tar.gz`
}

/** `<dataDir>/hub/cli/<version>/`, and the executable inside it. */
export function messagingCliPaths(dataDir: string, version: string, platform: string) {
	const dir = join(dataDir, "hub", "cli", version)
	return { dir, executable: join(dir, "bin", platform === "win32" ? "cline.exe" : "cline") }
}

/** `sha256sum` output: `<hex>  <name>` per line. */
export function parseSha256Sums(text: string): Map<string, string> {
	const sums = new Map<string, string>()
	for (const line of text.split(/\r?\n/)) {
		const match = line.trim().match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/)
		if (match?.[1] && match[2]) {
			sums.set(match[2].trim(), match[1].toLowerCase())
		}
	}
	return sums
}

export function releaseAssetUrl(version: string, asset: string): string {
	return `https://github.com/${MESSAGING_RELEASE_REPO}/releases/download/v${version}/${asset}`
}

export interface ProvisionDeps {
	fetch: (
		url: string,
	) => Promise<{ ok: boolean; status: number; arrayBuffer: () => Promise<ArrayBuffer>; text: () => Promise<string> }>
	/** Unpacks a .tar.gz into a directory (the system tar). */
	extract: (archive: string, into: string) => Promise<void>
	log?: (line: string) => void
}

export type ProvisionResult =
	| { ok: true; executable: string; source: "env" | "staged" | "downloaded" }
	| { ok: false; reason: string }

/**
 * The CLI to run: the environment's, the one already staged for this
 * version, or a fresh download of it.
 */
export async function provisionMessagingCli(
	input: {
		dataDir: string
		version: string
		platform: string
		arch: string
		env?: Record<string, string | undefined>
		/** False: only a CLI already there counts (a status check never downloads). */
		download?: boolean
	},
	deps: ProvisionDeps,
): Promise<ProvisionResult> {
	const override = input.env?.[MESSAGING_CLI_ENV]?.trim()
	if (override) {
		return existsSync(override)
			? { ok: true, executable: override, source: "env" }
			: { ok: false, reason: `${MESSAGING_CLI_ENV} names ${override}, which does not exist.` }
	}
	const paths = messagingCliPaths(input.dataDir, input.version, input.platform)
	if (existsSync(paths.executable)) {
		return { ok: true, executable: paths.executable, source: "staged" }
	}
	if (input.download === false) {
		return { ok: false, reason: "The messaging CLI is not downloaded yet." }
	}
	const asset = messagingCliAsset(input.platform, input.arch)
	try {
		const sumsResponse = await deps.fetch(releaseAssetUrl(input.version, SUMS_ASSET))
		if (!sumsResponse.ok) {
			return {
				ok: false,
				reason: `Release v${input.version} has no CLI list (${SUMS_ASSET}, HTTP ${sumsResponse.status}); this build cannot download its CLI.`,
			}
		}
		const expected = parseSha256Sums(await sumsResponse.text()).get(asset)
		if (!expected) {
			return { ok: false, reason: `Release v${input.version} has no CLI for ${input.platform}-${input.arch}.` }
		}
		deps.log?.(`Downloading ${asset} (v${input.version})…`)
		const response = await deps.fetch(releaseAssetUrl(input.version, asset))
		if (!response.ok) {
			return { ok: false, reason: `Downloading ${asset} failed (HTTP ${response.status}).` }
		}
		const body = Buffer.from(await response.arrayBuffer())
		const actual = createHash("sha256").update(body).digest("hex")
		if (actual !== expected) {
			return {
				ok: false,
				reason: `${asset} does not match the release's SHA-256 (got ${actual.slice(0, 16)}…, expected ${expected.slice(0, 16)}…); nothing was unpacked.`,
			}
		}
		// Unpacked beside its final place and moved in one step, so a half
		// unpacked CLI is never taken for a staged one.
		const staging = `${paths.dir}.partial-${process.pid}`
		rmSync(staging, { recursive: true, force: true })
		mkdirSync(staging, { recursive: true })
		const archive = join(staging, asset)
		writeFileSync(archive, body)
		await deps.extract(archive, staging)
		rmSync(archive, { force: true })
		// The archive is the platform package: bin/cline(.exe) at its root.
		if (!existsSync(join(staging, "bin", input.platform === "win32" ? "cline.exe" : "cline"))) {
			rmSync(staging, { recursive: true, force: true })
			return { ok: false, reason: `${asset} holds no bin/cline; nothing was installed.` }
		}
		rmSync(paths.dir, { recursive: true, force: true })
		mkdirSync(join(paths.dir, ".."), { recursive: true })
		renameSync(staging, paths.dir)
		return { ok: true, executable: paths.executable, source: "downloaded" }
	} catch (error) {
		return { ok: false, reason: `Getting the CLI failed: ${error instanceof Error ? error.message : String(error)}` }
	}
}

/** The system tar: Windows 10+ ships one (bsdtar), as do Linux and macOS. */
export function systemTarExtract(archive: string, into: string): Promise<void> {
	const tar =
		process.platform === "win32" ? join(process.env.SystemRoot?.trim() || "C:\\Windows", "System32", "tar.exe") : "tar"
	return new Promise((resolve, reject) => {
		execFile(tar, ["-xzf", archive, "-C", into], { windowsHide: true, timeout: 300_000 }, (error, _stdout, stderr) => {
			if (error) {
				reject(new Error(`tar: ${String(stderr).trim() || error.message}`))
			} else {
				resolve()
			}
		})
	})
}
