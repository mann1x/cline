import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { normalizeProviderId } from "@cline/llms";
import type {
	ChatRunTurnRequest,
	ChatStartSessionRequest,
	ChatTurnResult,
	ITelemetryService,
} from "@cline/shared";
import { readHubSandbox } from "@cline/shared/storage";
import type {
	HubScheduleRuntimeHandlers,
	HubScheduleServiceOptions,
} from "../../cron/service/schedule-service";
import type { VerifySubmitExecutor } from "../../extensions/tools";
import { LocalRuntimeHost } from "../../runtime/host/local-runtime-host";
import { SqliteSessionStore } from "../../services/storage/sqlite-session-store";
import { withSessionHistoryOriginMetadata } from "../../session/history-origin";
import { CoreSessionService } from "../../session/services/session-service";
import { SessionSource } from "../../types/common";

function toChatTurnResult(result: {
	text: string;
	usage: {
		inputTokens: number;
		outputTokens: number;
		totalCost?: number;
	};
	iterations: number;
	finishReason: string;
	toolCalls: Array<{
		name: string;
		input?: unknown;
		output?: unknown;
		error?: string;
		durationMs?: number;
	}>;
}): ChatTurnResult {
	return {
		text: result.text,
		usage: result.usage,
		inputTokens: result.usage.inputTokens,
		outputTokens: result.usage.outputTokens,
		iterations: result.iterations,
		finishReason: result.finishReason,
		toolCalls: result.toolCalls.map((call) => ({
			name: call.name,
			input: call.input,
			output: call.output,
			error: call.error,
			durationMs: call.durationMs,
		})),
	};
}

function resolveMode(
	request: ChatStartSessionRequest | ChatRunTurnRequest["config"],
): "act" | "plan" | "yolo" {
	return request.mode === "plan"
		? "plan"
		: request.mode === "yolo"
			? "yolo"
			: "act";
}

export interface CreateLocalHubScheduleRuntimeHandlersOptions
	extends Pick<HubScheduleServiceOptions, "logger"> {
	/**
	 * Custom `fetch` implementation forwarded to the scheduler's internal
	 * `LocalRuntimeHost`. Used by the AI gateway providers for every
	 * scheduled session executed inside this hub process.
	 */
	fetch?: typeof fetch;
	telemetry?: ITelemetryService;
	/**
	 * The command launcher's folder for sandboxed scheduled runs. Defaults to
	 * `assets/sandbox` beside the running executable (the CLI's layout).
	 */
	sandboxBinariesDir?: string;
}

function defaultSandboxBinariesDir(): string | undefined {
	const execDir = dirname(process.execPath);
	return [
		join(execDir, "assets", "sandbox"),
		join(execDir, "..", "assets", "sandbox"),
	].find((candidate) => existsSync(candidate));
}

/**
 * The hub's sandbox (hub/settings.json) as session config: a scheduled run is
 * a hub session like a bot's conversation, and is confined the same way.
 */
function hubSandboxConfig(binariesDir: string | undefined) {
	const sandbox = readHubSandbox();
	if (!sandbox.enabled) return {};
	return {
		leadSandboxConfine: true,
		...(sandbox.extraFolders.length
			? { leadSandboxExtraRoots: sandbox.extraFolders }
			: {}),
		...(binariesDir ? { sandboxBinariesDir: binariesDir } : {}),
	};
}

export function createLocalHubScheduleRuntimeHandlers(
	options: CreateLocalHubScheduleRuntimeHandlersOptions = {},
): HubScheduleRuntimeHandlers {
	const submitScheduledRun: VerifySubmitExecutor = async (summary) => summary;
	const sandboxBinariesDir =
		options.sandboxBinariesDir ?? defaultSandboxBinariesDir();
	const sessionHost = new LocalRuntimeHost({
		sessionService: new CoreSessionService(new SqliteSessionStore()),
		capabilities: {
			toolExecutors: {
				submit: submitScheduledRun,
			},
		},
		fetch: options.fetch,
		telemetry: options.telemetry,
	});

	return {
		async startSession(request, options) {
			const cwd = (request.cwd?.trim() || request.workspaceRoot).trim();
			const started = await sessionHost.startSession({
				source: SessionSource.CORE,
				mode: "automation",
				// Record the spec-defined trigger source (e.g. "hub-schedule"
				// or a custom label from spec frontmatter) as provenance; the
				// top-level `source` is reserved for the client surface.
				sessionMetadata: withSessionHistoryOriginMetadata(
					options?.sessionMetadata,
					{
						mode: "automation",
						trigger: request.source,
					},
				),
				interactive: false,
				config: {
					providerId: normalizeProviderId(request.provider),
					modelId: request.model,
					apiKey: request.apiKey?.trim() || undefined,
					cwd,
					workspaceRoot: request.workspaceRoot,
					systemPrompt: request.systemPrompt ?? "",
					mode: resolveMode(request),
					maxIterations: request.maxIterations,
					enableTools: request.enableTools !== false,
					enableSpawnAgent: request.enableSpawn !== false,
					enableAgentTeams: request.enableTeams !== false,
					disableMcpSettingsTools: request.disableMcpSettingsTools,
					...(request.disabledMcpServers?.length
						? { disabledMcpServers: request.disabledMcpServers }
						: {}),
					agentPluginPaths: request.agentPluginPaths,
					missionLogIntervalSteps: request.missionStepInterval,
					missionLogIntervalMs: request.missionTimeIntervalMs,
					...hubSandboxConfig(sandboxBinariesDir),
				},
				toolPolicies: request.toolPolicies ?? {
					"*": {
						autoApprove: request.autoApproveTools !== false,
					},
				},
				localRuntime: {
					configExtensions: request.configExtensions,
				},
			});
			return {
				sessionId: started.sessionId,
				startResult: {
					sessionId: started.sessionId,
					manifestPath: started.manifestPath,
					messagesPath: started.messagesPath,
				},
			};
		},
		async sendSession(sessionId, request) {
			const result = await sessionHost.runTurn({
				sessionId,
				prompt: request.prompt,
				userImages: request.attachments?.userImages,
				userFiles: request.attachments?.userFiles?.map((file) => file.content),
			});
			if (!result) {
				throw new Error("local hub schedule runtime returned no turn result");
			}
			return {
				result: toChatTurnResult(result),
			};
		},
		async abortSession(sessionId) {
			await sessionHost.abort(sessionId, new Error("hub schedule abort"));
			return { applied: true };
		},
		async stopSession(sessionId) {
			await sessionHost.stopSession(sessionId);
			return { applied: true };
		},
	};
}
