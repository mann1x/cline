/**
 * The `/new` card: one message that sets up a new conversation, with the
 * choices people change most in front (where it runs, the profile, tools
 * and approvals) and Start. Each choice opens a row of buttons and comes
 * back to the summary; what was started last is remembered per chat, so a
 * usual `/new` is one press.
 *
 * The card only collects choices. Start re-enters the chat's turn pipeline
 * as `/new` with `NEW_CARD_START_TOKEN`, so the conversation is set up by the
 * same code (and with the same permissions) as a typed command.
 */

import { Actions, Button, Card, CardText } from "chat";

export const CONNECTOR_NEW_ACTION = "cl_new";
/** The argument Start sends `/new`: never typed by a person. */
export const NEW_CARD_START_TOKEN = "--card-start";

/** Where a new conversation runs: the hub, or an open VS Code window by its label. */
export type NewWhere =
	| { kind: "hub" }
	| { kind: "window"; label: string }
	/** Not new: the conversation already open in a window, joined as /use does. */
	| { kind: "join"; sessionId: string; label: string; title: string }
	/** Another hub of the mesh: a fresh conversation there, set up as `template` (one of its own). */
	| {
			kind: "peer";
			id: string;
			name: string;
			template: string;
			cwd: string;
			model?: string;
	  };

/** Another hub a new conversation can run on: its newest conversation gives model and folder. */
export interface PeerTarget {
	id: string;
	name: string;
	template: string;
	cwd: string;
	model?: string;
}

/** A conversation open in a window, offered as "Join". */
export interface JoinableConversation {
	sessionId: string;
	label: string;
	title: string;
	running: boolean;
}
export type NewTools = "off" | "ask" | "auto";

export interface NewChoices {
	where: NewWhere;
	/** Unset: the bot's own profile. */
	profile?: string;
	tools: NewTools;
	/** Helper agents the model can start; unset is on. */
	agents?: boolean;
	/** Teammates; unset is off. */
	teams?: boolean;
	/** MCP servers left off for this conversation. */
	mcpOff?: string[];
}

interface CardMessage {
	edit(message: unknown): Promise<unknown>;
}

interface NewCardDraft {
	id: string;
	choices: NewChoices;
	windows: string[];
	joinable: JoinableConversation[];
	peers: PeerTarget[];
	profiles: string[];
	/** The MCP servers the settings enable, by name. */
	mcpServers: string[];
	hubFolder: string;
	view: "summary" | "where" | "profile" | "tools" | "more";
	message?: CardMessage;
}

const drafts = new Map<string, NewCardDraft>();
let draftCount = 0;

const TOOLS_LABEL: Record<NewTools, string> = {
	off: "off",
	ask: "on, asking before each change",
	auto: "on, approving everything",
};

function whereLabel(where: NewWhere, hubFolder: string): string {
	if (where.kind === "hub") return `This machine (hub) · ${hubFolder}`;
	if (where.kind === "peer")
		return `${where.name} (another hub) · ${where.cwd}`;
	if (where.kind === "join") {
		return `join "${where.title}", open in ${where.label}`;
	}
	return `a new conversation in ${where.label}`;
}

/** The summary's text: also what the card says once started. */
export function describeNewChoices(
	choices: NewChoices,
	hubFolder: string,
): string {
	const lines = [`Where: ${whereLabel(choices.where, hubFolder)}`];
	if (choices.where.kind === "join") {
		lines.push("Profile and tools: the conversation's own");
	} else if (choices.where.kind === "peer") {
		lines.push(
			`Model and tools: as its latest conversation there${choices.where.model ? ` (${choices.where.model})` : ""}`,
		);
	} else if (choices.where.kind === "hub") {
		lines.push(`Profile: ${choices.profile ?? "the bot's own"}`);
		lines.push(`Tools: ${TOOLS_LABEL[choices.tools]}`);
		if (choices.tools !== "off") {
			lines.push(
				`Agents: helpers ${choices.agents === false ? "off" : "on"}, teammates ${choices.teams ? "on" : "off"}`,
			);
			if (choices.mcpOff?.length) {
				lines.push(`MCP off: ${choices.mcpOff.join(", ")}`);
			}
		}
	} else {
		lines.push("Profile and tools: the window's own");
	}
	return lines.join("\n");
}

function button(
	draft: NewCardDraft,
	op: string,
	label: string,
	primary = false,
) {
	return Button({
		id: CONNECTOR_NEW_ACTION,
		label,
		value: `${draft.id}:${op}`,
		...(primary ? { style: "primary" as const } : {}),
	});
}

/** Buttons in rows of five (Discord's limit per row), at most four rows plus one. */
function rows(buttons: ReturnType<typeof button>[]) {
	const out = [];
	for (let index = 0; index < buttons.length && out.length < 5; index += 5) {
		out.push(Actions(buttons.slice(index, index + 5)));
	}
	return out;
}

function clip(label: string): string {
	return label.length > 70 ? `${label.slice(0, 69)}…` : label;
}

export function renderNewCard(draft: NewCardDraft) {
	const back = button(draft, "back", "Back");
	switch (draft.view) {
		case "where": {
			const options = [
				...draft.joinable
					.slice(0, 9)
					.map((entry, index) =>
						button(
							draft,
							`j:${index}`,
							clip(
								`${entry.running ? "▶ " : ""}Join: ${entry.title} · ${entry.label}`,
							),
							true,
						),
					),
				button(
					draft,
					"w:0",
					clip(`New on this machine (hub) · ${draft.hubFolder}`),
				),
				...draft.windows
					.slice(0, 9)
					.map((label, index) =>
						button(draft, `w:${index + 1}`, clip(`New in ${label}`)),
					),
				...draft.peers
					.slice(0, 5)
					.map((peer, index) =>
						button(
							draft,
							`h:${index}`,
							clip(`New on ${peer.name} · ${peer.cwd}`),
						),
					),
			];
			return Card({
				title: "New conversation · where",
				children: [
					CardText(
						(draft.windows.length > 0
							? "Join a conversation open in a VS Code window, or start a new one: the hub runs it in the background, a window in its panel."
							: "No VS Code window is open with Cerebriline, so the hub runs it. /new <folder> starts it in another folder.") +
							(draft.peers.length > 0
								? " On another hub, it runs with the model, tools and folder of that hub's latest conversation."
								: ""),
					),
					...rows([...options, back]),
				],
			});
		}
		case "profile":
			return Card({
				title: "New conversation · profile",
				children: [
					CardText("The model and settings it runs on."),
					...rows([
						button(draft, "p:0", "The bot's own"),
						...draft.profiles
							.slice(0, 18)
							.map((name, index) =>
								button(draft, `p:${index + 1}`, clip(name)),
							),
						back,
					]),
				],
			});
		case "more": {
			const off = new Set(draft.choices.mcpOff ?? []);
			return Card({
				title: "New conversation · more",
				children: [
					CardText(
						draft.mcpServers.length > 0
							? "Agents, and the MCP servers this conversation uses (✓ on, ✗ off). Servers off in the MCP settings are not listed."
							: "Agents. No MCP server is on in the MCP settings.",
					),
					...rows([
						button(
							draft,
							"a:agents",
							`Helper agents: ${draft.choices.agents === false ? "off" : "on"}`,
						),
						button(
							draft,
							"a:teams",
							`Teammates: ${draft.choices.teams ? "on" : "off"}`,
						),
						...draft.mcpServers
							.slice(0, 17)
							.map((name, index) =>
								button(
									draft,
									`m:${index}`,
									clip(`${off.has(name) ? "✗" : "✓"} ${name}`),
								),
							),
						back,
					]),
				],
			});
		}
		case "tools":
			return Card({
				title: "New conversation · tools",
				children: [
					CardText("File and shell tools, and whether each change asks first."),
					...rows([
						button(draft, "t:off", "Off"),
						button(draft, "t:ask", "On, ask"),
						button(draft, "t:auto", "On, approve all"),
						back,
					]),
				],
			});
		default: {
			const hub = draft.choices.where.kind === "hub";
			return Card({
				title: "New conversation",
				children: [
					CardText(describeNewChoices(draft.choices, draft.hubFolder)),
					...rows([
						button(draft, "v:where", "Where"),
						...(hub
							? [
									button(draft, "v:profile", "Profile"),
									button(draft, "v:tools", "Tools"),
									...(draft.choices.tools !== "off"
										? [button(draft, "v:more", "More…")]
										: []),
								]
							: []),
						button(draft, "start", "Start", true),
						button(draft, "cancel", "Cancel"),
					]),
				],
			});
		}
	}
}

/** A new draft for a chat; it replaces one the chat had open. */
export function createNewCardDraft(
	threadId: string,
	input: {
		choices: NewChoices;
		windows: string[];
		joinable?: JoinableConversation[];
		peers?: PeerTarget[];
		profiles: string[];
		mcpServers?: string[];
		hubFolder: string;
	},
): NewCardDraft {
	// A remembered window that is not open now, or a profile since deleted.
	// A join is never a default: the conversation it names comes and goes.
	// A remembered hub takes its current template, or falls back when it is not reachable.
	const peers = input.peers ?? [];
	const remembered = input.choices.where;
	const peer =
		remembered.kind === "peer"
			? peers.find((entry) => entry.id === remembered.id)
			: undefined;
	const where: NewWhere =
		(remembered.kind === "window" &&
			!input.windows.includes(remembered.label)) ||
		remembered.kind === "join" ||
		(remembered.kind === "peer" && !peer)
			? { kind: "hub" }
			: peer
				? { kind: "peer", ...peer }
				: remembered;
	const profile =
		input.choices.profile && input.profiles.includes(input.choices.profile)
			? input.choices.profile
			: undefined;
	const draft: NewCardDraft = {
		id: (++draftCount).toString(36).padStart(3, "0"),
		choices: {
			...input.choices,
			where,
			...(profile ? { profile } : { profile: undefined }),
			// A server since removed from the settings is not kept off.
			...(input.choices.mcpOff
				? {
						mcpOff: input.choices.mcpOff.filter((name) =>
							(input.mcpServers ?? []).includes(name),
						),
					}
				: {}),
		},
		windows: input.windows,
		joinable: input.joinable ?? [],
		peers,
		profiles: input.profiles,
		mcpServers: input.mcpServers ?? [],
		hubFolder: input.hubFolder,
		view: "summary",
	};
	drafts.set(threadId, draft);
	return draft;
}

export function attachNewCardMessage(
	threadId: string,
	message: CardMessage,
): void {
	const draft = drafts.get(threadId);
	if (draft) draft.message = message;
}

/** The chat's draft for Start, removed from the open ones. */
export function takeNewCardDraft(
	threadId: string,
):
	| { choices: NewChoices; hubFolder: string; message?: CardMessage }
	| undefined {
	const draft = drafts.get(threadId);
	drafts.delete(threadId);
	return draft;
}

export type NewCardPress =
	| { kind: "stale" }
	| { kind: "redraw" }
	| { kind: "start" }
	| { kind: "cancel"; message?: CardMessage };

/**
 * A press on the card: updates the draft and says what the caller does next
 * (redraw the card, start, cancel, or tell the person the card is old).
 */
export function pressNewCard(
	threadId: string,
	value: string | undefined,
): NewCardPress {
	const draft = drafts.get(threadId);
	const [id, op = "", arg = ""] = (value ?? "").split(":");
	if (!draft || draft.id !== id) {
		return { kind: "stale" };
	}
	switch (op) {
		case "v":
			if (
				arg === "where" ||
				arg === "profile" ||
				arg === "tools" ||
				arg === "more"
			)
				draft.view = arg;
			return { kind: "redraw" };
		case "back":
			draft.view = "summary";
			return { kind: "redraw" };
		case "a":
			// Toggles stay on the More view: several are usually changed at once.
			if (arg === "agents")
				draft.choices.agents = draft.choices.agents === false;
			if (arg === "teams") draft.choices.teams = !draft.choices.teams;
			return { kind: "redraw" };
		case "m": {
			const name = draft.mcpServers[Number(arg)];
			if (name) {
				const off = new Set(draft.choices.mcpOff ?? []);
				if (off.has(name)) off.delete(name);
				else off.add(name);
				draft.choices.mcpOff = [...off];
			}
			return { kind: "redraw" };
		}
		case "j": {
			const entry = draft.joinable[Number(arg)];
			if (entry) {
				draft.choices.where = {
					kind: "join",
					sessionId: entry.sessionId,
					label: entry.label,
					title: entry.title,
				};
			}
			draft.view = "summary";
			return { kind: "redraw" };
		}
		case "w": {
			const index = Number(arg);
			const label = index > 0 ? draft.windows[index - 1] : undefined;
			draft.choices.where = label ? { kind: "window", label } : { kind: "hub" };
			draft.view = "summary";
			return { kind: "redraw" };
		}
		case "h": {
			const peer = draft.peers[Number(arg)];
			if (peer) draft.choices.where = { kind: "peer", ...peer };
			draft.view = "summary";
			return { kind: "redraw" };
		}
		case "p": {
			const index = Number(arg);
			draft.choices.profile = index > 0 ? draft.profiles[index - 1] : undefined;
			draft.view = "summary";
			return { kind: "redraw" };
		}
		case "t":
			if (arg === "off" || arg === "ask" || arg === "auto")
				draft.choices.tools = arg;
			draft.view = "summary";
			return { kind: "redraw" };
		case "start":
			return { kind: "start" };
		case "cancel":
			drafts.delete(threadId);
			return {
				kind: "cancel",
				...(draft.message ? { message: draft.message } : {}),
			};
		default:
			return { kind: "stale" };
	}
}

/** The card a draft shows now, for a redraw. */
export function currentNewCard(threadId: string) {
	const draft = drafts.get(threadId);
	return draft
		? { card: renderNewCard(draft), message: draft.message }
		: undefined;
}

export function toolsOf(state: {
	enableTools?: boolean;
	autoApproveTools?: boolean;
}): NewTools {
	return !state.enableTools ? "off" : state.autoApproveTools ? "auto" : "ask";
}

export const __test__ = { drafts };
