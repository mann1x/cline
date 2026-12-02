import { describe, expect, it } from "vitest";
import {
	describeBinding,
	formatAge,
	formatSessionListing,
	type ListedSession,
	pickListedSession,
	SESSION_LISTING_LIMIT,
} from "./session-directory";

const NOW = 1_800_000_000_000;
const MIN = 60_000;

const rows: ListedSession[] = [
	{
		sessionId: "1795976353396_53qbr",
		status: "idle",
		cwd: "C:\\Users\\manni\\.cline-spike\\ws",
		metadata: { title: "create hello.txt", transport: "telegram" },
		updatedAt: NOW - 5 * MIN,
	},
	{
		sessionId: "1795970000000_aaaaa",
		status: "completed",
		cwd: "/srv/app",
		metadata: { title: "old work", source: "cli" },
		updatedAt: NOW - MIN,
	},
	{
		sessionId: "1795979999999_bbbbb",
		status: "running",
		workspaceRoot: "/srv/dev/project/",
		metadata: { title: "x".repeat(80), source: "cli" },
		updatedAt: NOW - 2 * MIN,
	},
];

describe("/sessions", () => {
	it("lists open conversations first, newest first, and marks this chat's", () => {
		const listing = formatSessionListing(rows, "1795976353396_53qbr", NOW);
		const lines = listing.split("\n");
		expect(lines[0]).toBe("Conversations:");
		expect(lines[1]).toMatch(
			/^1\. ▶ running · "x{47}…" · project · cli · 2m ago$/,
		);
		expect(lines[2]).toBe(
			'2. idle · "create hello.txt" · ws · telegram · 5m ago  ← this chat',
		);
		// Finished after the open ones, though it was touched last.
		expect(lines[3]).toBe('3. completed · "old work" · app · cli · 1m ago');
		expect(listing).not.toContain("not listed yet");
	});

	it("says how to start one when there are none", () => {
		expect(formatSessionListing([], undefined, NOW)).toMatch(
			/No conversations[\s\S]*\/new <folder>/,
		);
	});

	it("shows at most the newest few", () => {
		const many = Array.from({ length: 30 }, (_, index) => ({
			sessionId: `s${index}`,
			status: "idle",
			updatedAt: NOW - index * MIN,
		}));
		const listing = formatSessionListing(many, undefined, NOW);
		expect(listing).toContain(`${SESSION_LISTING_LIMIT}. idle`);
		expect(listing).not.toContain(`${SESSION_LISTING_LIMIT + 1}. idle`);
	});

	it("formats ages in the largest whole unit", () => {
		expect(formatAge(45_000)).toBe("45s");
		expect(formatAge(12 * MIN)).toBe("12m");
		expect(formatAge(3 * 60 * MIN)).toBe("3h");
		expect(formatAge(72 * 60 * MIN)).toBe("3d");
		expect(formatAge(-1)).toBe("0s");
	});
});

describe("/use", () => {
	it("takes the number /sessions showed", () => {
		const picked = pickListedSession(rows, "2");
		expect("session" in picked && picked.session.sessionId).toBe(
			"1795976353396_53qbr",
		);
		expect(pickListedSession(rows, "9")).toEqual({
			error: "There is no conversation 9: /sessions lists 1 to 3.",
		});
	});

	it("takes an id or an unambiguous start of one", () => {
		const picked = pickListedSession(rows, "1795979999999");
		expect("session" in picked && picked.session.sessionId).toBe(
			"1795979999999_bbbbb",
		);
		expect(pickListedSession(rows, "17959")).toEqual({
			error: '"17959" matches 3 conversations; give more of the id.',
		});
		expect(pickListedSession(rows, "nope")).toEqual({
			error: 'No conversation "nope". /sessions lists them.',
		});
	});

	it("says where the chat now is, and that a finished one starts afresh", () => {
		expect(describeBinding(rows[0]!)).toBe(
			'Now in "create hello.txt" (C:\\Users\\manni\\.cline-spike\\ws). Your messages go there.',
		);
		expect(describeBinding(rows[1]!)).toMatch(/has finished/);
	});

	it("names the other hub a conversation is on, and that a finished one goes on there", () => {
		const onPeer = {
			...rows[1]!,
			cwd: "/srv/work",
			host: "on solidpc-test",
			hubPeer: { id: "abc", name: "solidpc-test" },
		};
		expect(describeBinding(onPeer)).toBe(
			`Now in "${describeBinding(rows[1]!).match(/"([^"]+)"/)?.[1]}" on solidpc-test (/srv/work). It has finished, so your next message continues it there, with its history and its own model.`,
		);
	});
});
