import { spawn } from "node:child_process"
import path from "node:path"
import {
	buildConnectorConnectArgs,
	CONNECTOR_PLATFORMS,
	type ConnectorChannelsResponse,
	type HubCommandName,
} from "@cline/shared"
import {
	connectorSecretKey,
	ensureHubWorkspace,
	readConnectorSecret,
	readHubSandbox,
	resolveClineDataDir,
	resolveHubWorkspace,
	writeHubSandbox,
	writeHubWorkspace,
} from "@cline/shared/storage"
import { String as ProtoString, type StringRequest } from "@shared/proto/cline/common"
import { HostProvider } from "@/hosts/host-provider"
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
 * - `{op:"stop"|"restart", channel, instanceId}`: through the hub. A stop
 *   stops the bot now and leaves whether it starts with the hub alone.
 * - `{op:"hub-folder", folder}`: the folder hub sessions work in (empty:
 *   back to ~/Cerebriline).
 * - `{op:"hub-sandbox", enabled?, extraFolders?}`: whether hub sessions are
 *   confined, and the folders they may write besides their own. A folder
 *   taken off the list gives its Windows Low label back.
 * - `{op:"autostart", channel, instanceId, enabled}`: whether the saved bot
 *   starts with the hub (the card's "Start with the hub").
 * - `{op:"service", verb}`: `install`, `install-auto`, `uninstall`, `start`,
 *   `stop` or `status` of the background service: a Windows service, a
 *   systemd user unit on Linux, a LaunchAgent on macOS.
 *
 * Answers `{ok, error?, ...status}`.
 */

/** Where a secret field's value reaches the connector: its environment. */
const SECRET_ENV: Record<string, Record<string, string>> = {
	telegram: { "-k": "TELEGRAM_BOT_TOKEN" },
	discord: { "--bot-token": "DISCORD_BOT_TOKEN" },
}

/** Where `cline hub service` has a backend. */
const SERVICE_PLATFORMS = new Set<NodeJS.Platform>(["win32", "linux", "darwin"])

interface MessagingStatus {
	cli?: { executable: string; source: string }
	/** The hub answering at its discovery address, with `hub.status`. */
	hub?: { url: string; status?: Record<string, unknown> }
	channels?: ConnectorChannelsResponse
	/** The supervisor's view of each bot (running, backoff, failed, stopped). */
	supervised?: unknown[]
	/** `hub service status --json`. */
	service?: Record<string, unknown>
	/** Where the service is offered, for the tab's wording. */
	platform?: NodeJS.Platform
	/** The folder hub sessions work in: every bot's, unless a chat moved. */
	hubFolder?: string
	/** Whether hub sessions are confined, and their extra writable folders. */
	hubSandbox?: { enabled: boolean; extraFolders: string[] }
	/** Other hubs: the hub's mesh.status (absent from a hub without the mesh). */
	hubMesh?: Record<string, unknown>
}

/**
 * Windows: takes the Low label off folders a hub session may no longer write
 * (the launcher labelled them so a confined command could). Elsewhere there
 * is nothing to undo.
 */
async function unlabelFolders(folders: string[]): Promise<string | undefined> {
	if (process.platform !== "win32" || folders.length === 0 || !HostProvider.isInitialized()) return undefined
	const launcher = path.join(HostProvider.get().extensionFsPath, "assets", "sandbox", "cerebriline-sandbox.exe")
	return new Promise((resolve) => {
		const child = spawn(launcher, ["--unlabel", ...folders], { windowsHide: true })
		let errors = ""
		child.stderr.on("data", (chunk) => {
			errors += String(chunk)
		})
		child.on("error", (error) => resolve(error.message))
		child.on("close", (code) => resolve(code === 0 ? undefined : errors.trim() || `exit ${code}`))
	})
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
		const hubStatus = await messagingHubCommand(hub, "hub.status").catch(() => undefined)
		out.hub = { url: hub.url, status: hubStatus as Record<string, unknown> | undefined }
		out.channels = (await messagingHubCommand(hub, "connector.channels")) as ConnectorChannelsResponse
		const supervised = (await messagingHubCommand(hub, "connector.supervised").catch(() => undefined)) as
			| { supervised?: unknown[] }
			| undefined
		out.supervised = supervised?.supervised ?? []
		const mesh = await messagingHubCommand(hub, "mesh.status").catch(() => undefined)
		if (mesh && typeof mesh === "object") out.hubMesh = mesh as Record<string, unknown>
	}
	out.platform = process.platform
	out.hubFolder = resolveHubWorkspace()
	out.hubSandbox = readHubSandbox()
	if (cli && SERVICE_PLATFORMS.has(process.platform)) {
		const service = await runMessagingCli(cli, ["hub", "service", "status", "--json"])
		try {
			out.service = JSON.parse(
				service.output
					.split(/\r?\n/)
					.filter((line) => line.startsWith("{"))
					.pop() ?? "",
			)
		} catch {
			out.service = { installed: false, state: "unknown", error: service.output }
		}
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
	// Never this process's folder: a bot started from here took VS Code's
	// install folder (pandorum, 2026-12-01). Its sessions use the hub's.
	const cwd = ensureHubWorkspace()
	const env: Record<string, string | undefined> = { ...process.env }
	for (const field of platform.fields) {
		if (!field.secret) continue
		const name = SECRET_ENV[channel]?.[field.flag]
		// The settings' copy, or the one a running bot of this channel keeps.
		const value =
			readConnectorSecret(channel, connectorSecretKey.field(field.flag)) ??
			channels.connections
				?.filter((connection) => connection.id === channel && connection.instanceId)
				.map((connection) => readConnectorSecret(channel, connectorSecretKey.instance(connection.instanceId ?? "")))
				.find((found) => found !== undefined)
		if (!value || !name) {
			throw new Error(`${field.label} is not set.`)
		}
		env[name] = value
	}
	return await new Promise((resolve, reject) => {
		const child = spawn(cli, ["connect", channel, ...args], { cwd, env, windowsHide: true })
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
			const verbs: Record<string, string[]> = {
				install: ["hub", "service", "install"],
				uninstall: ["hub", "service", "uninstall"],
				start: ["hub", "service", "start"],
				stop: ["hub", "service", "stop"],
				restart: ["hub", "service", "restart"],
				"autostart-on": ["hub", "service", "autostart", "on"],
				"autostart-off": ["hub", "service", "autostart", "off"],
				// The hub without the service: started and stopped the ordinary way.
				"hub-start": ["hub", "start"],
				"hub-stop": ["hub", "stop"],
			}
			const args = verbs[verb]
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
		// With the service installed, its hub is the one: start the service
		// rather than a second, ordinary hub beside it.
		if (SERVICE_PLATFORMS.has(process.platform) && !(await findMessagingHub())) {
			const described = await runMessagingCli(cli.executable, ["hub", "service", "status", "--json"])
			if (/"installed":true/.test(described.output) && !/"state":"running"/.test(described.output)) {
				await runMessagingCli(cli.executable, ["hub", "service", "start"])
				for (let waited = 0; waited < 30 && !(await findMessagingHub()); waited += 1) {
					await new Promise((resolve) => setTimeout(resolve, 1000))
				}
			}
		}
		const hub = await ensureMessagingHub(cli.executable)
		if (op === "enable") {
			return answer({ ok: true, ...(await status(cli.executable, hub)) })
		}
		if (op === "hub-sandbox") {
			const { settings, removed } = writeHubSandbox({
				...(typeof action.enabled === "boolean" ? { enabled: action.enabled } : {}),
				...(Array.isArray(action.extraFolders)
					? { extraFolders: action.extraFolders.filter((f: unknown): f is string => typeof f === "string") }
					: {}),
			})
			const unlabelError = await unlabelFolders(removed)
			return answer({
				ok: true,
				message:
					(settings.enabled
						? "Hub sessions are sandboxed: they write only their folder, the extra folders and temp."
						: "Hub sessions are not sandboxed: they write wherever the account can.") +
					" New conversations follow it; a running one keeps what it started with." +
					(unlabelError ? ` Some folders kept their write label: ${unlabelError}` : ""),
				...(await status(cli.executable, hub)),
			})
		}
		if (op === "hub-mesh") {
			const verb = typeof action.verb === "string" ? action.verb : "status"
			const commands: Record<string, HubCommandName> = {
				status: "mesh.status",
				set: "mesh.set",
				code: "mesh.pair_code",
				pair: "mesh.pair",
				remove: "mesh.remove",
			}
			const command = commands[verb]
			if (!command) return answer({ ok: false, error: `Unknown mesh command "${verb}".` })
			const payload: Record<string, unknown> = {}
			for (const key of ["enabled", "port", "name", "host", "code", "id"] as const) {
				if (action[key] !== undefined) payload[key] = action[key]
			}
			try {
				await messagingHubCommand(hub, command, payload)
				const messages: Record<string, string> = {
					set: "Saved.",
					code: "Enter this code on the other hub, under Add a hub. It works once, for 10 minutes.",
					pair: "Paired.",
					remove: "Removed: its token no longer works, both ways.",
				}
				return answer({
					ok: true,
					...(messages[verb] ? { message: messages[verb] } : {}),
					...(await status(cli.executable, hub)),
				})
			} catch (error) {
				return answer({
					ok: false,
					error: error instanceof Error ? error.message : String(error),
					...(await status(cli.executable, hub)),
				})
			}
		}
		if (op === "hub-folder") {
			const folder = writeHubWorkspace(typeof action.folder === "string" ? action.folder : "")
			return answer({
				ok: true,
				message: `Hub sessions now work in ${folder}. A running bot moves there when it restarts.`,
				...(await status(cli.executable, hub)),
			})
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
				op === "stop"
					? // Stopping is not "never start again": that is the card's own box.
						{ channel, instanceId, disableAutostart: false }
					: { channel, instanceId, restart: true },
			)
			return answer({ ok: true, ...(await status(cli.executable, hub)) })
		}
		if (op === "autostart") {
			const instanceId = typeof action.instanceId === "string" ? action.instanceId : ""
			if (typeof action.enabled !== "boolean") {
				return answer({ ok: false, error: "autostart needs enabled: true or false." })
			}
			await messagingHubCommand(hub, "connector.autostart", { channel, instanceId, enabled: action.enabled })
			return answer({ ok: true, ...(await status(cli.executable, hub)) })
		}
		return answer({ ok: false, error: `Unknown messaging action "${op}".` })
	} catch (error) {
		return answer({ ok: false, error: error instanceof Error ? error.message : String(error) })
	}
}
