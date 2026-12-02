import { StringRequest } from "@shared/proto/cline/common"
import { VSCodeButton, VSCodeCheckbox, VSCodeDropdown, VSCodeOption, VSCodeTextField } from "@vscode/webview-ui-toolkit/react"
import { useCallback, useEffect, useState } from "react"
import { CopyButton } from "@/components/common/CopyButton"
import { StateServiceClient } from "@/services/grpc-client"
import Section from "../Section"

/**
 * Messaging: talk with Cerebriline from Telegram (and the other platforms the
 * hub serves). Two things are managed here, each with its own status light:
 *
 * - the hub, which runs the bots (as a Windows service when installed, so it
 *   keeps running with no window open, from boot if asked);
 * - each bot, started, restarted and stopped by the hub.
 *
 * The settings live in the hub, so every window, the CLI and the chat see the
 * same ones. Turning messaging on downloads the CLI built for this release.
 */

interface FieldDef {
	flag: string
	label: string
	placeholder?: string
	required?: boolean
	help?: string[]
	initialValue?: string
	options?: Array<{ value: string; label: string; hint?: string }>
	secret?: boolean
	/** Shown only while another field has (or lacks) a value: Discord's public key with a base URL. */
	includeWhen?: { flag: string; equals?: string; notEquals?: string }
}

/** What a field is for and where its value comes from, shown under it (a tooltip hid it). */
const FieldHelp = ({ lines }: { lines?: string[] }) =>
	lines?.length ? (
		<ul className="m-0 pl-4 text-xs text-[var(--vscode-descriptionForeground)] list-disc">
			{lines.map((line) => (
				<li key={line}>{line}</li>
			))}
		</ul>
	) : null

/** The hub's rule (shouldIncludeConnectorField): a field whose condition fails is not sent. */
function fieldApplies(field: FieldDef, valueOf: (flag: string) => string): boolean {
	const condition = field.includeWhen
	if (!condition) return true
	const current = valueOf(condition.flag)
	if (condition.equals !== undefined && current !== condition.equals) return false
	if (condition.notEquals !== undefined && current === condition.notEquals) return false
	return true
}

interface SecurityFieldDef {
	key: string
	label: string
	placeholder?: string
	help?: string[]
}

interface Channel {
	id: string
	name: string
	hint: string
	fields: FieldDef[]
	security?: { prompt: string; fields: SecurityFieldDef[] }
}

interface Configured {
	id: string
	values?: Record<string, string>
	security?: { enabled: boolean; values: Record<string, string> }
	secretsSet?: string[]
	/** Set on a connection made with `cline connect` (no saved settings). */
	instanceId?: string
	/** On a saved connection: whether it starts with the hub. */
	enabled?: boolean
}

interface Active {
	id: string
	/** The platform (`telegram`); `id` is `<platform>:<instance>`. */
	type: string
	instanceId: string
	botUsername?: string
	startedAt?: string
}

interface Supervised {
	channel: string
	instanceId: string
	state: "running" | "backoff" | "failed" | "stopped"
	restarts: number
	lastExitCode?: number
	lastError?: string
}

interface ServiceInfo {
	installed: boolean
	state: "running" | "stopped" | "starting" | "stopping" | "paused" | "unknown"
	startType?: "auto" | "manual" | "disabled"
	exitCode?: number
	serviceExitCode?: number
	log?: string
	logTail?: string[]
}

interface Status {
	ok: boolean
	error?: string
	message?: string
	cli?: { executable: string }
	hub?: { url: string; status?: { draining?: boolean; activeRpcTurns?: number; pendingRuns?: number; idle?: boolean } }
	channels?: { available: Channel[]; configured: Configured[]; active: Active[]; connections?: Configured[] }
	supervised?: Supervised[]
	service?: ServiceInfo
	platform?: string
	/** The folder hub sessions work in. */
	hubFolder?: string
	/** Whether hub sessions are confined, and the extra folders they may write. */
	hubSandbox?: { enabled: boolean; extraFolders: string[] }
	hubMesh?: HubMeshStatus
}

/** The service's words on each system: what it is, and what each switch does there. */
interface ServiceWords {
	label: string
	running: string
	on: string
	off: string
	/** Unset where starting before login is not offered. */
	boot?: { on: string; off: string }
	needs: string
}

const SERVICE_WORDS: Record<string, ServiceWords> = {
	win32: {
		label: "Run as a Windows service",
		running: "as a Windows service",
		on: "On: the hub keeps running with no window open, as you. Turning it off asks for administrator rights.",
		off: "Off: the hub stops when nothing uses it. Turning it on asks once for administrator rights.",
		boot: {
			on: "On: the hub starts when Windows starts, before anyone logs on. Changing it asks for administrator rights.",
			off: "Off: the hub starts when you or a window asks for it. Changing it asks for administrator rights.",
		},
		needs: "Needs the Windows service.",
	},
	linux: {
		label: "Run as a systemd service",
		running: "as a systemd service",
		on: "On: the hub keeps running with no window open, as you, from when you log in.",
		off: "Off: the hub stops when nothing uses it.",
		boot: {
			on: "On: the hub starts at boot, before anyone logs in (lingering is on for you).",
			off: "Off: the hub starts when you log in. Turning it on may need `sudo loginctl enable-linger $USER` once.",
		},
		needs: "Needs the systemd service.",
	},
	darwin: {
		label: "Start the hub at login",
		running: "as a login item",
		on: "On: the hub keeps running with no window open, as you, from when you log in.",
		off: "Off: the hub stops when nothing uses it.",
		needs: "Needs the login item.",
	},
}

type Tone = "green" | "blue" | "orange" | "red" | "gray"

const TONE_COLOR: Record<Tone, string> = {
	green: "var(--vscode-testing-iconPassed, #3fb950)",
	blue: "var(--vscode-charts-blue, #3794ff)",
	orange: "var(--vscode-charts-orange, #d18616)",
	red: "var(--vscode-testing-iconFailed, #f14c4c)",
	gray: "var(--vscode-disabledForeground, #8b8b8b)",
}

async function call(action: Record<string, unknown>): Promise<Status> {
	const response = await StateServiceClient.messagingAction(StringRequest.create({ value: JSON.stringify(action) }))
	return JSON.parse(response.value) as Status
}

/** A coloured light and a one-line state, for the hub and for each bot. */
const StatusLine = ({ tone, label, detail }: { tone: Tone; label: string; detail?: string }) => (
	<div className="flex items-center gap-2 text-sm" role="status">
		<span
			aria-hidden="true"
			className={`inline-block w-2.5 h-2.5 rounded-full shrink-0 ${tone === "blue" || tone === "orange" ? "animate-pulse" : ""}`}
			style={{ background: TONE_COLOR[tone] }}
		/>
		<span className="font-medium">{label}</span>
		{detail && <span className="text-xs text-[var(--vscode-descriptionForeground)] truncate">{detail}</span>}
	</div>
)

function hubState(status: Status | undefined): { tone: Tone; label: string; detail?: string } {
	const service = status?.service
	const hub = status?.hub
	const busy = hub?.status && hub.status.idle === false
	const work = hub?.status
		? `${hub.status.activeRpcTurns ?? 0} turn(s) running, ${hub.status.pendingRuns ?? 0} queued`
		: undefined
	if (service?.state === "starting" || service?.state === "stopping") {
		return { tone: "orange", label: service.state === "starting" ? "Starting" : "Stopping" }
	}
	if (hub?.status?.draining) {
		return { tone: "orange", label: "Finishing its work before stopping" }
	}
	if (hub) {
		const how =
			service?.installed && service.state === "running"
				? (SERVICE_WORDS[status.platform ?? "win32"] ?? SERVICE_WORDS.win32).running
				: "in the background, not as a service"
		return busy
			? { tone: "blue", label: "Working", detail: `${work} · ${how}` }
			: { tone: "green", label: "Running", detail: how }
	}
	if (service?.installed && service.state === "running") {
		return { tone: "red", label: "The service runs but the hub does not answer", detail: service.log }
	}
	if (service?.installed && ((service.exitCode ?? 0) !== 0 || (service.serviceExitCode ?? 0) !== 0)) {
		return {
			tone: "red",
			label: "Stopped after an error",
			detail: `exit ${service.serviceExitCode || service.exitCode} · ${service.logTail?.at(-1) ?? ""}`,
		}
	}
	return { tone: "gray", label: "Not running" }
}

function botState(
	channel: Channel,
	saved: Configured | undefined,
	running: Active[],
	supervised: Supervised | undefined,
): { tone: Tone; label: string; detail?: string } {
	if (supervised?.state === "backoff") {
		return { tone: "orange", label: "Restarting", detail: `attempt ${supervised.restarts}` }
	}
	if (supervised?.state === "failed") {
		return {
			tone: "red",
			label: "Stopped after failing to start",
			detail:
				supervised.lastError ?? (supervised.lastExitCode !== undefined ? `exit ${supervised.lastExitCode}` : undefined),
		}
	}
	if (running.length > 0) {
		const names = running.map((entry) => (entry.botUsername ? `@${entry.botUsername}` : entry.instanceId)).join(", ")
		return { tone: "green", label: "Running", detail: names }
	}
	return saved ? { tone: "gray", label: "Stopped" } : { tone: "gray", label: `${channel.name} is not set up` }
}

const ChannelCard = ({
	channel,
	configured,
	active,
	supervised,
	connection,
	busy,
	run,
}: {
	channel: Channel
	configured?: Configured
	/** The bot's saved connection, once it has started at least once. */
	connection?: Configured
	active: Active[]
	supervised: Supervised[]
	busy: boolean
	run: (action: Record<string, unknown>) => Promise<boolean>
}) => {
	const [values, setValues] = useState<Record<string, string>>({})
	const [securityOn, setSecurityOn] = useState(configured?.security?.enabled ?? true)
	const [securityValues, setSecurityValues] = useState<Record<string, string>>(configured?.security?.values ?? {})
	/*
	 * What is typed here is a draft until Save. The tab polls the hub every
	 * 10 s and each poll hands this card a new copy of the saved settings;
	 * copying it over the fields on every poll wiped whatever had not been
	 * saved yet (a Discord user ID, 2026-12-01). The saved settings replace the
	 * fields only when they really changed and nothing here was touched since,
	 * or after a Save went through.
	 */
	const [edited, setEdited] = useState(false)
	const savedKey = JSON.stringify([configured?.values ?? {}, configured?.security ?? null])
	// biome-ignore lint/correctness/useExhaustiveDependencies: `savedKey` stands for `configured`'s content.
	useEffect(() => {
		if (edited) return
		setValues(configured?.values ?? {})
		setSecurityOn(configured?.security?.enabled ?? true)
		setSecurityValues(configured?.security?.values ?? {})
	}, [savedKey, edited])
	const editValue = (flag: string, next: string) => {
		if ((values[flag] ?? "") === next) return
		setValues({ ...values, [flag]: next })
		setEdited(true)
	}

	const running = active.filter((entry) => entry.type === channel.id)
	const watched = supervised.find((entry) => entry.channel === channel.id)
	const state = botState(channel, configured, running, watched)
	const instanceId = running[0]?.instanceId ?? watched?.instanceId ?? configured?.instanceId
	const isUp = running.length > 0 || watched?.state === "backoff"
	const value = (field: FieldDef) => values[field.flag] ?? (field.secret ? "" : (field.initialValue ?? ""))

	return (
		<div className="border border-[var(--vscode-panel-border)] rounded-sm p-3 mb-3 flex flex-col gap-2">
			<div className="flex items-baseline justify-between gap-2">
				<span className="font-semibold">{channel.name}</span>
			</div>
			<StatusLine {...state} />
			<p className="text-xs text-[var(--vscode-descriptionForeground)] m-0">{channel.hint}</p>
			{channel.fields
				.filter((field) =>
					fieldApplies(field, (flag) => {
						const other = channel.fields.find((entry) => entry.flag === flag)
						return other ? value(other).trim() : ""
					}),
				)
				.map((field) =>
					field.options ? (
						<label className="flex flex-col gap-1" key={field.flag}>
							<span className="text-sm">{field.label}</span>
							<VSCodeDropdown
								disabled={busy}
								onChange={(event) => editValue(field.flag, (event.target as HTMLSelectElement).value)}
								value={value(field)}>
								{field.options.map((option) => (
									<VSCodeOption key={option.value} title={option.hint} value={option.value}>
										{option.label}
									</VSCodeOption>
								))}
							</VSCodeDropdown>
						</label>
					) : (
						<div className="flex flex-col gap-1" key={field.flag}>
							<VSCodeTextField
								disabled={busy}
								onInput={(event) => editValue(field.flag, (event.target as HTMLInputElement).value)}
								placeholder={
									field.secret && configured?.secretsSet?.includes(field.flag)
										? "Saved. Type a new one to replace it."
										: field.placeholder
								}
								type={field.secret ? "password" : "text"}
								value={value(field)}>
								{field.label}
								{field.required ? " *" : ""}
							</VSCodeTextField>
							{field.secret && (
								<span className="text-xs text-[var(--vscode-descriptionForeground)]">
									{configured?.secretsSet?.includes(field.flag)
										? "Saved in the vault. It is never shown again; leave this empty to keep it."
										: "Not saved yet."}
								</span>
							)}
							<FieldHelp lines={field.help} />
						</div>
					),
				)}
			{channel.security && (
				<div className="flex flex-col gap-1">
					<VSCodeCheckbox
						checked={securityOn}
						disabled={busy}
						onChange={(event) => {
							// The toolkit checkbox also fires when its `checked` is set from here.
							const checked = (event.target as HTMLInputElement).checked
							if (checked === securityOn) return
							setSecurityOn(checked)
							setEdited(true)
						}}>
						Only answer the people named here
					</VSCodeCheckbox>
					{securityOn &&
						channel.security.fields.map((field) => (
							<div className="flex flex-col gap-1" key={field.key}>
								<VSCodeTextField
									disabled={busy}
									onInput={(event) => {
										const next = (event.target as HTMLInputElement).value
										if ((securityValues[field.key] ?? "") === next) return
										setSecurityValues({ ...securityValues, [field.key]: next })
										setEdited(true)
									}}
									placeholder={field.placeholder}
									value={securityValues[field.key] ?? ""}>
									{field.label}
								</VSCodeTextField>
								<FieldHelp lines={field.help} />
							</div>
						))}
					{!securityOn && (
						<span className="text-xs text-[var(--vscode-errorForeground)]">
							Anyone who finds the bot can run tasks on this machine.
						</span>
					)}
				</div>
			)}
			<div className="flex gap-2 flex-wrap">
				<VSCodeButton
					disabled={busy}
					onClick={async () => {
						const saved = await run({
							op: "configure",
							channel: channel.id,
							values,
							security: { enabled: securityOn, values: securityOn ? securityValues : {} },
						})
						// Refused (a missing field): the draft stays for fixing.
						if (saved) setEdited(false)
					}}>
					Save
				</VSCodeButton>
				{isUp && instanceId ? (
					<>
						<VSCodeButton
							appearance="secondary"
							disabled={busy}
							onClick={() => run({ op: "restart", channel: channel.id, instanceId })}>
							Restart bot
						</VSCodeButton>
						<VSCodeButton
							appearance="secondary"
							disabled={busy}
							onClick={() => run({ op: "stop", channel: channel.id, instanceId })}>
							Stop bot
						</VSCodeButton>
					</>
				) : (
					<VSCodeButton
						appearance="secondary"
						disabled={busy || !configured}
						onClick={() =>
							watched?.state === "failed" && instanceId
								? run({ op: "restart", channel: channel.id, instanceId })
								: run({ op: "start", channel: channel.id, instanceId: configured?.instanceId })
						}>
						Start bot
					</VSCodeButton>
				)}
			</div>
			{connection?.instanceId && (
				<div className="flex flex-col gap-1">
					<VSCodeCheckbox
						checked={connection.enabled !== false}
						disabled={busy}
						onChange={(event) => {
							const want = (event.target as HTMLInputElement).checked
							if (want !== (connection.enabled !== false))
								run({ op: "autostart", channel: channel.id, instanceId: connection.instanceId, enabled: want })
						}}>
						Start with the hub
					</VSCodeCheckbox>
					<span className="text-xs text-[var(--vscode-descriptionForeground)] ml-6">
						{connection.enabled !== false
							? "The hub starts this bot whenever it starts. Stop bot stops it until then."
							: "Off: the bot starts only when you press Start bot."}
					</span>
				</div>
			)}
		</div>
	)
}

/** The hub: its light, Start/Stop/Restart, and the two service switches. */
/**
 * The folder every hub session works in (each bot's chats, unless a chat
 * moved with /new <folder> or /cwd). A draft until Save, like the bot cards:
 * the 10 s refresh must not undo what is being typed.
 */
const HubFolder = ({
	folder,
	busy,
	run,
}: {
	folder?: string
	busy: boolean
	run: (action: Record<string, unknown>) => Promise<boolean>
}) => {
	const [draft, setDraft] = useState(folder ?? "")
	const [edited, setEdited] = useState(false)
	useEffect(() => {
		if (!edited) setDraft(folder ?? "")
	}, [folder, edited])
	return (
		<div className="flex flex-col gap-1">
			<VSCodeTextField
				disabled={busy}
				onInput={(event) => {
					const next = (event.target as HTMLInputElement).value
					if (next === draft) return
					setDraft(next)
					setEdited(true)
				}}
				placeholder="empty: ~/Cerebriline"
				value={draft}>
				Folder for hub sessions
			</VSCodeTextField>
			<span className="text-xs text-[var(--vscode-descriptionForeground)]">
				Where the conversations the bots start read and change files. A chat can move with /new &lt;folder&gt; or /cwd.
				Sessions in VS Code keep their window's folder.
			</span>
			<div className="flex gap-2">
				<VSCodeButton
					appearance="secondary"
					disabled={busy || !edited}
					onClick={async () => {
						if (await run({ op: "hub-folder", folder: draft })) setEdited(false)
					}}>
					Save folder
				</VSCodeButton>
			</div>
		</div>
	)
}

/** The extra folders as the text field holds them: one per line. */
const foldersText = (folders: string[] | undefined) => (folders ?? []).join("\n")

/**
 * Whether hub sessions are sandboxed, and the folders they may write besides
 * their own. The list is a draft until saved, so a poll never overwrites it.
 */
export const HubSandbox = ({
	sandbox,
	busy,
	platform,
	run,
}: {
	sandbox?: { enabled: boolean; extraFolders: string[] }
	busy: boolean
	platform?: string
	run: (action: Record<string, unknown>) => Promise<boolean>
}) => {
	const enabled = sandbox?.enabled !== false
	const [draft, setDraft] = useState(foldersText(sandbox?.extraFolders))
	const [edited, setEdited] = useState(false)
	useEffect(() => {
		if (!edited) setDraft(foldersText(sandbox?.extraFolders))
	}, [sandbox?.extraFolders, edited])
	return (
		<div className="flex flex-col gap-1">
			<VSCodeCheckbox
				checked={enabled}
				disabled={busy}
				onChange={(event) => {
					const want = (event.target as HTMLInputElement).checked
					if (want !== enabled) run({ op: "hub-sandbox", enabled: want })
				}}>
				Sandbox hub sessions
			</VSCodeCheckbox>
			<span className="text-xs text-[var(--vscode-descriptionForeground)] ml-6">
				{enabled
					? "Commands and file tools can read the whole system but write only the session's folder, the folders below and temp."
					: "Hub sessions write wherever your account can. A chat's message is enough to change any file."}
			</span>
			{enabled && (
				<>
					<label className="text-xs mt-1" htmlFor="hub-extra-folders">
						Other folders hub sessions may write (one per line)
					</label>
					<textarea
						className="w-full font-[var(--vscode-editor-font-family)] text-xs p-1 bg-[var(--vscode-input-background)] text-[var(--vscode-input-foreground)] border border-[var(--vscode-input-border,transparent)] rounded-sm"
						disabled={busy}
						id="hub-extra-folders"
						onChange={(event) => {
							setDraft(event.target.value)
							setEdited(true)
						}}
						placeholder={platform === "win32" ? "D:\\projects\\shared" : "~/projects/shared"}
						rows={3}
						value={draft}
					/>
					{platform === "win32" && (
						<span className="text-xs text-[var(--vscode-descriptionForeground)]">
							On Windows each folder is marked writable for low-integrity programs; taking it off the list removes
							the mark.
						</span>
					)}
					<div className="flex gap-2">
						<VSCodeButton
							appearance="secondary"
							disabled={busy || !edited}
							onClick={async () => {
								const extraFolders = draft
									.split(/\r?\n/)
									.map((line) => line.trim())
									.filter(Boolean)
								if (await run({ op: "hub-sandbox", extraFolders })) setEdited(false)
							}}>
							Save folders
						</VSCodeButton>
					</div>
				</>
			)}
		</div>
	)
}

export interface HubMeshStatus {
	enabled: boolean
	listening: boolean
	port: number
	name: string
	id: string
	problem?: string
	pairCode?: { code: string; expiresAt: number }
	peers: Array<{
		id: string
		name: string
		address?: string
		port?: number
		inbound: boolean
		outbound: boolean
		/** The last roster swap with it went through. */
		reachable?: boolean
		lastSeenAt?: number
		addedAt: string
	}>
}

/** "seen 3 min ago" for a member's last roster swap. */
export function seenAgo(at: number | undefined, now = Date.now()): string | undefined {
	if (!at) return undefined
	const minutes = Math.max(0, Math.round((now - at) / 60_000))
	if (minutes < 1) return "seen just now"
	if (minutes < 60) return `seen ${minutes} min ago`
	const hours = Math.round(minutes / 60)
	return hours < 48 ? `seen ${hours} h ago` : `seen ${Math.round(hours / 24)} days ago`
}

/** "host" or "host:port" as typed; the port is the default when left out. */
export function parseHubAddress(typed: string): { host: string; port?: number } | undefined {
	const text = typed.trim()
	if (!text) return undefined
	const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(text)
	if (bracketed) return { host: bracketed[1], ...(bracketed[2] ? { port: Number(bracketed[2]) } : {}) }
	const parts = text.split(":")
	if (parts.length === 2 && /^\d+$/.test(parts[1])) return { host: parts[0], port: Number(parts[1]) }
	return { host: text }
}

/**
 * Other hubs: this hub's listener, a pairing code to show, the form to pair
 * with another hub, and the peers. Typed fields are drafts of their own: a
 * status refresh never writes into them.
 */
export const HubMeshSection = ({
	mesh,
	busy,
	run,
}: {
	mesh: HubMeshStatus
	busy: boolean
	run: (action: Record<string, unknown>) => Promise<boolean>
}) => {
	const [address, setAddress] = useState("")
	const [code, setCode] = useState("")
	const minutesLeft = mesh.pairCode ? Math.max(0, Math.ceil((mesh.pairCode.expiresAt - Date.now()) / 60_000)) : 0
	const target = parseHubAddress(address)
	return (
		<div className="flex flex-col gap-1 mt-1">
			<VSCodeCheckbox
				checked={mesh.enabled}
				disabled={busy}
				onChange={(event) => {
					const want = (event.target as HTMLInputElement).checked
					if (want !== mesh.enabled) run({ op: "hub-mesh", verb: "set", enabled: want })
				}}>
				Let other hubs connect
			</VSCodeCheckbox>
			<span className="text-xs text-[var(--vscode-descriptionForeground)] ml-6">
				{mesh.problem
					? mesh.problem
					: mesh.listening
						? `Listening on port ${mesh.port} as "${mesh.name}", for paired hubs only. A paired hub can list, join and start conversations here.`
						: "Off: no other hub can reach this one. This hub can still pair with others below."}
			</span>
			{mesh.listening && (
				<div className="flex items-center gap-2 ml-6 flex-wrap">
					<VSCodeButton appearance="secondary" disabled={busy} onClick={() => run({ op: "hub-mesh", verb: "code" })}>
						Pair code
					</VSCodeButton>
					{mesh.pairCode && (
						<span className="text-sm">
							<span className="font-mono font-semibold tracking-wider">{mesh.pairCode.code}</span>
							<CopyButton
								ariaLabel="Copy the pairing code"
								className="inline-flex align-middle"
								textToCopy={mesh.pairCode.code}
							/>
							<span className="text-xs text-[var(--vscode-descriptionForeground)]">
								{" "}
								· enter it on the other hub; once, {minutesLeft} min left
							</span>
						</span>
					)}
				</div>
			)}
			<span className="text-xs mt-2 font-semibold">Add a hub</span>
			<div className="flex gap-2 flex-wrap items-center">
				<VSCodeTextField
					disabled={busy}
					onInput={(event) => setAddress((event.target as HTMLInputElement).value)}
					placeholder="192.168.1.20 or host:38117"
					value={address}>
					Address
				</VSCodeTextField>
				<VSCodeTextField
					disabled={busy}
					onInput={(event) => setCode((event.target as HTMLInputElement).value)}
					placeholder="1234 5678"
					value={code}>
					Code shown there
				</VSCodeTextField>
				<VSCodeButton
					appearance="secondary"
					className="self-end"
					disabled={busy || !target || code.replace(/[\s-]/g, "").length !== 8}
					onClick={async () => {
						if (!target) return
						if (await run({ op: "hub-mesh", verb: "pair", host: target.host, port: target.port, code })) {
							setAddress("")
							setCode("")
						}
					}}>
					Pair
				</VSCodeButton>
			</div>
			<span className="text-xs text-[var(--vscode-descriptionForeground)]">
				On any hub of the mesh turn on "Let other hubs connect" and press Pair code. Its certificate is checked against
				the code, so nothing in between can pose as it. Pairing once joins the whole mesh: the members learn of each other
				and connect directly.
			</span>
			{mesh.peers.length > 0 && (
				<div className="flex flex-col gap-1 mt-1">
					{mesh.peers.map((peer) => (
						<div className="flex items-center gap-2 text-sm" key={peer.id}>
							<span className="font-semibold">{peer.name}</span>
							<span className="text-xs text-[var(--vscode-descriptionForeground)]">
								{[
									peer.address ? `${peer.address}${peer.port ? `:${peer.port}` : ""}` : undefined,
									peer.reachable === false ? "not answering" : undefined,
									seenAgo(peer.lastSeenAt),
								]
									.filter(Boolean)
									.join(" · ")}
							</span>
							<VSCodeButton
								appearance="icon"
								disabled={busy}
								onClick={() => run({ op: "hub-mesh", verb: "remove", id: peer.id })}
								title={`Remove ${peer.name} from the mesh: every member stops letting it in`}>
								Remove
							</VSCodeButton>
						</div>
					))}
				</div>
			)}
		</div>
	)
}

const HubPanel = ({
	status,
	busy,
	run,
}: {
	status: Status
	busy: boolean
	run: (action: Record<string, unknown>) => Promise<boolean>
}) => {
	const state = hubState(status)
	const service = status.service
	const asService = Boolean(service?.installed)
	const up = Boolean(status.hub) || service?.state === "running"
	const verb = (name: string) => (asService ? name : `hub-${name}`)
	const words = SERVICE_WORDS[status.platform ?? "win32"] ?? SERVICE_WORDS.win32
	return (
		<div className="border border-[var(--vscode-panel-border)] rounded-sm p-3 mb-4 flex flex-col gap-2">
			<span className="font-semibold">Hub</span>
			<StatusLine {...state} />
			<p className="text-xs text-[var(--vscode-descriptionForeground)] m-0">
				The hub runs the bots and the conversations they start. Stopping it lets running turns finish first.
			</p>
			<HubFolder busy={busy} folder={status.hubFolder} run={run} />
			<HubSandbox busy={busy} platform={status.platform} run={run} sandbox={status.hubSandbox} />
			{status.hubMesh && <HubMeshSection busy={busy} mesh={status.hubMesh} run={run} />}
			<div className="flex gap-2 flex-wrap">
				{up ? (
					<>
						{asService && (
							<VSCodeButton
								appearance="secondary"
								disabled={busy}
								onClick={() => run({ op: "service", verb: "restart" })}>
								Restart hub
							</VSCodeButton>
						)}
						<VSCodeButton
							appearance="secondary"
							disabled={busy}
							onClick={() => run({ op: "service", verb: verb("stop") })}>
							Stop hub
						</VSCodeButton>
					</>
				) : (
					<VSCodeButton disabled={busy} onClick={() => run({ op: "service", verb: verb("start") })}>
						Start hub
					</VSCodeButton>
				)}
			</div>
			{service !== undefined && (
				<div className="flex flex-col gap-1 mt-1">
					<VSCodeCheckbox
						checked={asService}
						disabled={busy}
						onChange={(event) => {
							const want = (event.target as HTMLInputElement).checked
							if (want !== asService) run({ op: "service", verb: want ? "install" : "uninstall" })
						}}>
						{words.label}
					</VSCodeCheckbox>
					<span className="text-xs text-[var(--vscode-descriptionForeground)] ml-6">
						{asService ? words.on : words.off}
					</span>
					{words.boot && (
						<>
							<VSCodeCheckbox
								checked={service?.startType === "auto"}
								disabled={busy || !asService}
								onChange={(event) => {
									const want = (event.target as HTMLInputElement).checked
									if (want !== (service?.startType === "auto"))
										run({ op: "service", verb: want ? "autostart-on" : "autostart-off" })
								}}>
								Start at boot
							</VSCodeCheckbox>
							<span className="text-xs text-[var(--vscode-descriptionForeground)] ml-6">
								{!asService ? words.needs : service?.startType === "auto" ? words.boot.on : words.boot.off}
							</span>
						</>
					)}
				</div>
			)}
		</div>
	)
}

interface MessagingSettingsSectionProps {
	renderSectionHeader: (tabId: string) => JSX.Element | null
}

const MessagingSettingsSection = ({ renderSectionHeader }: MessagingSettingsSectionProps) => {
	const [status, setStatus] = useState<Status | undefined>()
	const [busy, setBusy] = useState(false)
	const [note, setNote] = useState<{ text: string; error: boolean } | undefined>()
	const [adding, setAdding] = useState<string>("")

	/** Runs one action; true when it went through. */
	const run = useCallback(async (action: Record<string, unknown>): Promise<boolean> => {
		setBusy(true)
		setNote(undefined)
		try {
			const next = await call(action)
			setStatus((previous) => ({ ...previous, ...next }))
			if (next.error) {
				setNote({ text: next.error, error: true })
				return false
			}
			if (next.message) {
				setNote({ text: next.message, error: false })
			}
			return true
		} catch (error) {
			setNote({ text: error instanceof Error ? error.message : String(error), error: true })
			return false
		} finally {
			setBusy(false)
		}
	}, [])

	useEffect(() => {
		void run({ op: "status" })
	}, [run])

	// Keep the lights current while the tab is open (no download, no start).
	useEffect(() => {
		if (!status?.cli) return
		const timer = setInterval(() => {
			call({ op: "status" })
				.then((next) => setStatus((previous) => ({ ...previous, ...next })))
				.catch(() => undefined)
		}, 10_000)
		return () => clearInterval(timer)
	}, [status?.cli])

	const channels = status?.channels
	const savedFor = (id: string) =>
		channels?.configured.find((entry) => entry.id === id) ?? channels?.connections?.find((entry) => entry.id === id)
	const available = channels?.available ?? []
	const isSetUp = (channel: Channel) =>
		Boolean(savedFor(channel.id)) ||
		(channels?.active ?? []).some((entry) => entry.type === channel.id) ||
		(status?.supervised ?? []).some((entry) => entry.channel === channel.id)
	const shown = available.filter((channel) => isSetUp(channel) || channel.id === adding)
	const notShown = available.filter((channel) => !shown.includes(channel))

	return (
		<div>
			{renderSectionHeader("messaging")}
			<Section>
				<p className="text-sm text-[var(--vscode-descriptionForeground)] mt-0">
					Chat with Cerebriline from Telegram and other apps: start conversations, answer its questions, approve tools.
					The settings are shared by every window and the CLI.
				</p>
				{note && (
					<div
						className={`text-sm mb-3 ${note.error ? "text-[var(--vscode-errorForeground)]" : "text-[var(--vscode-descriptionForeground)]"}`}
						role="status">
						{note.text}
					</div>
				)}
				{!status?.cli && (
					<div className="flex flex-col gap-2 mb-3">
						<span className="text-sm">
							Turning messaging on downloads the Cerebriline CLI for this version (about 130 MB, once).
						</span>
						<VSCodeButton disabled={busy} onClick={() => run({ op: "enable" })}>
							{busy ? "Working…" : "Turn on messaging"}
						</VSCodeButton>
					</div>
				)}
				{status?.cli && <HubPanel busy={busy} run={run} status={status} />}
				{status?.hub &&
					shown.map((channel) => (
						<ChannelCard
							active={channels?.active ?? []}
							busy={busy}
							channel={channel}
							configured={savedFor(channel.id)}
							connection={channels?.connections?.find((entry) => entry.id === channel.id)}
							key={channel.id}
							run={run}
							supervised={status?.supervised ?? []}
						/>
					))}
				{status?.hub && notShown.length > 0 && (
					<label className="flex flex-col gap-1">
						<span className="text-sm">Set up another app</span>
						<VSCodeDropdown
							disabled={busy}
							onChange={(event) => setAdding((event.target as HTMLSelectElement).value)}
							value={adding}>
							<VSCodeOption value="">Choose…</VSCodeOption>
							{notShown.map((channel) => (
								<VSCodeOption key={channel.id} value={channel.id}>
									{channel.name}
								</VSCodeOption>
							))}
						</VSCodeDropdown>
					</label>
				)}
			</Section>
		</div>
	)
}

export default MessagingSettingsSection
