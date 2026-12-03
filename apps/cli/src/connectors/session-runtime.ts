import type { ChatStartSessionRequest, RuntimeLoggerConfig } from "@cline/core";
import {
	CoreSessionService,
	HubSessionClient,
	Llms,
	ProviderSettingsManager,
	primeDeclaredNumCtx,
	SqliteSessionStore,
} from "@cline/core";
import { CLINE_DEFAULT_MODEL_ID, isOllamaNativeProvider } from "@cline/shared";
import {
	ensureHubWorkspace,
	readHubSandbox,
	resolveClineDataDir,
	resolveHubWorkspace,
} from "@cline/shared/storage";
import type { Thread } from "chat";
import {
	ensureOAuthProviderApiKey,
	getPersistedProviderApiKey,
	isOAuthProvider,
	normalizeProviderId,
} from "../commands/auth";
import type { CliLoggerAdapter } from "../logging/adapter";
import { resolveSystemPrompt } from "../runtime/prompt";
import { resolveCliPromptTemplate } from "../runtime/prompt-template";
import { resolveCliSessionMetadata } from "../utils/enterprise";
import { resolveWorkspaceRoot } from "../utils/helpers";
import { resolveSandboxBinariesDir } from "../utils/sandbox-binaries";
import { teammatesRequested } from "../utils/team-command";
import {
	parseLocalRowMetadata,
	parseRowMetadata,
	readSessionMessageCount,
	readSessionReplyText,
} from "./common";
import { dispatchConnectorHook } from "./hooks";
import {
	type ConnectorApprovals,
	connectorToolPolicies,
	readExtensionGlobalState,
	readStoredProfiles,
	resolveConnectorModelChoice,
} from "./session-profile";
import {
	type ConnectorThreadState,
	loadThreadState,
	persistMergedThreadState,
} from "./thread-bindings";
import type { ConnectIo } from "./types";

async function resolveProviderApiKeyFromEnv(
	provider: string,
): Promise<string | undefined> {
	const envKeys =
		(await Llms.getProviderCollection(provider))?.provider?.env ?? [];
	for (const envKey of envKeys) {
		const value = process.env[envKey]?.trim();
		if (value) {
			return value;
		}
	}
	return undefined;
}

export async function buildConnectorStartRequest(input: {
	options: {
		cwd: string;
		model?: string;
		provider?: string;
		apiKey?: string;
		systemPrompt?: string;
		mode: "act" | "plan";
		enableTools: boolean;
		/** A saved profile to run on; unset runs what a VS Code window runs. */
		profile?: string;
		/** The user's approval policy for this connector; `ask` when unset. */
		approvals?: ConnectorApprovals;
	};
	io: ConnectIo;
	loggerConfig: RuntimeLoggerConfig;
	systemRules: string;
	defaultModel?: string;
	/** The extension's global state; read from the data directory when unset. */
	readGlobalState?: () => Record<string, unknown> | undefined;
	/** Where the session's choice is reported. */
	log?: (message: string) => void;
}): Promise<ChatStartSessionRequest> {
	const providerSettingsManager = new ProviderSettingsManager();
	const explicitProvider = input.options.provider?.trim();
	const namedProfile = input.options.profile?.trim();
	if (explicitProvider && namedProfile) {
		throw new Error("connect accepts --profile or --provider, not both");
	}
	// The extension's choice first: the mode's provider and model, or the named
	// profile. `--provider` is the CLI user's own word and skips it.
	const choice = explicitProvider
		? undefined
		: resolveConnectorModelChoice({
				state: (
					input.readGlobalState ??
					(() => readExtensionGlobalState(resolveClineDataDir()))
				)(),
				mode: input.options.mode,
				profile: namedProfile,
				sharedEntry: (id) =>
					providerSettingsManager.getProviderSettings(
						normalizeProviderId(id),
					) as Record<string, unknown> | undefined,
			});
	const lastUsedProviderSettings = choice
		? undefined
		: providerSettingsManager.getLastUsedProviderSettings({
				isClinePassEnabled: true,
			});
	const provider = normalizeProviderId(
		explicitProvider ||
			choice?.provider ||
			lastUsedProviderSettings?.provider ||
			"cline",
	);
	let selectedProviderSettings =
		providerSettingsManager.getProviderSettings(provider);
	const persistedApiKey = getPersistedProviderApiKey(
		provider,
		selectedProviderSettings,
	);
	let apiKey =
		input.options.apiKey?.trim() ||
		persistedApiKey ||
		(await resolveProviderApiKeyFromEnv(provider)) ||
		"";

	if (!apiKey && isOAuthProvider(provider)) {
		const oauthResult = await ensureOAuthProviderApiKey({
			providerId: provider,
			currentApiKey: apiKey,
			existingSettings: selectedProviderSettings,
			providerSettingsManager,
			io: input.io,
		});
		selectedProviderSettings = oauthResult.selectedProviderSettings;
		apiKey = oauthResult.apiKey ?? "";
	}

	const cwd = input.options.cwd;
	// The hub sessions' folder is created when a bot first needs it.
	if (cwd === resolveHubWorkspace()) {
		ensureHubWorkspace();
	}
	const workspaceRoot = resolveWorkspaceRoot(cwd);
	// Providers without a bundled catalog (e.g. a local Ollama server that has
	// not been queried yet) expose a "default" placeholder instead of a model.
	const providerDefaultModel = (await Llms.getProviderCollection(provider))
		?.provider?.defaultModelId;
	const usableProviderDefault =
		providerDefaultModel && providerDefaultModel !== "default"
			? providerDefaultModel
			: undefined;
	const model =
		input.options.model?.trim() ||
		choice?.model ||
		selectedProviderSettings?.model ||
		input.defaultModel ||
		usableProviderDefault ||
		CLINE_DEFAULT_MODEL_ID;
	const baseUrl =
		choice?.baseUrl ||
		(typeof selectedProviderSettings?.baseUrl === "string"
			? selectedProviderSettings.baseUrl
			: undefined);

	// The prompt template a window would use for this model. Its family comes
	// from the server's /api/show, cached in this process, so ask once first.
	if (isOllamaNativeProvider(provider)) {
		await primeDeclaredNumCtx(baseUrl, model, fetch).catch(() => undefined);
	}
	const renderedTemplate = resolveCliPromptTemplate({
		providerId: provider,
		modelId: model,
		workspaceRoot,
		baseUrl,
		log: input.log,
		warn: input.log,
	});
	const systemPrompt = await resolveSystemPrompt({
		cwd,
		explicitSystemPrompt: input.options.systemPrompt,
		providerId: provider,
		rules: input.systemRules,
		mode: input.options.mode,
		basePrompt: renderedTemplate?.system,
	});
	const approvals = input.options.approvals ?? "ask";
	// The hub's sandbox (Messaging tab, Hub card): on unless switched off.
	const hubSandbox = readHubSandbox();
	const sandboxBinaries = hubSandbox.enabled
		? resolveSandboxBinariesDir()
		: undefined;
	input.log?.(
		`[connector] session runs ${provider} / ${model}` +
			(choice?.profileName
				? ` (${choice.origin === "profile" ? "profile" : `${input.options.mode} profile`} "${choice.profileName}")`
				: choice
					? ` (the extension's ${input.options.mode} model)`
					: "") +
			`, approvals ${approvals}` +
			(hubSandbox.enabled
				? `, sandboxed (writes: its folder${hubSandbox.extraFolders.length ? `, ${hubSandbox.extraFolders.join(", ")}` : ""}, temp)`
				: ", not sandboxed"),
	);

	return {
		workspaceRoot,
		cwd,
		provider,
		model,
		mode: input.options.mode,
		apiKey,
		systemPrompt,
		logger: input.loggerConfig,
		enableTools: input.options.enableTools,
		// The CLI's opt-in: `CLINE_TEAMMATES=1` on the connector process.
		enableTeams: teammatesRequested({}),
		autoApproveTools: approvals === "auto",
		toolPolicies: connectorToolPolicies(approvals),
		...(hubSandbox.enabled
			? {
					sandbox: {
						confine: true,
						...(hubSandbox.extraFolders.length
							? { extraRoots: hubSandbox.extraFolders }
							: {}),
						...(sandboxBinaries ? { binariesDir: sandboxBinaries } : {}),
					},
				}
			: {}),
		...(baseUrl ? { baseUrl } : {}),
		...(choice?.providerSettingsOverlay
			? { providerSettingsOverlay: choice.providerSettingsOverlay }
			: {}),
	};
}

/**
 * What `/profile` needs from a connector: the saved profiles, read fresh each
 * time (a profile saved in VS Code shows at once), and the start request for
 * a conversation on one of them, built once per profile. A failed build is
 * not kept, so a profile fixed in VS Code works on the next message.
 */
export function connectorProfileStartRequests(
	build: (profile: string) => Promise<ChatStartSessionRequest>,
	readGlobalState: () => Record<string, unknown> | undefined = () =>
		readExtensionGlobalState(resolveClineDataDir()),
): {
	listProfiles: () => string[];
	startRequestForProfile: (profile: string) => Promise<ChatStartSessionRequest>;
} {
	const built = new Map<string, Promise<ChatStartSessionRequest>>();
	return {
		listProfiles: () =>
			readStoredProfiles(readGlobalState()).map((profile) => profile.name),
		startRequestForProfile: (profile) => {
			const key = profile.trim().toLowerCase();
			let pending = built.get(key);
			if (!pending) {
				pending = build(profile).catch((error) => {
					built.delete(key);
					throw error;
				});
				built.set(key, pending);
			}
			return pending;
		},
	};
}

/**
 * The system prompt for a connector thread in `cwd`, on the start request's
 * model: the same template the start request was built with. Re-resolving
 * without it (a `/cwd`, `/tools` or `/yolo` change) put the thread on the
 * built-in prompt.
 */
export async function resolveConnectorSystemPrompt(input: {
	cwd: string;
	base: ChatStartSessionRequest;
	explicitSystemPrompt?: string;
	rules: string;
}): Promise<string> {
	const rendered = resolveCliPromptTemplate({
		providerId: input.base.provider,
		modelId: input.base.model,
		workspaceRoot: resolveWorkspaceRoot(input.cwd),
		baseUrl: input.base.baseUrl,
	});
	return resolveSystemPrompt({
		cwd: input.cwd,
		explicitSystemPrompt: input.explicitSystemPrompt,
		providerId: input.base.provider,
		rules: input.rules,
		mode: input.base.mode,
		basePrompt: rendered?.system,
	});
}

export function buildThreadStartRequest<TState extends ConnectorThreadState>(
	base: ChatStartSessionRequest,
	state: TState,
): ChatStartSessionRequest {
	const enableTools = state.enableTools ?? base.enableTools;
	const autoApproveTools = state.autoApproveTools ?? base.autoApproveTools;
	// `/yolo` changes the thread's state; the policies follow it. A read-only
	// connector (the user's setting) stays read-only whatever the chat says.
	const readOnly = base.toolPolicies?.["*"]?.enabled === false;
	return {
		...base,
		enableTools,
		...(base.toolPolicies && !readOnly
			? {
					toolPolicies: connectorToolPolicies(
						autoApproveTools === true ? "auto" : "ask",
					),
				}
			: {}),
		enableSpawn: enableTools !== false && state.enableSpawn !== false,
		// Teammates are opt-in, as in VS Code and the CLI: tools alone do not
		// bring the eighteen team tools into every connector request.
		enableTeams:
			enableTools !== false && (state.enableTeams ?? base.enableTeams === true),
		...(state.disabledMcpServers?.length
			? { disabledMcpServers: state.disabledMcpServers }
			: {}),
		autoApproveTools: readOnly ? false : autoApproveTools,
		// On another hub the folder and prompt are that hub's (the base): the
		// chat's are this machine's, and a Windows folder sent to a Linux hub
		// became `<its cwd>/c:\Users\…` there (solidpc-test2, 2026-12-03).
		...(state.hubPeer
			? {}
			: {
					cwd: state.cwd || base.cwd,
					workspaceRoot: state.workspaceRoot || base.workspaceRoot,
					systemPrompt: threadOwnSystemPrompt(base, state) || base.systemPrompt,
				}),
	};
}

/** What a thread's stored prompt is tied to: the model it was written for. */
export function connectorPromptKey(base: ChatStartSessionRequest): string {
	return `${base.provider}/${base.model}`;
}

/**
 * The thread's stored prompt, when it still applies: the thread works in a
 * folder of its own, and the prompt was written for the model the connector
 * runs now. A prompt for another model is stale (another template); the start
 * request's is used until the thread's folder is set again.
 */
function threadOwnSystemPrompt(
	base: ChatStartSessionRequest,
	state: ConnectorThreadState,
): string | undefined {
	const prompt = state.systemPrompt?.trim();
	if (!prompt || state.systemPromptKey !== connectorPromptKey(base)) {
		return undefined;
	}
	const cwd = state.cwd?.trim();
	return cwd && cwd !== base.cwd ? state.systemPrompt : undefined;
}

/** Terminal hub statuses are not reusable for a new connector turn. */
const TERMINAL_HUB_SESSION_STATUSES = new Set([
	"completed",
	"failed",
	"aborted",
	"cancelled",
]);

export function isReusableConnectorSession(
	session: { sessionId?: string; status?: string } | undefined | null,
): boolean {
	if (!session?.sessionId?.trim()) {
		return false;
	}
	const status = session.status?.trim().toLowerCase();
	if (!status) {
		// Older hubs omit status; treat presence as reusable and let send-time
		// session_not_found recovery handle true zombies.
		return true;
	}
	return !TERMINAL_HUB_SESSION_STATUSES.has(status);
}

export async function getOrCreateSessionId<
	TState extends ConnectorThreadState,
>(input: {
	thread: Thread<TState>;
	client: HubSessionClient;
	startRequest: ChatStartSessionRequest;
	logger: CliLoggerAdapter;
	clientId: string;
	transport: string;
	bindingsPath: string;
	errorLabel: string;
	hookCommand?: string;
	hookBotUserName?: string;
	sessionMetadata: Record<string, unknown>;
	reusedLogMessage: string;
	startedLogMessage?: string;
	/** A finished conversation goes on in a new session with its messages. */
	carryHistory?: boolean;
}): Promise<string> {
	const threadState = await loadThreadState(
		input.thread,
		input.bindingsPath,
		input.startRequest,
	);
	const existing = threadState.sessionId?.trim();
	if (existing) {
		const existingSession = await input.client.getSession(existing);
		if (isReusableConnectorSession(existingSession)) {
			await persistMergedThreadState(
				input.thread,
				input.bindingsPath,
				{
					...threadState,
					sessionId: existing,
				},
				input.errorLabel,
			);
			input.logger.core.log(input.reusedLogMessage, {
				transport: input.transport,
				threadId: input.thread.id,
				sessionId: existing,
			});
			await dispatchConnectorHook(
				input.hookCommand,
				{
					adapter: input.transport,
					botUserName: input.hookBotUserName,
					event: "session.reused",
					payload: {
						threadId: input.thread.id,
						channelId: input.thread.channelId,
						sessionId: existing,
					},
					ts: new Date().toISOString(),
				},
				input.logger,
			);
			return existing;
		}
		await persistMergedThreadState(
			input.thread,
			input.bindingsPath,
			{
				...threadState,
				sessionId: undefined,
			},
			input.errorLabel,
		);
		input.logger.core.log(
			existingSession
				? "Connector thread session is terminal; starting a new session"
				: "Connector thread session missing; starting a new session",
			{
				severity: "warn",
				transport: input.transport,
				threadId: input.thread.id,
				sessionId: existing,
				...(existingSession?.status ? { status: existingSession.status } : {}),
			},
		);
	}

	const history =
		input.carryHistory && existing
			? await input.client.readMessages(existing).catch(() => [])
			: [];
	const started = history.length
		? await input.client.startRuntimeSession(input.startRequest, {
				initialMessages: history,
			})
		: await input.client.startRuntimeSession(input.startRequest);
	const sessionId = started.sessionId.trim();
	if (!sessionId) {
		throw new Error("runtime start returned an empty session id");
	}
	const remoteConfigMetadata = await resolveCliSessionMetadata(sessionId).catch(
		() => undefined,
	);

	await input.client
		.updateSession({
			sessionId,
			metadata: {
				transport: input.transport,
				...input.sessionMetadata,
				...(remoteConfigMetadata ?? {}),
				...(threadState.participantKey
					? { participantKey: threadState.participantKey }
					: {}),
				...(threadState.participantLabel
					? { participantLabel: threadState.participantLabel }
					: {}),
				isDM: input.thread.isDM,
				rpcClientId: input.clientId,
				connectorPid: process.pid,
			},
		})
		.catch(() => undefined);

	await persistMergedThreadState(
		input.thread,
		input.bindingsPath,
		{
			...threadState,
			sessionId,
		},
		input.errorLabel,
	);

	if (input.startedLogMessage) {
		input.logger.core.log(input.startedLogMessage, {
			transport: input.transport,
			threadId: input.thread.id,
			channelId: input.thread.channelId,
			isDM: input.thread.isDM,
			sessionId,
		});
	}

	await dispatchConnectorHook(
		input.hookCommand,
		{
			adapter: input.transport,
			botUserName: input.hookBotUserName,
			event: "session.started",
			payload: {
				threadId: input.thread.id,
				channelId: input.thread.channelId,
				isDM: input.thread.isDM,
				sessionId,
			},
			ts: new Date().toISOString(),
		},
		input.logger,
	);

	return sessionId;
}

/**
 * Drops a thread's session mapping without touching the runtime session, but
 * only when it still points at the session the caller observed as stale.
 *
 * Used when the hub reports the mapped session no longer exists: the thread
 * binding may have been recovered concurrently, so a newer session id must
 * never be cleared by an older failure.
 */
export async function forgetThreadSession<
	TState extends ConnectorThreadState,
>(input: {
	thread: Thread<TState>;
	bindingsPath: string;
	baseStartRequest: ChatStartSessionRequest;
	errorLabel: string;
	expectedSessionId: string;
}): Promise<boolean> {
	const threadState = await loadThreadState(
		input.thread,
		input.bindingsPath,
		input.baseStartRequest,
	);
	if (threadState.sessionId?.trim() !== input.expectedSessionId.trim()) {
		return false;
	}
	await persistMergedThreadState(
		input.thread,
		input.bindingsPath,
		{
			...threadState,
			sessionId: undefined,
		},
		input.errorLabel,
	);
	return true;
}

export async function clearSession<TState extends ConnectorThreadState>(input: {
	thread: Thread<TState>;
	client: HubSessionClient;
	bindingsPath: string;
	baseStartRequest: ChatStartSessionRequest;
	errorLabel: string;
}): Promise<void> {
	const threadState = await loadThreadState(
		input.thread,
		input.bindingsPath,
		input.baseStartRequest,
	);
	const sessionId = threadState.sessionId?.trim();
	// A VS Code window's conversation is the window's: the chat only lets go
	// of it. Deleting it would take it from the window's history.
	if (sessionId && threadState.hostedBy !== "vscode") {
		try {
			await input.client.stopRuntimeSession(sessionId);
		} catch {}
		try {
			await input.client.deleteSession(sessionId, true);
		} catch {}
	}
	await persistMergedThreadState(
		input.thread,
		input.bindingsPath,
		{
			...threadState,
			sessionId: undefined,
			hostedBy: undefined,
		},
		input.errorLabel,
	);
}

export async function stopConnectorSessions(input: {
	rpcAddress: string;
	localMatcher: (metadata: Record<string, unknown> | undefined) => boolean;
	rpcMatcher: (metadata: Record<string, unknown> | undefined) => boolean;
}): Promise<number> {
	const client = new HubSessionClient({ address: input.rpcAddress });
	try {
		const rows = await client.listSessions({ limit: 5000 });
		const filtered = rows.filter((row) => {
			const { metadata, parentSessionId } = parseRowMetadata(row);
			return !parentSessionId && input.rpcMatcher(metadata);
		});
		await Promise.allSettled(
			filtered.map(async (row) => {
				try {
					await client.stopRuntimeSession(row.sessionId);
				} catch {}
				try {
					await client.deleteSession(row.sessionId, true);
				} catch {}
			}),
		);
		return filtered.length;
	} catch {
		// Fall back to local storage when the RPC server is unavailable.
	} finally {
		client.close();
	}

	const service = new CoreSessionService(new SqliteSessionStore());
	const rows = await service.listSessions(5000);
	const filtered = rows.filter((row) => {
		if (row.parentSessionId?.trim()) {
			return false;
		}
		return input.localMatcher(parseLocalRowMetadata(row));
	});
	await Promise.allSettled(
		filtered.map(async (row) => {
			await service.deleteSession(row.sessionId);
		}),
	);
	return filtered.length;
}

export { readSessionMessageCount, readSessionReplyText };
