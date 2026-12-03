import { readFileSync, statSync } from "node:fs";
import {
	basename,
	dirname,
	isAbsolute,
	posix,
	resolve,
	win32,
} from "node:path";
import type {
	ChatRunTurnRequest,
	ChatStartSessionRequest,
	HubSessionClient,
	UserInstructionConfigService,
} from "@cline/core";
import {
	isUnusableSessionError,
	resolveDefaultMcpSettingsPath,
	resolveMcpServerRegistrations,
} from "@cline/core";
import type { GeneratedMedia } from "@cline/shared";
import type { SentMessage, Thread } from "chat";
import { Actions, Button, Card, CardText } from "chat";
import type { CliLoggerAdapter } from "../logging/adapter";
import { buildUserInputMessage } from "../runtime/prompt";
import {
	type ChatCommandHost,
	type ChatCommandState,
	isCommandAddressedToBot,
	type MuteCommandInput,
	maybeHandleChatCommand,
	normalizeCommandName,
} from "../utils/chat-commands";
import {
	attachmentDir,
	attachmentMentions,
	type IncomingAttachment,
	inlineAttachments,
	saveAttachments,
	windowAttachments,
} from "./attachments";
import {
	answerFromReply,
	CONNECTOR_ANSWER_ACTION,
	connectorAnswerValue,
	connectorOptionLabel,
	connectorOptionRows,
	formatConnectorQuestion,
	optionForAnswerValue,
	type PendingConnectorQuestion,
} from "./connector-questions";
import { authorizeConnectorEvent, dispatchConnectorHook } from "./hooks";
import {
	attachNewCardMessage,
	CONNECTOR_NEW_ACTION,
	createNewCardDraft,
	currentNewCard,
	describeNewChoices,
	NEW_CARD_START_TOKEN,
	type NewChoices,
	pressNewCard,
	renderNewCard,
	takeNewCardDraft,
	toolsOf,
} from "./new-card";
import {
	fitsPlatform,
	listPeerSessions,
	newCardPeers,
	peerHubClient,
	peerStartRequest,
} from "./peer-hubs";
import { setChatQuiet, withNotification } from "./quiet-chats";
import {
	createConnectorRuntimeTurnStream,
	formatConnectorApprovalPrompt,
	type PendingConnectorApproval,
	parseConnectorApprovalDecision,
	truncateConnectorText,
} from "./runtime-turn";
import {
	describeBinding,
	formatSessionListing,
	pickListedSession,
} from "./session-directory";
import {
	buildThreadStartRequest,
	clearSession,
	connectorPromptKey,
	forgetThreadSession,
	getOrCreateSessionId,
	resolveConnectorSystemPrompt,
} from "./session-runtime";
import { postStreamInParts, REPLY_PART_LIMITS } from "./split-reply";
import {
	CONNECTOR_THINK_ACTION,
	createThinkingView,
	pressThinking,
	type ThinkingView,
} from "./thinking-view";
import {
	type ConnectorMuteTarget,
	type ConnectorThreadState,
	findMutedParticipantsForThread,
	isParticipantMutedInBindings,
	isThreadMutedInBindings,
	loadThreadState,
	persistMergedThreadState,
	persistThreadBinding,
	readBindings,
	resolveThreadBindingKey,
	setParticipantMuted,
	setThreadMuted,
} from "./thread-bindings";
import {
	abortWindowTurn,
	attachWindowTurn,
	ensureWindowHost,
	findWindowHost,
	listWindowSessions,
	listWindows,
	mergeListedSessions,
	openInWindow,
	sendToWindow,
	startInWindow,
	WINDOW_CLOSED_TEXT,
	WINDOW_MOVED_TEXT,
	watchWindow,
} from "./window-sessions";

export type ActiveConnectorTurn = {
	sessionId: string;
	threadId?: string;
	participantKey?: string;
	/** The VS Code window running it, when the conversation is open in one. */
	hostClientId?: string;
};

type ConnectorTurnQueue = (work: () => Promise<void>) => Promise<void>;

type ConnectorTurnCoordination =
	| {
			activeTurns: Map<string, ActiveConnectorTurn>;
			enqueueTurn: ConnectorTurnQueue;
			turnKey?: string;
	  }
	| {
			activeTurns?: undefined;
			enqueueTurn?: undefined;
			turnKey?: string;
	  };

type EmptyRuntimeReplyResolver = () => Promise<string | undefined>;

type EmptyRuntimeReplyResolverFactory = (input: {
	client: HubSessionClient;
	sessionId: string;
}) =>
	| Promise<EmptyRuntimeReplyResolver | undefined>
	| EmptyRuntimeReplyResolver
	| undefined;

/** At most one edit of the tool status per this long. */
const TOOL_STATUS_EDIT_MS = 2000;

function connectorTextPayload(
	transport: string,
	text: string,
): string | { raw: string } {
	const body = text.trim() ? text : " ";
	return transport === "telegram" ? { raw: body } : body;
}

async function postConnectorText<TState extends ConnectorThreadState>(
	thread: Thread<TState>,
	transport: string,
	text: string,
): Promise<SentMessage> {
	return await thread.post(connectorTextPayload(transport, text));
}

async function editConnectorText(
	message: SentMessage,
	transport: string,
	text: string,
): Promise<SentMessage> {
	return await message.edit(connectorTextPayload(transport, text));
}

/**
 * Turns a posted card into plain text, its buttons gone. A transport whose
 * chat adapter cannot do that with an edit registers its own: Discord's edit
 * of a card message changes its text and keeps the card and its buttons, so
 * an answered approval still offered Approve and Deny.
 */
type ConnectorCardSettler = (
	message: SentMessage,
	text: string,
) => Promise<void>;
const connectorCardSettlers = new Map<string, ConnectorCardSettler>();

export function setConnectorCardSettler(
	transport: string,
	settle: ConnectorCardSettler | undefined,
): void {
	if (settle) connectorCardSettlers.set(transport, settle);
	else connectorCardSettlers.delete(transport);
}

/**
 * Approval buttons already answered, by tag: a second press (a double click,
 * or a press before the card's edit arrived) is ignored instead of answered
 * with "no longer pending".
 */
const answeredApprovalTags = new Set<string>();
const ANSWERED_TAGS_KEPT = 200;

function rememberAnsweredApproval(tag: string): void {
	answeredApprovalTags.add(tag);
	if (answeredApprovalTags.size > ANSWERED_TAGS_KEPT) {
		const oldest = answeredApprovalTags.values().next().value;
		if (oldest !== undefined) answeredApprovalTags.delete(oldest);
	}
}

function buildAttachments(input: {
	userImages: string[];
	userFiles: string[];
}): ChatRunTurnRequest["attachments"] | undefined {
	const userImages = input.userImages.length > 0 ? input.userImages : undefined;
	const userFiles =
		input.userFiles.length > 0
			? input.userFiles.map((filePath) => ({
					name: basename(filePath),
					content: readFileSync(filePath, "utf8"),
				}))
			: undefined;
	if (!userImages && !userFiles) {
		return undefined;
	}
	return { userImages, userFiles };
}

/** A request's attachments with those carried inline for another hub. */
function withInline(
	built: ChatRunTurnRequest["attachments"] | undefined,
	inline: ConnectorUserTurnInput<ConnectorThreadState>["inlineAttachments"],
): ChatRunTurnRequest["attachments"] | undefined {
	if (!inline || (!inline.userImages.length && !inline.userFiles.length)) {
		return built;
	}
	const userImages = [...(built?.userImages ?? []), ...inline.userImages];
	const userFiles = [...(built?.userFiles ?? []), ...inline.userFiles];
	return {
		...(userImages.length ? { userImages } : {}),
		...(userFiles.length ? { userFiles } : {}),
	};
}

async function postConnectorRuntimeReply<TState extends ConnectorThreadState>(
	thread: Thread<TState>,
	transport: string,
	stream: AsyncIterable<string>,
	postFinalReply?: (text: string) => Promise<void>,
	resolveFallbackText?: () => Promise<string | undefined>,
	hasNonTextReply?: () => boolean,
): Promise<void> {
	if (transport !== "telegram" && !postFinalReply && !resolveFallbackText) {
		const limit = REPLY_PART_LIMITS[transport];
		if (limit) await postStreamInParts(thread, stream, limit);
		else await thread.post(stream);
		return;
	}

	let text = "";
	for await (const chunk of stream) {
		text += chunk;
	}
	if (!text.trim() && hasNonTextReply?.()) {
		return;
	}
	if (!text.trim()) {
		text = (await resolveFallbackText?.())?.trim() || "";
	}
	if (isConnectorIdleReply(text)) {
		return;
	}
	if (resolveFallbackText && !text.trim()) {
		throw new Error("Runtime completed without assistant reply text.");
	}
	if (!text.trim()) {
		// An aborted turn ends with nothing to say; Telegram refuses an empty
		// message, which surfaced as "bridge error: Message text cannot be
		// empty" after every /abort (pandorum, 2026-11-30).
		return;
	}
	if (postFinalReply) {
		await postFinalReply(text);
		return;
	}
	await postConnectorText(thread, transport, text);
}

const CONNECTOR_MEDIA_EXTENSIONS: Readonly<Record<string, string>> = {
	"image/png": "png",
	"image/jpeg": "jpg",
	"image/gif": "gif",
	"image/webp": "webp",
	"audio/mpeg": "mp3",
	"audio/wav": "wav",
	"audio/ogg": "ogg",
	"video/mp4": "mp4",
	"video/webm": "webm",
};

async function postConnectorGeneratedMedia<TState extends ConnectorThreadState>(
	thread: Thread<TState>,
	mediaItems: readonly GeneratedMedia[],
): Promise<void> {
	if (mediaItems.length === 0) {
		return;
	}

	const files: Array<{ data: Buffer; filename: string; mimeType: string }> = [];
	const references: string[] = [];
	for (const [index, media] of mediaItems.entries()) {
		const label = media.name?.trim() || `Generated ${media.modality}`;
		switch (media.source.type) {
			case "base64": {
				const data = Buffer.from(media.source.data, "base64");
				if (data.byteLength === 0) {
					references.push(
						`${label} (${media.mediaType}) could not be attached.`,
					);
					break;
				}
				const extension =
					CONNECTOR_MEDIA_EXTENSIONS[media.mediaType.toLowerCase()] ?? "bin";
				const suppliedName = media.name ? basename(media.name) : "";
				files.push({
					data,
					filename: suppliedName || `generated-${index + 1}.${extension}`,
					mimeType: media.mediaType,
				});
				break;
			}
			case "url":
				references.push(`[${label}](${media.source.url})`);
				break;
			case "artifact":
				references.push(`${label}: artifact ${media.source.artifactId}`);
				break;
		}
	}

	if (files.length === 0 && references.length === 0) {
		return;
	}
	await thread.post({
		markdown: references.length > 0 ? references.join("\n") : "Generated media",
		...(files.length > 0 ? { files } : {}),
	});
}

/**
 * Clears a thread's stale session mapping after the hub reported the mapped
 * session no longer exists, so the next turn starts a fresh session instead of
 * failing forever against a dead session id.
 */
async function forgetStaleThreadSession<
	TState extends ConnectorThreadState,
>(input: {
	thread: Thread<TState>;
	bindingsPath: string;
	baseStartRequest: ChatStartSessionRequest;
	errorLabel: string;
	logger: CliLoggerAdapter;
	transport: string;
	sessionId: string;
}): Promise<boolean> {
	const forgotten = await forgetThreadSession({
		thread: input.thread,
		bindingsPath: input.bindingsPath,
		baseStartRequest: input.baseStartRequest,
		errorLabel: input.errorLabel,
		expectedSessionId: input.sessionId,
	});
	if (!forgotten) {
		return false;
	}
	input.logger.core.log(
		"Connector thread session no longer exists; starting a new session",
		{
			severity: "warn",
			transport: input.transport,
			threadId: input.thread.id,
			channelId: input.thread.channelId,
			sessionId: input.sessionId,
		},
	);
	return true;
}

function applyForcedToolDisable<TState extends ConnectorThreadState>(
	state: TState,
	forceDisableTools: boolean | undefined,
): TState {
	if (!forceDisableTools) {
		return state;
	}
	return {
		...state,
		enableTools: false,
		autoApproveTools: false,
	};
}

export function isConnectorIdleReply(text: string): boolean {
	return text.trim().toLowerCase() === "/idle";
}

function resolveConnectorCommandName(
	text: string,
	botUserName: string | undefined,
): string | undefined {
	const [commandToken = ""] = text.trim().split(/\s+/);
	if (!commandToken.startsWith("/")) {
		return undefined;
	}
	return normalizeCommandName(commandToken.toLowerCase(), botUserName);
}

function getConnectorCommandToken(text: string): string | undefined {
	const [commandToken = ""] = text.trim().split(/\s+/);
	return commandToken.startsWith("/") ? commandToken : undefined;
}

function isConnectorCommandAddressedToThisBot(
	text: string,
	botUserName: string | undefined,
): boolean {
	const commandToken = getConnectorCommandToken(text);
	return commandToken
		? isCommandAddressedToBot(commandToken, botUserName)
		: false;
}

function participantMatchesOwner(
	participantKey: string | undefined,
	ownerParticipantKeys: readonly string[] | undefined,
): boolean {
	const normalizedParticipantKey = participantKey?.trim().toLowerCase();
	if (!normalizedParticipantKey) {
		return false;
	}
	return (ownerParticipantKeys ?? []).some(
		(key) => key.trim().toLowerCase() === normalizedParticipantKey,
	);
}

function formatMuteTargetLabel(target: ConnectorMuteTarget): string {
	return target.participantLabel?.trim() || target.participantKey;
}

function formatMuteTargetList(targets: ConnectorMuteTarget[]): string {
	return targets.map(formatMuteTargetLabel).join(", ");
}

type ConnectorUserTurnInput<TState extends ConnectorThreadState> = {
	/**
	 * The platform delivered it to this bot alone (a Discord slash command):
	 * a command in a shared channel needs no `@bot` then.
	 */
	addressedToBot?: boolean;
	thread: Thread<TState>;
	text: string;
	runtimeText?: string;
	/** Files and pictures sent with the message. */
	attachments?: readonly IncomingAttachment[];
	client: HubSessionClient;
	pendingApprovals: Map<string, PendingConnectorApproval>;
	/**
	 * Questions (ask_question) waiting for this chat's answer, by thread. Set
	 * by a connector that routes typed answers here before its turn queue
	 * (and declares CONNECTOR_QUESTION_CONTRIBUTION); otherwise a question is
	 * refused, since its answer would queue behind the turn asking it.
	 */
	pendingQuestions?: Map<string, PendingConnectorQuestion>;
	baseStartRequest: ChatStartSessionRequest;
	/** Set for a turn on another hub's conversation: how it runs there. */
	peerStartRequest?: ChatStartSessionRequest;
	/** Attachments carried in the request (another hub cannot read this machine's paths). */
	inlineAttachments?: {
		userImages: string[];
		userFiles: Array<{ name: string; content: string }>;
	};
	/**
	 * The start request for a conversation on another profile (`/profile`),
	 * built the way the bot's own is with that profile named. Unset, `/profile`
	 * is not offered.
	 */
	startRequestForProfile?: (
		profile: string,
	) => Promise<ChatStartSessionRequest>;
	/** The saved profiles `/profile` lists. */
	listProfiles?: () => string[];
	explicitSystemPrompt: string | undefined;
	clientId: string;
	logger: CliLoggerAdapter;
	transport: string;
	botUserName?: string;
	ownerParticipantKeys?: string[];
	requestStop: (reason: string) => void;
	bindingsPath: string;
	hookCommand?: string;
	/**
	 * Participant keys this connector serves (`telegram:id:123`), checked in
	 * this process before any hook. Unset leaves the decision to the hook.
	 */
	allowedParticipantKeys?: readonly string[];
	systemRules: string;
	errorLabel: string;
	getSessionMetadata: (
		thread: Thread<TState>,
		clientId: string,
		currentState: TState,
	) => Record<string, unknown>;
	getScheduleDeliveryMetadata?: (
		thread: Thread<TState>,
	) => Record<string, unknown>;
	firstContactMessage?: string | ((currentState: TState) => string | undefined);
	chatCommandHost?: ChatCommandHost;
	/**
	 * How to ping the person this chat serves (Discord's <@id>), for the
	 * approval bell; absent where every bot message notifies anyway.
	 */
	mentionFor?: (state: TState) => string | undefined;
	userInstructionService?: UserInstructionConfigService;
	resolveMuteTarget?: (input: {
		target: string;
		thread: Thread<TState>;
		currentState: TState;
	}) =>
		| Promise<ConnectorMuteTarget | undefined>
		| ConnectorMuteTarget
		| undefined;
	forceDisableTools?: boolean;
	reusedLogMessage: string;
	startedLogMessage?: string;
	messageReceivedLogMessage?: string;
	threadResetLogMessage?: string;
	connectorStopLogMessage?: string;
	onMessageReceived?: (details: {
		threadId: string;
		channelId: string;
		isDM: boolean;
		textLength: number;
		textPreview: string;
	}) => Promise<void>;
	onDescribe?: (
		currentState: TState,
		baseStartRequest: ChatStartSessionRequest,
		thread: Thread<TState>,
	) => Promise<string> | string;
	postFinalReply?: (input: {
		thread: Thread<TState>;
		text: string;
	}) => Promise<void>;
	createEmptyRuntimeReplyResolver?: EmptyRuntimeReplyResolverFactory;
	onReplyCompleted?: (result: {
		sessionId: string;
		threadId: string;
		text: string;
		finishReason?: string;
		iterations?: number;
	}) => Promise<void>;
	onReplyFailed?: (details: {
		sessionId: string;
		threadId: string;
		error: Error;
	}) => Promise<void>;
} & ConnectorTurnCoordination;

/**
 * The start request a conversation builds on: its own profile's when it
 * picked one with `/profile`, else the bot's.
 */
async function startBaseFor<TState extends ConnectorThreadState>(
	input: Pick<
		ConnectorUserTurnInput<TState>,
		"baseStartRequest" | "startRequestForProfile" | "peerStartRequest"
	>,
	state: ConnectorThreadState,
): Promise<ChatStartSessionRequest> {
	// A conversation on another hub runs as it was set up there.
	if (input.peerStartRequest) return input.peerStartRequest;
	const profile = state.profile?.trim();
	return profile && input.startRequestForProfile
		? input.startRequestForProfile(profile)
		: input.baseStartRequest;
}

export async function handleConnectorUserTurn<
	TState extends ConnectorThreadState,
>(input: ConnectorUserTurnInput<TState>): Promise<void> {
	// A picture or file sent without words still starts a turn.
	const resolvedInput =
		input.text.trim() ||
		(input.attachments?.length ? ATTACHMENT_ONLY_TEXT : "");
	if (!resolvedInput) {
		return;
	}
	let runtimeInput = input.runtimeText?.trim() || resolvedInput;
	/** Set by `/new <message>`: after the command, the turn runs with it. */
	let commandPrompt: string | undefined;
	/** `/resume` on a conversation still running: follow it, send nothing. */
	let resumeFollow: string | undefined;

	const initialState = await loadThreadState(
		input.thread,
		input.bindingsPath,
		input.baseStartRequest,
	);
	if (resolvedInput === WINDOW_FOLLOW_RESUME) {
		// Startup, not a person: follow the window conversation this chat was
		// bound to before the bot restarted. Nothing is posted.
		const sessionId = initialState.sessionId?.trim();
		if (initialState.hostedBy === "vscode" && sessionId) {
			const peer = initialState.hubPeer
				? peerHubClient(initialState.hubPeer, input.clientId)
				: undefined;
			if (initialState.hubPeer && !peer) return;
			followWindowConversation(
				peer ? { ...input, client: peer.client } : input,
				sessionId,
				input.turnKey ||
					resolveThreadBindingKey(
						{
							id: input.thread.id,
							channelId: input.thread.channelId,
							isDM: input.thread.isDM,
							participantKey: initialState.participantKey,
						},
						initialState,
					),
			);
		}
		return;
	}
	const allowlisted = input.allowedParticipantKeys?.length
		? input.allowedParticipantKeys.includes(initialState.participantKey ?? "")
		: undefined;
	const authorization =
		allowlisted === false
			? {
					action: "deny" as const,
					message: "You are not authorized to use this bot.",
					reason: "not_on_allowlist",
				}
			: await authorizeConnectorEvent(
					input.hookCommand,
					{
						adapter: input.transport,
						botUserName: input.botUserName,
						request: {
							actor: {
								id: initialState.participantKey || undefined,
								label: initialState.participantLabel || undefined,
								participantKey: initialState.participantKey || undefined,
								participantLabel: initialState.participantLabel || undefined,
							},
							context: {
								source: input.transport,
								sourceEvent: "message.received",
								threadId: input.thread.id,
								channelId: input.thread.channelId,
								isDM: input.thread.isDM,
								sessionId: initialState.sessionId || undefined,
								workspaceRoot:
									initialState.workspaceRoot ||
									input.baseStartRequest.workspaceRoot,
								metadata: {
									botUserName: input.botUserName,
								},
							},
							payload: {
								text: resolvedInput,
								textLength: resolvedInput.length,
								textPreview: truncateConnectorText(resolvedInput),
							},
						},
					},
					input.logger,
				);
	if (authorization.action === "deny") {
		const denialMessage =
			authorization.message?.trim() ||
			"You are not authorized to use this bot.";
		await postConnectorText(input.thread, input.transport, denialMessage);
		await dispatchConnectorHook(
			input.hookCommand,
			{
				adapter: input.transport,
				botUserName: input.botUserName,
				event: "message.denied",
				payload: {
					threadId: input.thread.id,
					channelId: input.thread.channelId,
					isDM: input.thread.isDM,
					participantKey: initialState.participantKey,
					participantLabel: initialState.participantLabel,
					reason: authorization.reason,
					message: denialMessage,
				},
				ts: new Date().toISOString(),
			},
			input.logger,
		);
		input.logger.core.log(
			"Inbound connector event denied by authorization hook",
			{
				transport: input.transport,
				threadId: input.thread.id,
				channelId: input.thread.channelId,
				participantKey: initialState.participantKey,
				reason: authorization.reason,
			},
		);
		return;
	}
	const commandName = resolveConnectorCommandName(
		resolvedInput,
		input.botUserName,
	);
	const isConnectorCommand = commandName !== undefined;
	if (
		isConnectorCommand &&
		!input.thread.isDM &&
		!input.addressedToBot &&
		!isConnectorCommandAddressedToThisBot(resolvedInput, input.botUserName)
	) {
		input.logger.core.log("Unaddressed connector chat command ignored", {
			transport: input.transport,
			threadId: input.thread.id,
			channelId: input.thread.channelId,
			participantKey: initialState.participantKey,
			textPreview: truncateConnectorText(resolvedInput),
		});
		return;
	}
	if (
		isConnectorCommand &&
		input.ownerParticipantKeys?.length &&
		!participantMatchesOwner(
			initialState.participantKey,
			input.ownerParticipantKeys,
		)
	) {
		await postConnectorText(
			input.thread,
			input.transport,
			"Only the connector owner can use slash commands.",
		);
		input.logger.core.log("Non-owner connector chat command denied", {
			transport: input.transport,
			threadId: input.thread.id,
			channelId: input.thread.channelId,
			participantKey: initialState.participantKey,
			ownerParticipantKeys: input.ownerParticipantKeys,
			textPreview: truncateConnectorText(resolvedInput),
		});
		return;
	}
	const turnBindings = readBindings<TState>(input.bindingsPath);
	const threadMuted = isThreadMutedInBindings(turnBindings, input.thread);
	const participantMuted = isParticipantMutedInBindings(
		turnBindings,
		input.thread,
		initialState.participantKey,
	);
	if (
		(threadMuted || participantMuted) &&
		commandName !== "/unmute" &&
		commandName !== "/mute"
	) {
		input.logger.core.log("Muted connector thread message ignored", {
			transport: input.transport,
			threadId: input.thread.id,
			channelId: input.thread.channelId,
			participantKey: initialState.participantKey,
			muteScope: threadMuted ? "thread" : "participant",
			textPreview: truncateConnectorText(resolvedInput),
		});
		return;
	}
	const turnKey =
		input.turnKey ||
		resolveThreadBindingKey(
			{
				id: input.thread.id,
				channelId: input.thread.channelId,
				isDM: input.thread.isDM,
				participantKey: initialState.participantKey,
			},
			initialState,
		);
	const firstContactMessage =
		typeof input.firstContactMessage === "function"
			? input.firstContactMessage(initialState)
			: input.firstContactMessage;
	let initialStateChanged = false;
	if (!initialState.welcomeSentAt && firstContactMessage?.trim()) {
		await postConnectorText(
			input.thread,
			input.transport,
			firstContactMessage.trim(),
		);
		initialState.welcomeSentAt = new Date().toISOString();
		initialStateChanged = true;
	}
	if (initialStateChanged) {
		await persistMergedThreadState(
			input.thread,
			input.bindingsPath,
			initialState,
			input.errorLabel,
		);
	} else {
		persistThreadBinding(
			input.bindingsPath,
			input.thread,
			initialState,
			input.errorLabel,
		);
	}

	const textPreview = truncateConnectorText(resolvedInput);
	const receivedDetails = {
		threadId: input.thread.id,
		channelId: input.thread.channelId,
		isDM: input.thread.isDM,
		textLength: resolvedInput.length,
		textPreview,
	};
	if (input.messageReceivedLogMessage) {
		input.logger.core.log(input.messageReceivedLogMessage, {
			transport: input.transport,
			...receivedDetails,
		});
	}
	await input.onMessageReceived?.(receivedDetails);

	const toolLockCommand = commandName?.match(/^\/(tools|yolo)$/i);
	if (input.forceDisableTools && toolLockCommand) {
		const settingName = toolLockCommand[1]?.toLowerCase();
		await postConnectorText(
			input.thread,
			input.transport,
			`${settingName}=off (disabled by connector startup)`,
		);
		return;
	}

	if (
		await maybeHandleChatCommand(resolvedInput, {
			enabled: true,
			botUserName: input.botUserName,
			requireBotMention: !input.thread.isDM && !input.addressedToBot,
			host: input.chatCommandHost,
			getState: async () => {
				const current = await loadThreadState(
					input.thread,
					input.bindingsPath,
					input.baseStartRequest,
				);
				const effectiveCurrent = applyForcedToolDisable(
					current,
					input.forceDisableTools,
				);
				return {
					enableTools:
						effectiveCurrent.enableTools ?? input.baseStartRequest.enableTools,
					autoApproveTools:
						effectiveCurrent.autoApproveTools ??
						input.baseStartRequest.autoApproveTools === true,
					cwd:
						effectiveCurrent.cwd ||
						input.baseStartRequest.cwd ||
						input.baseStartRequest.workspaceRoot,
					workspaceRoot:
						effectiveCurrent.workspaceRoot ||
						input.baseStartRequest.workspaceRoot,
					toolsLocked: input.forceDisableTools,
					threadMuted: isThreadMutedInBindings(turnBindings, input.thread),
					...(effectiveCurrent.profile
						? { profile: effectiveCurrent.profile }
						: {}),
				};
			},
			setState: async (next: ChatCommandState) => {
				const currentState = await loadThreadState(
					input.thread,
					input.bindingsPath,
					input.baseStartRequest,
				);
				const systemPrompt = await resolveConnectorSystemPrompt({
					cwd: next.cwd,
					base: input.baseStartRequest,
					explicitSystemPrompt: input.explicitSystemPrompt,
					rules: input.systemRules,
				});
				const nextState = {
					...currentState,
					enableTools: input.forceDisableTools ? false : next.enableTools,
					autoApproveTools: input.forceDisableTools
						? false
						: next.autoApproveTools,
					cwd: next.cwd,
					workspaceRoot: next.workspaceRoot,
					profile: next.profile,
					// Kept only for a folder of the thread's own, tied to the model
					// it was written for; otherwise the start request's applies.
					...(next.cwd !== input.baseStartRequest.cwd
						? {
								systemPrompt,
								systemPromptKey: connectorPromptKey(input.baseStartRequest),
							}
						: { systemPrompt: undefined, systemPromptKey: undefined }),
				};
				const effectiveCurrent = applyForcedToolDisable(
					currentState,
					input.forceDisableTools,
				);
				const runtimeConfigChanged =
					(effectiveCurrent.enableTools ??
						input.baseStartRequest.enableTools) !== nextState.enableTools ||
					(effectiveCurrent.autoApproveTools ??
						input.baseStartRequest.autoApproveTools === true) !==
						nextState.autoApproveTools ||
					(effectiveCurrent.cwd || input.baseStartRequest.cwd) !== next.cwd ||
					(effectiveCurrent.workspaceRoot ||
						input.baseStartRequest.workspaceRoot) !== next.workspaceRoot ||
					(effectiveCurrent.systemPrompt ||
						input.baseStartRequest.systemPrompt) !== systemPrompt ||
					(effectiveCurrent.profile ?? "") !== (next.profile ?? "");
				if (runtimeConfigChanged && currentState.sessionId?.trim()) {
					await clearSession({
						thread: input.thread,
						client: input.client,
						bindingsPath: input.bindingsPath,
						baseStartRequest: input.baseStartRequest,
						errorLabel: input.errorLabel,
					});
					nextState.sessionId = undefined;
				}
				await persistMergedThreadState(
					input.thread,
					input.bindingsPath,
					nextState as TState,
					input.errorLabel,
				);
			},
			reply: async (message) => {
				await postConnectorText(input.thread, input.transport, message);
			},
			reset: async () => {
				await clearSession({
					thread: input.thread,
					client: input.client,
					bindingsPath: input.bindingsPath,
					baseStartRequest: input.baseStartRequest,
					errorLabel: input.errorLabel,
				});
				if (input.threadResetLogMessage) {
					input.logger.core.log(input.threadResetLogMessage, {
						transport: input.transport,
						threadId: input.thread.id,
					});
				}
				await dispatchConnectorHook(
					input.hookCommand,
					{
						adapter: input.transport,
						botUserName: input.botUserName,
						event: "session.reset",
						payload: {
							threadId: input.thread.id,
							channelId: input.thread.channelId,
						},
						ts: new Date().toISOString(),
					},
					input.logger,
				);
			},
			abort: async () => {
				// A conversation on another hub is aborted there.
				const via = initialState.hubPeer
					? (peerHubClient(initialState.hubPeer, input.clientId)?.client ??
						input.client)
					: input.client;
				const activeTurn = input.activeTurns?.get(turnKey);
				if (!activeTurn?.sessionId?.trim()) {
					// Not followed here (this hub restarted, say): the bound
					// conversation may still be running where it lives.
					const bound = initialState.sessionId?.trim();
					const row =
						bound && initialState.hostedBy !== "vscode"
							? await via.getSession(bound).catch(() => undefined)
							: undefined;
					if (bound && row && RESUMABLE_RUNNING.has(String(row.status))) {
						await via.abortRuntimeSession(bound);
						await postConnectorText(
							input.thread,
							input.transport,
							"Aborting current task.",
						);
						return;
					}
					await postConnectorText(
						input.thread,
						input.transport,
						"No active task to abort.",
					);
					return;
				}
				if (activeTurn.hostClientId) {
					await abortWindowTurn(via, {
						sessionId: activeTurn.sessionId,
						hostClientId: activeTurn.hostClientId,
					});
				} else {
					await via.abortRuntimeSession(activeTurn.sessionId);
				}
				await postConnectorText(
					input.thread,
					input.transport,
					"Aborting current task.",
				);
			},
			resume: async (args: string) => {
				const state = await loadThreadState(
					input.thread,
					input.bindingsPath,
					input.baseStartRequest,
				);
				const sessionId = state.sessionId?.trim();
				const where = state.hubPeerName ?? "this machine";
				if (!sessionId) {
					await postConnectorText(
						input.thread,
						input.transport,
						"Nothing to resume here: /sessions lists conversations, /use picks one.",
					);
					return;
				}
				if (state.hostedBy === "vscode") {
					commandPrompt = args || RESUME_PROMPT;
					return;
				}
				if (input.activeTurns?.get(turnKey)?.sessionId === sessionId) {
					const pending = input.pendingApprovals.get(input.thread.id);
					if (pending) {
						await postConnectorApprovalPrompt(
							input.thread,
							input.transport,
							pending,
						);
					} else {
						await postConnectorText(
							input.thread,
							input.transport,
							"It is running and followed here already. /abort stops it.",
						);
					}
					return;
				}
				const via = state.hubPeer
					? peerHubClient(state.hubPeer, input.clientId)?.client
					: input.client;
				if (!via) {
					await postConnectorText(
						input.thread,
						input.transport,
						`${where} is not reachable now. /sessions says why.`,
					);
					return;
				}
				const row = await via.getSession(sessionId).catch(() => undefined);
				if (!row) {
					await postConnectorText(
						input.thread,
						input.transport,
						`That conversation is gone on ${where}. /sessions lists the rest.`,
					);
					return;
				}
				if (RESUMABLE_RUNNING.has(String(row.status))) {
					resumeFollow = sessionId;
					await postConnectorText(
						input.thread,
						input.transport,
						`Following it again on ${where}. A waiting approval or question comes back here; /abort stops it.`,
					);
					return;
				}
				commandPrompt = args || RESUME_PROMPT;
			},
			mute: async (commandInput: MuteCommandInput) => {
				const target = commandInput.target?.trim()
					? await input.resolveMuteTarget?.({
							target: commandInput.target,
							thread: input.thread,
							currentState: initialState,
						})
					: undefined;
				if (commandInput.target?.trim() && !target) {
					return `Could not resolve mute target: ${commandInput.target.trim()}`;
				}
				const activeTurns = input.activeTurns
					? Array.from(input.activeTurns.entries()).filter(([key, turn]) =>
							target
								? key === target.participantKey ||
									turn.participantKey === target.participantKey
								: key === turnKey ||
									turn.threadId === input.thread.id ||
									(initialState.sessionId?.trim() &&
										turn.sessionId === initialState.sessionId.trim()),
						)
					: [];
				await Promise.allSettled(
					activeTurns.map(([, turn]) =>
						input.client.abortRuntimeSession(turn.sessionId),
					),
				);
				if (target) {
					setParticipantMuted(
						input.bindingsPath,
						input.thread,
						target,
						true,
						input.errorLabel,
					);
					return `Muted ${formatMuteTargetLabel(target)} in this thread. I will ignore their messages until /unmute ${formatMuteTargetLabel(target)}.`;
				}
				setThreadMuted(
					input.bindingsPath,
					input.thread,
					true,
					input.errorLabel,
				);
				return undefined;
			},
			unmute: async (commandInput: MuteCommandInput) => {
				const target = commandInput.target?.trim()
					? await input.resolveMuteTarget?.({
							target: commandInput.target,
							thread: input.thread,
							currentState: initialState,
						})
					: undefined;
				if (commandInput.target?.trim() && !target) {
					return `Could not resolve unmute target: ${commandInput.target.trim()}`;
				}
				if (target) {
					setParticipantMuted(
						input.bindingsPath,
						input.thread,
						target,
						false,
						input.errorLabel,
					);
					return `Unmuted ${formatMuteTargetLabel(target)} in this thread.`;
				}
				if (!threadMuted) {
					const mutedParticipants = findMutedParticipantsForThread(
						turnBindings,
						input.thread,
					);
					if (mutedParticipants.length > 0) {
						return `No thread-level mute is active. Participant-specific mutes are still active for ${formatMuteTargetList(mutedParticipants)}. Use /unmute <target> to clear one.`;
					}
					return "Thread is not muted.";
				}
				setThreadMuted(
					input.bindingsPath,
					input.thread,
					false,
					input.errorLabel,
				);
				return undefined;
			},
			stop: async () => {
				await clearSession({
					thread: input.thread,
					client: input.client,
					bindingsPath: input.bindingsPath,
					baseStartRequest: input.baseStartRequest,
					errorLabel: input.errorLabel,
				});
				if (input.connectorStopLogMessage) {
					input.logger.core.log(input.connectorStopLogMessage, {
						severity: "warn",
						transport: input.transport,
						threadId: input.thread.id,
					});
				}
				input.requestStop(`${input.transport}_stop_command`);
			},
			...(input.listProfiles && input.startRequestForProfile
				? { listProfiles: input.listProfiles }
				: {}),
			autoApprove: async (args: string) => {
				const current = await loadThreadState(
					input.thread,
					input.bindingsPath,
					input.baseStartRequest,
				);
				const rules = { ...(current.autoApprove ?? {}) };
				const save = async (next: Record<string, number>) => {
					await persistMergedThreadState(
						input.thread,
						input.bindingsPath,
						{
							...current,
							autoApprove: Object.keys(next).length > 0 ? next : undefined,
						} as TState,
						input.errorLabel,
					);
				};
				const [first = "", ...rest] = args.split(/\s+/).filter(Boolean);
				if (first.toLowerCase() === "off") {
					const tool = rest.join(" ");
					if (!tool) {
						await save({});
						return "No tool is auto-approved in this chat any more.";
					}
					if (!(tool in rules)) {
						return `"${tool}" was not auto-approved here.`;
					}
					delete rules[tool];
					await save(rules);
					return `"${tool}" asks for approval again.`;
				}
				if (first) {
					const seconds = parseAutoDelay(rest.join(" ") || "0");
					if (seconds === undefined) {
						return "Usage: /autoapprove <tool> [delay], the delay as 0, 30s, 5m or 1h (at most 1h).";
					}
					rules[first] = seconds;
					await save(rules);
					return `"${first}" is approved ${seconds === 0 ? "without asking" : `after ${describeAutoDelay(seconds)}, unless you deny it,`} in this chat.`;
				}
				const listed = Object.entries(rules);
				if (listed.length === 0) {
					return "No tool is auto-approved in this chat. The Auto-approve… button on an approval adds one; /yolo approves everything.";
				}
				return [
					"Approved without asking in this chat:",
					...listed.map(
						([tool, seconds]) =>
							`• ${tool}: ${seconds === 0 ? "at once" : `after ${describeAutoDelay(seconds)}`}`,
					),
					"/autoapprove off [tool] stops it; /autoapprove <tool> <delay> changes it.",
				].join("\n");
			},
			bell: async (args: string) => {
				const current = await loadThreadState(
					input.thread,
					input.bindingsPath,
					input.baseStartRequest,
				);
				const word = args.toLowerCase();
				const next =
					word === "on"
						? true
						: word === "off"
							? false
							: word === "toggle"
								? !current.bell
								: undefined;
				if (args && next === undefined) {
					return "Usage: /bell [on|off|toggle]";
				}
				if (next !== undefined) {
					await persistMergedThreadState(
						input.thread,
						input.bindingsPath,
						{ ...current, bell: next || undefined } as TState,
						input.errorLabel,
					);
				}
				const on = next ?? current.bell === true;
				if (!on) {
					return "The approval bell is off.";
				}
				return input.mentionFor
					? "The approval bell is on: an approval that needs your answer mentions you, so it notifies you. Auto-approved tools do not ring."
					: "The approval bell is on. Here every message from the bot already notifies you, so it adds nothing.";
			},
			quiet: async (args: string) => {
				const current = await loadThreadState(
					input.thread,
					input.bindingsPath,
					input.baseStartRequest,
				);
				const word = args.toLowerCase();
				const next =
					word === "on"
						? true
						: word === "off"
							? false
							: word === "toggle" || !word
								? !current.quiet
								: undefined;
				if (next === undefined) return "Usage: /quiet [on|off]";
				await persistMergedThreadState(
					input.thread,
					input.bindingsPath,
					{ ...current, quiet: next || undefined } as TState,
					input.errorLabel,
				);
				setChatQuiet(input.thread.id, next);
				return next
					? "Quiet: messages from this conversation arrive without a notification. Approvals and questions still notify. /quiet off to be notified again."
					: "Notifications are back on for this conversation.";
			},
			async newConversation(args: string): Promise<boolean> {
				const current = await loadThreadState(
					input.thread,
					input.bindingsPath,
					input.baseStartRequest,
				);
				// A bare /new where the card is shown opens it (that hub preselected);
				// with a folder or a prompt it stays on that hub.
				if (
					current.hubPeer &&
					args !== NEW_CARD_START_TOKEN &&
					(args || !NEW_CARD_TRANSPORTS.has(input.transport))
				) {
					// On another hub: a fresh conversation there, as the one before
					// was set up (its model, prompt and tools). That one stays there.
					const hubName = current.hubPeerName ?? "the other hub";
					const template = current.peerTemplate ?? current.sessionId?.trim();
					const peer = peerHubClient(current.hubPeer, input.clientId);
					const row =
						template && peer
							? await peer.client.getSession(template).catch(() => undefined)
							: undefined;
					if (!row) {
						await persistMergedThreadState(
							input.thread,
							input.bindingsPath,
							{
								...current,
								sessionId: undefined,
								hostedBy: undefined,
								hubPeer: undefined,
								hubPeerName: undefined,
								peerTemplate: undefined,
								peerCwd: undefined,
							},
							input.errorLabel,
						);
						return false;
					}
					const recorded = row.cwd?.trim() || row.workspaceRoot?.trim() || "";
					if (!fitsPlatform(recorded, peer?.peer.platform)) {
						await postConnectorText(
							input.thread,
							input.transport,
							`The conversation before on ${hubName} has a folder from another machine (${recorded}), so its setup is not copied. /new opens the card to pick one.`,
						);
						return true;
					}
					const folderLike =
						!!args &&
						!/\s/.test(args) &&
						(/[\\/]/.test(args) ||
							/^[.~]/.test(args) ||
							/^[A-Za-z]:/.test(args));
					const base = row.cwd?.trim() || row.workspaceRoot?.trim() || "";
					const folder = folderLike
						? /^([A-Za-z]:[\\/]|\/)/.test(args)
							? args
							: base.includes("\\")
								? win32.join(base, args)
								: posix.join(base, args)
						: undefined;
					await persistMergedThreadState(
						input.thread,
						input.bindingsPath,
						{
							...current,
							sessionId: undefined,
							hostedBy: undefined,
							peerTemplate: template,
							peerCwd: folder ?? current.peerCwd ?? base,
						},
						input.errorLabel,
					);
					const prompt = !folderLike && args ? args : undefined;
					await postConnectorText(
						input.thread,
						input.transport,
						`Fresh conversation on ${hubName} in ${folder ?? current.peerCwd ?? base}, with the model and settings of the one before (which stays there).${prompt ? "" : " Your next message begins it."}`,
					);
					if (prompt) commandPrompt = prompt;
					return true;
				}
				const state = await this.getState();
				const hubFolder = state.cwd;
				// Off another hub: what the hub, a window or a join leave behind.
				const offPeer = {
					hubPeer: undefined,
					hubPeerName: undefined,
					peerTemplate: undefined,
					peerCwd: undefined,
				};
				const boundPeer = current.hubPeer
					? {
							kind: "peer" as const,
							id: current.hubPeer,
							name: current.hubPeerName ?? "another hub",
							template: "",
							cwd: "",
						}
					: undefined;
				const remembered = current.newDefaults;
				const defaults: NewChoices = remembered
					? { ...remembered, ...(boundPeer ? { where: boundPeer } : {}) }
					: {
							where: boundPeer ?? { kind: "hub" },
							...(state.profile ? { profile: state.profile } : {}),
							tools: toolsOf(state),
							...(current.enableSpawn === false ? { agents: false } : {}),
							...(current.enableTeams ? { teams: true } : {}),
							...(current.disabledMcpServers?.length
								? { mcpOff: current.disabledMcpServers }
								: {}),
						};
				const start = async (
					choices: NewChoices,
					prompt: string | undefined,
					card: { message?: { edit(message: unknown): Promise<unknown> } },
				) => {
					const said = (text: string) =>
						card.message
							? settleCardMessage(
									card.message as SentMessage,
									input.transport,
									text,
								)
							: postConnectorText(input.thread, input.transport, text);
					if (choices.where.kind === "join") {
						// The conversation open in a window, as /use binds it: it keeps
						// its own profile and tools, and nothing is reset.
						const { sessionId, label, title } = choices.where;
						const host = await findWindowHost(input.client, sessionId).catch(
							() => undefined,
						);
						if (!host) {
							await said(
								`"${title}" is no longer open in ${label}. /new shows what is open now.`,
							);
							return;
						}
						const fresh = await loadThreadState(
							input.thread,
							input.bindingsPath,
							input.baseStartRequest,
						);
						await persistMergedThreadState(
							input.thread,
							input.bindingsPath,
							{
								...fresh,
								...offPeer,
								sessionId,
								hostedBy: "vscode",
								pendingWindow: undefined,
							} as TState,
							input.errorLabel,
						);
						input.logger.core.log(
							"Connector thread bound to a VS Code window",
							{
								transport: input.transport,
								threadId: input.thread.id,
								sessionId,
								hostClientId: host,
							},
						);
						followWindowConversation(input, sessionId, turnKey);
						await said(
							`Now in "${title}", open in ${label}. Your messages go there, as if typed in its chat, and what happens there shows here.`,
						);
						commandPrompt = prompt;
						return;
					}
					if (choices.where.kind === "peer") {
						// Another hub: bound to it with no conversation yet; the first
						// message starts one there, set up as its latest (the user-turn
						// path reads peerTemplate and peerCwd).
						const { id, name, template, cwd } = choices.where;
						if (!peerHubClient(id, input.clientId)) {
							await said(
								`${name} is not reachable now. /new picks another place.`,
							);
							return;
						}
						const fresh = await loadThreadState(
							input.thread,
							input.bindingsPath,
							input.baseStartRequest,
						);
						await persistMergedThreadState(
							input.thread,
							input.bindingsPath,
							{
								...fresh,
								sessionId: undefined,
								hostedBy: undefined,
								pendingWindow: undefined,
								hubPeer: id,
								hubPeerName: name,
								peerTemplate: template,
								peerCwd: cwd,
								newDefaults: choices,
							} as TState,
							input.errorLabel,
						);
						await said(
							`${prompt ? "Started" : "New conversation ready"}:\n${describeNewChoices(choices, hubFolder)}${prompt ? "" : "\nYour next message begins it."}`,
						);
						commandPrompt = prompt;
						return;
					}
					if (choices.where.kind === "window") {
						const label = choices.where.label;
						const open = (await listWindows(input.client)).some(
							(entry) => entry.label === label,
						);
						if (!open) {
							await said(
								`${label} is not open any more (or Cerebriline's hub link there is down). /new picks another place.`,
							);
							return;
						}
						await this.reset?.();
						const fresh = await loadThreadState(
							input.thread,
							input.bindingsPath,
							input.baseStartRequest,
						);
						await persistMergedThreadState(
							input.thread,
							input.bindingsPath,
							{
								...fresh,
								...offPeer,
								sessionId: undefined,
								hostedBy: undefined,
								pendingWindow: label,
								newDefaults: choices,
							} as TState,
							input.errorLabel,
						);
						await said(
							prompt
								? `Starting a new conversation in ${label}.`
								: `Ready for ${label}. Nothing is open there yet: send your first message here and it starts a new conversation in that window's panel, followed from this chat.`,
						);
						commandPrompt = prompt;
						return;
					}
					await this.setState({
						...state,
						profile: choices.profile,
						enableTools: choices.tools !== "off",
						autoApproveTools: choices.tools === "auto",
					});
					await this.reset?.();
					const fresh = await loadThreadState(
						input.thread,
						input.bindingsPath,
						input.baseStartRequest,
					);
					await persistMergedThreadState(
						input.thread,
						input.bindingsPath,
						{
							...fresh,
							...offPeer,
							hostedBy: undefined,
							pendingWindow: undefined,
							newDefaults: choices,
							enableSpawn: choices.agents !== false,
							enableTeams: choices.teams === true,
							disabledMcpServers: choices.mcpOff?.length
								? choices.mcpOff
								: undefined,
						} as TState,
						input.errorLabel,
					);
					await said(
						`${prompt ? "Started" : "New conversation ready"}:\n${describeNewChoices(choices, hubFolder)}${prompt ? "" : "\nYour next message begins it."}`,
					);
					commandPrompt = prompt;
				};
				if (args === NEW_CARD_START_TOKEN) {
					const draft = takeNewCardDraft(input.thread.id);
					if (!draft) {
						await postConnectorText(
							input.thread,
							input.transport,
							"That card is no longer open. /new opens a new one.",
						);
						return true;
					}
					await start(draft.choices, undefined, draft);
					return true;
				}
				if (args) {
					// A folder keeps the plain command's meaning: a conversation there.
					const looksLikePath =
						!/\s/.test(args) &&
						(/[\\/]/.test(args) || /^[.~]/.test(args) || isAbsolute(args));
					const isDirectory = (() => {
						try {
							return statSync(resolve(hubFolder, args)).isDirectory();
						} catch {
							return false;
						}
					})();
					if (isDirectory || looksLikePath) {
						return false;
					}
					await start(defaults, args, {});
					return true;
				}
				if (!NEW_CARD_TRANSPORTS.has(input.transport)) {
					return false;
				}
				const draft = createNewCardDraft(input.thread.id, {
					choices: defaults,
					windows: (await listWindows(input.client)).map(
						(entry) => entry.label,
					),
					joinable: (await listWindowSessions(input.client))
						.filter((row) => row.status !== "closed")
						.map((row) => ({
							sessionId: row.sessionId,
							label: row.host ?? "VS Code",
							title:
								(typeof row.metadata?.title === "string" &&
									row.metadata.title) ||
								"untitled",
							running: row.status === "running" || row.status === "waiting",
						})),
					peers: await newCardPeers(input.clientId, current),
					profiles: input.listProfiles ? await input.listProfiles() : [],
					mcpServers: listEnabledMcpServers(),
					hubFolder,
				});
				const message = await input.thread.post(renderNewCard(draft) as never);
				if (message) attachNewCardMessage(input.thread.id, message);
				return true;
			},
			describe: async () => {
				const current = await loadThreadState(
					input.thread,
					input.bindingsPath,
					input.baseStartRequest,
				);
				const effectiveCurrent = applyForcedToolDisable(
					current,
					input.forceDisableTools,
				);
				if (input.onDescribe) {
					return input.onDescribe(
						effectiveCurrent,
						input.baseStartRequest,
						input.thread,
					);
				}
				return [
					`threadId=${input.thread.id}`,
					`channelId=${input.thread.channelId}`,
					`deliveryAdapter=${input.transport}`,
					`deliveryThread=${input.thread.id}`,
					`deliveryBindingKey=${input.thread.id}`,
					...(input.botUserName
						? [`deliveryUserName=${input.botUserName}`]
						: []),
					...(effectiveCurrent.participantLabel
						? [`participant=${effectiveCurrent.participantLabel}`]
						: []),
					...(effectiveCurrent.participantKey
						? [`participantKey=${effectiveCurrent.participantKey}`]
						: []),
					`isDM=${input.thread.isDM ? "true" : "false"}`,
					`tools=${effectiveCurrent.enableTools ? "on" : "off"}`,
					`yolo=${effectiveCurrent.autoApproveTools ? "on" : "off"}`,
					`muted=${threadMuted ? "true" : "false"}`,
					`cwd=${effectiveCurrent.cwd || input.baseStartRequest.cwd}`,
					`workspaceRoot=${effectiveCurrent.workspaceRoot || input.baseStartRequest.workspaceRoot}`,
				].join("\n");
			},
			listSessions: async () => {
				const current = await loadThreadState(
					input.thread,
					input.bindingsPath,
					input.baseStartRequest,
				);
				const peers = await listPeerSessions(input.clientId);
				const rows = [
					...mergeListedSessions(
						await input.client.listSessions({ limit: 100 }),
						await listWindowSessions(input.client),
					),
					...peers.rows,
				];
				const listing = formatSessionListing(
					rows,
					current.sessionId?.trim(),
					Date.now(),
				);
				return peers.unreachable.length
					? `${listing}\nNot listed: ${peers.unreachable.join("; ")}.`
					: listing;
			},
			useSession: async (reference) => {
				const rows = [
					...mergeListedSessions(
						await input.client.listSessions({ limit: 100 }),
						await listWindowSessions(input.client),
					),
					...(await listPeerSessions(input.clientId)).rows,
				];
				const picked = pickListedSession(rows, reference);
				if ("error" in picked) {
					return picked.error;
				}
				const current = await loadThreadState(
					input.thread,
					input.bindingsPath,
					input.baseStartRequest,
				);
				const peerHub = picked.session.hubPeer;
				const via = peerHub
					? peerHubClient(peerHub.id, input.clientId)?.client
					: input.client;
				if (!via) {
					return `${peerHub?.name ?? "That hub"} is not paired any more.`;
				}
				const onPeer = {
					...(peerHub
						? { hubPeer: peerHub.id, hubPeerName: peerHub.name }
						: { hubPeer: undefined, hubPeerName: undefined }),
					peerTemplate: undefined,
					peerCwd: undefined,
				};
				if (picked.session.hostClientId) {
					if (picked.session.status === "closed") {
						// In a window's history: shown in that window again first.
						try {
							await openInWindow(via, {
								sessionId: picked.session.sessionId,
								hostClientId: picked.session.hostClientId,
							});
						} catch (error) {
							return `Could not reopen it in ${picked.session.host ?? "VS Code"}: ${error instanceof Error ? error.message : String(error)}`;
						}
					}
					// Open in a VS Code window: the window keeps its own folder.
					await persistMergedThreadState(
						input.thread,
						input.bindingsPath,
						{
							...current,
							sessionId: picked.session.sessionId,
							hostedBy: "vscode",
							...onPeer,
						} as TState,
						input.errorLabel,
					);
					input.logger.core.log("Connector thread bound to a VS Code window", {
						transport: input.transport,
						threadId: input.thread.id,
						sessionId: picked.session.sessionId,
						hostClientId: picked.session.hostClientId,
					});
					// Turns begun at the desk are reported here too.
					followWindowConversation(
						{ ...input, client: via },
						picked.session.sessionId,
						turnKey,
					);
					return describeBinding(picked.session);
				}
				// Rebinding leaves the conversation this chat was in running: it
				// stays on the hub and /use takes it back.
				const cwd =
					picked.session.cwd?.trim() ||
					picked.session.workspaceRoot?.trim() ||
					current.cwd;
				await persistMergedThreadState(
					input.thread,
					input.bindingsPath,
					{
						...current,
						sessionId: picked.session.sessionId,
						hostedBy: undefined,
						...onPeer,
						...(cwd ? { cwd } : {}),
						...(picked.session.workspaceRoot?.trim()
							? { workspaceRoot: picked.session.workspaceRoot.trim() }
							: {}),
					} as TState,
					input.errorLabel,
				);
				input.logger.core.log("Connector thread bound to a listed session", {
					transport: input.transport,
					threadId: input.thread.id,
					sessionId: picked.session.sessionId,
				});
				return describeBinding(picked.session);
			},
			status: async () => {
				const current = await loadThreadState(
					input.thread,
					input.bindingsPath,
					input.baseStartRequest,
				);
				const effectiveCurrent = applyForcedToolDisable(
					current,
					input.forceDisableTools,
				);
				const sessionId = current.sessionId?.trim();
				const row = sessionId
					? await input.client.getSession(sessionId).catch(() => undefined)
					: undefined;
				// The conversation's own profile when it picked one; a profile
				// that no longer exists still says so here rather than failing.
				const base = await startBaseFor(input, effectiveCurrent).catch(
					() => input.baseStartRequest,
				);
				const readOnly = base.toolPolicies?.["*"]?.enabled === false;
				const autoApprove =
					effectiveCurrent.autoApproveTools ?? base.autoApproveTools === true;
				const provider =
					typeof row?.metadata?.provider === "string"
						? row.metadata.provider
						: base.provider;
				const model =
					typeof row?.metadata?.model === "string"
						? row.metadata.model
						: base.model;
				const title =
					typeof row?.metadata?.title === "string"
						? row.metadata.title
						: undefined;
				return [
					`model: ${provider} / ${model}`,
					`profile: ${effectiveCurrent.profile ? `"${effectiveCurrent.profile}" (this chat)` : "the bot's own"}`,
					`approvals: ${readOnly ? "read-only" : autoApprove ? "auto (yolo on)" : "ask"}`,
					`tools: ${effectiveCurrent.enableTools === false ? "off" : "on"}`,
					`folder: ${effectiveCurrent.cwd || base.cwd || base.workspaceRoot}`,
					sessionId
						? `conversation: ${title ? `"${title}" · ` : ""}${row?.status ?? "not on the hub"}`
						: "conversation: none yet; your next message starts one",
				].join("\n");
			},
			schedule: {
				create: async ({ name, cronPattern, prompt }) => {
					const current = await loadThreadState(
						input.thread,
						input.bindingsPath,
						input.baseStartRequest,
					);
					const effectiveCurrent = applyForcedToolDisable(
						current,
						input.forceDisableTools,
					);
					const config = buildThreadStartRequest(
						await startBaseFor(input, effectiveCurrent),
						effectiveCurrent,
					);
					const metadata = {
						delivery: {
							adapter: input.transport,
							threadId: input.thread.id,
							bindingKey: input.thread.id,
							...(current.participantKey
								? { participantKey: current.participantKey }
								: {}),
							...(current.participantLabel
								? { participantLabel: current.participantLabel }
								: {}),
							...(input.botUserName ? { userName: input.botUserName } : {}),
							...(input.getScheduleDeliveryMetadata?.(input.thread) ?? {}),
						},
					};
					const created = await input.client.createSchedule({
						name,
						cronPattern,
						prompt,
						provider: config.provider,
						model: config.model,
						mode: config.mode,
						workspaceRoot: config.workspaceRoot,
						cwd: config.cwd,
						systemPrompt: config.systemPrompt,
						metadata,
						runtimeOptions: {
							enableTools: config.enableTools,
							enableSpawn: config.enableSpawn,
							enableTeams: config.enableTeams,
							autoApproveTools: config.autoApproveTools,
						},
					});
					if (!created) {
						return "Failed to create schedule.";
					}
					return [
						`Scheduled "${created.name}".`,
						`id=${created.scheduleId}`,
						`cron=${created.cronPattern}`,
						`nextRunAt=${created.nextRunAt || "pending"}`,
					].join("\n");
				},
				list: async () => {
					const schedules = await input.client.listSchedules({ limit: 200 });
					const matching = schedules.filter((schedule) => {
						const delivery = schedule.metadata?.delivery;
						const deliveryRecord =
							delivery &&
							typeof delivery === "object" &&
							!Array.isArray(delivery)
								? (delivery as Record<string, unknown>)
								: undefined;
						return (
							deliveryRecord?.adapter === input.transport &&
							deliveryRecord.threadId === input.thread.id
						);
					});
					if (matching.length === 0) {
						return "No schedules are targeting this thread.";
					}
					return matching
						.map((schedule) =>
							[
								`${schedule.scheduleId} ${schedule.enabled ? "[enabled]" : "[disabled]"}`,
								`name=${schedule.name}`,
								`cron=${schedule.cronPattern}`,
								`nextRunAt=${schedule.nextRunAt || "pending"}`,
							].join("\n"),
						)
						.join("\n\n");
				},
				trigger: async (scheduleId) => {
					const execution = await input.client.triggerScheduleNow(scheduleId);
					if (!execution) {
						return `Schedule not found: ${scheduleId}`;
					}
					return [
						`Triggered schedule ${scheduleId}.`,
						`executionId=${execution.executionId}`,
						`status=${execution.status}`,
					].join("\n");
				},
				delete: async (scheduleId) => {
					const deleted = await input.client.deleteSchedule(scheduleId);
					return deleted
						? `Deleted schedule ${scheduleId}.`
						: `Schedule not found: ${scheduleId}`;
				},
			},
		})
	) {
		if (commandPrompt === undefined && resumeFollow === undefined) {
			return;
		}
		// `/new <message>`: the conversation is set up; the message starts it.
		runtimeInput = commandPrompt ?? "";
	}

	const currentState = await loadThreadState(
		input.thread,
		input.bindingsPath,
		input.baseStartRequest,
	);
	if (currentState.hubPeer) {
		// A conversation on another hub: its turn, approvals and questions go
		// through that hub's client.
		const peer = peerHubClient(currentState.hubPeer, input.clientId);
		if (!peer) {
			await postConnectorText(
				input.thread,
				input.transport,
				`${currentState.hubPeerName ?? "The hub"} this chat was on is not paired any more. /sessions lists what you can reach.`,
			);
			return;
		}
		const sessionId = currentState.sessionId?.trim();
		// After /new there: the conversation before gives the settings.
		const reference = sessionId || currentState.peerTemplate;
		const found = reference
			? await peerStartRequest(peer.client, reference, input.baseStartRequest)
			: undefined;
		const peerCwd = !sessionId ? currentState.peerCwd : undefined;
		const peerBase =
			found && peerCwd
				? { ...found, cwd: peerCwd, workspaceRoot: peerCwd }
				: found;
		if (!peerBase && currentState.hostedBy !== "vscode") {
			await persistMergedThreadState(
				input.thread,
				input.bindingsPath,
				{
					...currentState,
					sessionId: undefined,
					hubPeer: undefined,
					hubPeerName: undefined,
				},
				input.errorLabel,
			);
			await postConnectorText(
				input.thread,
				input.transport,
				`That conversation is gone on ${peer.peer.name}. This chat is back on this machine: /sessions lists the rest.`,
			);
			return;
		}
		input = {
			...input,
			client: peer.client,
			...(peerBase ? { peerStartRequest: peerBase } : {}),
		};
	}
	if (resumeFollow) {
		// Subscribing again makes the hub re-send what waits for this chat (an
		// approval, a question); the turn ends when the conversation stops running.
		const sessionId = resumeFollow;
		const client = input.client;
		await runConnectorRuntimeTurn({
			input,
			sessionId,
			request: {
				config: input.baseStartRequest,
				prompt: "",
			} as ChatRunTurnRequest,
			currentState,
			turnKey,
			runTurn: () => waitWhileRunning(client, sessionId),
		});
		return;
	}
	const toWindow = Boolean(
		currentState.pendingWindow ||
			(currentState.hostedBy === "vscode" && currentState.sessionId?.trim()),
	);
	let windowFiles: { images: string[]; files: string[] } | undefined;
	if (input.attachments?.length) {
		const { saved, skipped } = await saveAttachments(
			input.attachments,
			attachmentDir(dirname(input.bindingsPath), input.thread.id),
		);
		if (skipped.length > 0) {
			await postConnectorText(
				input.thread,
				input.transport,
				`Not passed on: ${skipped.join(", ")}.`,
			);
		}
		if (saved.length > 0) {
			if (currentState.hubPeer) {
				// Another hub: carried in the request, not as paths of this machine.
				const inline = inlineAttachments(saved);
				const skipped = [...inline.skipped];
				if (toWindow) {
					windowFiles = { images: inline.userImages, files: [] };
					skipped.push(...inline.userFiles.map((f) => f.name));
				} else {
					input = {
						...input,
						inlineAttachments: {
							userImages: inline.userImages,
							userFiles: inline.userFiles,
						},
					};
				}
				if (skipped.length > 0) {
					await postConnectorText(
						input.thread,
						input.transport,
						`Not passed to ${currentState.hubPeerName ?? "the other hub"}: ${skipped.join(", ")} (${toWindow ? "a window there gets pictures only" : "binary, or over 512 KB"}).`,
					);
				}
			} else if (toWindow) {
				windowFiles = windowAttachments(saved);
			} else {
				runtimeInput = `${runtimeInput}\n\n${attachmentMentions(saved)}`;
			}
		} else if (!input.text.trim()) {
			return;
		}
	}
	if (currentState.pendingWindow) {
		await runFreshWindowTurn({
			input,
			runtimeInput,
			turnKey,
			currentState,
			label: currentState.pendingWindow,
			...(windowFiles ? { windowFiles } : {}),
		});
		return;
	}
	if (currentState.hostedBy === "vscode" && currentState.sessionId?.trim()) {
		await runWindowTurn({
			input,
			runtimeInput,
			turnKey,
			currentState,
			sessionId: currentState.sessionId.trim(),
			...(windowFiles ? { windowFiles } : {}),
		});
		return;
	}
	const effectiveCurrentState = applyForcedToolDisable(
		currentState,
		input.forceDisableTools,
	);
	const startRequest = buildThreadStartRequest(
		await startBaseFor(input, effectiveCurrentState),
		effectiveCurrentState,
	);
	const keyedActiveTurn = input.activeTurns?.get(turnKey);
	const activeTurnEntry = keyedActiveTurn
		? ([turnKey, keyedActiveTurn] as const)
		: input.activeTurns && currentState.sessionId?.trim()
			? Array.from(input.activeTurns.entries()).find(
					([, turn]) =>
						turn.sessionId === currentState.sessionId?.trim() &&
						turn.threadId === input.thread.id,
				)
			: undefined;
	if (activeTurnEntry?.[1].sessionId?.trim()) {
		const [activeTurnKey, activeTurn] = activeTurnEntry;
		const { prompt, userImages, userFiles } = await buildUserInputMessage(
			runtimeInput,
			input.userInstructionService,
			{ mode: startRequest.mode },
		);
		try {
			await input.client.sendRuntimeSession(
				activeTurn.sessionId,
				{
					config: startRequest,
					prompt,
					attachments: withInline(
						buildAttachments({ userImages, userFiles }),
						input.inlineAttachments,
					),
					delivery: "steer",
				},
				{ timeoutMs: null },
			);
		} catch (error) {
			if (!isUnusableSessionError(error)) {
				throw error;
			}
			// The tracked turn points at a session that can no longer serve it —
			// the hub does not know it, or its runtime is stuck on a run that never
			// drained.
			// Remove only the entry we attempted to steer, then route recovery
			// through the normal per-thread queue. Concurrent messages that saw
			// the same stale turn will line up behind this one instead of creating
			// independent replacement sessions.
			if (input.activeTurns?.get(activeTurnKey) === activeTurn) {
				input.activeTurns.delete(activeTurnKey);
			}
			const enqueueTurn = input.enqueueTurn;
			if (!enqueueTurn) {
				throw new Error(
					"Active connector turns require a per-thread turn queue",
				);
			}
			await enqueueTurn(() =>
				runConnectorRuntimeTurnWithRecovery({
					input,
					runtimeInput,
					turnKey,
					staleSessionId: activeTurn.sessionId,
				}),
			);
			return;
		}
		// No acknowledgement: the follow-up is handed to the running session and its
		// effect shows up in the answer. Announcing it added a line to every thread
		// and overstated what happens, since the prompt is queued for the session
		// rather than injected into the loop already running.
		return;
	}

	await runConnectorRuntimeTurnWithRecovery({
		input,
		runtimeInput,
		turnKey,
		currentState,
	});
}

/**
 * Runs a queued connector turn, replacing a stale session mapping at most once
 * before replaying the user's input.
 */
async function runConnectorRuntimeTurnWithRecovery<
	TState extends ConnectorThreadState,
>(params: {
	input: ConnectorUserTurnInput<TState>;
	runtimeInput: string;
	turnKey: string;
	currentState?: TState;
	staleSessionId?: string;
}): Promise<void> {
	const { input, runtimeInput, turnKey } = params;
	const currentState =
		params.currentState ??
		(await loadThreadState(
			input.thread,
			input.bindingsPath,
			input.baseStartRequest,
		));
	const effectiveCurrentState = applyForcedToolDisable(
		currentState,
		input.forceDisableTools,
	);
	const startRequest = buildThreadStartRequest(
		await startBaseFor(input, effectiveCurrentState),
		effectiveCurrentState,
	);
	const { prompt, userImages, userFiles } = await buildUserInputMessage(
		runtimeInput,
		input.userInstructionService,
		{ mode: startRequest.mode },
	);
	const request: ChatRunTurnRequest = {
		config: startRequest,
		prompt,
		attachments: withInline(
			buildAttachments({ userImages, userFiles }),
			input.inlineAttachments,
		),
	};
	if (params.staleSessionId) {
		await forgetStaleThreadSession({
			thread: input.thread,
			bindingsPath: input.bindingsPath,
			baseStartRequest: input.baseStartRequest,
			errorLabel: input.errorLabel,
			logger: input.logger,
			transport: input.transport,
			sessionId: params.staleSessionId,
		});
	}
	// A thread binding can outlive its runtime session (hub restart, session
	// deletion, retention cleanup). When that happens the turn fails with
	// `session_not_found`; drop the stale mapping and replay the turn once
	// against a brand new session instead of wedging the thread forever.
	const resolveSessionId = () =>
		getOrCreateSessionId({
			thread: input.thread,
			client: input.client,
			startRequest,
			logger: input.logger,
			clientId: input.clientId,
			transport: input.transport,
			bindingsPath: input.bindingsPath,
			errorLabel: input.errorLabel,
			hookCommand: input.hookCommand,
			hookBotUserName: input.botUserName,
			sessionMetadata: input.getSessionMetadata(
				input.thread,
				input.clientId,
				currentState,
			),
			reusedLogMessage: input.reusedLogMessage,
			startedLogMessage: input.startedLogMessage,
			// Another hub's finished conversation goes on with its history.
			carryHistory: Boolean(currentState.hubPeer),
		});
	let sessionId = await resolveSessionId();
	let allowStaleSessionRetry = params.staleSessionId === undefined;
	for (;;) {
		try {
			await runConnectorRuntimeTurn({
				input,
				sessionId,
				request,
				currentState,
				turnKey,
			});
			break;
		} catch (error) {
			if (!allowStaleSessionRetry || !isUnusableSessionError(error)) {
				throw error;
			}
			if (currentState.hubPeer) {
				// Another hub's conversation is never replaced by one started
				// with this machine's settings.
				await persistMergedThreadState(
					input.thread,
					input.bindingsPath,
					{
						...currentState,
						sessionId: undefined,
						hubPeer: undefined,
						hubPeerName: undefined,
					},
					input.errorLabel,
				);
				await postConnectorText(
					input.thread,
					input.transport,
					`That conversation is gone on ${currentState.hubPeerName ?? "the other hub"}. This chat is back on this machine: /sessions lists the rest.`,
				);
				return;
			}
			allowStaleSessionRetry = false;
			await forgetStaleThreadSession({
				thread: input.thread,
				bindingsPath: input.bindingsPath,
				baseStartRequest: input.baseStartRequest,
				errorLabel: input.errorLabel,
				logger: input.logger,
				transport: input.transport,
				sessionId,
			});
			sessionId = await resolveSessionId();
		}
	}

	await persistMergedThreadState(
		input.thread,
		input.bindingsPath,
		{
			...currentState,
			sessionId,
		},
		input.errorLabel,
	);
}

/**
 * Runs a single connector turn against an already-resolved session and streams
 * the reply back into the thread.
 */
/**
 * A message for a conversation open in a VS Code window: sent to the window,
 * which runs it as if typed in its chat. While a turn of it runs, the window
 * queues the message, as its chat does.
 */
/**
 * The first message of a conversation the /new card put in a VS Code
 * window: the window begins it in its panel, the chat is bound to it, and
 * the turn is reported here as any window turn is.
 */
async function runFreshWindowTurn<TState extends ConnectorThreadState>(params: {
	input: ConnectorUserTurnInput<TState>;
	runtimeInput: string;
	turnKey: string;
	currentState: TState;
	label: string;
	windowFiles?: { images: string[]; files: string[] };
}): Promise<void> {
	const { input, runtimeInput, turnKey, currentState, label } = params;
	const window = (await listWindows(input.client)).find(
		(entry) => entry.label === label,
	);
	const unbind = () =>
		persistMergedThreadState(
			input.thread,
			input.bindingsPath,
			{ ...currentState, pendingWindow: undefined } as TState,
			input.errorLabel,
		);
	if (!window) {
		await unbind();
		await postConnectorText(
			input.thread,
			input.transport,
			`${label} is not open any more. Your message was not sent; /new picks another place.`,
		);
		return;
	}
	let started: Awaited<ReturnType<typeof startInWindow>>;
	try {
		started = await startInWindow(input.client, {
			sessionId: `new-${currentState.sessionId ?? "conversation"}`,
			hostClientId: window.clientId,
			prompt: runtimeInput,
			requesterClientId: input.clientId,
			fresh: true,
			...params.windowFiles,
		});
	} catch (error) {
		await postConnectorText(
			input.thread,
			input.transport,
			`Not started in ${label}: ${error instanceof Error ? error.message : String(error)}`,
		);
		return;
	}
	const sessionId = started.sessionId;
	const turnId = started.turnId;
	if (!sessionId || !turnId) {
		await postConnectorText(
			input.thread,
			input.transport,
			`Not started in ${label}: the window did not say which conversation it began.`,
		);
		return;
	}
	const bound = {
		...currentState,
		sessionId,
		hostedBy: "vscode",
		pendingWindow: undefined,
	} as TState;
	await persistMergedThreadState(
		input.thread,
		input.bindingsPath,
		bound,
		input.errorLabel,
	);
	input.logger.core.log(
		"Connector started a conversation in a VS Code window",
		{
			transport: input.transport,
			threadId: input.thread.id,
			sessionId,
			hostClientId: window.clientId,
		},
	);
	followWindowConversation(input, sessionId, turnKey);
	await runConnectorRuntimeTurn({
		input,
		sessionId,
		request: {
			config: input.baseStartRequest,
			prompt: runtimeInput,
		} as ChatRunTurnRequest,
		currentState: bound,
		turnKey,
		hostClientId: window.clientId,
		runTurn: () =>
			attachWindowTurn(input.client, {
				sessionId,
				hostClientId: window.clientId,
				turnId,
			}),
	});
}

async function runWindowTurn<TState extends ConnectorThreadState>(params: {
	input: ConnectorUserTurnInput<TState>;
	runtimeInput: string;
	turnKey: string;
	currentState: TState;
	sessionId: string;
	windowFiles?: { images: string[]; files: string[] };
}): Promise<void> {
	const { input, runtimeInput, turnKey, currentState, sessionId } = params;
	// Not open in any window: reopened from a window's history when one has it.
	let host: Awaited<ReturnType<typeof ensureWindowHost>>;
	try {
		host = await ensureWindowHost(input.client, sessionId);
	} catch (error) {
		await postConnectorText(
			input.thread,
			input.transport,
			`Your message was not sent: the conversation is not open in its VS Code window and could not be reopened (${error instanceof Error ? error.message : String(error)}).`,
		);
		return;
	}
	if (!host) {
		await postConnectorText(input.thread, input.transport, WINDOW_CLOSED_TEXT);
		return;
	}
	const hostClientId = host.hostClientId;
	if (host.reopened) {
		await postConnectorText(
			input.thread,
			input.transport,
			`🖥 Reopened the conversation in ${host.reopened}.`,
		);
	}
	followWindowConversation(input, sessionId, turnKey);
	const running = Array.from(input.activeTurns?.values() ?? []).some(
		(turn) => turn.sessionId === sessionId,
	);
	const send = () =>
		sendToWindow(input.client, {
			sessionId,
			hostClientId,
			prompt: runtimeInput,
			requesterClientId: input.clientId,
			...params.windowFiles,
		});
	if (running) {
		await send();
		return;
	}
	await runConnectorRuntimeTurn({
		input,
		sessionId,
		request: {
			config: input.baseStartRequest,
			prompt: runtimeInput,
		} as ChatRunTurnRequest,
		currentState,
		turnKey,
		hostClientId,
		runTurn: send,
	});
}

/**
 * The text an adapter sends through its turn path at startup for each chat
 * bound to a window conversation (`windowBoundThreads`): it re-arms the
 * follow loop and does nothing else. No person can type it.
 */
export const WINDOW_FOLLOW_RESUME = "\u0000resume-window-follow";

/** The saved threads of chats bound to a window conversation, one per thread. */
export function windowBoundThreads(bindingsPath: string): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const binding of Object.values(readBindings(bindingsPath))) {
		const state = binding.state as ConnectorThreadState | undefined;
		if (
			state?.hostedBy !== "vscode" ||
			!state.sessionId?.trim() ||
			!binding.serializedThread?.trim() ||
			seen.has(binding.serializedThread)
		) {
			continue;
		}
		seen.add(binding.serializedThread);
		out.push(binding.serializedThread);
	}
	return out;
}

/**
 * The chats following a VS Code window's conversation, by thread: each one
 * runs a loop that waits for a turn begun at the desk and reports it here,
 * so a chat bound with /use shows what happens in that conversation while
 * the user is away from the desk. A loop ends when the chat is bound to
 * something else, when the window moves to another conversation or stays
 * gone for two minutes, or when a newer loop takes over.
 */
const windowFollows = new Map<
	string,
	{ sessionId: string; generation: number }
>();
let windowFollowGeneration = 0;
const WINDOW_FOLLOW_RETRY_MS = 10_000;
const WINDOW_FOLLOW_MAX_MISSES = 12;

function followWindowConversation<TState extends ConnectorThreadState>(
	input: ConnectorUserTurnInput<TState>,
	sessionId: string,
	turnKey: string,
): void {
	const key = input.thread.id;
	if (windowFollows.get(key)?.sessionId === sessionId) {
		return;
	}
	const generation = ++windowFollowGeneration;
	windowFollows.set(key, { sessionId, generation });
	void followWindowLoop(
		input,
		sessionId,
		turnKey,
		() => windowFollows.get(key)?.generation === generation,
	)
		.catch((error) =>
			input.logger.core.log("Following the VS Code window stopped", {
				severity: "warn",
				transport: input.transport,
				threadId: key,
				sessionId,
				error: error instanceof Error ? error.message : String(error),
			}),
		)
		.finally(() => {
			if (windowFollows.get(key)?.generation === generation) {
				windowFollows.delete(key);
			}
		});
}

async function followWindowLoop<TState extends ConnectorThreadState>(
	input: ConnectorUserTurnInput<TState>,
	sessionId: string,
	turnKey: string,
	alive: () => boolean,
): Promise<void> {
	const pause = () =>
		new Promise((resolve) => setTimeout(resolve, WINDOW_FOLLOW_RETRY_MS));
	let misses = 0;
	let quickTurns = 0;
	while (alive()) {
		const state = await loadThreadState(
			input.thread,
			input.bindingsPath,
			input.baseStartRequest,
		);
		if (state.hostedBy !== "vscode" || state.sessionId?.trim() !== sessionId) {
			return;
		}
		const hostClientId = await findWindowHost(input.client, sessionId).catch(
			() => undefined,
		);
		if (!hostClientId) {
			// Closed, or reloading: a reloaded window rejoins under a new id.
			if (++misses > WINDOW_FOLLOW_MAX_MISSES) return;
			await pause();
			continue;
		}
		misses = 0;
		let reply: Awaited<ReturnType<typeof watchWindow>>;
		try {
			reply = await watchWindow(input.client, {
				sessionId,
				hostClientId,
				requesterClientId: input.clientId,
			});
		} catch {
			// The window went away while waiting; look for it again.
			await pause();
			continue;
		}
		if (!alive() || reply.replaced) {
			return;
		}
		if (reply.closed) {
			await postConnectorText(input.thread, input.transport, WINDOW_MOVED_TEXT);
			return;
		}
		if (!reply.started || !reply.turnId) {
			await pause();
			continue;
		}
		const turnId = reply.turnId;
		const prompt = reply.prompt?.trim() ?? "";
		const quoted = prompt.length > 600 ? `${prompt.slice(0, 599)}…` : prompt;
		input.logger.core.log("Following a turn begun in the VS Code window", {
			transport: input.transport,
			threadId: input.thread.id,
			sessionId,
			joined: reply.joined === true,
		});
		await postConnectorText(
			input.thread,
			input.transport,
			reply.joined
				? `🖥 A task is running at the desk${quoted ? ` (last message: ${quoted})` : ""}. Following it from here.`
				: quoted
					? `🖥 At the desk: ${quoted}`
					: "🖥 A task started at the desk.",
		);
		const began = Date.now();
		await runConnectorRuntimeTurn({
			input,
			sessionId,
			request: {
				config: input.baseStartRequest,
				prompt,
			} as ChatRunTurnRequest,
			currentState: state,
			turnKey,
			hostClientId,
			runTurn: () =>
				attachWindowTurn(input.client, { sessionId, hostClientId, turnId }),
		});
		// A turn over at once is a window with nothing to follow: never a loop.
		if (Date.now() - began < WINDOW_FOLLOW_RETRY_MS) {
			if (++quickTurns >= 3) {
				input.logger.core.log(
					"Stopped following: the window's turns end at once",
					{
						severity: "warn",
						transport: input.transport,
						threadId: input.thread.id,
						sessionId,
					},
				);
				return;
			}
			await pause();
		} else {
			quickTurns = 0;
		}
	}
}

async function runConnectorRuntimeTurn<
	TState extends ConnectorThreadState,
>(params: {
	input: ConnectorUserTurnInput<TState>;
	sessionId: string;
	request: ChatRunTurnRequest;
	currentState: TState;
	turnKey: string;
	/** Set for a conversation open in a VS Code window. */
	hostClientId?: string;
	runTurn?: () => ReturnType<typeof sendToWindow>;
}): Promise<void> {
	const { input, sessionId, request, currentState, turnKey } = params;
	const resolveFallbackText = await input.createEmptyRuntimeReplyResolver?.({
		client: input.client,
		sessionId,
	});
	const generatedMedia: GeneratedMedia[] = [];

	const activeTurn: ActiveConnectorTurn = {
		sessionId,
		threadId: input.thread.id,
		participantKey: currentState.participantKey,
		...(params.hostClientId ? { hostClientId: params.hostClientId } : {}),
	};
	input.activeTurns?.set(turnKey, activeTurn);
	await input.thread.startTyping();
	let toolStatusMessage: SentMessage | undefined;
	let latestToolStatus: string | undefined;
	let toolStatusTimer: ReturnType<typeof setTimeout> | undefined;
	let toolStatusEditedAt = 0;
	// The model's thinking: one message, streamed only when someone opens it.
	let thinkingView: ThinkingView | undefined;
	const thinking = () => {
		if (!THINKING_TRANSPORTS.has(input.transport)) return undefined;
		thinkingView ??= createThinkingView({
			post: async (card) => await input.thread.post(card as never),
			escape: escapeCardText,
			minEditMs: input.transport === "telegram" ? 2500 : 1500,
		});
		return thinkingView;
	};
	const postFinalReply = input.postFinalReply
		? async (text: string) => {
				await input.postFinalReply?.({ thread: input.thread, text });
			}
		: undefined;
	try {
		await postConnectorRuntimeReply(
			input.thread,
			input.transport,
			createConnectorRuntimeTurnStream({
				client: input.client,
				sessionId,
				request,
				clientId: input.clientId,
				logger: input.logger,
				transport: input.transport,
				conversationId: input.thread.id,
				...(params.runTurn ? { runTurn: params.runTurn } : {}),
				onToolStatus: async (message) => {
					if (toolStatusMessage) {
						// An edit per tool, beside the streamed answer's, went over
						// Discord's edits per channel (pandorum, 2026-12-02: 429s and
						// the text between tools never shown): the latest status
						// only, at most once per interval.
						latestToolStatus = message;
						if (toolStatusTimer) return;
						const wait = Math.max(
							0,
							toolStatusEditedAt + TOOL_STATUS_EDIT_MS - Date.now(),
						);
						toolStatusTimer = setTimeout(() => {
							toolStatusTimer = undefined;
							const next = latestToolStatus;
							const sent = toolStatusMessage;
							if (!sent || next === undefined) return;
							toolStatusEditedAt = Date.now();
							void editConnectorText(sent, input.transport, next)
								.then((edited) => {
									toolStatusMessage = edited;
								})
								.catch(() => undefined);
						}, wait);
						return;
					}
					toolStatusEditedAt = Date.now();
					toolStatusMessage = await postConnectorText(
						input.thread,
						input.transport,
						message,
					);
				},
				onApprovalRequested: async (approval) => {
					await requestConnectorApproval(input, approval);
				},
				onRequestWithdrawn: async (requestId, reason) => {
					const pending = input.pendingQuestions?.get(input.thread.id);
					if (!pending || pending.requestId !== requestId) return;
					input.pendingQuestions?.delete(input.thread.id);
					await settleConnectorPrompt(
						input.thread,
						input.transport,
						pending,
						`↩ ${reason || "Answered elsewhere."}`,
					);
				},
				onReasoning: (text) => thinking()?.reasoning(text),
				onThinkingEnd: () => {
					void thinkingView?.pause();
				},
				...(input.pendingQuestions
					? {
							onQuestionRequested: async (
								question: PendingConnectorQuestion,
							) => {
								// The same object: its posted card is found by it.
								question.via = input.client;
								input.pendingQuestions?.set(input.thread.id, question);
								await postConnectorQuestion(
									input.thread,
									input.transport,
									question,
								);
							},
						}
					: {}),
				onMedia: (media) => {
					generatedMedia.push(media);
				},
				onCompleted: async (result) => {
					await input.onReplyCompleted?.({
						sessionId,
						threadId: input.thread.id,
						text: result.text,
						finishReason: result.finishReason,
						iterations: result.iterations,
					});
				},
				onFailed: async (error) => {
					await input.onReplyFailed?.({
						sessionId,
						threadId: input.thread.id,
						error,
					});
				},
			}),
			postFinalReply,
			resolveFallbackText,
			() => generatedMedia.length > 0,
		);
		await postConnectorGeneratedMedia(input.thread, generatedMedia);
	} finally {
		await thinkingView?.end().catch(() => undefined);
		// A prompt still pending when the turn ends (/abort, a failure) can no
		// longer be answered: its card says so, and its buttons go.
		for (const pending of [
			input.pendingApprovals.get(input.thread.id),
			input.pendingQuestions?.get(input.thread.id),
		]) {
			if (pending) {
				await settleConnectorPrompt(
					input.thread,
					input.transport,
					pending,
					"⏹ The task ended before an answer.",
					{ postWithoutCard: false },
				).catch(() => undefined);
			}
		}
		const leftApproval = input.pendingApprovals.get(input.thread.id);
		if (leftApproval) clearAutoApproveTimer(leftApproval.approvalId);
		input.pendingApprovals.delete(input.thread.id);
		input.pendingQuestions?.delete(input.thread.id);
		if (input.activeTurns?.get(turnKey) === activeTurn) {
			input.activeTurns.delete(turnKey);
		}
		if (toolStatusMessage) {
			await toolStatusMessage.delete().catch(() => undefined);
		}
	}
}

/** Button ids of an approval prompt; the value is the approval's tag. */
export const CONNECTOR_APPROVE_ACTION = "cline-approve";
export const CONNECTOR_DENY_ACTION = "cline-deny";

/** Platforms whose cards carry buttons (an inline keyboard on Telegram). */
const BUTTON_TRANSPORTS = new Set(["telegram", "slack", "discord"]);

/**
 * What a button carries to name its approval. Telegram's callback data is at
 * most 64 bytes, so not the whole id: its tail, enough to tell a stale button
 * from the pending request.
 */
export function connectorApprovalTag(approvalId: string): string {
	return approvalId.slice(-16);
}

/**
 * A card's text goes through the platform's markdown conversion, unlike a
 * raw text post: an option `# Large Header` rendered as a heading without its
 * `#`, and a tool's JSON input can carry `_` and `*`. Escaped, it shows as
 * written.
 */
export function escapeCardText(text: string): string {
	return text.replace(/[\\`*_[\]#>~|]/g, "\\$&");
}

/**
 * The card a pending approval or question was posted as, keyed by the pending
 * entry itself. Answering edits the card into its outcome: the buttons go
 * (Telegram drops the keyboard on a text edit) and the chat keeps one message
 * per decision instead of two.
 */
const connectorCards = new WeakMap<
	object,
	{ message: SentMessage; prompt: string }
>();

/**
 * Shows how a prompt was answered: its card edited to the prompt (less the
 * "reply …" line) and the outcome, or the outcome as a message of its own
 * when there is no card or the edit fails.
 */
async function settleConnectorPrompt<TState extends ConnectorThreadState>(
	thread: Thread<TState>,
	transport: string,
	pending: object,
	outcome: string,
	options: { postWithoutCard?: boolean } = {},
): Promise<void> {
	const card = connectorCards.get(pending);
	connectorCards.delete(pending);
	if (card) {
		const kept = card.prompt.split("\n").slice(0, -1).join("\n").trimEnd();
		try {
			const settle = connectorCardSettlers.get(transport);
			if (settle) {
				await settle(card.message, `${kept}\n\n${outcome}`);
			} else {
				await editConnectorText(
					card.message,
					transport,
					`${kept}\n\n${outcome}`,
				);
			}
			return;
		} catch {
			// Posted below instead.
		}
	}
	if (options.postWithoutCard === false) {
		return;
	}
	await postConnectorText(thread, transport, outcome);
}

/** A card made plain text: through the transport's settler, else an edit. */
async function settleCardMessage(
	message: SentMessage,
	transport: string,
	text: string,
): Promise<void> {
	const settle = connectorCardSettlers.get(transport);
	try {
		if (settle) {
			await settle(message, text);
		} else {
			await editConnectorText(message, transport, text);
		}
	} catch {
		await message
			.edit(connectorTextPayload(transport, text))
			.catch(() => undefined);
	}
}

/** The words of a message that only carried a picture or file. */
export const ATTACHMENT_ONLY_TEXT = "(sent the attached file)";

/** The MCP servers the settings enable: what a /new card can switch off. */
function listEnabledMcpServers(): string[] {
	try {
		return resolveMcpServerRegistrations({
			filePath: resolveDefaultMcpSettingsPath(),
		})
			.filter((registration) => registration.disabled !== true)
			.map((registration) => registration.name);
	} catch {
		return [];
	}
}

/** The chats that show the model's thinking behind a button. */
const THINKING_TRANSPORTS = new Set(["telegram", "discord"]);

export { CONNECTOR_THINK_ACTION, pressThinking };

/** The chats where /new opens its card; elsewhere it stays a plain command. */
const NEW_CARD_TRANSPORTS = new Set(["telegram", "discord"]);

export { CONNECTOR_NEW_ACTION };

/**
 * A press on the /new card. Start runs `/new` with the card's token through
 * the chat's own turn path (`start`), so it is set up as a typed command is.
 */
export async function handleConnectorNewCardAction<
	TState extends ConnectorThreadState,
>(input: {
	thread: Thread<TState>;
	value?: string;
	authorized: boolean;
	transport: string;
	start: () => Promise<void>;
}): Promise<void> {
	if (!input.authorized) {
		await postConnectorText(
			input.thread,
			input.transport,
			"You are not authorized to start conversations here.",
		);
		return;
	}
	const press = pressNewCard(input.thread.id, input.value);
	switch (press.kind) {
		case "stale":
			await postConnectorText(
				input.thread,
				input.transport,
				"That card is no longer open. /new opens a new one.",
			);
			return;
		case "redraw": {
			const current = currentNewCard(input.thread.id);
			if (current?.message) {
				await current.message.edit(current.card).catch(() => undefined);
			}
			return;
		}
		case "cancel":
			if (press.message) {
				await settleCardMessage(
					press.message as SentMessage,
					input.transport,
					"New conversation cancelled.",
				);
			}
			return;
		case "start":
			await input.start();
			return;
	}
}

/** The delays an auto-approval can wait, in seconds; 0 approves at once. */
export const AUTO_APPROVE_DELAYS = [0, 5, 15, 30, 60, 300, 900, 1800, 3600];
export const CONNECTOR_AUTO_ACTION = "cl_auto";

/** "30s", "5m", "1h", "90" (seconds), "now": seconds, at most an hour. */
export function parseAutoDelay(text: string): number | undefined {
	const match = /^(now|\d+(?:\.\d+)?)\s*(s|sec|m|min|h)?$/i.exec(text.trim());
	if (!match) return undefined;
	if (match[1]?.toLowerCase() === "now") return 0;
	const unit = (match[2] ?? "s").toLowerCase();
	const seconds = Math.round(
		Number(match[1]) *
			(unit.startsWith("h") ? 3600 : unit.startsWith("m") ? 60 : 1),
	);
	return seconds >= 0 && seconds <= 3600 ? seconds : undefined;
}

export function describeAutoDelay(seconds: number): string {
	if (seconds <= 0) return "at once";
	return seconds < 60 || seconds % 60 !== 0
		? `${seconds} s`
		: `${seconds / 60} min`;
}

/** Delayed auto-approvals waiting to fire, by approval id. */
const autoApproveTimers = new Map<string, ReturnType<typeof setTimeout>>();

function clearAutoApproveTimer(approvalId: string): void {
	const timer = autoApproveTimers.get(approvalId);
	if (timer) {
		clearTimeout(timer);
		autoApproveTimers.delete(approvalId);
	}
}

function approvalCardButtons(
	approval: PendingConnectorApproval,
	autoInSeconds: number | undefined,
) {
	const tag = connectorApprovalTag(approval.approvalId);
	return Actions([
		Button({
			id: CONNECTOR_APPROVE_ACTION,
			label: autoInSeconds !== undefined ? "Approve now" : "Approve",
			style: "primary",
			value: tag,
		}),
		Button({
			id: CONNECTOR_DENY_ACTION,
			label: "Deny",
			style: "danger",
			value: tag,
		}),
		autoInSeconds !== undefined
			? Button({
					id: CONNECTOR_AUTO_ACTION,
					label: "Stop auto-approving",
					value: `${tag}:stop`,
				})
			: Button({
					id: CONNECTOR_AUTO_ACTION,
					label: "Auto-approve…",
					value: tag,
				}),
	]);
}

function approvalCard(
	approval: PendingConnectorApproval,
	autoInSeconds?: number,
) {
	const prompt = formatConnectorApprovalPrompt(approval);
	const text =
		autoInSeconds !== undefined
			? `${prompt}\nAuto-approving in ${describeAutoDelay(autoInSeconds)} unless you deny it.`
			: prompt;
	return Card({
		children: [
			CardText(escapeCardText(text)),
			approvalCardButtons(approval, autoInSeconds),
		],
	});
}

/** The approval card with its delay choices, after "Auto-approve…". */
function approvalDelayCard(approval: PendingConnectorApproval) {
	const tag = connectorApprovalTag(approval.approvalId);
	const choices = AUTO_APPROVE_DELAYS.map((seconds) =>
		Button({
			id: CONNECTOR_AUTO_ACTION,
			label: seconds === 0 ? "At once" : describeAutoDelay(seconds),
			...(seconds === 0 ? { style: "primary" as const } : {}),
			value: `${tag}:d:${seconds}`,
		}),
	);
	const back = Button({
		id: CONNECTOR_AUTO_ACTION,
		label: "Back",
		value: `${tag}:back`,
	});
	return Card({
		children: [
			CardText(
				escapeCardText(
					`${formatConnectorApprovalPrompt(approval).split("\n").slice(0, -1).join("\n")}\nApprove this call, and from now on approve "${approval.toolName}" in this chat: at once, or after a delay in which you can still deny it.`,
				),
			),
			Actions(choices.slice(0, 5)),
			Actions([...choices.slice(5), back]),
		],
	});
}

/**
 * The approval prompt: Approve, Deny and Auto-approve buttons where the
 * platform has them, the text prompt (reply Y or N) everywhere and as the
 * fallback. `autoInSeconds`: the tool is auto-approved after that delay.
 */
/** Notifies even in a quiet chat: it waits for the person. */
export async function postConnectorApprovalPrompt<
	TState extends ConnectorThreadState,
>(
	thread: Thread<TState>,
	transport: string,
	approval: PendingConnectorApproval,
	options: { autoInSeconds?: number } = {},
): Promise<void> {
	await withNotification(thread.id, () =>
		postConnectorApprovalPromptNow(thread, transport, approval, options),
	);
}

async function postConnectorApprovalPromptNow<
	TState extends ConnectorThreadState,
>(
	thread: Thread<TState>,
	transport: string,
	approval: PendingConnectorApproval,
	options: { autoInSeconds?: number },
): Promise<void> {
	const prompt = formatConnectorApprovalPrompt(approval);
	if (BUTTON_TRANSPORTS.has(transport)) {
		try {
			const message = await thread.post(
				approvalCard(approval, options.autoInSeconds),
			);
			if (message) {
				connectorCards.set(approval, { message, prompt });
			}
			return;
		} catch {
			// The text prompt below still works.
		}
	}
	await postConnectorText(
		thread,
		transport,
		options.autoInSeconds !== undefined
			? `${prompt}\nAuto-approving in ${describeAutoDelay(options.autoInSeconds)} unless you reply "N".`
			: prompt,
	);
}

/** Answers a pending approval and shows how on its card. */
async function answerConnectorApproval<TState extends ConnectorThreadState>(
	input: {
		thread: Thread<TState>;
		client: HubSessionClient;
		clientId: string;
		pendingApprovals: Map<string, PendingConnectorApproval>;
		transport: string;
	},
	pending: PendingConnectorApproval,
	approved: boolean,
	outcome: string,
	reason?: string,
): Promise<void> {
	if (
		!(await deliverConnectorApproval(input, pending, {
			approvalId: pending.approvalId,
			approved,
			reason: approved ? undefined : (reason ?? "Denied from the chat"),
			responderClientId: input.clientId,
		}))
	)
		return;
	input.pendingApprovals.delete(input.thread.id);
	clearAutoApproveTimer(pending.approvalId);
	rememberAnsweredApproval(connectorApprovalTag(pending.approvalId));
	await settleConnectorPrompt(input.thread, input.transport, pending, outcome);
}

/** Hub session states in which a conversation is still running (and can be followed or aborted). */
const RESUMABLE_RUNNING = new Set([
	"running",
	"waiting",
	"starting",
	"pending",
]);
/** What `/resume` sends a stopped conversation when nothing is typed after it. */
const RESUME_PROMPT = "Continue where you left off.";
const RESUME_POLL_MS = 2_000;

/** Resolves once the session is no longer running (or the hub no longer has it). */
async function waitWhileRunning(
	client: HubSessionClient,
	sessionId: string,
): Promise<{ result: { text: string; finishReason?: string } }> {
	// The turn's listener is attached by now: what waits comes to it.
	await client.replayPendingApprovals(sessionId).catch(() => undefined);
	for (;;) {
		const row = await client.getSession(sessionId).catch(() => undefined);
		if (!row || !RESUMABLE_RUNNING.has(String(row.status))) {
			return {
				result: {
					text: "",
					finishReason: row?.status ? String(row.status) : undefined,
				},
			};
		}
		await new Promise((resolve) => setTimeout(resolve, RESUME_POLL_MS));
	}
}

/**
 * Sends an approval's answer to the hub it came from (another hub's for a
 * conversation there). Until that hub has it, the approval stays pending: a
 * press that only reached this machine's hub left the card as it was and
 * every later press was taken as already answered.
 */
async function deliverConnectorApproval(
	input: {
		thread: Thread<ConnectorThreadState>;
		transport?: string;
		client: HubSessionClient;
		clientId: string;
	},
	pending: PendingConnectorApproval,
	answer: {
		approvalId: string;
		approved: boolean;
		reason?: string;
		responderClientId: string;
	},
): Promise<boolean> {
	try {
		await (pending.via ?? input.client).respondToolApproval(answer);
		return true;
	} catch (error) {
		await postConnectorText(
			input.thread,
			input.transport ?? "",
			`The answer to "${pending.toolName}" did not get through (${error instanceof Error ? error.message : String(error)}). It is still pending: press again or reply Y/N.`,
		).catch(() => undefined);
		return false;
	}
}

/**
 * Asks for an approval in the chat, or answers it from the chat's rules:
 * a tool auto-approved at once is approved without a prompt; one with a
 * delay gets a prompt that approves itself when the delay ends unless it
 * was denied; any other one is asked, with a ping when the bell is on.
 */
async function requestConnectorApproval<TState extends ConnectorThreadState>(
	input: ConnectorUserTurnInput<TState>,
	approval: PendingConnectorApproval,
): Promise<void> {
	approval.via = input.client;
	const state = await loadThreadState(
		input.thread,
		input.bindingsPath,
		input.baseStartRequest,
	);
	const delay = state.autoApprove?.[approval.toolName];
	if (delay !== undefined && delay <= 0) {
		input.logger.core.log("Connector auto-approved a tool call", {
			transport: input.transport,
			threadId: input.thread.id,
			toolName: approval.toolName,
		});
		await input.client.respondToolApproval({
			approvalId: approval.approvalId,
			approved: true,
			responderClientId: input.clientId,
		});
		return;
	}
	input.pendingApprovals.set(input.thread.id, approval);
	if (delay !== undefined) {
		await postConnectorApprovalPrompt(input.thread, input.transport, approval, {
			autoInSeconds: delay,
		});
		autoApproveTimers.set(
			approval.approvalId,
			setTimeout(() => {
				autoApproveTimers.delete(approval.approvalId);
				if (input.pendingApprovals.get(input.thread.id) !== approval) return;
				void answerConnectorApproval(
					input,
					approval,
					true,
					`✅ Auto-approved "${approval.toolName}" after ${describeAutoDelay(delay)}`,
				).catch(() => undefined);
			}, delay * 1000),
		);
		return;
	}
	if (state.bell) {
		const mention = input.mentionFor?.(state);
		if (mention) {
			await postConnectorText(
				input.thread,
				input.transport,
				`🔔 ${mention} "${approval.toolName}" is waiting for your approval.`,
			).catch(() => undefined);
		}
	}
	await postConnectorApprovalPrompt(input.thread, input.transport, approval);
}

/**
 * A press of an approval card's Auto-approve button or one of its delays:
 * the delay picker, Back, a delay chosen (this call approved, the tool
 * auto-approved from now on in this chat), or Stop on a counting card.
 */
export async function handleConnectorAutoApproveAction<
	TState extends ConnectorThreadState,
>(input: {
	thread: Thread<TState>;
	value?: string;
	authorized: boolean;
	client: HubSessionClient;
	clientId: string;
	pendingApprovals: Map<string, PendingConnectorApproval>;
	transport: string;
	bindingsPath: string;
	baseStartRequest: ChatStartSessionRequest;
	errorLabel: string;
}): Promise<void> {
	const [tag = "", op = "", arg = ""] = (input.value ?? "").split(":");
	const pending = input.pendingApprovals.get(input.thread.id);
	if (!pending || connectorApprovalTag(pending.approvalId) !== tag) {
		if (answeredApprovalTags.has(tag)) return;
		await postConnectorText(
			input.thread,
			input.transport,
			"That approval is no longer pending.",
		);
		return;
	}
	if (!input.authorized) {
		await postConnectorText(
			input.thread,
			input.transport,
			"You are not authorized to answer this approval.",
		);
		return;
	}
	const card = connectorCards.get(pending);
	const redraw = async (next: unknown) => {
		await card?.message.edit(next as never).catch(() => undefined);
	};
	const rules = async (
		change: (current: Record<string, number>) => Record<string, number>,
	) => {
		const state = await loadThreadState(
			input.thread,
			input.bindingsPath,
			input.baseStartRequest,
		);
		const next = change({ ...(state.autoApprove ?? {}) });
		await persistMergedThreadState(
			input.thread,
			input.bindingsPath,
			{
				...state,
				autoApprove: Object.keys(next).length > 0 ? next : undefined,
			} as TState,
			input.errorLabel,
		);
	};
	if (!op) {
		await redraw(approvalDelayCard(pending));
		return;
	}
	if (op === "back") {
		await redraw(approvalCard(pending));
		return;
	}
	if (op === "stop") {
		clearAutoApproveTimer(pending.approvalId);
		await rules((current) => {
			delete current[pending.toolName];
			return current;
		});
		await redraw(approvalCard(pending));
		return;
	}
	if (op === "d") {
		const seconds = Number(arg);
		if (!AUTO_APPROVE_DELAYS.includes(seconds)) return;
		await rules((current) => ({ ...current, [pending.toolName]: seconds }));
		await answerConnectorApproval(
			input,
			pending,
			true,
			`✅ Approved "${pending.toolName}"; later calls are approved ${seconds === 0 ? "without asking" : `after ${describeAutoDelay(seconds)}`} in this chat (/autoapprove changes it).`,
		);
	}
}

/**
 * A press of an approval prompt's button. Answers the pending approval of
 * that chat when the button is its own (a button from an earlier prompt is
 * stale) and the person pressing it may answer.
 */
export async function handleConnectorApprovalAction<
	TState extends ConnectorThreadState,
>(input: {
	thread: Thread<TState>;
	actionId: string;
	value?: string;
	authorized: boolean;
	client: HubSessionClient;
	clientId: string;
	pendingApprovals: Map<string, PendingConnectorApproval>;
	transport: string;
}): Promise<void> {
	const approved = input.actionId === CONNECTOR_APPROVE_ACTION;
	if (!approved && input.actionId !== CONNECTOR_DENY_ACTION) {
		return;
	}
	const pending = input.pendingApprovals.get(input.thread.id);
	if (!pending || connectorApprovalTag(pending.approvalId) !== input.value) {
		if (input.value && answeredApprovalTags.has(input.value)) {
			return;
		}
		await postConnectorText(
			input.thread,
			input.transport,
			"That approval is no longer pending.",
		);
		return;
	}
	if (!input.authorized) {
		await postConnectorText(
			input.thread,
			input.transport,
			"You are not authorized to answer this approval.",
		);
		return;
	}
	if (
		!(await deliverConnectorApproval(input, pending, {
			approvalId: pending.approvalId,
			approved,
			reason: approved ? undefined : "Denied from the chat",
			responderClientId: input.clientId,
		}))
	)
		return;
	input.pendingApprovals.delete(input.thread.id);
	clearAutoApproveTimer(pending.approvalId);
	rememberAnsweredApproval(connectorApprovalTag(pending.approvalId));
	await settleConnectorPrompt(
		input.thread,
		input.transport,
		pending,
		approved
			? `✅ Approved "${pending.toolName}"`
			: `⛔ Denied "${pending.toolName}"`,
	);
}

export async function maybeHandleConnectorApprovalReply<
	TState extends ConnectorThreadState,
>(input: {
	thread: Thread<TState>;
	text: string;
	client: HubSessionClient;
	clientId: string;
	pendingApprovals: Map<string, PendingConnectorApproval>;
	deniedReason: string;
	transport?: string;
	/**
	 * Whether the sender may answer. A chat's other members (a group) must
	 * not approve a tool by typing Y; false refuses, unset allows.
	 */
	authorized?: boolean;
}): Promise<boolean> {
	const pending = input.pendingApprovals.get(input.thread.id);
	if (!pending) {
		return false;
	}
	if (input.authorized === false) {
		await postConnectorText(
			input.thread,
			input.transport ?? "",
			"You are not authorized to answer this approval.",
		);
		return true;
	}
	const decision = parseConnectorApprovalDecision(
		input.text,
		input.deniedReason,
	);
	if (!decision) {
		await postConnectorText(
			input.thread,
			input.transport ?? "",
			`Approval pending for "${pending.toolName}". Reply "Y" to approve or "N" to deny.`,
		);
		return true;
	}
	if (
		!(await deliverConnectorApproval(input, pending, {
			approvalId: pending.approvalId,
			approved: decision.approved,
			reason: decision.reason,
			responderClientId: input.clientId,
		}))
	)
		return true;
	input.pendingApprovals.delete(input.thread.id);
	clearAutoApproveTimer(pending.approvalId);
	rememberAnsweredApproval(connectorApprovalTag(pending.approvalId));
	await settleConnectorPrompt(
		input.thread,
		input.transport ?? "",
		pending,
		decision.approved
			? `✅ Approved "${pending.toolName}"`
			: `⛔ Denied "${pending.toolName}"`,
	);
	return true;
}

/**
 * The question: its options as buttons where the platform has them, numbered
 * in text everywhere and as the fallback. A question without options is text.
 */
/** Notifies even in a quiet chat: it waits for the person. */
export async function postConnectorQuestion<
	TState extends ConnectorThreadState,
>(
	thread: Thread<TState>,
	transport: string,
	question: PendingConnectorQuestion,
): Promise<void> {
	await withNotification(thread.id, () =>
		postConnectorQuestionNow(thread, transport, question),
	);
}

async function postConnectorQuestionNow<TState extends ConnectorThreadState>(
	thread: Thread<TState>,
	transport: string,
	question: PendingConnectorQuestion,
): Promise<void> {
	const prompt = formatConnectorQuestion(question);
	if (BUTTON_TRANSPORTS.has(transport) && question.options.length > 0) {
		try {
			const message = await thread.post(
				Card({
					children: [
						CardText(escapeCardText(prompt)),
						// Each Actions block is a keyboard row.
						...connectorOptionRows(question.options).map((row) =>
							Actions(
								row.map((index) =>
									Button({
										id: CONNECTOR_ANSWER_ACTION,
										label: connectorOptionLabel(question.options[index] ?? ""),
										...(index === 0 ? { style: "primary" as const } : {}),
										value: connectorAnswerValue(question.requestId, index),
									}),
								),
							),
						),
					],
				}),
			);
			if (message) {
				connectorCards.set(question, { message, prompt });
			}
			return;
		} catch {
			// The text form below still works.
		}
	}
	await postConnectorText(thread, transport, prompt);
}

async function answerConnectorQuestion<
	TState extends ConnectorThreadState,
>(input: {
	thread: Thread<TState>;
	client: HubSessionClient;
	pendingQuestions: Map<string, PendingConnectorQuestion>;
	question: PendingConnectorQuestion;
	answer: string;
	transport: string;
}): Promise<void> {
	input.pendingQuestions.delete(input.thread.id);
	await (input.question.via ?? input.client).respondCapability({
		sessionId: input.question.sessionId,
		requestId: input.question.requestId,
		ok: true,
		payload: { result: input.answer },
	});
	await settleConnectorPrompt(
		input.thread,
		input.transport,
		input.question,
		`✅ Answered: ${input.answer}`,
	);
}

/** A press of a question's option button. */
export async function handleConnectorAnswerAction<
	TState extends ConnectorThreadState,
>(input: {
	thread: Thread<TState>;
	value?: string;
	authorized: boolean;
	client: HubSessionClient;
	pendingQuestions: Map<string, PendingConnectorQuestion>;
	transport: string;
}): Promise<void> {
	const question = input.pendingQuestions.get(input.thread.id);
	const answer = question
		? optionForAnswerValue(question, input.value)
		: undefined;
	if (!question || answer === undefined) {
		await postConnectorText(
			input.thread,
			input.transport,
			"That question is no longer waiting for an answer.",
		);
		return;
	}
	if (!input.authorized) {
		await postConnectorText(
			input.thread,
			input.transport,
			"You are not authorized to answer this question.",
		);
		return;
	}
	await answerConnectorQuestion({ ...input, question, answer });
}

/**
 * A message while a question waits: it is the answer (an option's number, or
 * the user's own words). True when the message was taken as one.
 */
export async function maybeHandleConnectorQuestionReply<
	TState extends ConnectorThreadState,
>(input: {
	thread: Thread<TState>;
	text: string;
	authorized: boolean;
	client: HubSessionClient;
	pendingQuestions: Map<string, PendingConnectorQuestion>;
	transport: string;
}): Promise<boolean> {
	const question = input.pendingQuestions.get(input.thread.id);
	if (!question || !input.text.trim()) {
		return false;
	}
	if (!input.authorized) {
		await postConnectorText(
			input.thread,
			input.transport,
			"You are not authorized to answer this question.",
		);
		return true;
	}
	await answerConnectorQuestion({
		...input,
		question,
		answer: answerFromReply(question, input.text),
	});
	return true;
}
