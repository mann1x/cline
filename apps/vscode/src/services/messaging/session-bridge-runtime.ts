/**
 * Runs this window's session bridge (session-bridge.ts) against the machine's
 * hub: joins it when one runs, rejoins after it restarts, and never starts
 * one. Every 30 s it checks the connection and resends the listing.
 */

import path from "node:path"
import { NodeHubClient } from "@cline/core"
import { type HubCommandName, SESSION_HOST_CAPABILITY, SESSION_HOST_CLIENT_TYPE } from "@cline/shared"
import type { Controller } from "@core/controller"
import { askResponse } from "@core/controller/task/askResponse"
import { StateManager } from "@core/storage/StateManager"
import { AskResponseRequest } from "@shared/proto/cline/task"
import * as vscode from "vscode"
import { Logger } from "@/shared/services/Logger"
import { findMessagingHub } from "./messaging-hub"
import { type BridgeHub, type BridgePanel, SessionBridge } from "./session-bridge"

const HEARTBEAT_MS = 30_000

function panelFor(controller: Controller): BridgePanel {
	return {
		snapshot: () => controller.sessionBridgeSnapshot(),
		onTurnPhase: (listener) => controller.onTurnPhase(listener),
		onAgentEvent: (listener) =>
			controller.onSessionEvent((_messages, event) => {
				if (event.type === "agent_event") {
					listener(event.payload.event, event.payload.teamRole)
				}
			}),
		respond: async (responseType, text, media) => {
			await askResponse(
				controller,
				AskResponseRequest.create({
					responseType,
					text: text ?? "",
					images: media?.images ?? [],
					files: media?.files ?? [],
				}),
			)
		},
		cancel: () => controller.cancelTask(),
		recent: () => {
			const history = StateManager.get().getGlobalStateKey("taskHistory") ?? []
			return [...history]
				.filter((item) => item.id && item.task)
				.sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0))
				.slice(0, 12)
				.map((item) => ({
					sessionId: item.id,
					title: item.task.replace(/\s+/g, " ").trim().slice(0, 80),
					...(item.ts ? { updatedAt: item.ts } : {}),
					...(item.cwdOnTaskInitialization ? { workspaceRoot: item.cwdOnTaskInitialization } : {}),
				}))
		},
		open: async (sessionId) => {
			await controller.showTaskWithId(sessionId)
		},
		newTask: async (prompt, media) => {
			await controller.clearTask()
			// Runs to the turn's end; the bridge follows it through its events.
			void controller.initTask(prompt, media?.images, media?.files).catch(() => undefined)
		},
	}
}

function hubFor(client: NodeHubClient): BridgeHub {
	return {
		clientId: () => client.getClientId(),
		command: async (command, payload, sessionId, options) => {
			const reply = await client.command(command as HubCommandName, payload, sessionId, options)
			return { payload: reply.payload }
		},
		subscribe: (listener) => client.subscribe(listener),
	}
}

export function startSessionBridge(controller: Controller): { dispose(): void } {
	let stopped = false
	let busy = false
	let current: { client: NodeHubClient; bridge: SessionBridge } | undefined
	const log = (message: string) => Logger.log(`[SessionBridge] ${message}`)

	const teardown = () => {
		if (!current) return
		current.bridge.dispose()
		current.client.close()
		current = undefined
	}

	const tick = async () => {
		if (stopped || busy) return
		busy = true
		try {
			if (current?.client.isConnected()) {
				await current.bridge.publish(true)
				return
			}
			teardown()
			const hub = await findMessagingHub()
			if (!hub || stopped) return
			const workspaceRoot = controller.sessionBridgeSnapshot().workspaceRoot
			const client = new NodeHubClient({
				url: hub.url,
				authToken: hub.authToken,
				clientType: SESSION_HOST_CLIENT_TYPE,
				// The app's own name: VS Code and VSCodium can run side by side.
				displayName: `${(vscode.env.appName || "VS Code").replace(/^Visual Studio Code/, "VS Code")}${workspaceRoot ? ` · ${path.basename(workspaceRoot)}` : ""}`,
				capabilities: [
					{ name: SESSION_HOST_CAPABILITY, description: "Continue this window's conversation from a chat." },
				],
				...(workspaceRoot ? { workspaceRoot, cwd: workspaceRoot } : {}),
			})
			await client.connect()
			if (stopped) {
				client.close()
				return
			}
			const bridge = new SessionBridge(panelFor(controller), hubFor(client), log)
			bridge.start()
			current = { client, bridge }
			log(`joined the hub at ${hub.url} as ${client.getClientId()}`)
		} catch (error) {
			log(`hub not joined: ${error instanceof Error ? error.message : String(error)}`)
			teardown()
		} finally {
			busy = false
		}
	}

	void tick()
	const timer = setInterval(() => void tick(), HEARTBEAT_MS)
	return {
		dispose: () => {
			stopped = true
			clearInterval(timer)
			teardown()
		},
	}
}
