import { readToolSurface as readRecordedToolSurface } from "@cline/core"
import { String as ProtoString, StringRequest } from "@shared/proto/cline/common"
import { toSdkProviderId } from "@/sdk/model-catalog/sdk-provider-id"
import type { ProviderCatalogController } from "./providerCatalogShared"
import { parseProviderIdRequest } from "./providerCatalogShared"

/**
 * The tools this provider's last conversation was sent, for the Tools
 * section of the API tab: core records them per provider from the lead's
 * first request (`tool-surface/<provider>.json` in the data folder). "" when
 * no conversation on this provider has been recorded yet, and the panel says
 * so rather than showing a figure nobody measured.
 */
export async function readToolSurface(_controller: ProviderCatalogController, request: StringRequest): Promise<ProtoString> {
	const providerId = parseProviderIdRequest(request.value, "value")
	const surface = readRecordedToolSurface(toSdkProviderId(providerId))
	return ProtoString.create({ value: surface ? JSON.stringify(surface) : "" })
}
