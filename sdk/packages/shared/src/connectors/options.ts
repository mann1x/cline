export type ConnectWhatsAppOptions = {
	userName: string;
	phoneNumberId?: string;
	accessToken?: string;
	appSecret?: string;
	verifyToken?: string;
	apiVersion?: string;
	cwd: string;
	model?: string;
	provider?: string;
	apiKey?: string;
	systemPrompt?: string;
	mode: "act" | "plan";
	interactive: boolean;
	maxIterations?: number;
	enableTools: boolean;
	rpcAddress: string;
	hookCommand?: string;
	port: number;
	host: string;
	baseUrl: string;
};

export type WhatsAppConnectorState = {
	instanceKey: string;
	userName: string;
	phoneNumberId?: string;
	pid: number;
	rpcAddress: string;
	port: number;
	baseUrl: string;
	startedAt: string;
};

export type ConnectTelegramOptions = {
	botToken: string;
	botUsername?: string;
	cwd: string;
	model?: string;
	provider?: string;
	apiKey?: string;
	systemPrompt?: string;
	mode: "act" | "plan";
	interactive: boolean;
	maxIterations?: number;
	enableTools: boolean;
	rpcAddress: string;
	hookCommand?: string;
	/** Participant keys served (`telegram:id:123`), checked in-process. */
	allowedParticipantKeys?: string[];
	/** A saved profile to run on; unset runs the extension's model for `mode`. */
	profile?: string;
	/** How chat-started sessions treat tool calls; `ask` when unset. */
	approvals?: "ask" | "auto" | "read-only";
};

export type TelegramConnectorState = {
	botUsername: string;
	botId?: string;
	pid: number;
	rpcAddress: string;
	startedAt: string;
};

export type ConnectSlackOptions = {
	userName: string;
	connectionMode: "webhook" | "socket";
	botToken?: string;
	signingSecret?: string;
	appToken?: string;
	clientId?: string;
	clientSecret?: string;
	encryptionKey?: string;
	installationKeyPrefix?: string;
	cwd: string;
	model?: string;
	provider?: string;
	apiKey?: string;
	systemPrompt?: string;
	mode: "act" | "plan";
	interactive: boolean;
	maxIterations?: number;
	enableTools: boolean;
	rpcAddress: string;
	hookCommand?: string;
	port: number;
	host: string;
	baseUrl?: string;
};

export type SlackConnectorState = {
	/** Absent in state files written by CLI versions that predate claiming. */
	claimId?: string;
	userName: string;
	connectionMode?: "webhook" | "socket";
	pid: number;
	rpcAddress: string;
	port?: number;
	baseUrl?: string;
	startedAt: string;
};

export type ConnectDiscordOptions = {
	userName: string;
	applicationId: string;
	botToken: string;
	/** Webhook mode only: verifies Discord's signed interaction requests. */
	publicKey?: string;
	ownerUserId?: string;
	allowBotAuthors: boolean;
	mentionRoleIds?: string[];
	cwd: string;
	model?: string;
	provider?: string;
	apiKey?: string;
	systemPrompt?: string;
	mode: "act" | "plan";
	interactive: boolean;
	maxIterations?: number;
	enableTools: boolean;
	rpcAddress: string;
	hookCommand?: string;
	/** Participant keys served (`discord:user:123`), checked in-process. */
	allowedParticipantKeys?: string[];
	/** A saved profile to run on; unset runs the extension's model for `mode`. */
	profile?: string;
	/** How chat-started sessions treat tool calls; `ask` when unset. */
	approvals?: "ask" | "auto" | "read-only";
	port: number;
	host: string;
	/**
	 * Webhook mode: the public URL Discord posts interactions to. Unset, the
	 * connector takes everything (messages, slash commands, buttons) over the
	 * Gateway connection it opens itself, and needs no public URL.
	 */
	baseUrl?: string;
};

export type DiscordConnectorState = {
	userName: string;
	applicationId: string;
	pid: number;
	rpcAddress: string;
	port?: number;
	baseUrl?: string;
	startedAt: string;
};

export type ConnectGoogleChatOptions = {
	userName: string;
	cwd: string;
	model?: string;
	provider?: string;
	apiKey?: string;
	systemPrompt?: string;
	mode: "act" | "plan";
	interactive: boolean;
	maxIterations?: number;
	enableTools: boolean;
	rpcAddress: string;
	hookCommand?: string;
	port: number;
	host: string;
	baseUrl: string;
	pubsubTopic?: string;
	impersonateUser?: string;
	useApplicationDefaultCredentials: boolean;
	credentialsJson?: string;
};

export type GoogleChatConnectorState = {
	userName: string;
	pid: number;
	rpcAddress: string;
	port: number;
	baseUrl: string;
	startedAt: string;
};

export type ConnectLinearOptions = {
	userName: string;
	apiKey?: string;
	clientId?: string;
	clientSecret?: string;
	accessToken?: string;
	webhookSecret: string;
	cwd: string;
	model?: string;
	provider?: string;
	apiProviderKey?: string;
	systemPrompt?: string;
	mode: "act" | "plan";
	interactive: boolean;
	maxIterations?: number;
	enableTools: boolean;
	rpcAddress: string;
	hookCommand?: string;
	port: number;
	host: string;
	baseUrl: string;
};

export type LinearConnectorState = {
	userName: string;
	pid: number;
	rpcAddress: string;
	port: number;
	baseUrl: string;
	startedAt: string;
};
