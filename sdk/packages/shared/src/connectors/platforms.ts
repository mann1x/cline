export type ConnectorCatalogEntry = {
	name: string;
	description: string;
};

export const CONNECTOR_CATALOG: ConnectorCatalogEntry[] = [
	{
		name: "discord",
		description:
			"Discord interactions and gateway bridge backed by RPC runtime sessions",
	},
	{
		name: "gchat",
		description: "Google Chat webhook bridge backed by RPC runtime sessions",
	},
	{
		name: "linear",
		description: "Linear webhook bridge backed by RPC runtime sessions",
	},
	{
		name: "slack",
		description: "Slack webhook/socket bridge backed by RPC runtime sessions",
	},
	{
		name: "telegram",
		description: "Bridge Telegram bot messages into RPC chat sessions",
	},
	{
		name: "whatsapp",
		description: "Bridge WhatsApp webhook messages into RPC chat sessions",
	},
];

export function listConnectorCatalog(): ConnectorCatalogEntry[] {
	return CONNECTOR_CATALOG.map((entry) => ({ ...entry }));
}

export interface ConnectorPlatformDef {
	id: string;
	name: string;
	type: "polling" | "webhook" | "hybrid";
	hint: string;
	fields: ConnectorFieldDef[];
	/**
	 * Adapter-derived flags that may be persisted for fast reconnects but must
	 * be regenerated whenever dashboard-managed configuration changes.
	 */
	derivedReconnectFlags?: string[];
	security?: ConnectorSecurityDef;
}

export interface ConnectorFieldDef {
	flag: string;
	aliases?: string[];
	label: string;
	placeholder?: string;
	required?: boolean;
	help?: string[];
	initialValue?: string;
	options?: Array<{ value: string; label: string; hint?: string }>;
	includeWhen?: ConnectorFieldCondition;
	/**
	 * A credential. Its value goes to the connector vault, never into the
	 * store's values or the connect arguments; the connector reads it from
	 * the vault. Set only where the connector does (Telegram so far).
	 */
	secret?: boolean;
	/**
	 * Left empty, a Save keeps the value the saved connection's arguments
	 * carry (the workspace a CLI-made bot was started in) instead of
	 * dropping it; the settings list it from there.
	 */
	keepWhenEmpty?: boolean;
}

export type ConnectorFieldCondition = {
	flag: string;
	equals?: string;
	notEquals?: string;
};

export interface ConnectorSecurityFieldDef {
	key: string;
	label: string;
	placeholder?: string;
	help?: string[];
	requiredMessage: string;
	validate?: (value: string) => string | undefined;
}

export interface ConnectorSecurityDef {
	prompt: string;
	fields: ConnectorSecurityFieldDef[];
	argumentFlags: string[];
	buildArgs: (values: Record<string, string>) => string[];
	/**
	 * The security values a connect argument list carries, for a connection
	 * made from the CLI (no saved configuration). Undefined: none, or the
	 * platform cannot read them back (a built hook command).
	 */
	fromArgs?: (args: readonly string[]) => Record<string, string> | undefined;
}

export type ConnectorChannel = {
	id: string;
	name: string;
	type: ConnectorPlatformDef["type"];
	hint: string;
	fields: ConnectorFieldDef[];
	security?: {
		prompt: string;
		fields: Array<Omit<ConnectorSecurityFieldDef, "validate">>;
	};
};

export type ActiveConnectorRecord = {
	id: string;
	type: string;
	instanceId: string;
	pid: number;
	hubUrl: string;
	startedAt?: string;
	applicationId?: string;
	botUsername?: string;
	userName?: string;
	phoneNumberId?: string;
	port?: number;
	baseUrl?: string;
	connectionMode?: string;
};

export type ConfiguredConnectorRecord = {
	id: string;
	type: string;
	configuredAt: string;
	updatedAt: string;
	/** The stored field values; secret fields are never among them. */
	values?: Record<string, string>;
	security?: { enabled: boolean; values: Record<string, string> };
	/** Secret fields with a value in the vault (the value itself never leaves it). */
	secretsSet?: string[];
};

/**
 * A saved connection (what `cline connect` keeps for a reconnect), with the
 * settings its arguments carry. Secret values never appear.
 */
export type ConnectorConnectionSummary = {
	id: string;
	instanceId: string;
	enabled: boolean;
	updatedAt: string;
	lastConnectedAt: string;
	values: Record<string, string>;
	security: { enabled: boolean; values: Record<string, string> };
	secretsSet: string[];
};

export type ConnectorChannelsResponse = {
	available: ConnectorChannel[];
	active: ActiveConnectorRecord[];
	configured: ConfiguredConnectorRecord[];
	/** Saved connections, CLI-made ones included (absent from older hubs). */
	connections?: ConnectorConnectionSummary[];
};

/** The value of the last of `flags` in `args` (`--flag v` or `--flag=v`). */
export function connectorArgValue(
	args: readonly string[],
	flags: readonly string[],
): string | undefined {
	let found: string | undefined;
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index] ?? "";
		const inline = flags.find((flag) => arg.startsWith(`${flag}=`));
		if (inline) {
			found = arg.slice(inline.length + 1);
		} else if (flags.includes(arg)) {
			found = args[index + 1];
			index += 1;
		}
	}
	return found?.trim() ? found.trim() : undefined;
}

/** The non-secret field values and the security values in `args`. */
export function connectorSettingsFromArgs(
	platform: ConnectorPlatformDef,
	args: readonly string[],
): {
	values: Record<string, string>;
	security: { enabled: boolean; values: Record<string, string> };
} {
	const values: Record<string, string> = {};
	for (const field of platform.fields) {
		if (field.secret) continue;
		const value = connectorArgValue(args, [
			field.flag,
			...(field.aliases ?? []),
		]);
		if (value) values[field.flag] = value;
	}
	const securityValues = platform.security?.fromArgs?.(args);
	return {
		values,
		security: securityValues
			? { enabled: true, values: securityValues }
			: { enabled: false, values: {} },
	};
}

export function shouldIncludeConnectorField(
	field: ConnectorFieldDef,
	values: Record<string, string>,
): boolean {
	const condition = field.includeWhen;
	if (!condition) {
		return true;
	}
	const value = values[condition.flag] ?? "";
	if (condition.equals !== undefined && value !== condition.equals) {
		return false;
	}
	if (condition.notEquals !== undefined && value === condition.notEquals) {
		return false;
	}
	return true;
}

/**
 * Build the non-interactive CLI arguments for a validated connector
 * configuration. The channel name itself is intentionally omitted so the
 * arguments can be persisted and reused by any host.
 */
export function buildConnectorConnectArgs(
	platform: ConnectorPlatformDef,
	values: Record<string, string>,
	security?: { enabled: boolean; values: Record<string, string> },
): string[] {
	const fieldValues: Record<string, string> = {};
	for (const field of platform.fields) {
		const rawValue = values[field.flag];
		fieldValues[field.flag] =
			typeof rawValue === "string"
				? rawValue.trim()
				: (field.initialValue ?? "");
	}

	const args: string[] = [];
	for (const field of platform.fields) {
		if (!shouldIncludeConnectorField(field, fieldValues)) {
			continue;
		}
		if (field.secret) {
			// The vault carries it; an argument list never does.
			continue;
		}
		const value = fieldValues[field.flag] ?? "";
		if (!value) {
			if (field.required) {
				throw new Error(`${field.label} is required`);
			}
			continue;
		}
		args.push(field.flag, value);
	}

	if (security?.enabled === true && platform.security) {
		const hookValues: Record<string, string> = {};
		for (const field of platform.security.fields) {
			const value = security.values[field.key]?.trim();
			if (!value) {
				throw new Error(field.requiredMessage);
			}
			const validationError = field.validate?.(value);
			if (validationError) {
				throw new Error(validationError);
			}
			hookValues[field.key] = value;
		}
		args.push(...platform.security.buildArgs(hookValues));
	}

	return args;
}

function isManagedConnectorArg(
	arg: string,
	managedFlags: Set<string>,
): { managed: boolean; consumesNext: boolean } {
	if (managedFlags.has(arg)) {
		return { managed: true, consumesNext: true };
	}
	for (const flag of managedFlags) {
		if (arg.startsWith(`${flag}=`)) {
			return { managed: true, consumesNext: false };
		}
	}
	return { managed: false, consumesNext: false };
}

/**
 * Replace dashboard-owned connector and security flags while retaining
 * CLI-only runtime options such as provider, model, cwd, and tool settings.
 */
export function mergeConnectorConnectArgs(
	platform: ConnectorPlatformDef,
	existingArgs: string[],
	configuredArgs: string[],
	options: { replaceSecurityArgs: boolean },
): string[] {
	const configuredFlags = new Set(
		configuredArgs.filter((arg) => arg.startsWith("-")),
	);
	const managedFlags = new Set([
		...platform.fields
			.filter(
				(field) =>
					!field.keepWhenEmpty ||
					[field.flag, ...(field.aliases ?? [])].some((flag) =>
						configuredFlags.has(flag),
					),
			)
			.flatMap((field) => [field.flag, ...(field.aliases ?? [])]),
		...(platform.derivedReconnectFlags ?? []),
	]);
	if (options.replaceSecurityArgs) {
		for (const flag of platform.security?.argumentFlags ?? []) {
			managedFlags.add(flag);
		}
	}

	const preservedArgs: string[] = [];
	for (let index = 0; index < existingArgs.length; index += 1) {
		const arg = existingArgs[index] ?? "";
		const match = isManagedConnectorArg(arg, managedFlags);
		if (!match.managed) {
			preservedArgs.push(arg);
			continue;
		}
		if (match.consumesNext) {
			index += 1;
		}
	}
	return [...preservedArgs, ...configuredArgs];
}

export function connectorChannelsFromPlatforms(
	platforms: ConnectorPlatformDef[] = CONNECTOR_PLATFORMS,
): ConnectorChannel[] {
	const supported = new Set(
		listConnectorCatalog().map((connector) => connector.name),
	);
	return platforms
		.filter((platform) => supported.has(platform.id))
		.map((platform) => ({
			id: platform.id,
			name: platform.name,
			type: platform.type,
			hint: platform.hint,
			fields: platform.fields.map((field) => ({
				flag: field.flag,
				label: field.label,
				placeholder: field.placeholder,
				required: field.required,
				help: field.help,
				initialValue: field.initialValue,
				options: field.options,
				includeWhen: field.includeWhen,
			})),
			security: platform.security
				? {
						prompt: platform.security.prompt,
						fields: platform.security.fields.map((field) => ({
							key: field.key,
							label: field.label,
							placeholder: field.placeholder,
							help: field.help,
							requiredMessage: field.requiredMessage,
						})),
					}
				: undefined,
		}));
}

function validateTelegramUserId(value: string): string | undefined {
	// One id, or several separated by commas (the connector takes `123,456`).
	return /^\d+(\s*,\s*\d+)*$/.test(value.trim())
		? undefined
		: "Telegram user ID must contain digits only (several: separate them with commas)";
}

function validateDiscordUserId(value: string): string | undefined {
	return /^\d+(\s*,\s*\d+)*$/.test(value.trim())
		? undefined
		: "Discord user ID must contain digits only (several: separate them with commas)";
}

function validateSlackTeamId(value: string): string | undefined {
	return /^T[A-Z0-9]+$/.test(value)
		? undefined
		: "Slack workspace ID must start with T and contain uppercase letters or digits only";
}

function validateSlackUserId(value: string): string | undefined {
	return /^[UW][A-Z0-9]+$/.test(value)
		? undefined
		: "Slack member ID must start with U or W and contain uppercase letters or digits only";
}

/**
 * The folder a bot's agent works in. Left empty, the Messaging tab starts
 * the bot in the window's first workspace folder (or the home folder); a
 * bot started without one used to inherit VS Code's own install folder.
 */
const WORKSPACE_FIELD: ConnectorFieldDef = {
	flag: "--cwd",
	label: "Workspace folder",
	placeholder: "empty: this window's first folder",
	keepWhenEmpty: true,
	help: [
		"The folder the bot's agent works in: it reads and changes files there",
		"Empty: this VS Code window's first workspace folder, or your home folder",
	],
};

export const CONNECTOR_PLATFORMS: ConnectorPlatformDef[] = [
	{
		id: "telegram",
		name: "Telegram",
		type: "polling",
		hint: "Easiest to set up. No public URL needed.",
		derivedReconnectFlags: ["-m", "--bot-username"],
		fields: [
			{
				flag: "-k",
				aliases: ["--bot-token"],
				label: "Bot token",
				placeholder: "7123456789:AAH...",
				required: true,
				secret: true,
				help: [
					"Open Telegram and start a chat with @BotFather",
					"Send /newbot and follow the prompts",
					"BotFather gives you this after creating the bot",
					"It looks like 7123456789:AAHxxx...",
				],
			},
			WORKSPACE_FIELD,
		],
		security: {
			prompt:
				"By default, anyone who finds your bot can message it and run tasks on your machine. Restrict access to your Telegram user ID?",
			fields: [
				{
					key: "userId",
					label: "Your Telegram user ID",
					placeholder: "123456789 (or 123456789,987654321)",
					help: [
						"Message @userinfobot on Telegram",
						"It will reply with your numeric user ID",
					],
					requiredMessage: "User ID is required to restrict access",
					validate: validateTelegramUserId,
				},
			],
			argumentFlags: ["--allowed-user-id", "--hook-command"],
			buildArgs: ({ userId }) => ["--allowed-user-id", userId ?? ""],
			fromArgs: (args) => {
				const userId = connectorArgValue(args, ["--allowed-user-id"]);
				return userId ? { userId } : undefined;
			},
		},
	},
	{
		id: "slack",
		name: "Slack",
		type: "hybrid",
		hint: "Public URL for webhook mode; leave blank for socket mode.",
		fields: [
			{
				flag: "--bot-token",
				label: "Bot token",
				placeholder: "xoxb-...",
				required: true,
				help: [
					"Go to api.slack.com/apps and create a new app",
					"Add Bot Token Scopes: chat:write, app_mentions:read, channels:history, channels:read, im:history, im:read, im:write, users:read",
					"Install to workspace and copy the Bot Token",
				],
			},
			{
				flag: "--base-url",
				label: "Public base URL",
				placeholder: "leave blank for socket mode",
				help: [
					"Enter a publicly accessible URL for webhook mode",
					"Leave blank to use Slack socket mode instead",
				],
			},
			{
				flag: "--signing-secret",
				label: "Signing secret",
				required: true,
				help: ["Found in your app's Basic Information page"],
				includeWhen: { flag: "--base-url", notEquals: "" },
			},
			{
				flag: "--app-token",
				label: "App-level token",
				placeholder: "xapp-...",
				required: true,
				help: [
					"Enable Socket Mode in the Slack app",
					"Generate an app-level token with the connections:write scope",
				],
				includeWhen: { flag: "--base-url", equals: "" },
			},
		],
		security: {
			prompt: "Restrict which Slack users can interact with the bot?",
			fields: [
				{
					key: "teamId",
					label: "Allowed Slack workspace ID",
					placeholder: "T01ABC123",
					help: [
						"Open your Slack workspace URL in a browser",
						"The workspace ID is the segment after /client/, for example T01ABC123",
					],
					requiredMessage: "Workspace ID is required to restrict access",
					validate: validateSlackTeamId,
				},
				{
					key: "userId",
					label: "Allowed Slack member ID",
					placeholder: "U01ABC123",
					help: [
						"Click a user's name in Slack, then View full profile",
						"Click ... and Copy member ID",
					],
					requiredMessage: "Member ID is required to restrict access",
					validate: validateSlackUserId,
				},
			],
			argumentFlags: ["--hook-command"],
			buildArgs: ({ teamId, userId }) => [
				"--hook-command",
				`jq -r ".payload.actor.participantKey" | grep -qx "slack:team:${teamId}:user:${userId}" && echo '{"action":"allow"}' || echo '{"action":"deny"}'`,
			],
		},
	},
	{
		id: "discord",
		name: "Discord",
		type: "polling",
		hint: "No public URL needed: the bot opens its own connection to Discord and gets messages and button presses over it.",
		fields: [
			{
				flag: "--application-id",
				aliases: ["--app-id"],
				label: "Application ID",
				placeholder: "1234567890123456789",
				required: true,
				help: [
					"Which Discord app this bot is; the token is checked against it at start",
					"discord.com/developers/applications > your app > General Information > Application ID",
					"Leave Interactions Endpoint URL empty there",
				],
			},
			{
				flag: "--bot-token",
				aliases: ["--token"],
				label: "Bot token",
				required: true,
				secret: true,
				help: [
					"What the bot logs in to Discord with; kept in the encrypted connector vault, never shown again",
					"Bot page: Reset Token, then copy it",
					"Same page: turn on Message Content Intent",
					"OAuth2 > URL Generator: scopes bot + applications.commands, then open the URL to add the bot to your server",
				],
			},
			WORKSPACE_FIELD,
		],
		security: {
			prompt:
				"By default, anyone in a server with your bot can message it and run tasks on your machine. Restrict access to your Discord user ID?",
			fields: [
				{
					key: "userId",
					label: "Your Discord user ID",
					placeholder: "123456789012345678 (or several, comma-separated)",
					help: [
						"Discord settings > Advanced: turn on Developer Mode",
						"Right-click your name, Copy User ID",
					],
					requiredMessage: "User ID is required to restrict access",
					validate: validateDiscordUserId,
				},
			],
			argumentFlags: ["--allowed-user-id", "--hook-command"],
			buildArgs: ({ userId }) => ["--allowed-user-id", userId ?? ""],
			fromArgs: (args) => {
				const userId = connectorArgValue(args, ["--allowed-user-id"]);
				return userId ? { userId } : undefined;
			},
		},
	},
	{
		id: "whatsapp",
		name: "WhatsApp",
		type: "webhook",
		hint: "Requires Meta developer account and public URL.",
		fields: [
			{
				flag: "--phone-number-id",
				label: "Phone number ID",
				required: true,
				help: ["From your WhatsApp Business account in Meta Developer portal"],
			},
			{
				flag: "--access-token",
				label: "Access token",
				required: true,
				help: ["Generate a permanent token in Meta Developer portal"],
			},
			{
				flag: "--app-secret",
				label: "App secret",
				required: true,
				help: ["Found in App Settings > Basic"],
			},
			{
				flag: "--verify-token",
				label: "Webhook verify token",
				placeholder: "my-verify-token",
				required: true,
				help: ["Any string you choose, used to verify webhook setup"],
			},
			{
				flag: "--base-url",
				label: "Public base URL",
				placeholder: "https://example.com",
				required: true,
			},
		],
	},
	{
		id: "gchat",
		name: "Google Chat",
		type: "webhook",
		hint: "Requires Google Cloud project and public URL.",
		fields: [
			{
				flag: "--credentials-json",
				label: "Service account credentials JSON",
				required: true,
				help: [
					"Create a service account in Google Cloud Console",
					"Download the credentials JSON file",
					"Paste the JSON content here",
				],
			},
			{
				flag: "--base-url",
				label: "Public base URL",
				placeholder: "https://example.com",
				required: true,
			},
		],
	},
	{
		id: "linear",
		name: "Linear",
		type: "webhook",
		hint: "React to Linear issues and comments.",
		fields: [
			{
				flag: "--api-key",
				label: "API key",
				required: true,
				help: ["Go to Linear Settings > API > Personal API keys"],
			},
			{
				flag: "--webhook-secret",
				label: "Webhook signing secret",
				required: true,
				help: [
					"Go to Settings > API > Webhooks, create one",
					"Copy the signing secret",
				],
			},
			{
				flag: "--base-url",
				label: "Public base URL",
				placeholder: "https://example.com",
				required: true,
			},
		],
	},
];

export const PLATFORMS = CONNECTOR_PLATFORMS;
export const shouldIncludeField = shouldIncludeConnectorField;
