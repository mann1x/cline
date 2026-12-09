import { McpServers, type UpdateMcpServerCredentialsRequest } from "@shared/proto/cline/mcp"
import { convertMcpServersToProtoMcpServers } from "@/shared/proto-conversions/mcp/mcp-server-conversion"
import { Logger } from "@/shared/services/Logger"
import type { Controller } from ".."

/**
 * Set, remove or clear the credentials of an existing server: the headers of
 * one reached over the network, or the environment of one Cerebriline starts.
 *
 * Changing an API key used to mean deleting the server and adding it again,
 * or editing the settings file by hand (mann1x/cline#120). Values only travel
 * this way, into the settings file; the webview is never shown them
 * (shared/mcp-credentials.ts). The server reconnects with what was written.
 */
export async function updateMcpServerCredentials(
	controller: Controller,
	request: UpdateMcpServerCredentialsRequest,
): Promise<McpServers> {
	if (!request.serverName?.trim()) {
		throw new Error("A server name is required")
	}
	try {
		const mcpServers = await controller.mcpHub?.updateServerCredentialsRPC(request.serverName, {
			changes: (request.changes ?? []).map((change) => ({
				name: change.name,
				...(change.value !== undefined ? { value: change.value } : {}),
			})),
			clearAll: request.clearAll === true,
		})
		return McpServers.create({ mcpServers: convertMcpServersToProtoMcpServers(mcpServers) })
	} catch (error) {
		// The message names the server, never a value.
		Logger.error(
			`Failed to update the credentials of ${request.serverName}:`,
			error instanceof Error ? error.message : String(error),
		)
		throw error
	}
}
