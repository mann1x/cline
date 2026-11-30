import { spawn } from "node:child_process"
import { buildConnectorConnectArgs, CONNECTOR_PLATFORMS, type ConnectorChannelsResponse } from "@cline/shared"
import { connectorSecretKey, readConnectorSecret, resolveClineDataDir } from "@cline/shared/storage"
import { String as ProtoString, type StringRequest } from "@shared/proto/cline/common"
import { ExtensionRegistryInfo } from "@/registry"
import { provisionMessagingCli, systemTarExtract } from "@/services/messaging/messaging-cli"
import {
	ensureMessagingHub,
	findMessagingHub,
	type HubEndpoint,
	messagingHubCommand,
	runMessagingCli,
} from "@/services/messaging/messaging-hub"
import type { Controller } from ".."

/**
 * The Messaging settings' one call, JSON in and out:
 *
 * - `{op:"status"}`: the CLI, the hub, the channels (catalog, saved
 *   settings, running bots) and the service. Starts nothing.
 * - `{op:"enable"}`: gets the CLI (downloaded for this release when needed)
 *   and starts the hub.
 * - `{op:"configure", channel, values, security}`: saves a channel's
 *   settings (a token goes to the vault).
 * - `{op:"start", channel}`: starts the channel's bot from its settings.
 * - `{op:"stop"|"restart", channel, instanceId}`: through the hub.
 * - `{op:"service", verb}`: `install`, `install-auto`, `uninstall`, `start`,
 *   `stop` or `status` of the background service (Windows so far).
 *
 * Answers `{ok, error?, ...status}`.
 */

/** Where a secret field's value reaches the connector: its environment. */
const SECRET_ENV: Record<string, Record<string, string>> = {
	telegram: { "-k": "TELEGRAM_BOT_TOKEN" },
}

interface MessagingStatus {
	cli?: { executable: string; source: string }
	hub?: { url: string }
	channels?: ConnectorChannelsResponse
	service?: string
}

async function getCli(download: boolean): Promise<{ executable?: string; error?: string }> {
	const result = await provisionMessagingCli(
		{
			dataDir: resolveClineDataDir(),
			version: ExtensionRegistryInfo.version,
			platform: process.platform,
			arch: process.arch,
			env: process.env,
			download,
		},
		{ fetch: (url) => fetch(url), extract: systemTarExtract },
	)
	return result.ok ? { executable: result.executable } : { error: result.reason }
}

async function status(cli: string | undefined, hub: HubEndpoint | undefined): Promise<MessagingStatus> {
	const out: MessagingStatus = {}
	if (cli) {
		out.cli = { executable: cli, source: "staged" }
	}
	if (hub) {
		out.hub = { url: hub.url }
		out.channels = (await messagingHubCommand(hub, "connector.channels")) as ConnectorChannelsResponse
	}
	if (cli && process.platform === "win32") {
		const service = await runMessagingCli(cli, ["hub", "service", "status"])
		out.service = service.code === 0 ? service.output : "not installed"
	}
	return out
}

/** `cli connect <channel> <saved args>`, the token in the environment. */
async function startChannel(cli: string, channels: ConnectorChannelsResponse, channel: string): Promise<string> {
	const platform = CONNECTOR_PLATFORMS.find((entry) => entry.id === channel)
	const saved = channels.configured.find((entry) => entry.id === channel)
	if (!platform || !saved) {
		throw new Error(`Save the ${platform?.name ?? channel} settings first.`)
	}
	const args = buildConnectorConnectArgs(platform, saved.values ?? {}, saved.security)
	const env: Record<string, string | undefined> = { ...process.env }
	for (const field of platform.fields) {
		if (!field.secret) continue
		const name = SECRET_ENV[channel]?.[field.flag]
		const value = readConnectorSecret(channel, connectorSecretKey.field(field.flag))
		if (!value || !name) {
			throw new Error(`${field.label} is not set.`)
		}
		env[name] = value
	}
	return await new Promise((resolve, reject) => {
		const child = spawn(cli, ["connect", channel, ...args], { env, windowsHide: true })
		let output = ""
		child.stdout.on("data", (chunk) => {
			output += chunk
		})
		child.stderr.on("data", (chunk) => {
			output += chunk
		})
		child.on("error", reject)
		// `connect` starts the bot in the background and exits.
		child.on("close", (code) => (code === 0 ? resolve(output.trim()) : reject(new Error(output.trim() || `exit ${code}`))))
	})
}

export async function messagingAction(_controller: Controller, request: StringRequest): Promise<ProtoString> {
	const answer = (value: Record<string, unknown>) => ProtoString.create({ value: JSON.stringify(value) })
	let action: Record<string, unknown> = {}
	try {
		action = JSON.parse(request.value) as Record<string, unknown>
	} catch {
		return answer({ ok: false, error: "Not a JSON action." })
	}
	const op = typeof action.op === "string" ? action.op : ""
	const channel = typeof action.channel === "string" ? action.channel : ""
	try {
		if (op === "status") {
			const cli = await getCli(false)
			return answer({ ok: true, ...(await status(cli.executable, await findMessagingHub())) })
		}
		const cli = await getCli(true)
		if (!cli.executable) {
			return answer({ ok: false, error: cli.error ?? "No CLI." })
		}
		if (op === "service") {
			const verb = typeof action.verb === "string" ? action.verb : ""
			const args =
				verb === "install-auto"
					? ["hub", "service", "install", "--auto"]
					: ["install", "uninstall", "start", "stop", "status"].includes(verb)
						? ["hub", "service", verb]
						: undefined
			if (!args) {
				return answer({ ok: false, error: `Unknown service command "${verb}".` })
			}
			const result = await runMessagingCli(cli.executable, args)
			const hub = await findMessagingHub()
			return answer({
				ok: result.code === 0,
				...(result.code === 0 ? { message: result.output } : { error: result.output || `exit ${result.code}` }),
				...(await status(cli.executable, hub)),
			})
		}
		const hub = await ensureMessagingHub(cli.executable)
		if (op === "enable") {
			return answer({ ok: true, ...(await status(cli.executable, hub)) })
		}
		if (op === "configure") {
			await messagingHubCommand(hub, "connector.configure", {
				channel,
				values: action.values ?? {},
				security: action.security ?? { enabled: false, values: {} },
			})
			return answer({ ok: true, message: "Saved.", ...(await status(cli.executable, hub)) })
		}
		if (op === "start") {
			const channels = (await messagingHubCommand(hub, "connector.channels")) as ConnectorChannelsResponse
			const connection = channels.connections?.find((entry) => entry.id === channel)
			if (!channels.configured.some((entry) => entry.id === channel) && connection) {
				// A bot made with `cline connect`: the hub restarts it from its saved arguments.
				await messagingHubCommand(hub, "connector.start", { channel, instanceId: connection.instanceId })
				return answer({ ok: true, ...(await status(cli.executable, hub)) })
			}
			const message = await startChannel(cli.executable, channels, channel)
			return answer({ ok: true, message, ...(await status(cli.executable, hub)) })
		}
		if (op === "stop" || op === "restart") {
			const instanceId = typeof action.instanceId === "string" ? action.instanceId : ""
			await messagingHubCommand(
				hub,
				op === "stop" ? "connector.stop" : "connector.start",
				op === "stop" ? { channel, instanceId } : { channel, instanceId, restart: true },
			)
			return answer({ ok: true, ...(await status(cli.executable, hub)) })
		}
		return answer({ ok: false, error: `Unknown messaging action "${op}".` })
	} catch (error) {
		return answer({ ok: false, error: error instanceof Error ? error.message : String(error) })
	}
}
