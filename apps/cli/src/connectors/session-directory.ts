/**
 * `/sessions` and `/use`: the conversations this machine's hub holds, as a
 * chat sees them.
 *
 * The hub holds the conversations that connectors and the CLI started, and
 * those `/new` starts from a chat: they run in the background, with no VS
 * Code window. Conversations open in a window join the list through the
 * session bridge (window-sessions.ts), marked with their window.
 */

/** What `/sessions` and `/use` need from a hub session row. */
export interface ListedSession {
	sessionId: string;
	status?: string;
	metadata?: Record<string, unknown>;
	workspaceRoot?: string;
	cwd?: string;
	createdAt?: number;
	updatedAt?: number;
	/** Where it runs when not on the hub: `VS Code · repo`. */
	host?: string;
	/** The hub client id of that window. */
	hostClientId?: string;
	/** On another hub (paired): which one. */
	hubPeer?: { id: string; name: string; platform?: string };
}

/** How many `/sessions` shows, newest first. */
export const SESSION_LISTING_LIMIT = 12;

const FINISHED = new Set(["completed", "failed", "aborted", "cancelled"]);

function text(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** Newest first; finished conversations after the ones still open. */
export function orderListedSessions(
	rows: readonly ListedSession[],
): ListedSession[] {
	const when = (row: ListedSession) => row.updatedAt ?? row.createdAt ?? 0;
	const finished = (row: ListedSession) =>
		FINISHED.has(row.status?.toLowerCase() ?? "") ? 1 : 0;
	return rows
		.filter((row) => row.sessionId?.trim())
		.slice()
		.sort((a, b) => finished(a) - finished(b) || when(b) - when(a))
		.slice(0, SESSION_LISTING_LIMIT);
}

/** `45s`, `12m`, `3h`, `2d`. */
export function formatAge(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	if (hours < 48) return `${hours}h`;
	return `${Math.floor(hours / 24)}d`;
}

function sessionTitle(row: ListedSession): string {
	const title = text(row.metadata?.title) ?? "(untitled)";
	return title.length > 48 ? `${title.slice(0, 47)}…` : title;
}

function sessionFolder(row: ListedSession): string | undefined {
	const path = text(row.cwd) ?? text(row.workspaceRoot);
	// Either separator: a hub on Windows lists `C:\\…` paths, and the
	// connector reading them may not run where they were written.
	return path
		? (path
				.replace(/[\\/]+$/, "")
				.split(/[\\/]/)
				.pop() ?? path)
		: undefined;
}

function statusMark(status: string | undefined): string {
	switch (status?.toLowerCase()) {
		case "running":
		case "starting":
			return "▶ running";
		case "pending":
		case "waiting":
			return "⏸ waiting";
		case "idle":
			return "idle";
		case "closed":
			return "closed";
		case undefined:
		case "":
			return "?";
		default:
			return status?.toLowerCase() ?? "?";
	}
}

/** One line per conversation, numbered as `/use` takes them. */
export function formatSessionListing(
	rows: readonly ListedSession[],
	boundSessionId: string | undefined,
	now: number,
): string {
	const ordered = orderListedSessions(rows);
	if (ordered.length === 0) {
		return [
			"No conversations on this machine's hub yet.",
			"Send a message to start one here, or /new <folder> to start it in another folder.",
		].join("\n");
	}
	const lines = ordered.map((row, index) => {
		const parts = [
			statusMark(row.status),
			`"${sessionTitle(row)}"`,
			row.host,
			row.hostClientId ? undefined : sessionFolder(row),
			text(row.metadata?.transport) ?? text(row.metadata?.source),
			row.updatedAt ? `${formatAge(now - row.updatedAt)} ago` : undefined,
		].filter((part): part is string => Boolean(part));
		const bound = row.sessionId === boundSessionId ? "  ← this chat" : "";
		return `${index + 1}. ${parts.join(" · ")}${bound}`;
	});
	return [
		"Conversations:",
		...lines,
		"",
		"/use <n> continues one here · /new [folder] starts another.",
	].join("\n");
}

/**
 * The conversation `/use <reference>` means: a number from the listing, or an
 * id (or its unambiguous start).
 */
export function pickListedSession(
	rows: readonly ListedSession[],
	reference: string,
): { session: ListedSession } | { error: string } {
	const wanted = reference.trim();
	const ordered = orderListedSessions(rows);
	// A position in the listing is short; a session id starts with digits too
	// (`1795976353396_53qbr`), so a long number is taken as the start of one.
	if (/^\d{1,3}$/.test(wanted)) {
		const index = Number(wanted) - 1;
		const session = ordered[index];
		return session
			? { session }
			: {
					error: ordered.length
						? `There is no conversation ${wanted}: /sessions lists 1 to ${ordered.length}.`
						: "There are no conversations yet. Send a message to start one.",
				};
	}
	const matches = rows.filter(
		(row) => row.sessionId === wanted || row.sessionId.startsWith(wanted),
	);
	if (matches.length === 1 && matches[0]) {
		return { session: matches[0] };
	}
	return {
		error: matches.length
			? `"${wanted}" matches ${matches.length} conversations; give more of the id.`
			: `No conversation "${wanted}". /sessions lists them.`,
	};
}

/** What `/use` says once the chat is bound. */
export function describeBinding(session: ListedSession): string {
	const folder = text(session.cwd) ?? text(session.workspaceRoot);
	const finished = FINISHED.has(session.status?.toLowerCase() ?? "");
	if (session.hubPeer && !session.hostClientId) {
		return [
			`Now in "${sessionTitle(session)}" on ${session.hubPeer.name}${folder ? ` (${folder})` : ""}.`,
			finished
				? "It has finished, so your next message continues it there, with its history and its own model."
				: "Your messages go there.",
		].join(" ");
	}
	if (session.host) {
		return `Now in "${sessionTitle(session)}", open in ${session.host}. Your messages go there, as if typed in its chat, and what is typed at the desk shows here.`;
	}
	return [
		`Now in "${sessionTitle(session)}"${folder ? ` (${folder})` : ""}.`,
		finished
			? "It has finished, so your next message starts a fresh conversation in the same folder."
			: "Your messages go there.",
	].join(" ");
}
