import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { resolveWorkspaceRoot } from "./helpers";

export type ChatCommandState = {
	enableTools: boolean;
	autoApproveTools: boolean;
	cwd: string;
	workspaceRoot: string;
	toolsLocked?: boolean;
	threadMuted?: boolean;
	/** The profile this conversation runs on; unset is the bot's own. */
	profile?: string;
};

export type ForkSessionResult = {
	forkedFromSessionId: string;
	newSessionId: string;
	/**
	 * Present when the source session had valid compaction state that was
	 * re-anchored onto the forked session, so the UI can surface why the
	 * next request is smaller than the canonical history.
	 */
	carriedWorkingContext?: {
		workingContextMessages: number;
		canonicalMessages: number;
	};
};

export type MuteCommandInput = {
	target?: string;
};

export type ChatCommandContext = {
	enabled: boolean;
	botUserName?: string;
	requireBotMention?: boolean;
	host?: ChatCommandHost;
	getState: () => Promise<ChatCommandState> | ChatCommandState;
	setState: (next: ChatCommandState) => Promise<void> | void;
	reply: (text: string) => Promise<void> | void;
	submitPrompt?: (prompt: string) => Promise<void> | void;
	reset?: () => Promise<void> | void;
	abort?: () => Promise<void> | void;
	/** Follow the bound conversation again (its waiting approval comes back), or continue a stopped one. */
	resume?: (args: string) => Promise<void> | void;
	stop?: () => Promise<void> | void;
	mute?: (
		input: MuteCommandInput,
	) => Promise<string | undefined> | string | undefined;
	unmute?: (
		input: MuteCommandInput,
	) => Promise<string | undefined> | string | undefined;
	describe?: () => Promise<string> | string;
	/** The saved API configuration profiles a conversation can run on. */
	listProfiles?: () => Promise<string[]> | string[];
	/** The conversations on this machine's hub, numbered as `/use` takes them. */
	listSessions?: () => Promise<string> | string;
	/** Bind this chat to a listed conversation, by number or id. */
	useSession?: (reference: string) => Promise<string> | string;
	/** The bound conversation: model, profile, approvals, folder, state. */
	status?: () => Promise<string> | string;
	/**
	 * `/new` with these arguments, when the chat handles it itself (its card,
	 * or a message to start with). False leaves it to the plain command.
	 */
	newConversation?: (args: string) => Promise<boolean> | boolean;
	/** The tools this chat approves without asking: list, set, or stop. */
	autoApprove?: (args: string) => Promise<string> | string;
	/** The approval bell: on, off, toggle, or its state. */
	bell?: (args: string) => Promise<string> | string;
	/** Quiet: messages without a notification; on, off, or toggle. */
	quiet?: (args: string) => Promise<string> | string;

	fork?: () =>
		| Promise<ForkSessionResult | undefined>
		| ForkSessionResult
		| undefined;
	schedule?: {
		create?: (input: {
			name: string;
			cronPattern: string;
			prompt: string;
		}) => Promise<string> | string;
		list?: () => Promise<string> | string;
		delete?: (scheduleId: string) => Promise<string> | string;
		trigger?: (scheduleId: string) => Promise<string> | string;
	};
};

type ParsedChatCommand = {
	input: string;
	trimmed: string;
	command: string;
	args: string[];
	state: ChatCommandState;
};

export type ChatCommandDefinition = {
	names: string[];
	isAvailable?: (context: ChatCommandContext) => boolean;
	run: (
		parsed: ParsedChatCommand,
		context: ChatCommandContext,
	) => Promise<void> | void;
};

export class ChatCommandHost {
	private readonly definitions: ChatCommandDefinition[];

	constructor(definitions: ChatCommandDefinition[] = []) {
		this.definitions = [...definitions];
	}

	register(
		_kind: "command",
		definition: ChatCommandDefinition,
	): ChatCommandHost {
		this.definitions.push(definition);
		return this;
	}

	getDefinitions(): readonly ChatCommandDefinition[] {
		return this.definitions;
	}

	clone(): ChatCommandHost {
		return new ChatCommandHost(this.definitions);
	}

	async handle(input: string, context: ChatCommandContext): Promise<boolean> {
		if (!context.enabled) {
			return false;
		}

		const trimmed = input.trim();
		if (!trimmed.startsWith("/")) {
			return false;
		}

		const [commandRaw, ...args] = trimmed.split(/\s+/);
		if (
			context.requireBotMention &&
			!isCommandAddressedToBot(commandRaw, context.botUserName)
		) {
			return false;
		}
		const command = normalizeCommandName(
			commandRaw.toLowerCase(),
			context.botUserName,
		);
		const parsed: ParsedChatCommand = {
			input,
			trimmed,
			command,
			args,
			state: await context.getState(),
		};
		const matched = this.definitions.find((definition) =>
			definition.names.includes(parsed.command),
		);
		if (!matched) {
			return false;
		}
		if (matched.isAvailable && !matched.isAvailable(context)) {
			return false;
		}
		await matched.run(parsed, context);
		return true;
	}
}

export function normalizeCommandName(
	command: string,
	botUserName?: string,
): string {
	const botMention = command.match(/^(\/[^@\s]+)@[a-z0-9_.-]+$/i);
	if (!botMention) {
		return command;
	}
	const expectedBotName = botUserName?.replace(/^@+/, "").trim().toLowerCase();
	if (!expectedBotName) {
		return command;
	}
	const suffix = command.slice(botMention[1].length + 1).toLowerCase();
	return suffix === expectedBotName ? botMention[1] : command;
}

export function isCommandAddressedToBot(
	command: string,
	botUserName?: string,
): boolean {
	const expectedBotName = botUserName?.replace(/^@+/, "").trim().toLowerCase();
	if (!expectedBotName) {
		return false;
	}
	const match = command.match(/^\/[^@\s]+@([a-z0-9_.-]+)$/i);
	return match?.[1]?.toLowerCase() === expectedBotName;
}

function tokenizeArgs(input: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let quote: '"' | "'" | undefined;
	let escaping = false;
	for (const char of input) {
		if (escaping) {
			current += char;
			escaping = false;
			continue;
		}
		if (char === "\\") {
			escaping = true;
			continue;
		}
		if (quote) {
			if (char === quote) {
				quote = undefined;
			} else {
				current += char;
			}
			continue;
		}
		if (char === '"' || char === "'") {
			quote = char;
			continue;
		}
		if (/\s/.test(char)) {
			if (current) {
				tokens.push(current);
				current = "";
			}
			continue;
		}
		current += char;
	}
	if (current) {
		tokens.push(current);
	}
	return tokens;
}

function parseFlagValues(tokens: string[]): {
	positionals: string[];
	flags: Record<string, string>;
} {
	const positionals: string[] = [];
	const flags: Record<string, string> = {};
	for (let index = 0; index < tokens.length; index += 1) {
		const token = tokens[index];
		if (!token.startsWith("--")) {
			positionals.push(token);
			continue;
		}
		const key = token.slice(2).trim().toLowerCase();
		const value = tokens[index + 1];
		if (!key || !value || value.startsWith("--")) {
			flags[key] = "";
			continue;
		}
		flags[key] = value;
		index += 1;
	}
	return { positionals, flags };
}

function scheduleUsage(): string {
	return [
		"Usage:",
		'/schedule create "<name>" --cron "<pattern>" --prompt "<text>"',
		"/schedule list",
		"/schedule trigger <schedule-id>",
		"/schedule delete <schedule-id>",
	].join("\n");
}

function parseBooleanValue(
	value: string | undefined,
	current: boolean,
): boolean | undefined {
	const normalized = value?.trim().toLowerCase();
	if (!normalized) {
		return undefined;
	}
	if (normalized === "on" || normalized === "true" || normalized === "1") {
		return true;
	}
	if (normalized === "off" || normalized === "false" || normalized === "0") {
		return false;
	}
	if (normalized === "toggle") {
		return !current;
	}
	return undefined;
}

function usage(text: string): string {
	return `Usage: ${text}`;
}

/**
 * The commands a chat offers, in menu order. Telegram's `/` menu and `/help`
 * are both built from this list, so the two cannot disagree.
 */
export const CONNECTOR_MENU_COMMANDS: ReadonlyArray<{
	command: string;
	description: string;
	usage?: string;
}> = [
	{
		command: "sessions",
		description: "List the conversations on this machine",
	},
	{
		command: "use",
		usage: "<n|id>",
		description: "Continue a listed conversation here",
	},
	{
		command: "new",
		usage: "[message|folder]",
		description:
			"New conversation: choose where and how, or start with a message",
	},
	{
		command: "status",
		description: "Model, profile, approvals and folder of this chat",
	},
	{ command: "abort", description: "Stop the current task" },
	{
		command: "resume",
		usage: "[message]",
		description: "Follow the task again, or continue a stopped one",
	},
	{
		command: "profile",
		usage: "[n|name|default]",
		description: "The model and settings this chat runs on",
	},
	{ command: "cwd", usage: "<path>", description: "Change the working folder" },
	{
		command: "tools",
		usage: "[on|off|toggle]",
		description: "Allow file and shell tools",
	},
	{
		command: "autoapprove",
		usage: "[off [tool]|tool delay]",
		description: "Tools approved without asking, at once or after a delay",
	},
	{
		command: "bell",
		usage: "[on|off]",
		description: "Ping me when an approval needs an answer",
	},
	{
		command: "quiet",
		usage: "[on|off]",
		description: "Messages without a notification (approvals still notify)",
	},
	{
		command: "yolo",
		usage: "[on|off|toggle]",
		description: "Approve tool calls without asking",
	},
	{
		command: "schedule",
		usage: "create/list/trigger/delete",
		description: "Scheduled runs",
	},
	{ command: "whereami", description: "Thread and delivery details" },
	{
		command: "mute",
		usage: "[target]",
		description: "Ignore this chat until /unmute",
	},
	{
		command: "unmute",
		usage: "[target]",
		description: "Listen to this chat again",
	},
	{ command: "help", description: "Show the commands" },
	{ command: "exit", description: "Stop this connector" },
];

/**
 * The profile `/profile <wanted>` names: a number from the list, the exact
 * name (any case), or the one name every typed word appears in -- the same
 * rule as the profile pickers in VS Code. `default` is the bot's own.
 */
export function pickProfile(
	profiles: readonly string[],
	wanted: string,
): string | "default" | { message: string } {
	const trimmed = wanted.trim();
	if (trimmed.toLowerCase() === "default") {
		return "default";
	}
	if (/^\d+$/.test(trimmed)) {
		const index = Number(trimmed) - 1;
		return (
			profiles[index] ?? {
				message:
					profiles.length > 0
						? `There is no profile ${trimmed}: /profile lists 1 to ${profiles.length}.`
						: "No profiles are saved on this machine.",
			}
		);
	}
	const exact = profiles.find(
		(name) => name.toLowerCase() === trimmed.toLowerCase(),
	);
	if (exact) {
		return exact;
	}
	const words = trimmed.toLowerCase().split(/\s+/).filter(Boolean);
	const matches = profiles.filter((name) =>
		words.every((word) => name.toLowerCase().includes(word)),
	);
	if (matches.length === 1) {
		return matches[0] as string;
	}
	return {
		message:
			matches.length === 0
				? `No profile matches "${trimmed}". /profile lists them.`
				: `"${trimmed}" matches ${matches.length} profiles: ${matches.slice(0, 5).join(", ")}${matches.length > 5 ? ", …" : ""}. Be more specific, or use the number from /profile.`,
	};
}

function formatHelp(state: ChatCommandState): string {
	return [
		"Commands:",
		...CONNECTOR_MENU_COMMANDS.map(
			(entry) =>
				`/${entry.command}${entry.usage ? ` ${entry.usage}` : ""} - ${entry.description}`,
		),
		"",
		`This chat: tools=${state.enableTools ? "on" : "off"}, yolo=${state.autoApproveTools ? "on" : "off"}, muted=${state.threadMuted ? "true" : "false"}`,
		state.toolsLocked
			? "Tool controls are locked because this connector was started with --no-tools."
			: undefined,
		"Send normal text to ask a question or assign a task.",
	]
		.filter((line): line is string => line !== undefined)
		.join("\n");
}

export function createChatCommandHost(): ChatCommandHost {
	return new ChatCommandHost();
}

function createDefaultChatCommandHost(): ChatCommandHost {
	return createChatCommandHost()
		.register("command", {
			names: ["/help", "/start"],
			run: async ({ state }, context) => {
				await context.reply(formatHelp(state));
			},
		})
		.register("command", {
			names: ["/clear", "/new"],
			isAvailable: (context) => typeof context.reset === "function",
			run: async ({ trimmed, state, command }, context) => {
				const path = trimmed.replace(/^\S+\s*/, "").trim();
				if (command === "/new" && (await context.newConversation?.(path))) {
					return;
				}
				if (path) {
					// A conversation in another folder, hosted by the hub: no VS
					// Code window needed. The folder change ends the old binding.
					const nextCwd = resolve(state.cwd, path);
					const fileStat = await stat(nextCwd).catch(() => undefined);
					if (!fileStat?.isDirectory()) {
						await context.reply(`Not a folder: ${nextCwd}`);
						return;
					}
					await context.setState({
						...state,
						cwd: nextCwd,
						workspaceRoot: resolveWorkspaceRoot(nextCwd),
					});
					await context.reset?.();
					await context.reply(
						`Started a fresh conversation in ${nextCwd}. Your next message begins it.`,
					);
					return;
				}
				await context.reset?.();
				await context.reply("Started a fresh session.");
			},
		})
		.register("command", {
			names: ["/sessions"],
			isAvailable: (context) => typeof context.listSessions === "function",
			run: async (_parsed, context) => {
				const listing = await context.listSessions?.();
				if (listing) {
					await context.reply(listing);
				}
			},
		})
		.register("command", {
			names: ["/use"],
			isAvailable: (context) => typeof context.useSession === "function",
			run: async ({ args }, context) => {
				const reference = args.join(" ").trim();
				if (!reference) {
					await context.reply(usage("/use <n|id> (numbers from /sessions)"));
					return;
				}
				await context.reply(await context.useSession!(reference));
			},
		})
		.register("command", {
			names: ["/autoapprove"],
			isAvailable: (context) => typeof context.autoApprove === "function",
			run: async ({ args }, context) => {
				await context.reply(await context.autoApprove!(args.join(" ").trim()));
			},
		})
		.register("command", {
			names: ["/quiet"],
			isAvailable: (context) => typeof context.quiet === "function",
			run: async ({ args }, context) => {
				await context.reply(await context.quiet!(args.join(" ").trim()));
			},
		})
		.register("command", {
			names: ["/bell"],
			isAvailable: (context) => typeof context.bell === "function",
			run: async ({ args }, context) => {
				await context.reply(await context.bell!(args.join(" ").trim()));
			},
		})
		.register("command", {
			names: ["/status"],
			isAvailable: (context) => typeof context.status === "function",
			run: async (_parsed, context) => {
				const status = await context.status?.();
				if (status) {
					await context.reply(status);
				}
			},
		})
		.register("command", {
			names: ["/abort"],
			isAvailable: (context) => typeof context.abort === "function",
			run: async (_parsed, context) => {
				await context.abort?.();
			},
		})
		.register("command", {
			names: ["/resume"],
			isAvailable: (context) => typeof context.resume === "function",
			run: async ({ args }, context) => {
				await context.resume?.(args.join(" ").trim());
			},
		})
		.register("command", {
			names: ["/mute"],
			isAvailable: (context) => typeof context.mute === "function",
			run: async ({ args }, context) => {
				const target = args.join(" ").trim() || undefined;
				const reply = await context.mute?.({ target });
				await context.reply(
					reply ?? "Thread muted. I will ignore messages here until /unmute.",
				);
			},
		})
		.register("command", {
			names: ["/unmute"],
			isAvailable: (context) => typeof context.unmute === "function",
			run: async ({ args }, context) => {
				const target = args.join(" ").trim() || undefined;
				const reply = await context.unmute?.({ target });
				await context.reply(reply ?? "Thread unmuted.");
			},
		})
		.register("command", {
			names: ["/exit"],
			isAvailable: (context) => typeof context.stop === "function",
			run: async (_parsed, context) => {
				await context.reply("Stopping session.");
				await context.stop?.();
			},
		})
		.register("command", {
			names: ["/whereami"],
			isAvailable: (context) => typeof context.describe === "function",
			run: async (_parsed, context) => {
				const description = await context.describe?.();
				if (description) {
					await context.reply(description);
				}
			},
		})
		.register("command", {
			names: ["/profile"],
			isAvailable: (context) => typeof context.listProfiles === "function",
			run: async ({ args, state }, context) => {
				const profiles = (await context.listProfiles?.()) ?? [];
				const wanted = args.join(" ").trim();
				const current = state.profile
					? `"${state.profile}"`
					: "the bot's own profile";
				if (!wanted) {
					await context.reply(
						profiles.length === 0
							? `This chat runs on ${current}. No profiles are saved on this machine.`
							: [
									`This chat runs on ${current}. Profiles:`,
									...profiles.map(
										(name, index) =>
											`${index + 1}. ${name}${name === state.profile ? "  (this chat)" : ""}`,
									),
									"",
									"/profile <n|name> picks one, /profile default goes back to the bot's own. Either starts a fresh session.",
								].join("\n"),
					);
					return;
				}
				const chosen = pickProfile(profiles, wanted);
				if (chosen === "default") {
					await context.setState({ ...state, profile: undefined });
					await context.reset?.();
					await context.reply(
						"This chat runs on the bot's own profile again. Your next message starts a fresh session.",
					);
					return;
				}
				if (typeof chosen !== "string") {
					await context.reply(chosen.message);
					return;
				}
				await context.setState({ ...state, profile: chosen });
				await context.reset?.();
				await context.reply(
					`This chat now runs on profile "${chosen}". Your next message starts a fresh session.`,
				);
			},
		})
		.register("command", {
			names: ["/tools"],
			run: async ({ args, state }, context) => {
				const resolved = parseBooleanValue(args[0], state.enableTools);
				if (args[0] && resolved === undefined) {
					await context.reply(usage("/tools [on|off|toggle]"));
					return;
				}
				if (resolved === undefined) {
					await context.reply(`tools=${state.enableTools ? "on" : "off"}`);
					return;
				}
				await context.setState({ ...state, enableTools: resolved });
				await context.reply(`tools=${resolved ? "on" : "off"}`);
			},
		})
		.register("command", {
			names: ["/yolo"],
			run: async ({ args, state }, context) => {
				const resolved = parseBooleanValue(args[0], state.autoApproveTools);
				if (args[0] && resolved === undefined) {
					await context.reply(usage("/yolo [on|off|toggle]"));
					return;
				}
				if (resolved === undefined) {
					await context.reply(`yolo=${state.autoApproveTools ? "on" : "off"}`);
					return;
				}
				await context.setState({ ...state, autoApproveTools: resolved });
				await context.reply(`yolo=${resolved ? "on" : "off"}`);
			},
		})
		.register("command", {
			names: ["/cwd"],
			run: async ({ args, state }, context) => {
				const rawPath = args.join(" ").trim();
				if (!rawPath) {
					await context.reply(
						`cwd=${state.cwd}\nworkspaceRoot=${state.workspaceRoot}`,
					);
					return;
				}
				const nextCwd = resolve(state.cwd, rawPath);
				const fileStat = await stat(nextCwd).catch(() => undefined);
				if (!fileStat?.isDirectory()) {
					await context.reply(`invalid directory: ${nextCwd}`);
					return;
				}
				const workspaceRoot = resolveWorkspaceRoot(nextCwd);
				await context.setState({
					...state,
					cwd: nextCwd,
					workspaceRoot,
				});
				await context.reply(`cwd=${nextCwd}\nworkspaceRoot=${workspaceRoot}`);
			},
		})
		.register("command", {
			names: ["/team"],
			run: async ({ args }, context) => {
				const taskBody = args.join(" ").trim();
				if (!taskBody) {
					await context.reply(
						"Usage: /team <task description>\nStarts a team of agents for the given task.",
					);
					return;
				}
				// In the default host the /team command only shows usage.
				// The interactive runtime handles input transformation and
				// session-level enableTeams toggling before this host runs.
				await context.reply(
					"The /team command must be entered directly as a prompt, not via a chat command.",
				);
			},
		})
		.register("command", {
			names: ["/fork"],
			isAvailable: (context) => typeof context.fork === "function",
			run: async (_parsed, context) => {
				let result: ForkSessionResult | undefined;
				try {
					result = await context.fork?.();
				} catch (error) {
					await context.reply(
						error instanceof Error
							? error.message
							: "Fork failed: could not read messages from the current session.",
					);
					return;
				}
				if (!result) {
					await context.reply(
						"Fork failed: could not read messages from the current session.",
					);
					return;
				}
				await context.reply(
					`Forked session ${result.forkedFromSessionId} into new session ${result.newSessionId}. This is now the active session. Use /history to switch sessions.`,
				);
			},
		})
		.register("command", {
			names: ["/schedule"],
			run: async ({ args }, context) => {
				if (!context.schedule) {
					await context.reply("Scheduling is not available in this chat.");
					return;
				}
				const subcommand = args[0]?.trim().toLowerCase();
				if (!subcommand || subcommand === "help") {
					await context.reply(scheduleUsage());
					return;
				}
				if (subcommand === "list") {
					if (!context.schedule.list) {
						await context.reply("Schedule listing is not available here.");
						return;
					}
					await context.reply(await context.schedule.list());
					return;
				}
				if (subcommand === "trigger") {
					const scheduleId = args[1]?.trim();
					if (!scheduleId) {
						await context.reply(usage("/schedule trigger <schedule-id>"));
						return;
					}
					if (!context.schedule.trigger) {
						await context.reply("Schedule triggering is not available here.");
						return;
					}
					await context.reply(await context.schedule.trigger(scheduleId));
					return;
				}
				if (subcommand === "delete") {
					const scheduleId = args[1]?.trim();
					if (!scheduleId) {
						await context.reply(usage("/schedule delete <schedule-id>"));
						return;
					}
					if (!context.schedule.delete) {
						await context.reply("Schedule deletion is not available here.");
						return;
					}
					await context.reply(await context.schedule.delete(scheduleId));
					return;
				}
				if (subcommand === "create") {
					if (!context.schedule.create) {
						await context.reply("Schedule creation is not available here.");
						return;
					}
					const parsed = parseFlagValues(tokenizeArgs(args.slice(1).join(" ")));
					const name =
						parsed.positionals.join(" ").trim() || parsed.flags.name?.trim();
					const cronPattern = parsed.flags.cron?.trim();
					const prompt = parsed.flags.prompt?.trim();
					if (!name || !cronPattern || !prompt) {
						await context.reply(scheduleUsage());
						return;
					}
					await context.reply(
						await context.schedule.create({ name, cronPattern, prompt }),
					);
					return;
				}
				await context.reply(scheduleUsage());
			},
		});
}

export const chatCommandHost = createDefaultChatCommandHost();

export async function maybeHandleChatCommand(
	input: string,
	context: ChatCommandContext,
): Promise<boolean> {
	return (context.host ?? chatCommandHost).handle(input, context);
}
