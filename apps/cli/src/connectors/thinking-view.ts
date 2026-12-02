/**
 * The model's thinking in a chat, shown only to whoever asks for it.
 *
 * A turn that thinks gets one message, "💭 Thinking…", with a Show thinking
 * button. Nothing streams until someone presses it; then the message is
 * edited, a few times a second at most, with the latest part of the
 * reasoning. Hide folds it back. When the model starts answering or calls a
 * tool the message says how long it thought; more thinking later in the same
 * turn continues in the same message, and the button keeps working after the
 * turn so the reasoning can be read afterwards.
 *
 * Discord does not allow a thread inside a thread (and a bound chat usually is
 * one), so the reasoning lives in the message itself rather than a sub-thread.
 */

import { Actions, Button, Card, CardText } from "chat";

export const CONNECTOR_THINK_ACTION = "cl_think";

/** What is kept of the reasoning: enough for the shown tail. */
const KEPT_CHARS = 6000;
/** What an open view shows: inside Discord's 4096 for a card's text. */
const SHOWN_CHARS = 1500;
/** Views whose button still works; older ones say they are gone. */
const MAX_VIEWS = 40;

interface ThinkingMessage {
	edit(message: unknown): Promise<unknown>;
}

export interface ThinkingViewIo {
	post(card: unknown): Promise<ThinkingMessage | undefined>;
	/** Escapes text for a card (the platform's markdown). */
	escape(text: string): string;
	/** The least time between two edits of the message. */
	minEditMs?: number;
	now?: () => number;
}

interface View {
	id: string;
	io: ThinkingViewIo;
	text: string;
	open: boolean;
	thinking: boolean;
	/** Thinking time in finished spans, and when the current one began. */
	spentMs: number;
	since?: number;
	message?: ThinkingMessage;
	posting?: Promise<void>;
	lastEdit: number;
	timer?: ReturnType<typeof setTimeout>;
	dirty: boolean;
}

const views = new Map<string, View>();
let viewCount = 0;

function seconds(view: View): number {
	const now = view.io.now?.() ?? Date.now();
	const running = view.since !== undefined ? now - view.since : 0;
	return Math.max(1, Math.round((view.spentMs + running) / 1000));
}

function render(view: View) {
	const header = view.thinking
		? "💭 Thinking…"
		: `💭 Thought for ${seconds(view)} s`;
	let body = "";
	if (view.open) {
		const tail =
			view.text.length > SHOWN_CHARS
				? `…${view.text.slice(-SHOWN_CHARS).replace(/^\S*\s/, "")}`
				: view.text;
		body = `\n\n${view.io.escape(tail.trim() || "…")}`;
	}
	return Card({
		children: [
			CardText(`${view.io.escape(header)}${body}`),
			Actions([
				Button({
					id: CONNECTOR_THINK_ACTION,
					label: view.open ? "Hide thinking" : "Show thinking",
					value: `${view.id}:${view.open ? "hide" : "show"}`,
				}),
			]),
		],
	});
}

async function flush(view: View): Promise<void> {
	if (view.timer) {
		clearTimeout(view.timer);
		view.timer = undefined;
	}
	if (!view.message) return;
	view.dirty = false;
	view.lastEdit = view.io.now?.() ?? Date.now();
	await view.message.edit(render(view)).catch(() => undefined);
}

/** An edit soon, at most one per `minEditMs`; a closed view edits rarely. */
function schedule(view: View): void {
	view.dirty = true;
	if (view.timer || !view.message) return;
	const gap = view.io.minEditMs ?? 1500;
	const now = view.io.now?.() ?? Date.now();
	const wait = Math.max(0, view.lastEdit + gap - now);
	view.timer = setTimeout(() => {
		view.timer = undefined;
		if (view.dirty) void flush(view);
	}, wait);
}

export interface ThinkingView {
	/** A piece of reasoning. The first one posts the message. */
	reasoning(text: string): void;
	/** The model answers or calls a tool: the time stops, the message says so. */
	pause(): Promise<void>;
	/** The turn ended. */
	end(): Promise<void>;
}

export function createThinkingView(io: ThinkingViewIo): ThinkingView {
	const view: View = {
		id: (++viewCount).toString(36),
		io,
		text: "",
		open: false,
		thinking: false,
		spentMs: 0,
		lastEdit: 0,
		dirty: false,
	};
	views.set(view.id, view);
	while (views.size > MAX_VIEWS) {
		const oldest = views.keys().next().value;
		if (oldest === undefined) break;
		views.delete(oldest);
	}
	const now = () => io.now?.() ?? Date.now();
	return {
		reasoning(text) {
			if (!text) return;
			const resumed = !view.thinking;
			// Each spell of thinking its own paragraph: they ran together
			// ("…both outputs.First call completed.") and a numbered list
			// went on counting across them.
			const gap =
				resumed && view.text && !/\n\s*$/.test(view.text) ? "\n\n" : "";
			view.text = (view.text + gap + text).slice(-KEPT_CHARS);
			if (resumed) {
				view.thinking = true;
				view.since = now();
			}
			if (!view.message && !view.posting) {
				view.posting = io
					.post(render(view))
					.then((message) => {
						view.message = message;
						view.lastEdit = now();
						if (view.dirty) schedule(view);
					})
					.catch(() => undefined);
				return;
			}
			// Closed, only the clock and a state change are worth an edit.
			if (view.open || resumed) schedule(view);
		},
		async pause() {
			if (!view.thinking) return;
			view.thinking = false;
			if (view.since !== undefined) view.spentMs += now() - view.since;
			view.since = undefined;
			await view.posting;
			await flush(view);
		},
		async end() {
			await this.pause();
			if (view.timer) clearTimeout(view.timer);
			view.timer = undefined;
		},
	};
}

/** A press of Show or Hide thinking. False: the view is gone (an old message). */
export async function pressThinking(
	value: string | undefined,
): Promise<boolean> {
	const [id = "", op = ""] = (value ?? "").split(":");
	const view = views.get(id);
	if (!view) return false;
	view.open = op === "show";
	await flush(view);
	return true;
}

export const __test__ = { views };
