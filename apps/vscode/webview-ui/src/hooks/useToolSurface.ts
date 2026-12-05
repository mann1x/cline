import { StringRequest } from "@shared/proto/cline/common"
import type { ToolSurface } from "@shared/tool-selection"
import { useEffect, useState } from "react"
import { ModelsServiceClient } from "@/services/grpc-client"

/**
 * The tools this provider's last conversation was sent, as core recorded
 * them (`readToolSurface`), or undefined while unread or never recorded.
 * Read once per mount: a conversation started meanwhile shows on reopen.
 */
export function useToolSurface(providerId: string): ToolSurface | undefined {
	const [surface, setSurface] = useState<ToolSurface | undefined>(undefined)
	useEffect(() => {
		let live = true
		// Inside the chain, so a client that cannot answer (an older host, a
		// test double) is a missing surface, not a thrown render.
		Promise.resolve()
			.then(() => ModelsServiceClient.readToolSurface(StringRequest.create({ value: providerId })))
			.then((answer) => {
				if (live && answer?.value) {
					setSurface(JSON.parse(answer.value) as ToolSurface)
				}
			})
			.catch((error) => console.error("Failed to read the tool surface:", error))
		return () => {
			live = false
		}
	}, [providerId])
	return surface
}
