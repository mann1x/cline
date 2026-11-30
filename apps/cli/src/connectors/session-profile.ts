import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * What a connector session runs on: the extension's model, and the user's
 * approval policy.
 *
 * A chat-started session took the provider that last wrote providers.json and
 * that provider's last model. On pandorum (2026-11-29) that was the escalation
 * profile's `ollama` / `glm-5.3-flash:cloud`, while every VS Code window ran
 * the Act profile on xOllama. The windows read the mode's provider and model
 * from the extension's global state, so a connector reads the same keys.
 */

/** How a connector session treats tool calls (the user's per-connector setting). */
export type ConnectorApprovals = "ask" | "auto" | "read-only";

export const CONNECTOR_APPROVALS: readonly ConnectorApprovals[] = [
	"ask",
	"auto",
	"read-only",
];

/** `ask` when unset; anything else that is not a policy is refused. */
export function parseConnectorApprovals(
	value: string | undefined,
): ConnectorApprovals {
	const trimmed = value?.trim().toLowerCase();
	if (!trimmed) {
		return "ask";
	}
	if ((CONNECTOR_APPROVALS as readonly string[]).includes(trimmed)) {
		return trimmed as ConnectorApprovals;
	}
	throw new Error(
		`--approvals must be one of ${CONNECTOR_APPROVALS.join(", ")} (got "${value}")`,
	);
}

/**
 * The tools a read-only session keeps. Everything else is disabled outright,
 * not left to an approval nobody may be there to give.
 */
export const READ_ONLY_CONNECTOR_TOOLS: readonly string[] = [
	"read_files",
	"search_codebase",
	"list_files",
	"grep",
	"check_file",
	"extract_document",
	"skills",
	"fetch_web_content",
	"web_search",
	"ask_question",
	// The board is the session's own state, not the workspace.
	"task_plan",
	"task_update",
	"task_progress",
	"submit_and_exit",
];

/**
 * Tools that run without asking in `ask` mode: the readers, the question and
 * the task board, none of which changes a workspace file (owner, 2026-11-30:
 * readers run unasked, as in a VS Code window's default).
 */
export const ASK_MODE_UNASKED_TOOLS: readonly string[] =
	READ_ONLY_CONNECTOR_TOOLS;

/**
 * The tool policies a connector session starts with.
 *
 * - `ask`: tools that change something ask, the chat answers Y or N; the
 *   readers, the question and the task board run.
 * - `auto`: every tool runs, as a VS Code window with auto-approve on.
 * - `read-only`: the readers run without asking, every other tool is off.
 */
export function connectorToolPolicies(
	approvals: ConnectorApprovals,
): Record<string, { enabled?: boolean; autoApprove?: boolean }> {
	if (approvals === "auto") {
		return { "*": { autoApprove: true } };
	}
	if (approvals === "ask") {
		// Reading, asking and the session's own board change nothing in the
		// workspace; approving them first only slows the chat down.
		const policies: Record<
			string,
			{ enabled?: boolean; autoApprove?: boolean }
		> = { "*": { autoApprove: false } };
		for (const tool of ASK_MODE_UNASKED_TOOLS) {
			policies[tool] = { autoApprove: true };
		}
		return policies;
	}
	const policies: Record<string, { enabled?: boolean; autoApprove?: boolean }> =
		{ "*": { enabled: false, autoApprove: false } };
	for (const tool of READ_ONLY_CONNECTOR_TOOLS) {
		policies[tool] = { enabled: true, autoApprove: true };
	}
	return policies;
}

/**
 * The extension's model-id key per provider: `<mode>Mode<suffix>`, or
 * `<mode>ModeApiModelId` for the rest. A copy of
 * apps/vscode/src/shared/storage/provider-keys.ts, which this package cannot
 * import; a provider added there and not here falls to `ApiModelId`.
 */
const MODEL_ID_KEY_SUFFIX: Readonly<Record<string, string>> = {
	openrouter: "OpenRouterModelId",
	cline: "ClineModelId",
	"cline-pass": "ClinePassModelId",
	openai: "OpenAiModelId",
	ollama: "OllamaModelId",
	lmstudio: "LmStudioModelId",
	litellm: "LiteLlmModelId",
	requesty: "RequestyModelId",
	together: "TogetherModelId",
	fireworks: "FireworksModelId",
	sapaicore: "SapAiCoreModelId",
	groq: "GroqModelId",
	baseten: "BasetenModelId",
	huggingface: "HuggingFaceModelId",
	"huawei-cloud-maas": "HuaweiCloudMaasModelId",
	oca: "OcaModelId",
	aihubmix: "AihubmixModelId",
	hicap: "HicapModelId",
	nousResearch: "NousResearchModelId",
	"vercel-ai-gateway": "VercelAiGatewayModelId",
};

function modelIdKeySuffix(provider: string): string {
	return MODEL_ID_KEY_SUFFIX[provider] ?? "ApiModelId";
}

/** `actModeOllamaModelId`, `planModeApiModelId`, … */
export function modelIdKeyFor(provider: string, mode: "act" | "plan"): string {
	return `${mode}Mode${modelIdKeySuffix(provider)}`;
}

/** The same key inside a profile snapshot, where mode keys lose their prefix. */
function snapshotModelIdKey(provider: string): string {
	const suffix = modelIdKeySuffix(provider);
	return suffix.charAt(0).toLowerCase() + suffix.slice(1);
}

export interface ConnectorModelChoice {
	provider: string;
	model?: string;
	baseUrl?: string;
	/** The provider entry laid over providers.json's (see core's overlay). */
	providerSettingsOverlay?: Record<string, unknown>;
	/** The profile named or in force, for the log and `/status`. */
	profileName?: string;
	origin: "profile" | "extension";
}

interface StoredProfile {
	name: string;
	snapshot: {
		global?: Record<string, unknown>;
		mode?: Record<string, unknown>;
		providerConfig?: Record<string, unknown>;
	};
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function nonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function parseJson(raw: unknown): unknown {
	if (typeof raw !== "string" || !raw.trim()) {
		return undefined;
	}
	try {
		return JSON.parse(raw);
	} catch {
		return undefined;
	}
}

/** The extension's global state, or undefined when there is none to read. */
export function readExtensionGlobalState(
	dataDir: string,
): Record<string, unknown> | undefined {
	const path = join(dataDir, "globalState.json");
	if (!existsSync(path)) {
		return undefined;
	}
	try {
		return asRecord(JSON.parse(readFileSync(path, "utf8")));
	} catch {
		return undefined;
	}
}

export function readStoredProfiles(
	state: Record<string, unknown> | undefined,
): StoredProfile[] {
	const parsed = parseJson(state?.apiConfigurationProfiles);
	if (!Array.isArray(parsed)) {
		return [];
	}
	const profiles: StoredProfile[] = [];
	for (const entry of parsed) {
		const record = asRecord(entry);
		const name = nonEmptyString(record?.name);
		const snapshot = asRecord(record?.snapshot);
		if (name && snapshot) {
			profiles.push({ name, snapshot: snapshot as StoredProfile["snapshot"] });
		}
	}
	return profiles;
}

function findProfile(
	profiles: readonly StoredProfile[],
	name: string,
): StoredProfile | undefined {
	const wanted = name.trim().toLowerCase();
	return profiles.find((profile) => profile.name.toLowerCase() === wanted);
}

function nonEmptyRecord(value: unknown): Record<string, unknown> | undefined {
	const record = asRecord(value);
	return record && Object.keys(record).length > 0 ? record : undefined;
}

/**
 * The provider and model a connector session runs on.
 *
 * With a profile named, that profile: its provider, its model, and its
 * provider entry laid over providers.json (it is the user's explicit choice,
 * so its numbers win; the shared entry still supplies what it lacks, the key).
 *
 * Without one, what a VS Code window in that mode runs: the mode's provider
 * and model from global state. The provider entry is then providers.json's,
 * with the profile in force for the mode filling only the fields the entry
 * lacks. That is the extension's own merge (`profileOverSharedEntry`, user
 * ruling ol-88: the live entry wins).
 *
 * Undefined when there is no global state (no extension on this machine):
 * the caller keeps the CLI's own choice. A named profile that does not exist
 * is an error, never a silent fallback to another model.
 */
export function resolveConnectorModelChoice(input: {
	state: Record<string, unknown> | undefined;
	mode: "act" | "plan";
	profile?: string;
	/** providers.json's entry for a provider, to merge with a profile's. */
	sharedEntry: (provider: string) => Record<string, unknown> | undefined;
}): ConnectorModelChoice | undefined {
	const profiles = readStoredProfiles(input.state);
	const named = input.profile?.trim();
	if (named) {
		const profile = findProfile(profiles, named);
		if (!profile) {
			const known = profiles.map((entry) => entry.name);
			throw new Error(
				known.length
					? `No profile named "${named}". Profiles: ${known.slice(0, 12).join(", ")}${known.length > 12 ? ", …" : ""}`
					: `No profile named "${named}": no profiles are saved on this machine.`,
			);
		}
		const provider = nonEmptyString(profile.snapshot.mode?.apiProvider);
		if (!provider) {
			throw new Error(`Profile "${profile.name}" names no provider.`);
		}
		const entry = nonEmptyRecord(profile.snapshot.providerConfig);
		const shared = input.sharedEntry(provider);
		const overlay = entry ? { ...(shared ?? {}), ...entry } : undefined;
		return {
			provider,
			model: nonEmptyString(
				profile.snapshot.mode?.[snapshotModelIdKey(provider)],
			),
			baseUrl:
				nonEmptyString(overlay?.baseUrl) ?? nonEmptyString(shared?.baseUrl),
			...(overlay ? { providerSettingsOverlay: overlay } : {}),
			profileName: profile.name,
			origin: "profile",
		};
	}

	if (!input.state) {
		return undefined;
	}
	const provider = nonEmptyString(input.state[`${input.mode}ModeApiProvider`]);
	if (!provider) {
		return undefined;
	}
	const activeNames = asRecord(
		parseJson(input.state.activeApiConfigurationProfile),
	);
	const activeName = nonEmptyString(activeNames?.[input.mode]);
	const active = activeName ? findProfile(profiles, activeName) : undefined;
	const entry = nonEmptyRecord(active?.snapshot.providerConfig);
	const shared = input.sharedEntry(provider);
	const overlay = entry ? { ...entry, ...(shared ?? {}) } : undefined;
	return {
		provider,
		model: nonEmptyString(input.state[modelIdKeyFor(provider, input.mode)]),
		baseUrl:
			nonEmptyString(overlay?.baseUrl) ?? nonEmptyString(shared?.baseUrl),
		...(overlay ? { providerSettingsOverlay: overlay } : {}),
		...(active ? { profileName: active.name } : {}),
		origin: "extension",
	};
}
