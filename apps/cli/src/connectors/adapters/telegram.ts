import { createTelegramAdapter } from "@chat-adapter/telegram";
import type { ChatStartSessionRequest } from "@cline/core";
import {
	createUserInstructionConfigService,
	HubSessionClient,
} from "@cline/core";
import type {
	ConnectTelegramOptions,
	TelegramConnectorState,
} from "@cline/shared";
import { resolveHubWorkspace } from "@cline/shared/storage";
import { Chat, ConsoleLogger, type Thread } from "chat";
import type { Command } from "commander";
import type { CliLoggerAdapter } from "../../logging/adapter";
import { createCliLoggerAdapter } from "../../logging/adapter";
import { CONNECTOR_MENU_COMMANDS } from "../../utils/chat-commands";
import {
	ensureCliHubServer,
	parseHubEndpointOverride,
	resolveDefaultCliRpcAddress,
} from "../../utils/hub-runtime";
import { createWorkspaceChatCommandHost } from "../../utils/plugin-chat-commands";
import type { IncomingAttachment } from "../attachments";
import { ConnectorBase } from "../base";
import { createChatSdkLogger, enqueueThreadTurn } from "../chat-runtime";
import { CONNECT_ALREADY_RUNNING_EXIT_CODE, isProcessRunning } from "../common";
import {
	type ActiveConnectorTurn,
	CONNECTOR_APPROVE_ACTION,
	CONNECTOR_AUTO_ACTION,
	CONNECTOR_DENY_ACTION,
	CONNECTOR_NEW_ACTION,
	CONNECTOR_THINK_ACTION,
	handleConnectorAnswerAction,
	handleConnectorApprovalAction,
	handleConnectorAutoApproveAction,
	handleConnectorNewCardAction,
	handleConnectorUserTurn,
	maybeHandleConnectorApprovalReply,
	maybeHandleConnectorQuestionReply,
	pressThinking,
	WINDOW_FOLLOW_RESUME,
	windowBoundThreads,
} from "../connector-host";
import {
	CONNECTOR_ANSWER_ACTION,
	CONNECTOR_QUESTION_CONTRIBUTION,
	type PendingConnectorQuestion,
} from "../connector-questions";
import { dispatchConnectorHook } from "../hooks";
import { NEW_CARD_START_TOKEN } from "../new-card";
import { quietTelegramAdapter } from "../quiet-chats";
import {
	type PendingConnectorApproval,
	truncateConnectorText,
} from "../runtime-turn";
import { parseConnectorApprovals } from "../session-profile";
import {
	buildConnectorStartRequest,
	connectorProfileStartRequests,
	readSessionReplyText,
	stopConnectorSessions,
} from "../session-runtime";
import { InMemoryStateAdapter } from "../stores/memory-state";
import { startConnectorTaskUpdateRelay } from "../task-updates";
import {
	type ConnectorBindingStore,
	type ConnectorThreadState,
	clearBindingSessionIds,
	findBindingForDeliveryTarget,
	findBindingForThread,
	loadThreadState,
	persistMergedThreadState,
	readBindings,
	resolveThreadTurnQueueKey,
} from "../thread-bindings";
import type {
	ConnectCommandDefinition,
	ConnectIo,
	ConnectRunContext,
	ConnectStopResult,
} from "../types";
import {
	getConnectorFirstContactMessage,
	getConnectorSystemPrompt,
	getConnectorSystemRules,
} from "./prompts";
import { postTelegramFormattedReply } from "./telegram-format";

const TELEGRAM_SYSTEM_RULES = getConnectorSystemRules("Telegram");

const TELEGRAM_FIRST_CONTACT_MESSAGE = getConnectorFirstContactMessage();
const TELEGRAM_API_BASE = "https://api.telegram.org";

type TelegramThreadState = ConnectorThreadState;
type ResolvedTelegramOptions = ConnectTelegramOptions & { botUsername: string };
type TelegramGetMeResponse = {
	ok?: boolean;
	description?: string;
	result?: {
		username?: string;
	};
};
type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

function truncateText(value: string, maxLength = 160): string {
	return truncateConnectorText(value, maxLength);
}

function normalizeTelegramBotUsername(value: string): string {
	return value.trim().replace(/^@+/, "");
}

function readTelegramBotId(botToken: string): string | undefined {
	const [botId] = botToken.trim().split(":", 1);
	return /^\d+$/.test(botId) ? botId : undefined;
}

function normalizeAllowedTelegramUserId(value: string): string {
	const userId = value.trim();
	if (!/^\d+$/.test(userId)) {
		throw new Error(
			"connect telegram --allowed-user-id must contain digits only",
		);
	}
	return userId;
}

/**
 * `--allowed-user-id 123` or `123,456`: the participant keys served. Checked in
 * this process; it was a `sh -lc 'jq … | grep …'` hook, which on Windows
 * needed jq in MSYS's login shell and denied the owner without it.
 */
function telegramAllowedParticipantKeys(value: string): string[] {
	return value
		.split(",")
		.map((entry) => entry.trim())
		.filter(Boolean)
		.map((entry) => `telegram:id:${normalizeAllowedTelegramUserId(entry)}`);
}

function describeTelegramGetMeFailure(
	response: Response,
	body: string,
	parsed: TelegramGetMeResponse | undefined,
): string {
	const detail = parsed?.description || body.trim().slice(0, 240);
	return detail
		? `Telegram getMe failed (${response.status} ${response.statusText}): ${detail}`
		: `Telegram getMe failed (${response.status} ${response.statusText})`;
}

async function readTelegramGetMeResponse(
	response: Response,
): Promise<TelegramGetMeResponse> {
	const text = await response.text();
	let parsed: TelegramGetMeResponse;
	try {
		parsed = JSON.parse(text) as TelegramGetMeResponse;
	} catch {
		throw new Error(describeTelegramGetMeFailure(response, text, undefined));
	}
	if (!response.ok || parsed.ok !== true) {
		throw new Error(describeTelegramGetMeFailure(response, text, parsed));
	}
	return parsed;
}

async function fetchTelegramBotUsername(
	botToken: string,
	fetchImpl: FetchLike = fetch,
	apiBaseUrl = TELEGRAM_API_BASE,
): Promise<string> {
	const response = await fetchImpl(`${apiBaseUrl}/bot${botToken}/getMe`);
	const payload = await readTelegramGetMeResponse(response);
	const username = normalizeTelegramBotUsername(payload.result?.username ?? "");
	if (!username) {
		throw new Error(
			"Telegram getMe did not return a bot username; pass --bot-username explicitly",
		);
	}
	return username;
}

/**
 * The bot this token belongs to, checked against the one configured.
 *
 * A configured name used to be taken on trust, and the background child is
 * always started with one. On pandorum (2026-11-29) a token copied from the
 * wrong bot started this connector polling Hermes's bot: two pollers on one
 * token fight over getUpdates, and Hermes spent 17 minutes and all five of its
 * conflict retries getting its bot back. Telegram is asked every time; a token
 * for another bot is refused before anything polls.
 */
async function resolveTelegramBotUsername(
	options: ConnectTelegramOptions,
	fetchImpl?: FetchLike,
): Promise<string> {
	const configured = normalizeTelegramBotUsername(options.botUsername ?? "");
	const actual = await fetchTelegramBotUsername(options.botToken, fetchImpl);
	if (configured && configured.toLowerCase() !== actual.toLowerCase()) {
		throw new Error(
			`This token belongs to @${actual}, not @${configured}. Refusing to poll another bot: a second poller on a token takes the first one offline.`,
		);
	}
	return configured || actual;
}

/**
 * Puts the commands in the bot's `/` menu (Telegram's setMyCommands), the
 * list `/help` prints. A bot keeps its menu until it is set again, so this
 * runs at each start.
 */
/** Telegram's answer to a second poller on the same token (HTTP 409). */
const TELEGRAM_POLLING_CONFLICT =
	/Conflict: terminated by other getUpdates request/i;

/**
 * Notices another program polling this bot's token, from the adapter's own
 * "polling request failed" warnings.
 *
 * The adapter retries a 409 forever, so two pollers fight over every update:
 * on pandorum (2026-11-29) our connector and Hermes did for 17 minutes, and
 * Hermes recovered only on its last retry. A conflict just after a restart is
 * normal (Telegram holds the previous long poll open for up to ~30 s), so a
 * streak is tolerated for `toleranceMs`; a streak longer than that is another
 * program, and this connector steps aside. Conflicts further apart than
 * `gapMs` start a new streak.
 */
export function createTelegramConflictWatch(
	options: { toleranceMs?: number; gapMs?: number; now?: () => number } = {},
): (message: string, args: readonly unknown[]) => boolean {
	const toleranceMs = options.toleranceMs ?? 90_000;
	const gapMs = options.gapMs ?? 60_000;
	const now = options.now ?? Date.now;
	let streakStart: number | undefined;
	let last: number | undefined;
	return (message, args) => {
		if (!/polling request failed/i.test(message)) {
			return false;
		}
		const detail = args
			.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg)))
			.join(" ");
		if (!TELEGRAM_POLLING_CONFLICT.test(detail)) {
			return false;
		}
		const at = now();
		if (last === undefined || at - last > gapMs) {
			streakStart = at;
		}
		last = at;
		return at - (streakStart ?? at) >= toleranceMs;
	};
}

async function registerTelegramCommandMenu(
	botToken: string,
	fetchImpl: FetchLike = fetch,
	apiBaseUrl = TELEGRAM_API_BASE,
): Promise<void> {
	const commands = CONNECTOR_MENU_COMMANDS.map((entry) => ({
		command: entry.command,
		description: (entry.usage
			? `${entry.usage} · ${entry.description}`
			: entry.description
		).slice(0, 256),
	}));
	const response = await fetchImpl(
		`${apiBaseUrl}/bot${botToken}/setMyCommands`,
		{
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ commands }),
		},
	);
	if (!response.ok) {
		throw new Error(
			`Telegram setMyCommands failed (${response.status} ${response.statusText})`,
		);
	}
}

async function stopSessionsForBot(
	state: TelegramConnectorState,
): Promise<number> {
	return stopConnectorSessions({
		rpcAddress: state.rpcAddress,
		rpcMatcher: (metadata) =>
			metadata?.transport === "telegram" &&
			metadata?.botUserName === state.botUsername,
		localMatcher: (metadata) =>
			metadata?.transport === "telegram" &&
			metadata?.botUserName === state.botUsername,
	});
}

async function buildTelegramStartRequest(
	options: ConnectTelegramOptions,
	io: ConnectIo,
	loggerConfig: Parameters<
		typeof buildConnectorStartRequest
	>[0]["loggerConfig"],
): Promise<ChatStartSessionRequest> {
	return buildConnectorStartRequest({
		options,
		io,
		loggerConfig,
		systemRules: TELEGRAM_SYSTEM_RULES,
		log: (message) => io.writeln(message),
	});
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object"
		? (value as Record<string, unknown>)
		: undefined;
}

function readString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function readIdentifier(value: unknown): string | undefined {
	if (typeof value === "string" && value.trim()) {
		return value.trim();
	}
	if (typeof value === "number" && Number.isFinite(value)) {
		return String(value);
	}
	return undefined;
}

function resolveTelegramParticipant(
	rawMessage: unknown,
): { key: string; label?: string } | undefined {
	const raw = asRecord(rawMessage);
	const message =
		asRecord(raw?.message) ??
		asRecord(raw?.edited_message) ??
		asRecord(raw?.channel_post) ??
		raw;
	const from = asRecord(message?.from);
	const username = readString(from?.username)?.toLowerCase();
	const userId = readIdentifier(from?.id);
	const firstName = readString(from?.first_name);
	const lastName = readString(from?.last_name);
	const label =
		username || [firstName, lastName].filter(Boolean).join(" ") || userId;
	if (userId) {
		return { key: `telegram:id:${userId}`, label };
	}
	if (username) {
		return { key: `telegram:user:${username}`, label };
	}
	return undefined;
}

async function persistTelegramThreadContext(input: {
	thread: Thread<TelegramThreadState>;
	bindingsPath: string;
	baseStartRequest: ChatStartSessionRequest;
	rawMessage: unknown;
	errorLabel: string;
}): Promise<void> {
	const participant = resolveTelegramParticipant(input.rawMessage);
	if (!participant) {
		return;
	}
	const currentState = await loadThreadState(
		input.thread,
		input.bindingsPath,
		input.baseStartRequest,
	);
	if (
		currentState.participantKey === participant.key &&
		currentState.participantLabel === participant.label
	) {
		return;
	}
	await persistMergedThreadState(
		input.thread,
		input.bindingsPath,
		{
			...currentState,
			participantKey: participant.key,
			participantLabel: participant.label,
		},
		input.errorLabel,
	);
}

type TelegramSlashCommandEvent = {
	channel: { id: string };
	command: string;
	text: string;
	raw: unknown;
};

/**
 * The Telegram chat adapter intercepts any message whose leading entity is a
 * `bot_command` and delivers it to slash-command handlers instead of the
 * normal mention/subscribed-message handlers. Without a registered handler
 * the command is consumed and dropped, so connector commands like /clear
 * never reach the chat command host. Rebuild the originating chat thread and
 * forward the original message text (preserving any `@bot` addressing used
 * in group chats) into the same turn pipeline as regular messages.
 */
function createTelegramSlashCommandHandler(input: {
	bot: Pick<Chat, "thread">;
	bindingsPath: string;
	baseStartRequest: ChatStartSessionRequest;
	handleTurn: (
		thread: Thread<TelegramThreadState>,
		text: string,
	) => Promise<void>;
}): (event: TelegramSlashCommandEvent) => Promise<void> {
	return async (event) => {
		const raw = asRecord(event.raw);
		const commandText =
			readString(raw?.text) ??
			readString(raw?.caption) ??
			[event.command.trim(), event.text.trim()].filter(Boolean).join(" ");
		if (!commandText) {
			return;
		}
		const thread = input.bot.thread(
			event.channel.id,
		) as Thread<TelegramThreadState>;
		await thread.subscribe();
		await persistTelegramThreadContext({
			thread,
			bindingsPath: input.bindingsPath,
			baseStartRequest: input.baseStartRequest,
			rawMessage: event.raw,
			errorLabel: "Telegram",
		});
		await input.handleTurn(thread, commandText);
	};
}

async function deliverScheduledResult(input: {
	bot: Chat;
	client: HubSessionClient;
	logger: CliLoggerAdapter;
	bindingsPath: string;
	botUsername: string;
	scheduleId: string;
	executionId: string;
	sessionId?: string;
	status: string;
	errorMessage?: string;
	hookCommand?: string;
}): Promise<void> {
	const schedule = await input.client.getSchedule(input.scheduleId);
	const delivery = schedule?.metadata?.delivery as
		| Record<string, unknown>
		| undefined;
	if (!delivery || delivery.adapter !== "telegram") {
		return;
	}
	const targetBot =
		typeof delivery.userName === "string" ? delivery.userName.trim() : "";
	if (targetBot && targetBot !== input.botUsername) {
		return;
	}
	const threadId =
		typeof delivery.threadId === "string" ? delivery.threadId.trim() : "";
	const bindingKey =
		typeof delivery.bindingKey === "string" ? delivery.bindingKey.trim() : "";
	const participantKey =
		typeof delivery.participantKey === "string"
			? delivery.participantKey.trim()
			: "";
	if (!threadId && !bindingKey && !participantKey) {
		return;
	}
	const bindings = readBindings<TelegramThreadState>(input.bindingsPath);
	const match = findBindingForDeliveryTarget(bindings, {
		bindingKey,
		threadId,
		participantKey,
	});
	const binding = match?.binding;
	const deliveryThreadId = match?.key || threadId;
	if (!binding?.serializedThread) {
		input.logger.core.log(
			"Scheduled Telegram delivery skipped: missing thread binding",
			{
				severity: "warn",
				transport: "telegram",
				scheduleId: input.scheduleId,
				executionId: input.executionId,
				threadId: deliveryThreadId,
				bindingKey: bindingKey || undefined,
			},
		);
		return;
	}
	await dispatchConnectorHook(
		input.hookCommand,
		{
			adapter: "telegram",
			botUserName: input.botUsername,
			event: "schedule.delivery.started",
			payload: {
				threadId: deliveryThreadId,
				scheduleId: input.scheduleId,
				executionId: input.executionId,
				sessionId: input.sessionId,
				status: input.status,
			},
			ts: new Date().toISOString(),
		},
		input.logger,
	);
	const thread = JSON.parse(
		binding.serializedThread,
		input.bot.reviver(),
	) as Thread<TelegramThreadState>;
	let body = "";
	if (input.status === "success" && input.sessionId) {
		const text = await readSessionReplyText(input.client, input.sessionId);
		body = text?.trim()
			? text
			: `Schedule "${schedule?.name ?? input.scheduleId}" completed, but no assistant reply text was found.`;
	} else {
		body = `Schedule "${schedule?.name ?? input.scheduleId}" ${input.status}.${input.errorMessage ? `\n\n${input.errorMessage}` : ""}`;
	}
	try {
		await thread.post({ raw: body.trim() ? body : " " });
		input.logger.core.log("Scheduled Telegram delivery sent", {
			transport: "telegram",
			threadId: deliveryThreadId,
			scheduleId: input.scheduleId,
			executionId: input.executionId,
			status: input.status,
			outputPreview: truncateText(body),
		});
		await dispatchConnectorHook(
			input.hookCommand,
			{
				adapter: "telegram",
				botUserName: input.botUsername,
				event: "schedule.delivery.sent",
				payload: {
					threadId: deliveryThreadId,
					scheduleId: input.scheduleId,
					executionId: input.executionId,
					status: input.status,
					outputPreview: truncateText(body),
				},
				ts: new Date().toISOString(),
			},
			input.logger,
		);
	} catch (error) {
		input.logger.core.error?.("Scheduled Telegram delivery failed", {
			transport: "telegram",
			threadId: deliveryThreadId,
			scheduleId: input.scheduleId,
			executionId: input.executionId,
			error,
		});
		await dispatchConnectorHook(
			input.hookCommand,
			{
				adapter: "telegram",
				botUserName: input.botUsername,
				event: "schedule.delivery.failed",
				payload: {
					threadId: deliveryThreadId,
					scheduleId: input.scheduleId,
					executionId: input.executionId,
					error: error instanceof Error ? error.message : String(error),
				},
				ts: new Date().toISOString(),
			},
			input.logger,
		);
	}
}

class TelegramConnector extends ConnectorBase<
	ConnectTelegramOptions,
	TelegramConnectorState
> {
	override readonly secretOption = {
		flags: ["-k", "--bot-token"],
		env: "TELEGRAM_BOT_TOKEN",
	} as const;

	constructor() {
		super("telegram", "Bridge Telegram bot messages into RPC chat sessions");
	}

	protected override createCommand(): Command {
		return (
			super
				.createCommand()
				.usage("-k <TELEGRAM_BOT_TOKEN> [options]")
				.option(
					"-m, --bot-username <name>",
					"Telegram bot username; fetched from token if omitted",
				)
				.option("-k, --bot-token <token>", "Telegram bot token")
				.option("--provider <id>", "Provider override")
				.option("--model <id>", "Model override")
				.option("--api-key <key>", "Provider API key override")
				.option("--system <prompt>", "System prompt override")
				.option(
					"--cwd <path>",
					"Folder for this run's sessions (default: the hub sessions' folder, ~/Cerebriline)",
				)
				.option("--mode <act|plan>", "Agent mode", "act")
				.option("-i, --interactive", "Keep connector in foreground")
				.option(
					"--profile <name>",
					"Saved profile to run on (default: the extension's Act/Plan model)",
				)
				.option(
					"--approvals <ask|auto|read-only>",
					"Tool calls in chat sessions: ask (default), auto, or read-only",
				)
				.option("--no-tools", "Disable tools for Telegram sessions")
				// Retained so existing invocations and persisted autostart arguments
				// keep parsing; tools are on unless --no-tools is passed.
				.option("--enable-tools", "Enable tools (default)")
				.option(
					"--allowed-user-id <id>",
					"Only allow this Telegram user ID to use the bot",
				)
				.option(
					"--hook-command <command>",
					"Run a shell command for connector events",
				)
				.option(
					"--rpc-address <host:port>",
					"RPC address",
					process.env.CLINE_RPC_ADDRESS?.trim() ||
						resolveDefaultCliRpcAddress(),
				)
				.addHelpText(
					"after",
					[
						"",
						"Notes:",
						"  - Without -i, the connector is launched in the background.",
						"  - Tools are enabled by default for Telegram sessions.",
						"  - Use --allowed-user-id or `cline connect` to restrict Telegram access.",
						"  - Bot username is discovered from the Telegram bot token when omitted.",
						"  - Provider/model default to the CLI's last-used provider settings.",
					].join("\n"),
				)
		);
	}

	protected override readOptions(command: Command): ConnectTelegramOptions {
		const opts = command.opts<{
			botUsername?: string;
			botToken?: string;
			cwd?: string;
			model?: string;
			provider?: string;
			apiKey?: string;
			system?: string;
			mode?: string;
			interactive?: boolean;
			tools?: boolean;
			rpcAddress?: string;
			hookCommand?: string;
			allowedUserId?: string;
			profile?: string;
			approvals?: string;
		}>();
		const botUsername =
			normalizeTelegramBotUsername(opts.botUsername ?? "") ||
			normalizeTelegramBotUsername(
				process.env.TELEGRAM_BOT_USERNAME?.trim() ?? "",
			);
		// Started without the flag (a reconnect, the hub's child, a second
		// `cline connect telegram`): the token stored when the bot was set up,
		// under its name -- given, or the only bot saved -- or in the settings.
		const saved = botUsername ? undefined : this.savedInstance();
		const botToken =
			opts.botToken?.trim() ||
			process.env.TELEGRAM_BOT_TOKEN?.trim() ||
			this.loadSecret(botUsername || saved?.instanceId, "-k");
		if (!botToken) {
			throw new Error(
				saved && saved.names.length > 1
					? `connect telegram: ${saved.names.length} bots are saved (${saved.names.join(", ")}); name one with -m <bot username>, or give its token with -k`
					: "connect telegram requires -k/--bot-token <token> the first time; after that the token is kept in the connector vault",
			);
		}
		const hookCommand =
			opts.hookCommand?.trim() ||
			process.env.CLINE_CONNECT_HOOK_COMMAND?.trim();
		const allowedUserId = opts.allowedUserId?.trim();
		if (hookCommand && allowedUserId) {
			throw new Error(
				"connect telegram accepts either --allowed-user-id or --hook-command, not both",
			);
		}
		if (!hookCommand && !allowedUserId) {
			// Nobody is served by default: a bot anyone can find would run an
			// agent with tools for them.
			throw new Error(
				"connect telegram needs --allowed-user-id <id[,id…]> (your numeric Telegram id; @userinfobot tells you) or --hook-command",
			);
		}
		return {
			botToken,
			...(botUsername ? { botUsername } : {}),
			// Not this process's folder: the hub sessions' one (resolveHubWorkspace).
			cwd: opts.cwd || resolveHubWorkspace(),
			model: opts.model,
			provider: opts.provider,
			apiKey: opts.apiKey,
			systemPrompt: opts.system,
			mode: this.parseMode(opts.mode),
			interactive: Boolean(opts.interactive),
			enableTools: opts.tools !== false,
			...(opts.profile?.trim() ? { profile: opts.profile.trim() } : {}),
			approvals: parseConnectorApprovals(opts.approvals),
			rpcAddress:
				opts.rpcAddress?.trim() ||
				process.env.CLINE_RPC_ADDRESS?.trim() ||
				resolveDefaultCliRpcAddress(),
			...(allowedUserId
				? {
						allowedParticipantKeys:
							telegramAllowedParticipantKeys(allowedUserId),
					}
				: { hookCommand }),
		};
	}

	private resolveConnectorStatePath(botUsername: string): string {
		return this.resolveConnectorPath(`${this.sanitizeKey(botUsername)}.json`);
	}

	private resolveBindingsPath(botUsername: string): string {
		return this.resolveConnectorPath(
			`${this.sanitizeKey(botUsername)}.threads.json`,
		);
	}

	private listConnectorStatePaths(): string[] {
		return this.listJsonStatePaths([".threads.json"]);
	}

	private readConnectorState(
		statePath: string,
	): TelegramConnectorState | undefined {
		return this.readStateFile(
			statePath,
			(value): value is TelegramConnectorState =>
				Boolean(
					value &&
						typeof value === "object" &&
						typeof (value as TelegramConnectorState).pid === "number" &&
						typeof (value as TelegramConnectorState).botUsername === "string",
				),
		);
	}

	private writeConnectorState(
		statePath: string,
		state: TelegramConnectorState,
	): void {
		this.writeStateFile(statePath, state);
	}

	private findRunningConnectorStateByBotId(
		botId: string | undefined,
	): TelegramConnectorState | undefined {
		if (!botId) {
			return undefined;
		}
		for (const statePath of this.listConnectorStatePaths()) {
			const state = this.readConnectorState(statePath);
			if (!state) {
				continue;
			}
			if (!isProcessRunning(state.pid)) {
				this.removeStateFile(statePath);
				continue;
			}
			if (state.botId === botId) {
				return state;
			}
		}
		return undefined;
	}

	private async stopTelegramConnectorInstance(
		statePath: string,
		io: ConnectIo,
	): Promise<ConnectStopResult> {
		return this.stopManagedProcess({
			io,
			statePath,
			readState: (path) => this.readConnectorState(path),
			describeStoppedProcess: (state) =>
				`[telegram] stopped pid=${state.pid} bot=@${state.botUsername}`,
			getPid: (state) => state.pid,
			stopSessions: stopSessionsForBot,
			clearBindings: (state) => {
				clearBindingSessionIds<TelegramThreadState>(
					this.resolveBindingsPath(state.botUsername),
				);
			},
		});
	}

	override async stopAll(io: ConnectIo): Promise<ConnectStopResult> {
		return this.stopAllFromStatePaths(
			io,
			this.listConnectorStatePaths(),
			(statePath, stopIo) =>
				this.stopTelegramConnectorInstance(statePath, stopIo),
		);
	}

	override async stopInstance(
		instanceId: string,
		io: ConnectIo,
	): Promise<ConnectStopResult> {
		return await this.stopTelegramConnectorInstance(
			this.resolveConnectorStatePath(instanceId),
			io,
		);
	}

	protected override async validateOptions(
		options: ConnectTelegramOptions,
		io: ConnectIo,
	): Promise<number> {
		try {
			await resolveTelegramBotUsername({
				...options,
				botUsername: undefined,
			});
			return 0;
		} catch (error) {
			io.writeErr(error instanceof Error ? error.message : String(error));
			return 1;
		}
	}

	/**
	 * Only knowable up front when `--bot-username` was supplied; otherwise the
	 * username is resolved from Telegram's API during startup, and the caller
	 * has to start this connector locally instead of through the hub.
	 */
	protected override instanceIdFromOptions(
		options: ConnectTelegramOptions,
	): string | undefined {
		return options.botUsername;
	}

	protected override async runWithOptions(
		inputOptions: ConnectTelegramOptions,
		rawArgs: string[],
		io: ConnectIo,
		context: ConnectRunContext,
	): Promise<number> {
		if (
			!inputOptions.botUsername &&
			!inputOptions.interactive &&
			process.env.CLINE_TELEGRAM_CONNECT_CHILD !== "1"
		) {
			const runningState = this.findRunningConnectorStateByBotId(
				readTelegramBotId(inputOptions.botToken),
			);
			if (runningState) {
				io.writeln(
					`[telegram] connector already running pid=${runningState.pid} rpc=${runningState.rpcAddress}`,
				);
				return CONNECT_ALREADY_RUNNING_EXIT_CODE;
			}
		}
		let resolvedBotUsername: string;
		try {
			resolvedBotUsername = await resolveTelegramBotUsername(inputOptions);
		} catch (error) {
			io.writeErr(error instanceof Error ? error.message : String(error));
			return 1;
		}
		const options: ResolvedTelegramOptions = {
			...inputOptions,
			botUsername: resolvedBotUsername,
		};
		// The background child and the saved reconnect arguments never carry
		// the token: it is stored for this bot and read back from there.
		const argsWithoutToken = this.splitSecretArgs(rawArgs).args;
		if (!options.interactive) {
			this.storeSecret(resolvedBotUsername, inputOptions.botToken);
		}
		const backgroundArgs = inputOptions.botUsername
			? argsWithoutToken
			: [...argsWithoutToken, "--bot-username", resolvedBotUsername];
		context.setPersistenceArgs(backgroundArgs);
		context.setPersistenceInstanceId(options.botUsername);
		const statePath = this.resolveConnectorStatePath(options.botUsername);
		const bindingsPath = this.resolveBindingsPath(options.botUsername);
		const staleState = this.removeStaleState(
			statePath,
			(path) => this.readConnectorState(path),
			(state) => state.pid,
		);
		if (staleState) {
			clearBindingSessionIds<TelegramThreadState>(bindingsPath);
		}
		const backgroundExitCode = await this.maybeRunInBackground({
			rawArgs: backgroundArgs,
			io,
			interactive: options.interactive,
			childEnvVar: "CLINE_TELEGRAM_CONNECT_CHILD",
			statePath,
			readState: (path) => this.readConnectorState(path),
			isRunning: (state) => isProcessRunning(state.pid),
			formatAlreadyRunningMessage: (state) =>
				`[telegram] connector already running pid=${state.pid} rpc=${state.rpcAddress}`,
			formatBackgroundStartMessage: (pid) =>
				`[telegram] starting background connector pid=${pid} bot=@${options.botUsername}`,
			foregroundHint:
				"[telegram] use `cline connect telegram -i ...` to run in the foreground",
			launchFailureMessage: "failed to launch Telegram connector in background",
		});
		if (backgroundExitCode !== undefined) {
			return backgroundExitCode;
		}

		const loggerAdapter = createCliLoggerAdapter({
			runtime: "cli",
			component: "telegram-connect",
		});
		const baseLogger = createChatSdkLogger(loggerAdapter);
		const conflictWatch = createTelegramConflictWatch();
		let onPollingConflict: (() => void) | undefined;
		const logger = {
			...baseLogger,
			warn(message: string, ...args: unknown[]) {
				baseLogger.warn(message, ...args);
				if (conflictWatch(message, args)) {
					onPollingConflict?.();
				}
			},
		};
		const consoleLogger = new ConsoleLogger("info", "telegram-connect");
		const telegram = createTelegramAdapter({
			mode: "polling",
			botToken: options.botToken,
			userName: options.botUsername,
			logger,
		});
		// A chat set to /quiet gets its messages without a notification.
		quietTelegramAdapter(telegram);
		const bot = new Chat({
			userName: options.botUsername,
			adapters: { telegram },
			state: new InMemoryStateAdapter(),
			logger,
			fallbackStreamingPlaceholderText: null,
			streamingUpdateIntervalMs: 500,
		}).registerSingleton();
		const threadQueues = new Map<string, Promise<void>>();
		const activeTurns = new Map<string, ActiveConnectorTurn>();
		const pendingApprovals = new Map<string, PendingConnectorApproval>();
		const pendingQuestions = new Map<string, PendingConnectorQuestion>();
		const startLoggerConfig = {
			enabled: loggerAdapter.runtimeConfig.enabled,
			level: loggerAdapter.runtimeConfig.level,
			destination: loggerAdapter.runtimeConfig.destination,
			bindings: {
				transport: "telegram",
				botUserName: options.botUsername,
			},
		};
		const builtStartRequest = await buildTelegramStartRequest(
			options,
			io,
			startLoggerConfig,
		);
		// Questions come back as buttons (or a typed reply, caught below before
		// the turn queue), so this connector serves ask_question.
		const startRequest: typeof builtStartRequest = {
			...builtStartRequest,
			clientContributions: [CONNECTOR_QUESTION_CONTRIBUTION],
		};
		// `/profile`: a conversation on another saved profile, built exactly as
		// the bot's own start request is, with that profile named instead.
		const profileStartRequests = connectorProfileStartRequests(
			async (profile) => ({
				...(await buildTelegramStartRequest(
					{ ...options, profile, provider: undefined, model: undefined },
					io,
					startLoggerConfig,
				)),
				clientContributions: [CONNECTOR_QUESTION_CONTRIBUTION],
			}),
		);
		const userInstructionService = createUserInstructionConfigService({
			skills: { workspacePath: startRequest.cwd },
			rules: { workspacePath: startRequest.cwd },
			workflows: { workspacePath: startRequest.cwd },
		});
		await userInstructionService.start().catch(() => undefined);
		const commandCwd = startRequest.cwd || process.cwd();
		const { host: chatCommandHost } = await createWorkspaceChatCommandHost({
			cwd: commandCwd,
			workspaceRoot: startRequest.workspaceRoot || commandCwd,
		});
		const { url: rpcAddress, authToken: rpcAuthToken } =
			await ensureCliHubServer(
				startRequest.workspaceRoot || startRequest.cwd || process.cwd(),
				parseHubEndpointOverride(options.rpcAddress),
			);

		const clientId = `telegram-${process.pid}-${Date.now()}`;
		const client = new HubSessionClient({
			address: rpcAddress,
			authToken: rpcAuthToken,
			clientId,
			clientType: "cli",
			displayName: "telegram connector",
			workspaceRoot: startRequest.workspaceRoot || startRequest.cwd,
			cwd: startRequest.cwd,
			metadata: {
				transport: "telegram",
				botUserName: options.botUsername,
			},
		});
		await client.connect();
		this.writeConnectorState(statePath, {
			botUsername: options.botUsername,
			botId: readTelegramBotId(options.botToken),
			pid: process.pid,
			rpcAddress,
			startedAt: new Date().toISOString(),
		});
		loggerAdapter.core.log("Telegram connector started", {
			transport: "telegram",
			botUserName: options.botUsername,
			pid: process.pid,
			rpcAddress,
			mode: telegram.runtimeMode,
			interactive: options.interactive,
		});
		await dispatchConnectorHook(
			options.hookCommand,
			{
				adapter: "telegram",
				botUserName: options.botUsername,
				event: "connector.started",
				payload: {
					pid: process.pid,
					rpcAddress,
					mode: telegram.runtimeMode,
				},
				ts: new Date().toISOString(),
			},
			loggerAdapter,
		);

		let stopping = false;
		let resolveStop: (() => void) | undefined;
		const stopPromise = new Promise<void>((resolve) => {
			resolveStop = resolve;
		});
		const requestStop = (reason: string) => {
			if (stopping) {
				return;
			}
			stopping = true;
			loggerAdapter.core.log("Telegram connector stopping", {
				severity: "warn",
				transport: "telegram",
				reason,
				pid: process.pid,
			});
			resolveStop?.();
		};

		onPollingConflict = () => {
			loggerAdapter.core.log(
				`Another program is polling @${options.botUsername} (Telegram 409 for over 90 s); stopping so it keeps the bot`,
				{ severity: "warn", transport: "telegram" },
			);
			io.writeErr(
				`[telegram] another program is polling @${options.botUsername}; stopped. One token, one poller.`,
			);
			requestStop("telegram_polling_conflict");
		};

		const handleTurn = async (
			thread: Thread<TelegramThreadState>,
			text: string,
			/** Set for a press on the bot's own card: addressed to it in a group too. */
			context?: {
				addressedToBot?: boolean;
				attachments?: readonly IncomingAttachment[];
			},
		) => {
			const queueKey = resolveThreadTurnQueueKey(thread);
			const enqueueTurn = (work: () => Promise<void>) =>
				enqueueThreadTurn(threadQueues, queueKey, work);
			const runTurn = async () => {
				try {
					await handleConnectorUserTurn({
						attachments: context?.attachments,
						thread,
						text,
						...(context?.addressedToBot ? { addressedToBot: true } : {}),
						client,
						pendingApprovals,
						pendingQuestions,
						baseStartRequest: startRequest,
						startRequestForProfile: profileStartRequests.startRequestForProfile,
						listProfiles: profileStartRequests.listProfiles,
						explicitSystemPrompt:
							options.systemPrompt?.trim() ||
							getConnectorSystemPrompt("Telegram"),
						clientId,
						logger: loggerAdapter,
						transport: "telegram",
						botUserName: options.botUsername,
						requestStop,
						bindingsPath,
						hookCommand: options.hookCommand,
						allowedParticipantKeys: options.allowedParticipantKeys,
						systemRules: TELEGRAM_SYSTEM_RULES,
						errorLabel: "Telegram",
						firstContactMessage: TELEGRAM_FIRST_CONTACT_MESSAGE,
						userInstructionService,
						chatCommandHost,
						activeTurns,
						enqueueTurn,
						turnKey: queueKey,
						forceDisableTools: !options.enableTools,
						postFinalReply: async ({
							thread: currentThread,
							text: replyText,
						}) => {
							await postTelegramFormattedReply({
								thread: currentThread,
								text: replyText,
								botToken: options.botToken,
								logger: loggerAdapter,
							});
						},
						getSessionMetadata: (currentThread, _clientId, currentState) => ({
							botUserName: options.botUsername,
							telegramThreadId: currentThread.id,
							telegramChannelId: currentThread.channelId,
							...(currentState.participantKey
								? { telegramParticipantKey: currentState.participantKey }
								: {}),
							...(currentState.participantLabel
								? { telegramParticipantLabel: currentState.participantLabel }
								: {}),
						}),
						reusedLogMessage: "Telegram thread reusing RPC session",
						startedLogMessage: "Telegram thread started RPC session",
						messageReceivedLogMessage: "Telegram message received",
						threadResetLogMessage: "Telegram thread reset",
						connectorStopLogMessage:
							"Telegram connector stop requested from chat",
						onMessageReceived: async (details) => {
							await dispatchConnectorHook(
								options.hookCommand,
								{
									adapter: "telegram",
									botUserName: options.botUsername,
									event: "message.received",
									payload: details,
									ts: new Date().toISOString(),
								},
								loggerAdapter,
							);
						},
						onReplyCompleted: async (result) => {
							loggerAdapter.core.log("Telegram reply completed", {
								transport: "telegram",
								threadId: result.threadId,
								sessionId: result.sessionId,
								outputLength: result.text.length,
								outputPreview: truncateText(result.text),
								finishReason: result.finishReason,
								iterations: result.iterations,
							});
							await dispatchConnectorHook(
								options.hookCommand,
								{
									adapter: "telegram",
									botUserName: options.botUsername,
									event: "message.completed",
									payload: {
										threadId: result.threadId,
										sessionId: result.sessionId,
										finishReason: result.finishReason,
										iterations: result.iterations,
										outputPreview: truncateText(result.text),
										outputLength: result.text.length,
									},
									ts: new Date().toISOString(),
								},
								loggerAdapter,
							);
						},
						onReplyFailed: async (details) => {
							loggerAdapter.core.error?.("Telegram reply failed", {
								transport: "telegram",
								threadId: details.threadId,
								sessionId: details.sessionId,
								error: details.error,
							});
							await dispatchConnectorHook(
								options.hookCommand,
								{
									adapter: "telegram",
									botUserName: options.botUsername,
									event: "message.failed",
									payload: {
										threadId: details.threadId,
										sessionId: details.sessionId,
										error: details.error.message,
									},
									ts: new Date().toISOString(),
								},
								loggerAdapter,
							);
						},
					});
				} catch (error) {
					const message =
						error instanceof Error ? error.message : String(error);
					loggerAdapter.core.error?.("Telegram turn handling failed", {
						transport: "telegram",
						threadId: thread.id,
						error,
					});
					await thread.post({ raw: `Telegram bridge error: ${message}` });
				}
			};
			if (activeTurns.has(queueKey)) {
				await runTurn();
				return;
			}
			await enqueueTurn(runTurn);
		};

		/**
		 * Whether a Telegram user may answer this chat's approvals and
		 * questions: on the allowlist, or, with a hook instead, the chat's own
		 * participant. Buttons and typed replies alike: in a group, another
		 * member must not approve a tool by typing Y.
		 */
		const isAuthorizedActor = async (
			thread: Thread<TelegramThreadState>,
			userId: string | undefined,
		): Promise<boolean> => {
			if (!userId) {
				return false;
			}
			const actorKey = `telegram:id:${userId}`;
			return options.allowedParticipantKeys?.length
				? options.allowedParticipantKeys.includes(actorKey)
				: (await loadThreadState(thread, bindingsPath, startRequest))
						.participantKey === actorKey;
		};

		/** A message that answers a waiting question or approval, not a new turn. */
		const answerPendingRequest = async (
			thread: Thread<TelegramThreadState>,
			message: { text: string; author: { userId: string } },
		): Promise<boolean> => {
			const waiting =
				pendingQuestions.has(thread.id) || pendingApprovals.has(thread.id);
			if (!waiting) {
				return false;
			}
			const authorized = await isAuthorizedActor(thread, message.author.userId);
			return (
				(await maybeHandleConnectorQuestionReply({
					thread,
					text: message.text,
					authorized,
					client,
					pendingQuestions,
					transport: "telegram",
				})) ||
				(await maybeHandleConnectorApprovalReply({
					thread,
					text: message.text,
					client,
					clientId,
					pendingApprovals,
					deniedReason: "Denied by Telegram user",
					transport: "telegram",
					authorized,
				}))
			);
		};

		bot.onNewMention(async (thread, message) => {
			await thread.subscribe();
			await persistTelegramThreadContext({
				thread,
				bindingsPath,
				baseStartRequest: startRequest,
				rawMessage: message.raw,
				errorLabel: "Telegram",
			});
			if (await answerPendingRequest(thread, message)) {
				return;
			}
			await handleTurn(thread, message.text, {
				attachments: message.attachments,
			});
		});

		bot.onSubscribedMessage(async (thread, message) => {
			await persistTelegramThreadContext({
				thread,
				bindingsPath,
				baseStartRequest: startRequest,
				rawMessage: message.raw,
				errorLabel: "Telegram",
			});
			if (await answerPendingRequest(thread, message)) {
				return;
			}
			await handleTurn(thread, message.text, {
				attachments: message.attachments,
			});
		});

		// Approve / Deny on an approval prompt (Telegram's inline keyboard). The
		// person pressing must be one this connector serves: on the allowlist,
		// or, with a hook instead, the chat's own participant.
		bot.onAction(
			[CONNECTOR_APPROVE_ACTION, CONNECTOR_DENY_ACTION],
			async (event) => {
				const thread = event.thread as Thread<TelegramThreadState> | null;
				if (!thread) {
					return;
				}
				await handleConnectorApprovalAction({
					thread,
					actionId: event.actionId,
					value: event.value,
					authorized: await isAuthorizedActor(thread, event.user.userId),
					client,
					clientId,
					pendingApprovals,
					transport: "telegram",
				});
			},
		);

		// Auto-approve on an approval card: its delay choices, Back, Stop.
		bot.onAction(CONNECTOR_AUTO_ACTION, async (event) => {
			const thread = event.thread as Thread<TelegramThreadState> | null;
			if (!thread) {
				return;
			}
			await handleConnectorAutoApproveAction({
				thread,
				value: event.value,
				authorized: await isAuthorizedActor(thread, event.user.userId),
				client,
				clientId,
				pendingApprovals,
				transport: "telegram",
				bindingsPath,
				baseStartRequest: startRequest,
				errorLabel: "Telegram",
			});
		});

		// Show or Hide thinking: whoever can see the chat may read it.
		bot.onAction(CONNECTOR_THINK_ACTION, async (event) => {
			if (!(await pressThinking(event.value))) {
				await event.thread
					?.post("That thinking is no longer kept; newer turns show theirs.")
					.catch(() => undefined);
			}
		});

		// The /new card's buttons.
		bot.onAction(CONNECTOR_NEW_ACTION, async (event) => {
			const thread = event.thread as Thread<TelegramThreadState> | null;
			if (!thread) {
				return;
			}
			await handleConnectorNewCardAction({
				thread,
				value: event.value,
				authorized: await isAuthorizedActor(thread, event.user.userId),
				transport: "telegram",
				start: () =>
					handleTurn(thread, `/new ${NEW_CARD_START_TOKEN}`, {
						addressedToBot: true,
					}),
			});
		});

		// An option button of a question (ask_question).
		bot.onAction(CONNECTOR_ANSWER_ACTION, async (event) => {
			const thread = event.thread as Thread<TelegramThreadState> | null;
			if (!thread) {
				return;
			}
			await handleConnectorAnswerAction({
				thread,
				value: event.value,
				authorized: await isAuthorizedActor(thread, event.user.userId),
				client,
				pendingQuestions,
				transport: "telegram",
			});
		});

		bot.onSlashCommand(
			createTelegramSlashCommandHandler({
				bot,
				bindingsPath,
				baseStartRequest: startRequest,
				handleTurn,
			}),
		);

		await bot.initialize();
		// Chats bound to a VS Code window conversation follow it again.
		for (const serialized of windowBoundThreads(bindingsPath)) {
			try {
				const thread = JSON.parse(
					serialized,
					bot.reviver(),
				) as Thread<TelegramThreadState>;
				void handleTurn(thread, WINDOW_FOLLOW_RESUME, { addressedToBot: true });
			} catch (error) {
				loggerAdapter.core.log("Window follow not resumed", {
					severity: "warn",
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
		await registerTelegramCommandMenu(options.botToken).then(
			() => loggerAdapter.core.log("Telegram command menu registered"),
			(error) =>
				loggerAdapter.core.log("Telegram command menu not registered", {
					severity: "warn",
					error: error instanceof Error ? error.message : String(error),
				}),
		);
		const stopTaskUpdateStream =
			startConnectorTaskUpdateRelay<TelegramThreadState>({
				client,
				clientId,
				bot,
				logger: loggerAdapter,
				bindingsPath,
				transport: "telegram",
				postToThread: async ({ thread, body }) => {
					await thread.post({ raw: body.trim() ? body : " " });
				},
			});

		const stopEventStream = client.streamEvents(
			{ clientId: `${clientId}-server-events` },
			{
				onEvent: (event) => {
					if (event.eventType === "rpc.server.shutting_down") {
						loggerAdapter.core.log(
							"Telegram connector stopping because the RPC server is shutting down",
							{
								severity: "warn",
								transport: "telegram",
								eventType: event.eventType,
							},
						);
						requestStop("rpc_server_shutting_down");
						return;
					}
					if (
						event.eventType !== "schedule.execution.completed" &&
						event.eventType !== "schedule.execution.failed"
					) {
						return;
					}
					const scheduleId =
						typeof event.payload.scheduleId === "string"
							? event.payload.scheduleId.trim()
							: "";
					const executionId =
						typeof event.payload.executionId === "string"
							? event.payload.executionId.trim()
							: "";
					const sessionId =
						typeof event.payload.sessionId === "string"
							? event.payload.sessionId.trim()
							: undefined;
					const status =
						typeof event.payload.status === "string"
							? event.payload.status.trim()
							: "";
					const errorMessage =
						typeof event.payload.errorMessage === "string"
							? event.payload.errorMessage
							: undefined;
					if (!scheduleId || !executionId || !status) {
						return;
					}
					void deliverScheduledResult({
						bot,
						client,
						logger: loggerAdapter,
						bindingsPath,
						botUsername: options.botUsername,
						scheduleId,
						executionId,
						sessionId,
						status,
						errorMessage,
						hookCommand: options.hookCommand,
					});
				},
				onError: (error) => {
					loggerAdapter.core.log(
						"Telegram connector server event stream failed",
						{
							severity: "warn",
							transport: "telegram",
							error,
						},
					);
					requestStop("rpc_server_event_stream_failed");
				},
			},
		);

		consoleLogger.info("Telegram connector ready", {
			rpcAddress,
			mode: telegram.runtimeMode,
		});
		io.writeln(
			`[telegram] connected as @${options.botUsername} mode=${telegram.runtimeMode} rpc=${rpcAddress} provider=${startRequest.provider} model=${startRequest.model} tools=${startRequest.enableTools ? "on" : "off"}`,
		);
		io.writeln("[telegram] send /clear in a chat to start a fresh RPC session");
		io.writeln(
			"[telegram] send /whereami in a chat to get its delivery thread id",
		);
		io.writeln(
			"[telegram] use /tools, /yolo, or /cwd <path> to update runtime settings",
		);
		io.writeln("[telegram] send /exit in a chat or press Ctrl+C to stop");

		const shutdown = () => {
			process.off("SIGINT", shutdown);
			process.off("SIGTERM", shutdown);
			requestStop("signal");
		};
		process.on("SIGINT", shutdown);
		process.on("SIGTERM", shutdown);

		await stopPromise;
		clearBindingSessionIds<TelegramThreadState>(bindingsPath);

		stopTaskUpdateStream();
		stopEventStream();
		userInstructionService.stop();
		await dispatchConnectorHook(
			options.hookCommand,
			{
				adapter: "telegram",
				botUserName: options.botUsername,
				event: "connector.stopping",
				payload: { pid: process.pid },
				ts: new Date().toISOString(),
			},
			loggerAdapter,
		);
		await telegram.stopPolling().catch(() => undefined);
		await bot.shutdown().catch(() => undefined);
		client.close();
		this.removeStateFile(statePath);
		loggerAdapter.core.log("Telegram connector stopped", {
			transport: "telegram",
			pid: process.pid,
		});
		return 0;
	}
}

export const telegramConnector: ConnectCommandDefinition =
	new TelegramConnector();

export const __test__ = {
	createTelegramSlashCommandHandler,
	fetchTelegramBotUsername,
	readTelegramBotId,
	createTelegramConflictWatch,
	registerTelegramCommandMenu,
	resolveTelegramBotUsername,
	resolveTelegramParticipant,
	findBindingForThread: (
		bindings: ConnectorBindingStore<TelegramThreadState>,
		thread: Pick<Thread<TelegramThreadState>, "id" | "channelId" | "isDM"> & {
			participantKey?: string;
		},
	) => findBindingForThread(bindings, thread),
};
