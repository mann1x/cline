import { AsyncLocalStorage } from "node:async_hooks";
import {
	createDiscordAdapter,
	type DiscordAdapter,
} from "@chat-adapter/discord";
import type { ChatStartSessionRequest } from "@cline/core";
import {
	createUserInstructionConfigService,
	HubSessionClient,
} from "@cline/core";
import type {
	ConnectDiscordOptions,
	DiscordConnectorState,
} from "@cline/shared";
import { resolveHubWorkspace } from "@cline/shared/storage";
import { Chat, ConsoleLogger, type Thread, ThreadImpl } from "chat";
import { type Command, Option } from "commander";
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
import { isProcessRunning } from "../common";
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
	setConnectorCardSettler,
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
// Note: discord.js@14 declares undici ^6.27.0, but the root package.json
// override ("undici": ">=7.29.0 <8") forces undici 7.x for CVE-2026-1525.
import { quietDiscordAdapter } from "../quiet-chats";
import {
	type PendingConnectorApproval,
	truncateConnectorText,
} from "../runtime-turn";
import { parseConnectorApprovals } from "../session-profile";
import {
	buildConnectorStartRequest,
	connectorProfileStartRequests,
	readSessionMessageCount,
	readSessionReplyText,
	stopConnectorSessions,
} from "../session-runtime";
import { InMemoryStateAdapter } from "../stores/memory-state";
import { startConnectorTaskUpdateRelay } from "../task-updates";
import {
	type ConnectorBindingStore,
	type ConnectorMuteTarget,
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

const DISCORD_SYSTEM_RULES = getConnectorSystemRules(
	"Discord",
	[
		"You can respond in Discord threads, channels, and DMs, and you can use tools according to the user's requests and your capabilities.",
		"When asked to mention a Discord user or bot by name, write the mention as @display-name or @username. The connector resolves unique guild names to Discord mention IDs before sending. Do not ask the user for a Discord ID unless the name cannot be resolved.",
		"Discord subscribed thread messages may arrive even when they are not addressed to you. Check <discord_message_context>: when isDirectMention is false and the message is part of another user or bot conversation that does not require your action, reply exactly /idle and nothing else. The connector treats /idle as a private no-op and will not post it to Discord.",
		"If this Discord thread is caught in a bot loop or the user wants the connector to stop processing this thread, tell them to send /mute@BotName in shared channels or /mute in DMs. Tell them to send /unmute@BotName in shared channels or /unmute in DMs when they want this connector to resume processing the thread.",
		"If the user wants to mute only one Discord user or bot in the current thread, tell them to send /mute@BotName @user-or-bot in shared channels or /mute @user-or-bot in DMs. Tell them to send /unmute@BotName @user-or-bot in shared channels or /unmute @user-or-bot in DMs to resume processing that participant.",
	].join("\n"),
);

const DISCORD_FIRST_CONTACT_MESSAGE = getConnectorFirstContactMessage();

/**
 * `--allowed-user-id 123,456` as participant keys. A Discord user ID is a
 * snowflake: digits only (Developer Mode, then right-click a name, Copy User
 * ID).
 */
function discordAllowedParticipantKeys(value: string): string[] {
	return value
		.split(",")
		.map((entry) => entry.trim())
		.filter(Boolean)
		.map((entry) => {
			if (!/^\d+$/.test(entry)) {
				throw new Error(
					`connect discord: "${entry}" is not a Discord user ID (digits only: turn on Developer Mode, right-click your name, Copy User ID)`,
				);
			}
			return `discord:user:${entry}`;
		});
}

type DiscordFetch = (url: string, init?: RequestInit) => Promise<Response>;

/**
 * Checks the token against Discord before anything starts, and that it is the
 * named application's. The Gateway listener only logs a failed login and
 * returns, so a wrong token used to leave a connector that looked running and
 * heard nothing. Returns the bot's name; unreachable Discord is not an error
 * here (the listener still tries).
 */
/** Discord's limits for a command's name and description. */
const DISCORD_COMMAND_NAME = /^[-_\p{Ll}\p{N}]{1,32}$/u;

/**
 * The connector's commands as Discord application commands: what the `/`
 * popup offers. A command that takes arguments gets one optional text
 * option, whose value arrives as the command's text (`/use 2`).
 */
/**
 * Runs `work` outside the Discord adapter's slash-command context (its
 * AsyncLocalStorage), so what it posts goes through the bot's own API rather
 * than the interaction's 15-minute webhook token.
 */
export function outsideSlashContext<T>(adapter: unknown, work: () => T): T {
	const context = (adapter as { requestContext?: unknown }).requestContext;
	return context instanceof AsyncLocalStorage ? context.exit(work) : work();
}

export function discordSlashCommands(
	commands: ReadonlyArray<{
		command: string;
		description: string;
		usage?: string;
	}>,
): Array<Record<string, unknown>> {
	return commands
		.filter((entry) => DISCORD_COMMAND_NAME.test(entry.command))
		.map((entry) => ({
			name: entry.command,
			type: 1,
			description: entry.description.slice(0, 100),
			...(entry.usage
				? {
						options: [
							{
								type: 3,
								name: "args",
								description: entry.usage.slice(0, 100),
								required: false,
							},
						],
					}
				: {}),
		}));
}

/**
 * Puts the commands in the bot's `/` popup: Discord's bulk overwrite of the
 * application's global commands, so a command dropped from the list goes
 * too. Runs at each start, like Telegram's menu.
 */
export async function registerDiscordSlashCommands(
	botToken: string,
	applicationId: string,
	fetchImpl: DiscordFetch = fetch,
): Promise<number> {
	const commands = discordSlashCommands(CONNECTOR_MENU_COMMANDS);
	const response = await fetchImpl(
		`https://discord.com/api/v10/applications/${encodeURIComponent(applicationId)}/commands`,
		{
			method: "PUT",
			headers: {
				Authorization: `Bot ${botToken}`,
				"content-type": "application/json",
			},
			body: JSON.stringify(commands),
			signal: AbortSignal.timeout(15_000),
		},
	);
	if (!response.ok) {
		const detail = await response.text().catch(() => "");
		throw new Error(
			`Discord refused the command list (HTTP ${response.status})${detail ? `: ${detail.slice(0, 300)}` : ""}`,
		);
	}
	return commands.length;
}

async function verifyDiscordBot(
	botToken: string,
	applicationId: string,
	fetchImpl: DiscordFetch = fetch,
): Promise<{ botName?: string; unreachable?: string }> {
	const headers = { Authorization: `Bot ${botToken}` };
	let response: Response;
	try {
		response = await fetchImpl(
			"https://discord.com/api/v10/oauth2/applications/@me",
			{ headers, signal: AbortSignal.timeout(15_000) },
		);
	} catch (error) {
		return {
			unreachable: error instanceof Error ? error.message : String(error),
		};
	}
	if (response.status === 401) {
		throw new Error(
			"Discord rejected the bot token (401). On the app's Bot page, Reset Token and save the new one.",
		);
	}
	if (!response.ok) {
		return { unreachable: `HTTP ${response.status}` };
	}
	const app = (await response.json().catch(() => ({}))) as {
		id?: string;
		name?: string;
		bot?: { username?: string };
	};
	if (app.id && app.id !== applicationId) {
		throw new Error(
			`This bot token belongs to application ${app.id}${app.name ? ` (${app.name})` : ""}, not ${applicationId}. Check the Application ID.`,
		);
	}
	return { botName: app.bot?.username || app.name };
}

/** Whether the argument list names the application itself. */
function hasApplicationIdArg(args: readonly string[]): boolean {
	return args.some(
		(arg) =>
			arg === "--application-id" ||
			arg === "--app-id" ||
			arg.startsWith("--application-id=") ||
			arg.startsWith("--app-id="),
	);
}
const DISCORD_GATEWAY_DURATION_MS = 1_800_000_000;

type DiscordThreadState = ConnectorThreadState;
type DiscordParticipant = { key: string; label?: string };
type DiscordMessageIdentity = { author?: unknown; raw?: unknown };
type DiscordThreadIdParts = {
	guildId?: string;
	channelId?: string;
	threadId?: string;
};
type DiscordGuildMemberResponse = {
	roles?: unknown;
};
type DiscordGuildMember = {
	nick?: string;
	user?: {
		id?: string;
		username?: string;
		global_name?: string | null;
		bot?: boolean;
	};
};

const botGuildRoleCache = new Map<string, Promise<Set<string>>>();

function truncateText(value: string, maxLength = 160): string {
	return truncateConnectorText(value, maxLength);
}

async function stopSessionsForApplication(
	state: DiscordConnectorState,
): Promise<number> {
	return stopConnectorSessions({
		rpcAddress: state.rpcAddress,
		rpcMatcher: (metadata) =>
			metadata?.transport === "discord" &&
			metadata?.applicationId === state.applicationId,
		localMatcher: (metadata) =>
			metadata?.transport === "discord" &&
			metadata?.applicationId === state.applicationId,
	});
}

async function buildDiscordStartRequest(
	options: ConnectDiscordOptions,
	io: ConnectIo,
	loggerConfig: Parameters<
		typeof buildConnectorStartRequest
	>[0]["loggerConfig"],
): Promise<ChatStartSessionRequest> {
	return buildConnectorStartRequest({
		options,
		io,
		loggerConfig,
		systemRules: DISCORD_SYSTEM_RULES,
	});
}

async function createDiscordEmptyRuntimeReplyResolver(input: {
	client: HubSessionClient;
	sessionId: string;
}): Promise<(() => Promise<string | undefined>) | undefined> {
	const minMessageIndex = await readSessionMessageCount(
		input.client,
		input.sessionId,
	);
	if (minMessageIndex === undefined) {
		return async () => undefined;
	}
	return () =>
		readSessionReplyText(input.client, input.sessionId, {
			minMessageIndex,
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

function readStringArray(value: unknown): string[] {
	return Array.isArray(value)
		? value.filter((item): item is string => typeof item === "string")
		: [];
}

function normalizeDiscordLookupName(value: string | undefined): string {
	return (value ?? "").trim().replace(/^@+/, "").toLowerCase();
}

function resolveDiscordParticipantFromAuthor(
	author: unknown,
): DiscordParticipant | undefined {
	const record = asRecord(author);
	const userId =
		readIdentifier(record?.userId) ||
		readIdentifier(record?.id) ||
		readIdentifier(record?.user_id);
	const username =
		readString(record?.userName) ||
		readString(record?.username) ||
		readString(record?.name);
	const label =
		readString(record?.fullName) ||
		readString(record?.global_name) ||
		readString(record?.displayName) ||
		readString(record?.display_name) ||
		username ||
		userId;
	if (!userId) {
		return undefined;
	}
	return { key: `discord:user:${userId}`, label };
}

function resolveDiscordParticipant(
	rawMessage: unknown,
	messageAuthor?: unknown,
): DiscordParticipant | undefined {
	const normalized = resolveDiscordParticipantFromAuthor(messageAuthor);
	if (normalized) {
		return normalized;
	}
	const raw = asRecord(rawMessage);
	const data = asRecord(raw?.data) ?? raw;
	const candidates = [
		asRecord(raw?.author),
		asRecord(asRecord(raw?.member)?.user),
		asRecord(raw?.user),
		asRecord(data?.author),
		asRecord(asRecord(data?.member)?.user),
		asRecord(data?.user),
		asRecord(asRecord(raw?.message)?.author),
		asRecord(asRecord(data?.message)?.author),
	];
	for (const candidate of candidates) {
		const participant = resolveDiscordParticipantFromAuthor(candidate);
		if (participant) {
			return participant;
		}
	}
	return undefined;
}

function formatDiscordRuntimeText(
	text: string,
	participant: DiscordParticipant | undefined,
	options?: {
		ownerUserId?: string;
		isDirectMention?: boolean;
		isSubscribedThreadMessage?: boolean;
	},
): string {
	if (!participant) {
		return text;
	}
	const authorId = participant.key.replace(/^discord:user:/, "");
	return [
		"<discord_message_context>",
		`authorId: ${authorId}`,
		...(participant.label ? [`authorLabel: ${participant.label}`] : []),
		`participantKey: ${participant.key}`,
		...(options?.isDirectMention === undefined
			? []
			: [`isDirectMention: ${options.isDirectMention ? "true" : "false"}`]),
		...(options?.isSubscribedThreadMessage === undefined
			? []
			: [
					`isSubscribedThreadMessage: ${options.isSubscribedThreadMessage ? "true" : "false"}`,
				]),
		...(options?.ownerUserId && options.ownerUserId === authorId
			? ["isOwner: true"]
			: []),
		"</discord_message_context>",
		"",
		text,
	].join("\n");
}

function resolveDiscordMuteTarget(
	rawTarget: string,
): ConnectorMuteTarget | undefined {
	const trimmed = rawTarget.trim();
	const userId =
		trimmed.match(/^<@!?(\d{15,25})>$/)?.[1] ??
		trimmed.match(/^@?(\d{15,25})$/)?.[1];
	if (!userId) {
		return undefined;
	}
	return {
		participantKey: `discord:user:${userId}`,
		participantLabel: `<@${userId}>`,
	};
}

function decodeDiscordThreadId(threadId: string): DiscordThreadIdParts {
	const parts = threadId.split(":");
	if (parts.length < 3 || parts[0] !== "discord") {
		return {};
	}
	return {
		guildId: parts[1],
		channelId: parts[2],
		threadId: parts[3],
	};
}

async function readDiscordBotGuildRoleIds(input: {
	botToken: string;
	guildId: string;
	applicationId: string;
}): Promise<Set<string>> {
	const cacheKey = `${input.guildId}:${input.applicationId}`;
	const cached = botGuildRoleCache.get(cacheKey);
	if (cached) {
		return cached;
	}
	const pending = fetchDiscordJson({
		botToken: input.botToken,
		path: `/guilds/${encodeURIComponent(input.guildId)}/members/${encodeURIComponent(input.applicationId)}`,
	}).then(
		(value) => {
			const member = value as DiscordGuildMemberResponse;
			return new Set(readStringArray(member.roles));
		},
		() => {
			botGuildRoleCache.delete(cacheKey);
			return new Set<string>();
		},
	);
	botGuildRoleCache.set(cacheKey, pending);
	return pending;
}

/**
 * The roles the bot holds in every server it is in. A message that mentions
 * one of them (Discord's @-autocomplete often offers the bot's role rather
 * than the bot) counts as a mention. Read at start: a server joined later
 * needs a restart for its role.
 */
async function readDiscordBotRoleIds(input: {
	botToken: string;
	applicationId: string;
}): Promise<string[]> {
	const guilds = await fetchDiscordJson({
		botToken: input.botToken,
		path: "/users/@me/guilds",
	}).catch(() => []);
	const guildIds = (Array.isArray(guilds) ? guilds : [])
		.map((guild) => readIdentifier(asRecord(guild)?.id))
		.filter((id): id is string => Boolean(id));
	const roleSets = await Promise.all(
		guildIds.map((guildId) =>
			readDiscordBotGuildRoleIds({
				botToken: input.botToken,
				guildId,
				applicationId: input.applicationId,
			}),
		),
	);
	return [...new Set(roleSets.flatMap((roles) => [...roles]))];
}

/**
 * Edits a posted card into plain text and drops its embed and buttons. The
 * chat adapter's edit sends only the parts it builds: text alone (the card
 * stays) or a card (its buttons stay when the new card has none).
 */
export async function settleDiscordCard(
	botToken: string,
	message: { id: string; threadId: string },
	text: string,
): Promise<void> {
	// discord:<guild>:<channel>[:<thread>]; a thread's messages live in it.
	const [, , channelId, threadId] = message.threadId.split(":");
	const target = threadId || channelId;
	if (!target) {
		throw new Error(`Not a Discord thread id: ${message.threadId}`);
	}
	await fetchDiscordJson({
		botToken,
		path: `/channels/${encodeURIComponent(target)}/messages/${encodeURIComponent(message.id)}`,
		method: "PATCH",
		body: {
			content: text.length > 2000 ? `${text.slice(0, 1999)}…` : text,
			embeds: [],
			components: [],
		},
	});
}

async function fetchDiscordJson(input: {
	botToken: string;
	path: string;
	method?: "GET" | "POST" | "PATCH";
	body?: unknown;
}): Promise<unknown> {
	const response = await fetch(`https://discord.com/api/v10${input.path}`, {
		method: input.method ?? "GET",
		headers: {
			Authorization: `Bot ${input.botToken}`,
			...(input.body ? { "Content-Type": "application/json" } : {}),
			"User-Agent": "Cline Discord Connector",
		},
		...(input.body ? { body: JSON.stringify(input.body) } : {}),
	});
	if (!response.ok) {
		throw new Error(`Discord API ${response.status}: ${await response.text()}`);
	}
	return response.json();
}

async function searchDiscordGuildMembers(input: {
	botToken: string;
	guildId: string;
	query: string;
}): Promise<DiscordGuildMember[]> {
	const query = normalizeDiscordLookupName(input.query);
	if (!query || input.guildId === "@me") {
		return [];
	}
	const parsed = await fetchDiscordJson({
		botToken: input.botToken,
		path: `/guilds/${encodeURIComponent(input.guildId)}/members/search?query=${encodeURIComponent(query)}&limit=10`,
	});
	return Array.isArray(parsed) ? (parsed as DiscordGuildMember[]) : [];
}

function pickDiscordMemberByName(
	members: DiscordGuildMember[],
	query: string,
): DiscordGuildMember | undefined {
	const normalizedQuery = normalizeDiscordLookupName(query);
	const exact = members.filter((member) => {
		const user = member.user;
		return [member.nick, user?.username, user?.global_name ?? undefined].some(
			(name) => normalizeDiscordLookupName(name) === normalizedQuery,
		);
	});
	if (exact.length === 1) {
		return exact[0];
	}
	return undefined;
}

async function resolveDiscordMentionName(input: {
	botToken: string;
	guildId: string | undefined;
	name: string;
}): Promise<string | undefined> {
	if (!input.guildId || input.guildId === "@me") {
		return undefined;
	}
	const members = await searchDiscordGuildMembers({
		botToken: input.botToken,
		guildId: input.guildId,
		query: input.name,
	}).catch(() => []);
	const match = pickDiscordMemberByName(members, input.name);
	const id = readIdentifier(match?.user?.id);
	return id ? `<@${id}>` : undefined;
}

async function resolveDiscordOutboundMentions(input: {
	botToken: string;
	threadId: string;
	text: string;
}): Promise<string> {
	const { guildId } = decodeDiscordThreadId(input.threadId);
	if (!guildId || guildId === "@me" || !input.text.includes("@")) {
		return input.text;
	}
	const mentionPattern =
		/(^|[\s([{])(?:@([A-Za-z0-9_.-]{2,64})|<@([A-Za-z0-9_]{2,64})>((?:-[A-Za-z0-9_.]+)+))(?=$|[\s,.;:!?}\])])/g;
	const replacements = new Map<string, string>();
	for (const match of input.text.matchAll(mentionPattern)) {
		const name = match[2] ?? `${match[3] ?? ""}${match[4] ?? ""}`;
		if (!name || /^\d{15,25}$/.test(name) || replacements.has(name)) {
			continue;
		}
		const mention = await resolveDiscordMentionName({
			botToken: input.botToken,
			guildId,
			name,
		});
		if (mention) {
			replacements.set(name, mention);
		}
	}
	if (replacements.size === 0) {
		return input.text.replace(
			mentionPattern,
			(full, prefix, rawName, base, suffix) => {
				const name = rawName ?? `${base ?? ""}${suffix ?? ""}`;
				return name ? `${prefix}@${name}` : full;
			},
		);
	}
	return input.text.replace(
		mentionPattern,
		(_full, prefix, rawName, base, suffix) => {
			const name = rawName ?? `${base ?? ""}${suffix ?? ""}`;
			const replacement = replacements.get(name);
			return replacement ? `${prefix}${replacement}` : `${prefix}@${name}`;
		},
	);
}

async function postDiscordResolvedText(input: {
	botToken: string;
	thread: Thread<DiscordThreadState>;
	text: string;
}): Promise<void> {
	const resolvedText = await resolveDiscordOutboundMentions({
		botToken: input.botToken,
		threadId: input.thread.id,
		text: input.text,
	});
	const { channelId, threadId } = decodeDiscordThreadId(input.thread.id);
	const targetChannelId = threadId || channelId;
	if (!targetChannelId) {
		await input.thread.post(resolvedText);
		return;
	}
	await fetchDiscordJson({
		botToken: input.botToken,
		path: `/channels/${encodeURIComponent(targetChannelId)}/messages`,
		method: "POST",
		body: {
			content: resolvedText.slice(0, 2000),
			allowed_mentions: { parse: ["users"] },
		},
	});
}

function resolveCurrentStateWithParticipant(input: {
	currentState: DiscordThreadState;
	participant: DiscordParticipant;
}): DiscordThreadState {
	return {
		...input.currentState,
		participantKey: input.participant.key,
		participantLabel: input.participant.label,
	};
}

async function persistDiscordThreadContext(input: {
	thread: Thread<DiscordThreadState>;
	bindingsPath: string;
	baseStartRequest: ChatStartSessionRequest;
	message: DiscordMessageIdentity;
	errorLabel: string;
}): Promise<DiscordParticipant | undefined> {
	const participant = resolveDiscordParticipant(
		input.message.raw,
		input.message.author,
	);
	if (!participant) {
		return undefined;
	}
	const currentState = await loadThreadState(
		input.thread,
		input.bindingsPath,
		input.baseStartRequest,
	);
	const nextState = resolveCurrentStateWithParticipant({
		currentState,
		participant,
	});
	if (
		currentState.participantKey === nextState.participantKey &&
		currentState.participantLabel === nextState.participantLabel &&
		currentState.sessionId === nextState.sessionId
	) {
		return participant;
	}
	await persistMergedThreadState(
		input.thread,
		input.bindingsPath,
		nextState,
		input.errorLabel,
	);
	return participant;
}

async function deliverScheduledResult(input: {
	bot: Chat;
	client: HubSessionClient;
	bindingsPath: string;
	userName: string;
	scheduleId: string;
	sessionId?: string;
	status: string;
	errorMessage?: string;
}): Promise<void> {
	const schedule = await input.client.getSchedule(input.scheduleId);
	const delivery = schedule?.metadata?.delivery as
		| Record<string, unknown>
		| undefined;
	if (!delivery || delivery.adapter !== "discord") {
		return;
	}
	const targetUser =
		typeof delivery.userName === "string" ? delivery.userName.trim() : "";
	if (targetUser && targetUser !== input.userName) {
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
	const bindings = readBindings<DiscordThreadState>(input.bindingsPath);
	const match = findBindingForDeliveryTarget(bindings, {
		bindingKey,
		threadId,
		participantKey,
	});
	const binding = match?.binding;
	if (!binding?.serializedThread) {
		return;
	}
	const thread = JSON.parse(
		binding.serializedThread,
		input.bot.reviver(),
	) as Thread<DiscordThreadState>;
	let body = "";
	if (input.status === "success" && input.sessionId) {
		const text = await readSessionReplyText(input.client, input.sessionId);
		body = text?.trim()
			? text
			: `Schedule "${schedule?.name ?? input.scheduleId}" completed, but no assistant reply text was found.`;
	} else {
		body = `Schedule "${schedule?.name ?? input.scheduleId}" ${input.status}.${input.errorMessage ? `\n\n${input.errorMessage}` : ""}`;
	}
	await thread.post(body);
}

function isRestorableThread(
	value: unknown,
): value is Thread<DiscordThreadState> & { subscribe(): Promise<void> } {
	return (
		Boolean(value) &&
		typeof value === "object" &&
		typeof (value as Thread<DiscordThreadState>).id === "string" &&
		typeof (value as Thread<DiscordThreadState>).subscribe === "function"
	);
}

async function restoreDiscordThreadSubscriptions(input: {
	bot: Pick<Chat, "reviver">;
	bindingsPath: string;
	logger: ReturnType<typeof createCliLoggerAdapter>;
}): Promise<number> {
	const bindings = readBindings<DiscordThreadState>(input.bindingsPath);
	const restoredThreadIds = new Set<string>();
	for (const binding of Object.values(bindings)) {
		if (!binding.serializedThread?.trim()) {
			continue;
		}
		try {
			const thread = JSON.parse(
				binding.serializedThread,
				input.bot.reviver(),
			) as unknown;
			if (!isRestorableThread(thread) || restoredThreadIds.has(thread.id)) {
				continue;
			}
			await thread.subscribe();
			restoredThreadIds.add(thread.id);
		} catch (error) {
			input.logger.core.log("Failed to restore Discord thread subscription", {
				severity: "warn",
				error: error instanceof Error ? error.message : String(error),
				channelId: binding.channelId,
				participantKey: binding.participantKey,
			});
		}
	}
	return restoredThreadIds.size;
}

class DiscordConnector extends ConnectorBase<
	ConnectDiscordOptions,
	DiscordConnectorState
> {
	override readonly secretOption = {
		flags: ["--bot-token", "--token"],
		env: "DISCORD_BOT_TOKEN",
	} as const;

	constructor() {
		super(
			"discord",
			"Discord interactions and gateway bridge backed by RPC runtime sessions",
		);
	}

	protected override createCommand(): Command {
		return (
			super
				.createCommand()
				.usage(
					"--application-id <id> --bot-token <token> --allowed-user-id <id> [options]",
				)
				.option("--user-name <name>", "Discord bot username label")
				.option("--application-id <id>", "Discord application id")
				.option("--app-id <id>", "Alias for --application-id")
				.option("--bot-token <token>", "Discord bot token")
				.option("--token <token>", "Alias for --bot-token")
				.option(
					"--owner-user-id <id>",
					"Discord user id that should be marked as connector owner",
				)
				// Webhook mode is gone (everything comes over the Gateway, and other
				// bots' messages are always ignored there). These stay accepted, and
				// ignored, so saved reconnect arguments that carry them still parse.
				.addOption(
					new Option("--ignore-bot-authors", "No effect (removed)").hideHelp(),
				)
				.addOption(
					new Option("--public-key <key>", "No effect (removed)").hideHelp(),
				)
				.addOption(
					new Option("--base-url <url>", "No effect (removed)").hideHelp(),
				)
				.addOption(
					new Option("--host <host>", "No effect (removed)").hideHelp(),
				)
				.addOption(
					new Option("--port <port>", "No effect (removed)").hideHelp(),
				)
				.option(
					"--mention-role-ids <ids>",
					"Comma-separated role IDs that should trigger mention handlers",
				)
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
				.option(
					"--allowed-user-id <id>",
					"Only these Discord user IDs (comma-separated) may use the bot",
				)
				.option("--no-tools", "Disable tools for Discord sessions")
				// Retained so existing invocations and persisted autostart arguments
				// keep parsing; tools are on unless --no-tools is passed.
				.option("--enable-tools", "Enable tools (default)")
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
						"  - Messages, slash commands and buttons all arrive over the bot's own",
						"    Gateway connection: no public URL, no open port. Leave the app's",
						"    Interactions Endpoint URL empty and enable Message Content Intent.",
						"  - The token is kept in the connector vault after the first start;",
						"    later starts need only --application-id (or nothing, with one bot saved).",
						"  - Nobody is served unless --allowed-user-id (or --hook-command) says so.",
						"",
						"Environment:",
						"  DISCORD_APPLICATION_ID      Discord application id",
						"  DISCORD_BOT_TOKEN           Discord bot token",
						"  DISCORD_OWNER_USER_ID       Optional connector owner user id",
						"  DISCORD_MENTION_ROLE_IDS    Optional comma-separated role ids",
					].join("\n"),
				)
		);
	}

	protected override readOptions(command: Command): ConnectDiscordOptions {
		const opts = command.opts<{
			userName?: string;
			applicationId?: string;
			appId?: string;
			botToken?: string;
			token?: string;
			ownerUserId?: string;
			mentionRoleIds?: string;
			cwd?: string;
			model?: string;
			provider?: string;
			apiKey?: string;
			system?: string;
			mode?: string;
			interactive?: boolean;
			enableTools?: boolean;
			tools?: boolean;
			rpcAddress?: string;
			hookCommand?: string;
			allowedUserId?: string;
			profile?: string;
			approvals?: string;
		}>();
		const mentionRoleIds = (
			opts.mentionRoleIds?.trim() ||
			process.env.DISCORD_MENTION_ROLE_IDS?.trim() ||
			""
		)
			.split(",")
			.map((value) => value.trim())
			.filter(Boolean);
		// Started without the application (a reconnect, a second `cline connect
		// discord`): the only bot saved. Its token comes from the vault, kept
		// under the application when the bot was set up or by the settings.
		const namedApplicationId =
			opts.applicationId?.trim() ||
			opts.appId?.trim() ||
			process.env.DISCORD_APPLICATION_ID?.trim() ||
			"";
		const saved = namedApplicationId ? undefined : this.savedInstance();
		const applicationId = namedApplicationId || saved?.instanceId || "";
		const botToken =
			opts.botToken?.trim() ||
			opts.token?.trim() ||
			process.env.DISCORD_BOT_TOKEN?.trim() ||
			this.loadSecret(applicationId, "--bot-token") ||
			"";
		if (!applicationId && saved && saved.names.length > 1) {
			throw new Error(
				`connect discord: ${saved.names.length} bots are saved (${saved.names.join(", ")}); name one with --application-id <id>`,
			);
		}
		const ownerUserId =
			opts.ownerUserId?.trim() ||
			process.env.DISCORD_OWNER_USER_ID?.trim() ||
			undefined;
		const hookCommand =
			opts.hookCommand?.trim() ||
			process.env.CLINE_CONNECT_HOOK_COMMAND?.trim();
		const allowedUserId = opts.allowedUserId?.trim();
		if (hookCommand && allowedUserId) {
			throw new Error(
				"connect discord accepts either --allowed-user-id or --hook-command, not both",
			);
		}
		// Nobody is served by default: a bot in a server anyone can join would
		// run an agent with tools for them. The owner counts as allowed.
		const allowedSource = allowedUserId || (hookCommand ? "" : ownerUserId);
		if (!hookCommand && !allowedSource) {
			throw new Error(
				"connect discord needs --allowed-user-id <id[,id…]> (your Discord user ID: Developer Mode, right-click your name, Copy User ID) or --hook-command",
			);
		}
		const allowedParticipantKeys = allowedSource
			? [
					...new Set([
						...discordAllowedParticipantKeys(allowedSource),
						...(ownerUserId ? [`discord:user:${ownerUserId}`] : []),
					]),
				]
			: undefined;
		return {
			userName:
				opts.userName?.trim() ||
				process.env.DISCORD_BOT_USERNAME?.trim() ||
				"cline-discord",
			applicationId,
			botToken,
			ownerUserId,
			mentionRoleIds: mentionRoleIds.length > 0 ? mentionRoleIds : undefined,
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
			...(hookCommand ? { hookCommand } : {}),
			...(allowedParticipantKeys ? { allowedParticipantKeys } : {}),
		};
	}

	private resolveConnectorStatePath(applicationId: string): string {
		return this.resolveConnectorPath(`${this.sanitizeKey(applicationId)}.json`);
	}

	private resolveBindingsPath(applicationId: string): string {
		return this.resolveConnectorPath(
			`${this.sanitizeKey(applicationId)}.threads.json`,
		);
	}

	private listConnectorStatePaths(): string[] {
		return this.listJsonStatePaths([".threads.json"]);
	}

	private readConnectorState(
		statePath: string,
	): DiscordConnectorState | undefined {
		return this.readStateFile(
			statePath,
			(value): value is DiscordConnectorState =>
				Boolean(
					value &&
						typeof value === "object" &&
						typeof (value as DiscordConnectorState).pid === "number" &&
						typeof (value as DiscordConnectorState).applicationId === "string",
				),
		);
	}

	private writeConnectorState(
		statePath: string,
		state: DiscordConnectorState,
	): void {
		this.writeStateFile(statePath, state);
	}

	private async stopDiscordConnectorInstance(
		statePath: string,
		io: ConnectIo,
	): Promise<ConnectStopResult> {
		return this.stopManagedProcess({
			io,
			statePath,
			readState: (path) => this.readConnectorState(path),
			describeStoppedProcess: (state) =>
				`[discord] stopped pid=${state.pid} application=${state.applicationId}`,
			getPid: (state) => state.pid,
			stopSessions: stopSessionsForApplication,
			clearBindings: (state) => {
				clearBindingSessionIds<DiscordThreadState>(
					this.resolveBindingsPath(state.applicationId),
				);
			},
		});
	}

	override async stopAll(io: ConnectIo): Promise<ConnectStopResult> {
		return this.stopAllFromStatePaths(
			io,
			this.listConnectorStatePaths(),
			(statePath, stopIo) =>
				this.stopDiscordConnectorInstance(statePath, stopIo),
		);
	}

	override async stopInstance(
		instanceId: string,
		io: ConnectIo,
	): Promise<ConnectStopResult> {
		return await this.stopDiscordConnectorInstance(
			this.resolveConnectorStatePath(instanceId),
			io,
		);
	}

	protected override async validateOptions(
		options: ConnectDiscordOptions,
		io: ConnectIo,
	): Promise<number> {
		if (!options.applicationId) {
			io.writeErr(
				"connect discord requires --application-id <id> or DISCORD_APPLICATION_ID",
			);
			return 1;
		}
		if (!options.botToken) {
			io.writeErr(
				"connect discord requires --bot-token <token> the first time; after that the token is kept in the connector vault",
			);
			return 1;
		}
		return 0;
	}

	protected override instanceIdFromOptions(
		options: ConnectDiscordOptions,
	): string | undefined {
		return options.applicationId;
	}

	protected override async runWithOptions(
		options: ConnectDiscordOptions,
		rawArgs: string[],
		io: ConnectIo,
		context: ConnectRunContext,
	): Promise<number> {
		let verified: Awaited<ReturnType<typeof verifyDiscordBot>>;
		try {
			verified = await verifyDiscordBot(
				options.botToken,
				options.applicationId,
			);
		} catch (error) {
			io.writeErr(error instanceof Error ? error.message : String(error));
			return 1;
		}
		if (verified.unreachable) {
			io.writeErr(
				`[discord] could not check the token with Discord (${verified.unreachable}); starting anyway`,
			);
		}
		// The background child and the saved reconnect arguments never carry
		// the token: it is stored for this application and read back from there.
		const argsWithoutToken = this.splitSecretArgs(rawArgs).args;
		if (!options.interactive) {
			this.storeSecret(options.applicationId, options.botToken);
		}
		const backgroundArgs = hasApplicationIdArg(argsWithoutToken)
			? argsWithoutToken
			: [...argsWithoutToken, "--application-id", options.applicationId];
		context.setPersistenceArgs(backgroundArgs);
		context.setPersistenceInstanceId(options.applicationId);
		const statePath = this.resolveConnectorStatePath(options.applicationId);
		const bindingsPath = this.resolveBindingsPath(options.applicationId);
		const staleState = this.removeStaleState(
			statePath,
			(path) => this.readConnectorState(path),
			(state) => state.pid,
		);
		if (staleState) {
			clearBindingSessionIds<DiscordThreadState>(bindingsPath);
		}
		const backgroundExitCode = await this.maybeRunInBackground({
			rawArgs: backgroundArgs,
			io,
			interactive: options.interactive,
			childEnvVar: "CLINE_DISCORD_CONNECT_CHILD",
			statePath,
			readState: (path) => this.readConnectorState(path),
			isRunning: (state) => isProcessRunning(state.pid),
			formatAlreadyRunningMessage: (state) =>
				`[discord] connector already running pid=${state.pid} rpc=${state.rpcAddress}`,
			formatBackgroundStartMessage: (pid) =>
				`[discord] starting background connector pid=${pid} application=${options.applicationId}${verified.botName ? ` bot=${verified.botName}` : ""}`,
			foregroundHint:
				"[discord] use `cline connect discord -i ...` to run in the foreground",
			launchFailureMessage: "failed to launch Discord connector in background",
		});
		if (backgroundExitCode !== undefined) {
			return backgroundExitCode;
		}

		const loggerAdapter = createCliLoggerAdapter({
			runtime: "cli",
			component: "discord-connect",
		});
		const logger = createChatSdkLogger(loggerAdapter);
		const consoleLogger = new ConsoleLogger("info", "discord-connect");
		const discord = createDiscordAdapter({
			userName: options.userName,
			applicationId: options.applicationId,
			botToken: options.botToken,
			// No webhook server runs, so no request is ever verified; the adapter
			// still wants a public key or a verifier.
			webhookVerifier: () => false,
			mentionRoleIds: [
				...new Set([
					...(options.mentionRoleIds ?? []),
					...(await readDiscordBotRoleIds({
						botToken: options.botToken,
						applicationId: options.applicationId,
					})),
				]),
			],
			logger: consoleLogger,
		}) as DiscordAdapter;
		// A chat set to /quiet gets its messages without a notification.
		quietDiscordAdapter(discord);
		const bot = new Chat({
			userName: options.userName,
			adapters: { discord },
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
				transport: "discord",
				applicationId: options.applicationId,
				userName: options.userName,
			},
		};
		// Questions come back as buttons (or a typed reply, caught before the
		// turn queue), so this connector serves ask_question.
		const startRequest: ChatStartSessionRequest = {
			...(await buildDiscordStartRequest(options, io, startLoggerConfig)),
			clientContributions: [CONNECTOR_QUESTION_CONTRIBUTION],
		};
		// `/profile`: a conversation on another saved profile, built exactly as
		// the bot's own start request is, with that profile named instead.
		const profileStartRequests = connectorProfileStartRequests(
			async (profile) => ({
				...(await buildDiscordStartRequest(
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

		const clientId = `discord-${process.pid}-${Date.now()}`;
		const client = new HubSessionClient({
			address: rpcAddress,
			authToken: rpcAuthToken,
			clientId,
			clientType: "cli",
			displayName: "discord connector",
			workspaceRoot: startRequest.workspaceRoot || startRequest.cwd,
			cwd: startRequest.cwd,
			metadata: {
				transport: "discord",
				applicationId: options.applicationId,
				userName: options.userName,
			},
		});
		await client.connect();
		this.writeConnectorState(statePath, {
			userName: options.userName,
			applicationId: options.applicationId,
			pid: process.pid,
			rpcAddress,
			startedAt: new Date().toISOString(),
		});

		let stopping = false;
		let resolveStop: (() => void) | undefined;
		const stopPromise = new Promise<void>((resolve) => {
			resolveStop = resolve;
		});
		const requestStop = (_reason: string) => {
			if (stopping) {
				return;
			}
			stopping = true;
			resolveStop?.();
		};

		type ErrorTrackerEntry = {
			count: number;
			firstSeen: number;
			lastSeen: number;
		};
		const errorTracker = new Map<string, ErrorTrackerEntry>();
		const MAX_REPEATED_ERRORS = 3;
		const ERROR_WINDOW_MS = 60_000; // 1 minute

		const handleTurn = async (
			thread: Thread<DiscordThreadState>,
			text: string,
			context?: {
				participant?: DiscordParticipant;
				isDirectMention?: boolean;
				isSubscribedThreadMessage?: boolean;
				/** A slash command: Discord sent it to this application only. */
				isSlashCommand?: boolean;
				attachments?: readonly IncomingAttachment[];
			},
		) => {
			const queueKey = resolveThreadTurnQueueKey(thread);
			const enqueueTurn = (work: () => Promise<void>) =>
				enqueueThreadTurn(threadQueues, queueKey, work);
			const runTurn = async () => {
				try {
					await handleConnectorUserTurn({
						thread,
						text,
						attachments: context?.attachments,
						addressedToBot: context?.isSlashCommand === true,
						// The approval bell: a mention pings the person on their phone.
						mentionFor: (state) => {
							const id =
								state.participantKey?.match(/^discord:user:(\d+)$/)?.[1] ??
								options.ownerUserId;
							return id ? `<@${id}>` : undefined;
						},
						runtimeText: formatDiscordRuntimeText(text, context?.participant, {
							ownerUserId: options.ownerUserId,
							isDirectMention: context?.isDirectMention,
							isSubscribedThreadMessage: context?.isSubscribedThreadMessage,
						}),
						client,
						pendingApprovals,
						pendingQuestions,
						baseStartRequest: startRequest,
						startRequestForProfile: profileStartRequests.startRequestForProfile,
						listProfiles: profileStartRequests.listProfiles,
						allowedParticipantKeys: options.allowedParticipantKeys,
						forceDisableTools: !options.enableTools,
						explicitSystemPrompt:
							options.systemPrompt?.trim() ||
							getConnectorSystemPrompt("discord"),
						clientId,
						logger: loggerAdapter,
						transport: "discord",
						botUserName: options.userName,
						ownerParticipantKeys: options.ownerUserId
							? [`discord:user:${options.ownerUserId}`]
							: undefined,
						requestStop,
						bindingsPath,
						hookCommand: options.hookCommand,
						systemRules: DISCORD_SYSTEM_RULES,
						errorLabel: "Discord",
						firstContactMessage: DISCORD_FIRST_CONTACT_MESSAGE,
						userInstructionService,
						chatCommandHost,
						activeTurns,
						enqueueTurn,
						turnKey: queueKey,
						resolveMuteTarget: ({ target }) => resolveDiscordMuteTarget(target),
						createEmptyRuntimeReplyResolver:
							createDiscordEmptyRuntimeReplyResolver,
						getSessionMetadata: (currentThread, _clientId, currentState) => ({
							userName: options.userName,
							applicationId: options.applicationId,
							...(options.ownerUserId
								? { discordOwnerUserId: options.ownerUserId }
								: {}),
							discordThreadId: currentThread.id,
							discordChannelId: currentThread.channelId,
							...(currentState.participantKey
								? { discordParticipantKey: currentState.participantKey }
								: {}),
							...(currentState.participantLabel
								? { discordParticipantLabel: currentState.participantLabel }
								: {}),
						}),
						reusedLogMessage: "Discord thread reusing RPC session",
						startedLogMessage: "Discord thread started RPC session",
						postFinalReply: async ({
							thread: replyThread,
							text: replyText,
						}) => {
							await postDiscordResolvedText({
								botToken: options.botToken,
								thread: replyThread,
								text: replyText,
							});
						},
						onMessageReceived: async (details) => {
							await dispatchConnectorHook(
								options.hookCommand,
								{
									adapter: "discord",
									botUserName: options.userName,
									event: "message.received",
									payload: details,
									ts: new Date().toISOString(),
								},
								loggerAdapter,
							);
						},
						onReplyCompleted: async (result) => {
							await dispatchConnectorHook(
								options.hookCommand,
								{
									adapter: "discord",
									botUserName: options.userName,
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
							await dispatchConnectorHook(
								options.hookCommand,
								{
									adapter: "discord",
									botUserName: options.userName,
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

					// Track repeated errors per-thread with fixed time window
					const now = Date.now();
					const errorKey = `${thread.id}:${message.slice(0, 200)}`; // Per-thread error tracking
					const tracked = errorTracker.get(errorKey);

					if (!tracked) {
						// First occurrence, start tracking
						errorTracker.set(errorKey, {
							count: 1,
							firstSeen: now,
							lastSeen: now,
						});
						await thread.post(`Discord bridge error: ${message}`);
					} else if (now - tracked.firstSeen > ERROR_WINDOW_MS) {
						// Outside fixed window, reset counter
						errorTracker.set(errorKey, {
							count: 1,
							firstSeen: now,
							lastSeen: now,
						});
						await thread.post(`Discord bridge error: ${message}`);
					} else {
						// Within fixed window, increment counter
						tracked.count++;
						tracked.lastSeen = now;

						if (tracked.count >= MAX_REPEATED_ERRORS) {
							// Too many repeated errors in this thread, kill the connector
							loggerAdapter.core.error?.(
								"Discord connector stopping due to repeated errors",
								{
									transport: "discord",
									threadId: thread.id,
									errorMessage: message,
									count: tracked.count,
									windowMs: now - tracked.firstSeen,
								},
							);
							await thread.post(
								`Discord bridge error (repeated ${tracked.count} times in ${Math.round((now - tracked.firstSeen) / 1000)}s): ${message}\n\nConnector shutting down due to repeated errors.`,
							);
							requestStop("repeated_discord_errors");
						} else {
							// Still within threshold, post error
							await thread.post(`Discord bridge error: ${message}`);
						}
					}
				}
			};
			if (activeTurns.has(queueKey)) {
				await runTurn();
				return;
			}
			await enqueueTurn(runTurn);
		};

		/**
		 * Whether a Discord user may answer this thread's approvals and
		 * questions: on the allowlist, or, with a hook instead, the thread's own
		 * participant. Buttons and typed replies alike: in a shared channel,
		 * another member must not approve a tool by typing Y.
		 */
		const isAuthorizedActor = async (
			thread: Thread<DiscordThreadState>,
			userId: string | undefined,
		): Promise<boolean> => {
			if (!userId) {
				return false;
			}
			const actorKey = `discord:user:${userId}`;
			return options.allowedParticipantKeys?.length
				? options.allowedParticipantKeys.includes(actorKey)
				: (await loadThreadState(thread, bindingsPath, startRequest))
						.participantKey === actorKey;
		};

		/** A message that answers a waiting question or approval, not a new turn. */
		const answerPendingRequest = async (
			thread: Thread<DiscordThreadState>,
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
					transport: "discord",
				})) ||
				(await maybeHandleConnectorApprovalReply({
					thread,
					text: message.text,
					client,
					clientId,
					pendingApprovals,
					deniedReason: "Denied by Discord user",
					transport: "discord",
					authorized,
				}))
			);
		};

		bot.onNewMention(async (thread, message) => {
			loggerAdapter.core.log("Discord mention handler invoked", {
				transport: "discord",
				threadId: thread.id,
				channelId: thread.channelId,
				authorId: message.author.userId,
				authorName: message.author.userName,
				authorIsBot: message.author.isBot,
				isMention: message.isMention,
				textPreview: truncateText(message.text),
			});
			await thread.subscribe();
			const participant = await persistDiscordThreadContext({
				thread,
				bindingsPath,
				baseStartRequest: startRequest,
				message,
				errorLabel: "Discord",
			});
			if (await answerPendingRequest(thread, message)) {
				return;
			}
			await handleTurn(thread, message.text, {
				participant,
				isDirectMention: message.isMention,
				isSubscribedThreadMessage: false,
				attachments: message.attachments,
			});
		});

		bot.onSubscribedMessage(async (thread, message) => {
			loggerAdapter.core.log("Discord subscribed message handler invoked", {
				transport: "discord",
				threadId: thread.id,
				channelId: thread.channelId,
				authorId: message.author.userId,
				authorName: message.author.userName,
				authorIsBot: message.author.isBot,
				isMention: message.isMention,
				textPreview: truncateText(message.text),
			});
			const participant = await persistDiscordThreadContext({
				thread,
				bindingsPath,
				baseStartRequest: startRequest,
				message,
				errorLabel: "Discord",
			});
			if (await answerPendingRequest(thread, message)) {
				return;
			}
			await handleTurn(thread, message.text, {
				participant,
				isDirectMention: message.isMention,
				isSubscribedThreadMessage: true,
				attachments: message.attachments,
			});
		});

		bot.onSlashCommand(async (event) => {
			const commandText = [event.command.trim(), event.text.trim()]
				.filter(Boolean)
				.join(" ");
			const displayName =
				event.user.fullName || event.user.userName || event.user.userId;
			const rootMessage = await event.channel.post(
				`${displayName} invoked ${commandText}`,
			);
			const thread = new ThreadImpl<DiscordThreadState>({
				adapterName: "discord",
				channelId: event.channel.id,
				id: rootMessage.threadId,
				isDM: event.channel.isDM,
				isSubscribedContext: true,
			});
			await thread.subscribe();
			const participant = await persistDiscordThreadContext({
				thread,
				bindingsPath,
				baseStartRequest: startRequest,
				message: {
					raw: event.raw,
					author: event.user,
				},
				errorLabel: "Discord",
			});
			// The adapter answers a slash command through its interaction webhook
			// for as long as the call's async context lives, and that token dies
			// after 15 minutes: a window followed from /use (or a long turn from
			// /new) then failed with 401 Invalid Webhook Token (pandorum,
			// 2026-12-02 17:21). The invocation line above was the interaction's
			// answer; the turn posts as the bot from here on.
			await outsideSlashContext(discord, () =>
				handleTurn(thread, commandText, {
					participant,
					isDirectMention: true,
					isSubscribedThreadMessage: false,
					isSlashCommand: true,
				}),
			);
		});

		// Approve / Deny on an approval prompt. Over the Gateway these arrive as
		// component interactions; the person pressing must be one this
		// connector serves.
		bot.onAction(
			[CONNECTOR_APPROVE_ACTION, CONNECTOR_DENY_ACTION],
			async (event) => {
				const thread = event.thread as Thread<DiscordThreadState> | null;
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
					transport: "discord",
				});
			},
		);

		// Auto-approve on an approval card: its delay choices, Back, Stop.
		bot.onAction(CONNECTOR_AUTO_ACTION, async (event) => {
			const thread = event.thread as Thread<DiscordThreadState> | null;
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
				transport: "discord",
				bindingsPath,
				baseStartRequest: startRequest,
				errorLabel: "Discord",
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
			const thread = event.thread as Thread<DiscordThreadState> | null;
			if (!thread) {
				return;
			}
			await handleConnectorNewCardAction({
				thread,
				value: event.value,
				authorized: await isAuthorizedActor(thread, event.user.userId),
				transport: "discord",
				start: () =>
					handleTurn(thread, `/new ${NEW_CARD_START_TOKEN}`, {
						isDirectMention: true,
						isSlashCommand: true,
					}),
			});
		});

		// An option button of a question (ask_question).
		bot.onAction(CONNECTOR_ANSWER_ACTION, async (event) => {
			const thread = event.thread as Thread<DiscordThreadState> | null;
			if (!thread) {
				return;
			}
			await handleConnectorAnswerAction({
				thread,
				value: event.value,
				authorized: await isAuthorizedActor(thread, event.user.userId),
				client,
				pendingQuestions,
				transport: "discord",
			});
		});

		await bot.initialize();
		// Chats bound to a VS Code window conversation follow it again.
		for (const serialized of windowBoundThreads(bindingsPath)) {
			try {
				const thread = JSON.parse(
					serialized,
					bot.reviver(),
				) as Thread<DiscordThreadState>;
				void handleTurn(thread, WINDOW_FOLLOW_RESUME, { isSlashCommand: true });
			} catch (error) {
				loggerAdapter.core.log("Window follow not resumed", {
					severity: "warn",
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
		setConnectorCardSettler("discord", (message, text) =>
			settleDiscordCard(options.botToken, message, text),
		);
		await registerDiscordSlashCommands(
			options.botToken,
			options.applicationId,
		).then(
			(count) =>
				loggerAdapter.core.log("Discord slash commands registered", { count }),
			(error) =>
				loggerAdapter.core.log("Discord slash commands not registered", {
					severity: "warn",
					error: error instanceof Error ? error.message : String(error),
				}),
		);
		const restoredSubscriptionCount = await restoreDiscordThreadSubscriptions({
			bot,
			bindingsPath,
			logger: loggerAdapter,
		});
		const stopTaskUpdateStream =
			startConnectorTaskUpdateRelay<DiscordThreadState>({
				client,
				clientId,
				bot,
				logger: loggerAdapter,
				bindingsPath,
				transport: "discord",
			});

		let gatewayTask: Promise<unknown> | undefined;
		const gatewayAbortController = new AbortController();
		const gatewayStartResponse = await discord.startGatewayListener(
			{
				waitUntil: (task) => {
					gatewayTask = Promise.resolve(task).catch((error) => {
						loggerAdapter.core.error?.("Discord gateway listener failed", {
							transport: "discord",
							error: error instanceof Error ? error.message : String(error),
						});
						requestStop("discord_gateway_failed");
					});
				},
			},
			DISCORD_GATEWAY_DURATION_MS,
			gatewayAbortController.signal,
		);
		if (!gatewayStartResponse.ok) {
			stopTaskUpdateStream();
			userInstructionService.stop();
			client.close();
			this.removeStateFile(statePath);
			io.writeErr(
				`failed to start Discord gateway listener: ${await gatewayStartResponse.text()}`,
			);
			return 1;
		}

		const stopEventStream = client.streamEvents(
			{ clientId: `${clientId}-server-events` },
			{
				onEvent: (event) => {
					if (event.eventType === "rpc.server.shutting_down") {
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
					if (!scheduleId || !status) {
						return;
					}
					void deliverScheduledResult({
						bot,
						client,
						bindingsPath,
						userName: options.userName,
						scheduleId,
						sessionId,
						status,
						errorMessage,
					});
				},
				onError: () => {
					requestStop("rpc_server_event_stream_failed");
				},
			},
		);

		process.once("SIGINT", () => requestStop("sigint"));
		process.once("SIGTERM", () => requestStop("sigterm"));

		io.writeln(
			"[discord] gateway listener started for mentions, replies, reactions, buttons, and DMs (no public URL, no open port)",
		);
		if (restoredSubscriptionCount > 0) {
			io.writeln(
				`[discord] restored ${restoredSubscriptionCount} thread subscription${restoredSubscriptionCount === 1 ? "" : "s"}`,
			);
		}

		await stopPromise;
		clearBindingSessionIds<DiscordThreadState>(bindingsPath);
		gatewayAbortController.abort();
		stopTaskUpdateStream();
		stopEventStream();
		await gatewayTask?.catch(() => undefined);
		userInstructionService.stop();
		client.close();
		this.removeStateFile(statePath);
		return 0;
	}
}

export const discordConnector: ConnectCommandDefinition =
	new DiscordConnector();

export const __test__ = {
	DISCORD_SYSTEM_RULES,
	createDiscordEmptyRuntimeReplyResolver,
	formatDiscordRuntimeText,
	verifyDiscordBot,
	resolveDiscordMuteTarget,
	findBindingForThread: (
		bindings: ConnectorBindingStore<DiscordThreadState>,
		thread: Pick<Thread<DiscordThreadState>, "id" | "channelId" | "isDM"> & {
			participantKey?: string;
		},
	) => findBindingForThread(bindings, thread),
	persistDiscordThreadContext,
	readDiscordBotRoleIds,
	resolveDiscordOutboundMentions,
	resolveDiscordParticipant,
	restoreDiscordThreadSubscriptions,
};
