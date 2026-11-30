import { StringRequest } from "@shared/proto/cline/common"
import { VSCodeButton, VSCodeCheckbox, VSCodeDropdown, VSCodeOption, VSCodeTextField } from "@vscode/webview-ui-toolkit/react"
import { useCallback, useEffect, useState } from "react"
import { StateServiceClient } from "@/services/grpc-client"
import Section from "../Section"

/**
 * Messaging: talk with Cerebriline from Telegram (and the other platforms the
 * hub serves). The settings live in the hub, so every window, the CLI and the
 * chat see the same ones; the bots run in the hub, and with the background
 * service they keep running with no window open, from boot if asked.
 *
 * Turning messaging on downloads the CLI built for this release (the bots are
 * `cline connect` processes), checked against the release's SHA-256 list.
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
}

interface Active {
	id: string
	/** The platform (`telegram`); `id` is `<platform>:<instance>`. */
	type: string
	instanceId: string
	botUsername?: string
	startedAt?: string
}

interface Status {
	ok: boolean
	error?: string
	message?: string
	cli?: { executable: string }
	hub?: { url: string }
	channels?: { available: Channel[]; configured: Configured[]; active: Active[]; connections?: Configured[] }
	service?: string
}

async function call(action: Record<string, unknown>): Promise<Status> {
	const response = await StateServiceClient.messagingAction(StringRequest.create({ value: JSON.stringify(action) }))
	return JSON.parse(response.value) as Status
}

const ChannelCard = ({
	channel,
	configured,
	active,
	busy,
	run,
}: {
	channel: Channel
	configured?: Configured
	active: Active[]
	busy: boolean
	run: (action: Record<string, unknown>) => void
}) => {
	const [values, setValues] = useState<Record<string, string>>({})
	const [securityOn, setSecurityOn] = useState(configured?.security?.enabled ?? true)
	const [securityValues, setSecurityValues] = useState<Record<string, string>>(configured?.security?.values ?? {})
	useEffect(() => {
		setValues(configured?.values ?? {})
		setSecurityOn(configured?.security?.enabled ?? true)
		setSecurityValues(configured?.security?.values ?? {})
	}, [configured])

	const running = active.filter((entry) => entry.type === channel.id)
	const value = (field: FieldDef) => values[field.flag] ?? (field.secret ? "" : (field.initialValue ?? ""))

	return (
		<div className="border border-[var(--vscode-panel-border)] rounded-sm p-3 mb-3 flex flex-col gap-2">
			<div className="flex items-baseline justify-between gap-2">
				<span className="font-semibold">{channel.name}</span>
				<span className="text-xs text-[var(--vscode-descriptionForeground)]">
					{running.length > 0
						? running.map((entry) => `running${entry.botUsername ? ` as @${entry.botUsername}` : ""}`).join(", ")
						: configured
							? "saved, not running"
							: "not set up"}
				</span>
			</div>
			<p className="text-xs text-[var(--vscode-descriptionForeground)] m-0">{channel.hint}</p>
			{channel.fields.map((field) =>
				field.options ? (
					<label className="flex flex-col gap-1" key={field.flag}>
						<span className="text-sm">{field.label}</span>
						<VSCodeDropdown
							disabled={busy}
							onChange={(event) =>
								setValues({ ...values, [field.flag]: (event.target as HTMLSelectElement).value })
							}
							value={value(field)}>
							{field.options.map((option) => (
								<VSCodeOption key={option.value} title={option.hint} value={option.value}>
									{option.label}
								</VSCodeOption>
							))}
						</VSCodeDropdown>
					</label>
				) : (
					<VSCodeTextField
						disabled={busy}
						key={field.flag}
						onInput={(event) => setValues({ ...values, [field.flag]: (event.target as HTMLInputElement).value })}
						placeholder={
							field.secret && configured?.secretsSet?.includes(field.flag)
								? "Saved. Type a new one to replace it."
								: field.placeholder
						}
						title={field.help?.join("\n")}
						type={field.secret ? "password" : "text"}
						value={value(field)}>
						{field.label}
						{field.required ? " *" : ""}
					</VSCodeTextField>
				),
			)}
			{channel.security && (
				<div className="flex flex-col gap-1">
					<VSCodeCheckbox
						checked={securityOn}
						disabled={busy}
						onChange={(event) => setSecurityOn((event.target as HTMLInputElement).checked)}>
						Only answer the people named here
					</VSCodeCheckbox>
					{securityOn &&
						channel.security.fields.map((field) => (
							<VSCodeTextField
								disabled={busy}
								key={field.key}
								onInput={(event) =>
									setSecurityValues({
										...securityValues,
										[field.key]: (event.target as HTMLInputElement).value,
									})
								}
								placeholder={field.placeholder}
								title={field.help?.join("\n")}
								value={securityValues[field.key] ?? ""}>
								{field.label}
							</VSCodeTextField>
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
					onClick={() =>
						run({
							op: "configure",
							channel: channel.id,
							values,
							security: { enabled: securityOn, values: securityOn ? securityValues : {} },
						})
					}>
					Save
				</VSCodeButton>
				{running.length === 0 ? (
					<VSCodeButton
						appearance="secondary"
						disabled={busy || !configured}
						onClick={() => run({ op: "start", channel: channel.id, instanceId: configured?.instanceId })}>
						Start
					</VSCodeButton>
				) : (
					running.map((entry) => (
						<span className="flex gap-2" key={entry.instanceId}>
							<VSCodeButton
								appearance="secondary"
								disabled={busy}
								onClick={() => run({ op: "restart", channel: channel.id, instanceId: entry.instanceId })}>
								Restart
							</VSCodeButton>
							<VSCodeButton
								appearance="secondary"
								disabled={busy}
								onClick={() => run({ op: "stop", channel: channel.id, instanceId: entry.instanceId })}>
								Stop
							</VSCodeButton>
						</span>
					))
				)}
			</div>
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

	const run = useCallback(async (action: Record<string, unknown>) => {
		setBusy(true)
		setNote(undefined)
		try {
			const next = await call(action)
			setStatus((previous) => ({ ...previous, ...next }))
			if (next.error) {
				setNote({ text: next.error, error: true })
			} else if (next.message) {
				setNote({ text: next.message, error: false })
			}
		} catch (error) {
			setNote({ text: error instanceof Error ? error.message : String(error), error: true })
		} finally {
			setBusy(false)
		}
	}, [])

	useEffect(() => {
		void run({ op: "status" })
	}, [run])

	const channels = status?.channels
	const enabled = Boolean(status?.hub)
	// Telegram first: the platform set up end to end so far.
	const available = [...(channels?.available ?? [])].sort((a, b) => Number(b.id === "telegram") - Number(a.id === "telegram"))

	return (
		<div>
			{renderSectionHeader("messaging")}
			<Section>
				<p className="text-sm text-[var(--vscode-descriptionForeground)] mt-0">
					Chat with Cerebriline from Telegram and other apps: start conversations, answer its questions, approve tools.
					The settings are shared by every window and the CLI.
				</p>
				{!enabled && (
					<div className="flex flex-col gap-2 mb-3">
						<span className="text-sm">
							{status?.cli
								? "Messaging is off: its hub is not running."
								: "Turning messaging on downloads the Cerebriline CLI for this version (about 130 MB, once)."}
						</span>
						<VSCodeButton disabled={busy} onClick={() => run({ op: "enable" })}>
							{busy ? "Working…" : "Turn on messaging"}
						</VSCodeButton>
					</div>
				)}
				{note && (
					<div
						className={`text-sm mb-3 ${note.error ? "text-[var(--vscode-errorForeground)]" : "text-[var(--vscode-descriptionForeground)]"}`}
						role="status">
						{note.text}
					</div>
				)}
				{enabled &&
					available.map((channel) => (
						<ChannelCard
							active={channels?.active ?? []}
							busy={busy}
							channel={channel}
							configured={
								channels?.configured.find((entry) => entry.id === channel.id) ??
								channels?.connections?.find((entry) => entry.id === channel.id)
							}
							key={channel.id}
							run={run}
						/>
					))}
				{enabled && status?.service !== undefined && (
					<div className="flex flex-col gap-2 mt-2">
						<span className="font-semibold">In the background</span>
						<span className="text-xs text-[var(--vscode-descriptionForeground)]">
							As a Windows service the bots keep running with no window open, as you, and can start before anyone
							logs on. Installing asks once for administrator rights. Now: {status.service}
						</span>
						<div className="flex gap-2 flex-wrap">
							<VSCodeButton
								appearance="secondary"
								disabled={busy}
								onClick={() => run({ op: "service", verb: "install" })}>
								Keep running in the background
							</VSCodeButton>
							<VSCodeButton
								appearance="secondary"
								disabled={busy}
								onClick={() => run({ op: "service", verb: "install-auto" })}>
								Start at boot
							</VSCodeButton>
							<VSCodeButton
								appearance="secondary"
								disabled={busy || status.service === "not installed"}
								onClick={() => run({ op: "service", verb: "uninstall" })}>
								Remove the service
							</VSCodeButton>
						</div>
					</div>
				)}
			</Section>
		</div>
	)
}

export default MessagingSettingsSection
