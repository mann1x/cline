import { McpServers, SetMcpToolExposureRequest } from "@shared/proto/cline/mcp"
import { convertMcpServersToProtoMcpServers } from "@/shared/proto-conversions/mcp/mcp-server-conversion"
import { Logger } from "@/shared/services/Logger"
import { Controller } from ".."

/**
 * Puts an MCP server on call (its tools out of the request, reached through
 * `mcp_call`) or back to listing every tool: `metadata.toolExposure` in the
 * MCP settings, read by the runtime when a session is built.
 */
export async function setMcpToolExposure(controller: Controller, request: SetMcpToolExposureRequest): Promise<McpServers> {
	if (!request.serverName) {
		throw new Error("Server name is required")
	}
	try {
		const mcpServers = await controller.mcpHub?.setServerToolExposureRPC(request.serverName, request.onCall === true)
		return McpServers.create({ mcpServers: convertMcpServersToProtoMcpServers(mcpServers) })
	} catch (error) {
		Logger.error(`Failed to set tool exposure for server ${request.serverName}:`, error)
		throw error
	}
}
