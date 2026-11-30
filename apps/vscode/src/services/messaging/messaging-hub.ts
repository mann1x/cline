/**
 * The Messaging settings' line to the hub: the one the CLI and the service
 * run, found by its discovery record, started with the messaging CLI when
 * there is none. Every window, the CLI and the chat edit the same
 * configuration through it (`connector.*`), so a change in one shows in all.
 */

import { execFile } from "node:child_process"
import {
	NodeHubClient,
	probeHubServer,
	readHubDiscovery,
	resolveProductionHubOwnerContext,
	resolveSharedHubOwnerContext,
} from "@cline/core"
import { type HubCommandName, resolveClineBuildEnv } from "@cline/shared"

export interface HubEndpoint {
	url: string
	authToken?: string
}

function ownerContext() {
	// The CLI's rule (apps/cli hub.ts), so both find the same hub.
	return resolveClineBuildEnv() === "production" ? resolveProductionHubOwnerContext() : resolveSharedHubOwnerContext()
}

/** The running hub, or undefined. */
export async function findMessagingHub(): Promise<HubEndpoint | undefined> {
	const discovery = await readHubDiscovery(ownerContext().discoveryPath)
	if (!discovery?.url) {
		return undefined
	}
	const health = await probeHubServer(discovery.url, { authToken: discovery.authToken })
	return health?.url ? { url: discovery.url, authToken: discovery.authToken } : undefined
}

function run(file: string, args: string[]): Promise<{ code: number; output: string }> {
	return new Promise((resolve) => {
		execFile(file, args, { windowsHide: true, timeout: 120_000 }, (error, stdout, stderr) => {
			const code = error
				? typeof (error as { code?: unknown }).code === "number"
					? (error as { code: number }).code
					: 1
				: 0
			resolve({ code, output: `${stdout}${stderr}`.trim() })
		})
	})
}

/** The running hub, started with `cli hub start` when there is none. */
export async function ensureMessagingHub(cli: string): Promise<HubEndpoint> {
	const running = await findMessagingHub()
	if (running) {
		return running
	}
	const started = await run(cli, ["hub", "start"])
	if (started.code !== 0) {
		throw new Error(`Starting the hub failed: ${started.output || `exit ${started.code}`}`)
	}
	const hub = await findMessagingHub()
	if (!hub) {
		throw new Error("The hub started but cannot be reached.")
	}
	return hub
}

/** One hub command; the reply's payload. */
export async function messagingHubCommand(
	hub: HubEndpoint,
	command: HubCommandName,
	payload?: Record<string, unknown>,
): Promise<unknown> {
	const client = new NodeHubClient({
		url: hub.url,
		authToken: hub.authToken,
		clientType: "cerebriline-vscode-messaging",
		displayName: "Cerebriline Messaging settings",
	})
	try {
		await client.connect()
		const reply = await client.command(command, payload)
		return reply.payload
	} finally {
		client.close()
	}
}

/** `cli <args>`, for the service commands. */
export async function runMessagingCli(cli: string, args: string[]): Promise<{ code: number; output: string }> {
	return await run(cli, args)
}
