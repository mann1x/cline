import type { McpServer } from "@shared/mcp"
import { EmptyRequest } from "@shared/proto/cline/common"
import { type SkillInfo, ToggleSkillRequest } from "@shared/proto/cline/file"
import { ToggleMcpServerRequest } from "@shared/proto/cline/mcp"
import { convertProtoMcpServersToMcpServers } from "@shared/proto-conversions/mcp/mcp-server-conversion"
import { useCallback, useEffect, useState } from "react"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { FileServiceClient, McpServiceClient } from "@/services/grpc-client"

export type ReverseEngineeringMode = "off" | "leanrea" | "rea" | "both"

/** The REA MCP server in the settings: named `rea`, or run from the `rea-agents` package. */
export function findReaServer(servers: readonly McpServer[]): McpServer | undefined {
	return (
		servers.find((server) => server.name.trim().toLowerCase() === "rea") ??
		servers.find((server) => /rea-agents|[\\/]rea\.mjs/i.test(server.config ?? ""))
	)
}

export function reverseEngineeringMode(skillOn: boolean, rea: McpServer | undefined): ReverseEngineeringMode {
	const reaOn = rea !== undefined && !rea.disabled
	if (skillOn && reaOn) return "both"
	if (skillOn) return "leanrea"
	return reaOn ? "rea" : "off"
}

/** What to switch to reach a mode: the skill on or off, and the server's disabled flag (when there is one). */
export function reverseEngineeringPlan(
	mode: Exclude<ReverseEngineeringMode, "both">,
	rea: McpServer | undefined,
): { skillOn: boolean; reaDisabled?: boolean } {
	return {
		skillOn: mode === "leanrea",
		...(rea ? { reaDisabled: mode !== "rea" } : {}),
	}
}

const muted = "text-xs text-muted-foreground"

/**
 * Reverse engineering: the built-in leanrea skill (plain local tools through
 * the shell, a few KB of instructions) or the REA MCP server (its own tools,
 * all of whose schemas go into every request), one at a time.
 */
const ReverseEngineeringSettings = () => {
	const { mcpServers, setMcpServers } = useExtensionState()
	const [skill, setSkill] = useState<SkillInfo>()
	const [busy, setBusy] = useState(false)
	const [error, setError] = useState<string>()

	const refresh = useCallback(() => {
		FileServiceClient.refreshSkills({} as EmptyRequest)
			.then((response) => setSkill((response.bundledSkills ?? []).find((s) => s.name === "leanrea")))
			.catch(() => setSkill(undefined))
	}, [])
	useEffect(refresh, [refresh])

	if (!skill) return null
	const rea = findReaServer(mcpServers)
	const mode = reverseEngineeringMode(skill.enabled, rea)

	const choose = async (next: Exclude<ReverseEngineeringMode, "both">) => {
		const plan = reverseEngineeringPlan(next, rea)
		setBusy(true)
		setError(undefined)
		try {
			if (plan.skillOn !== skill.enabled) {
				await FileServiceClient.toggleSkill(
					ToggleSkillRequest.create({ skillPath: skill.path, isGlobal: true, enabled: plan.skillOn }),
				)
				setSkill({ ...skill, enabled: plan.skillOn })
			}
			if (rea && plan.reaDisabled !== undefined && plan.reaDisabled !== Boolean(rea.disabled)) {
				const response = await McpServiceClient.toggleMcpServer(
					ToggleMcpServerRequest.create({ serverName: rea.name, disabled: plan.reaDisabled }),
				)
				setMcpServers(convertProtoMcpServersToMcpServers(response.mcpServers))
			}
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err))
			refresh()
		} finally {
			setBusy(false)
		}
	}

	const reaTools = rea?.tools?.length
	return (
		<div className="space-y-2 py-3">
			<Label className="text-sm font-medium text-foreground">Reverse engineering</Label>
			<p className={muted}>
				The leanrea skill tells the model which local command is fastest for each kind of target (asar, otool, nm, go
				version -m, jadx, sqlite3…) and runs them through its shell: a few KB of instructions, no tools added. The REA MCP
				server adds its own tools{reaTools ? ` (${reaTools} here)` : ""}, and every one of their definitions goes into
				every request. One at a time; leanrea needs the tools it names to be installed.
			</p>
			<Select
				disabled={busy}
				onValueChange={(value) => void choose(value as Exclude<ReverseEngineeringMode, "both">)}
				value={mode === "both" ? undefined : mode}>
				<SelectTrigger className="w-full">
					<SelectValue placeholder="Both on: pick one" />
				</SelectTrigger>
				<SelectContent>
					<SelectItem value="off">Off</SelectItem>
					<SelectItem value="leanrea">Leanrea skill (built in)</SelectItem>
					<SelectItem disabled={!rea} value="rea">
						{rea ? `REA MCP server (${rea.name})` : "REA MCP server (not configured)"}
					</SelectItem>
				</SelectContent>
			</Select>
			{mode === "both" && <p className={muted}>Both are on now; picking one turns the other off.</p>}
			{!rea && (
				<p className={muted}>
					To compare with REA, add its server in MCP Servers (named <code>rea</code>, from the <code>rea-agents</code>{" "}
					package).
				</p>
			)}
			{error && <p className="text-xs text-(--vscode-errorForeground)">{error}</p>}
		</div>
	)
}

export default ReverseEngineeringSettings
