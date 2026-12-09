import type { McpServer } from "@shared/mcp"
import { readCredentialNames, validCredentialName } from "@shared/mcp-credentials"
import type { McpServers } from "@shared/proto/cline/mcp"
import { convertProtoMcpServersToMcpServers } from "@shared/proto-conversions/mcp/mcp-server-conversion"
import { VSCodeTextField } from "@vscode/webview-ui-toolkit/react"
import { useState } from "react"
import { Button } from "@/components/ui/button"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { McpServiceClient } from "@/services/grpc-client"

/**
 * Change the credentials of a server that already exists: the headers sent
 * to one reached over the network (an `Authorization` or `X-API-Key`), or the
 * environment of one Cerebriline starts itself.
 *
 * Changing an API key used to mean deleting the server and adding it again,
 * or editing the settings file by hand (mann1x/cline#120). Write-only: the
 * webview is given the names and never the values (shared/mcp-credentials.ts),
 * so a value can be replaced or removed, never read back.
 */

interface Added {
	/** Stable across edits and removals, for React. */
	id: number
	name: string
	value: string
}

let nextAddedId = 0

const McpCredentialsEditor = ({ server, className }: { server: McpServer; className?: string }) => {
	const { setMcpServers } = useExtensionState()
	const { kind, entries } = readCredentialNames(server.config)
	const [isOpen, setIsOpen] = useState(false)
	const [replaced, setReplaced] = useState<Record<string, string>>({})
	const [removed, setRemoved] = useState<Set<string>>(new Set())
	const [added, setAdded] = useState<Added[]>([])
	const [isSaving, setIsSaving] = useState(false)
	const [error, setError] = useState("")

	const what = kind === "headers" ? "headers" : "environment variables"
	const reset = () => {
		setReplaced({})
		setRemoved(new Set())
		setAdded([])
		setError("")
	}

	const submit = async (clearAll: boolean) => {
		const changes: Array<{ name: string; value?: string }> = []
		if (!clearAll) {
			for (const [name, value] of Object.entries(replaced)) {
				if (value !== "" && !removed.has(name)) changes.push({ name, value })
			}
			for (const name of removed) changes.push({ name })
			for (const entry of added) {
				const name = entry.name.trim()
				if (name === "" && entry.value === "") continue
				if (!validCredentialName(kind, name)) {
					setError(
						kind === "headers"
							? `"${name}" cannot be a header name.`
							: `"${name}" cannot be an environment variable name: letters, digits and _, not starting with a digit.`,
					)
					return
				}
				changes.push({ name, value: entry.value })
			}
			if (changes.length === 0) {
				setIsOpen(false)
				return
			}
		}
		setIsSaving(true)
		setError("")
		try {
			const response: McpServers = await McpServiceClient.updateMcpServerCredentials({
				serverName: server.name,
				changes,
				clearAll,
			} as never)
			setMcpServers(convertProtoMcpServersToMcpServers(response.mcpServers))
			reset()
			setIsOpen(false)
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : String(caught))
		} finally {
			setIsSaving(false)
		}
	}

	if (!isOpen) {
		return (
			<Button
				className={className ?? "m-2.5 mt-0 max-w-[calc(100%-20px)]"}
				onClick={(event) => {
					event.stopPropagation()
					setIsOpen(true)
				}}
				variant="secondary">
				{entries.length > 0
					? `Edit ${what} (${entries.length})`
					: kind === "headers"
						? "Add headers"
						: "Add environment variables"}
			</Button>
		)
	}

	return (
		// The row this sits in toggles expansion on click, and a click on a text
		// field is not a click on the row.
		// biome-ignore lint/a11y/noStaticElementInteractions: containment, not a control
		// biome-ignore lint/a11y/useKeyWithClickEvents: containment, not a control
		// biome-ignore lint/a11y/noNoninteractiveElementInteractions: containment, not a control
		<div className="m-2.5 mt-0" onClick={(event) => event.stopPropagation()}>
			<div className="mb-2 text-xs text-(--vscode-descriptionForeground)">
				{kind === "headers"
					? "Sent with every request to this server, e.g. Authorization or X-API-Key."
					: "Set for the server's process when Cerebriline starts it."}{" "}
				Saved values are never shown here: type a new one to replace it.
			</div>

			{entries.map(({ name, reference }) => {
				const isRemoved = removed.has(name)
				return (
					<div className="flex items-end gap-2 mb-2" key={name}>
						<VSCodeTextField
							className="flex-1"
							disabled={isSaving || isRemoved}
							onChange={(event) => {
								const value = (event.target as HTMLInputElement).value
								setReplaced((prev) => ({ ...prev, [name]: value }))
								setError("")
							}}
							placeholder={isRemoved ? "will be removed" : (reference ?? "saved, unchanged")}
							type="password"
							value={replaced[name] ?? ""}>
							{name}
						</VSCodeTextField>
						<Button
							disabled={isSaving}
							onClick={() =>
								setRemoved((prev) => {
									const next = new Set(prev)
									if (next.has(name)) next.delete(name)
									else next.add(name)
									return next
								})
							}
							title={isRemoved ? `Keep ${name}` : `Remove ${name}`}
							variant="secondary">
							{isRemoved ? "Keep" : "Remove"}
						</Button>
					</div>
				)
			})}

			{added.map((entry, index) => (
				<div className="flex items-end gap-2 mb-2" key={entry.id}>
					<VSCodeTextField
						className="flex-1"
						disabled={isSaving}
						onChange={(event) => {
							const name = (event.target as HTMLInputElement).value
							setAdded((prev) => prev.map((item, i) => (i === index ? { ...item, name } : item)))
							setError("")
						}}
						placeholder={kind === "headers" ? "Authorization" : "API_KEY"}
						value={entry.name}>
						Name
					</VSCodeTextField>
					<VSCodeTextField
						className="flex-1"
						disabled={isSaving}
						onChange={(event) => {
							const value = (event.target as HTMLInputElement).value
							setAdded((prev) => prev.map((item, i) => (i === index ? { ...item, value } : item)))
							setError("")
						}}
						placeholder={kind === "headers" ? "Bearer ..." : "value"}
						type="password"
						value={entry.value}>
						Value
					</VSCodeTextField>
				</div>
			))}

			<Button
				className="mb-2"
				disabled={isSaving}
				onClick={() => setAdded((prev) => [...prev, { id: nextAddedId++, name: "", value: "" }])}
				variant="secondary">
				{kind === "headers" ? "Add a header" : "Add a variable"}
			</Button>

			<div className="mb-2 text-xs text-(--vscode-descriptionForeground)">
				Stored in the MCP settings file. Use ${"{"}env:VAR{"}"} to read a value from an environment variable instead.
			</div>

			{error && <div className="mb-2 text-xs text-failed-icon break-words">{error}</div>}

			<div className="flex gap-2">
				<Button disabled={isSaving} onClick={() => submit(false)} variant="default">
					{isSaving ? "Saving..." : "Save and reconnect"}
				</Button>
				<Button
					disabled={isSaving}
					onClick={() => {
						reset()
						setIsOpen(false)
					}}
					variant="secondary">
					Cancel
				</Button>
				{entries.length > 0 && (
					<Button
						disabled={isSaving}
						onClick={() => submit(true)}
						title={`Remove every one of this server's ${what}`}
						variant="danger">
						Clear all
					</Button>
				)}
			</div>
		</div>
	)
}

export default McpCredentialsEditor
