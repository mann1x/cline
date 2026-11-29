import * as fs from "node:fs/promises";
import { type AgentTool, createTool } from "@cline/shared";
import {
	normalizeRef,
	type PageSnapshot,
	refCentreScript,
	renderSnapshot,
	SNAPSHOT_SCRIPT,
} from "./browser-refs";
import {
	describeDelimiterBalance,
	findScriptSyntaxError,
} from "./delimiter-balance";
import { imageSizeFromBase64, screenshotSizeNote } from "./image-size";

const NO_REFS =
	"This browser cannot list the page's elements, so there are no refs: click at a `coordinate` instead.";

/** Where the element with `raw` is, as a click coordinate, or why not. */
async function refCoordinate(
	session: BrowserDriver,
	raw: string,
): Promise<{ coordinate: string } | { error: string }> {
	const ref = normalizeRef(raw);
	if (!ref) return { error: `\`ref\` must look like "@e3"; received ${raw}.` };
	if (!session.evaluate) return { error: NO_REFS };
	const centre = (await session.evaluate(refCentreScript(ref))) as {
		x: number;
		y: number;
	} | null;
	if (!centre || !Number.isFinite(centre.x) || !Number.isFinite(centre.y)) {
		return {
			error: `No element @${ref} on this page: the page changed or the ref is from an earlier one. Take a \`snapshot\` for the current refs.`,
		};
	}
	return { coordinate: `${centre.x},${centre.y}` };
}

/** The element list after an action, or nothing when the page cannot say. */
async function elementsOf(session: BrowserDriver): Promise<string> {
	if (!session.evaluate) return "";
	try {
		return renderSnapshot(
			(await session.evaluate(SNAPSHOT_SCRIPT)) as PageSnapshot,
		);
	} catch {
		return "";
	}
}

/**
 * What a driver reports back from one action.
 *
 * Declared here rather than imported from the extension's message types: this
 * tool is shared, and a host that has no webview should not have to model one
 * to drive a browser. The extension's `BrowserActionResult` is structurally
 * this, so its `BrowserSession` still satisfies the driver unchanged.
 */
export type BrowserActionResult = {
	screenshot?: string;
	logs?: string;
	currentUrl?: string;
	currentMousePosition?: string;
	/** The browser that rendered it, by name ("Firefox"), when the host knows. */
	browser?: string;
};

/**
 * A tool that answers "does this page actually work?".
 *
 * `check_file` answers that question for a file the editor understands. It has
 * nothing to say about a page: an `.html` file gets no syntax checking from VS
 * Code at all, and even a file that parses can throw the moment it runs. The
 * only component that knows is the browser, and until now the model had no way
 * to ask one.
 *
 * What it did instead was ask the user. Measured across four sessions: the
 * model finishes an edit, cannot verify it, and either declares success it has
 * not earned or asks whether the page works — a round trip that costs a human
 * turn to answer something a headless Chrome answers in two seconds.
 *
 * Nothing here is new machinery. `BrowserSession` — puppeteer, Chrome
 * discovery, remote-debug attach, screenshots, console capture — has been in
 * the tree the whole time; it was upstream's `browser_action` tool, and the SDK
 * migration cut the tool while leaving the service, its settings, its webview
 * menu and its five gRPC handlers in place. This is the wire that was cut.
 */

export const BROWSER_TOOL_NAME = "browser";

/**
 * Written at the failure it replaces, the way `check_file`'s is.
 *
 * The reflex being displaced here is not a shell command — it is asking the
 * user. So the description says, in the place the model is standing when it is
 * about to ask, that the answer is available without them.
 */
export const BROWSER_TOOL_DESCRIPTION = `Open a page in a real browser and report what it printed to the console and what it threw. This is how you check that a page works. Do not ask the user whether it works — open it and read the errors yourself.

Use it after editing any HTML, CSS or JavaScript the page loads, and before reporting a task finished. \`check_file\` cannot answer this: no language server checks the script inside an \`.html\` file, and a file that parses can still throw the moment it runs.

Actions:
- \`open\` — go to \`url\` and report the console output. Launches the browser on first use. A local file is a URL: pass the absolute path and it is converted for you.
- \`snapshot\` — list the page's buttons, links, fields and headings, each clickable one with a ref (\`@e3\`). \`open\`, \`click\` and \`type\` report the same list.
- \`click\` — click the element with \`ref\` (preferred: it cannot miss), or at \`coordinate\` ("x,y" in page pixels, from the screenshot).
- \`type\` — type \`text\`: into the element with \`ref\` (clicked first), or at the current focus.
- \`scroll_down\`, \`scroll_up\` — one viewport.
- \`close\` — shut the browser down. Do this when finished with it.
- \`list_browsers\` — list the browsers this machine can open a page in, by id.

\`open\` takes an optional \`browser\`: one of the ids \`list_browsers\` returns (for example \`firefox\`), to check the same page in another browser. Without it the browser already open is kept, or the default one is started. Naming a different browser than the open one closes it and starts the one named.

Every action reports the console messages and uncaught errors produced while it ran, so a syntax error, a failed fetch or a null dereference comes back as text you can act on. \`[error]\` and \`[Page Error]\` lines are real failures. A page that says nothing printed nothing — that is a pass, not a failed call, and for a local file it is checked: the page's own scripts and the local scripts it loads by \`src\` are parsed, and a silent console over one that does not parse is reported as the failure it is, not as a pass. Silence says nothing threw; it does not say the page drew what it should.

A parse error from the browser often names no line. For a local file the parser's own answer follows, with where it stopped, and a \`Delimiter scan\` section names the lines where brackets stop pairing up — one per place the trouble starts, since a file can be broken in several spots at once. Where the parser stops is where it gave up, which is not always where the mistake is, and a count says where brackets stop pairing, not which one is wrong: read the code at those lines, fix every place listed, and reload once. Do not count brackets yourself — the scan skips strings, comments and regex literals, which counting by hand does not.

The browser stays open between calls, so \`open\` once and then interact. Only one page is open at a time; \`open\` again to go elsewhere.`;

/**
 * Exported so the template generator can state this tool's real call shape.
 *
 * Same reason `check_file` exports its schema: a model rewriting a prompt
 * template writes example calls, and an example is copied more readily than a
 * schema is read.
 */
export const BROWSER_TOOL_INPUT_SCHEMA = {
	type: "object",
	properties: {
		action: {
			type: "string",
			enum: [
				"open",
				"snapshot",
				"click",
				"type",
				"scroll_down",
				"scroll_up",
				"close",
				"list_browsers",
			],
			description: "What to do.",
		},
		browser: {
			type: "string",
			description:
				"For `open`, optional: the id of the browser to use, from `list_browsers`. Omit for the default.",
		},
		url: {
			type: "string",
			description:
				"For `open`: the page to load. An absolute file path is accepted and converted to a file URL.",
		},
		ref: {
			type: "string",
			description:
				'For `click` and `type`: an element ref from the list, e.g. "@e3". Use it instead of `coordinate` whenever the element is listed.',
		},
		coordinate: {
			type: "string",
			description: 'For `click`: "x,y" in page pixels.',
		},
		text: {
			type: "string",
			description: "For `type`: the text to type.",
		},
	},
	required: ["action"],
} as const;

export const BROWSER_ACTIONS = [
	"open",
	"snapshot",
	"click",
	"type",
	"scroll_down",
	"scroll_up",
	"close",
	"list_browsers",
] as const;
export type BrowserToolAction = (typeof BROWSER_ACTIONS)[number];

/**
 * The subset of `BrowserSession` this tool drives.
 *
 * Declared structurally rather than imported: `BrowserSession` reaches for
 * `StateManager`, telemetry and the host bridge in its constructor, none of
 * which a unit test should have to stand up to check how a console log is
 * rendered.
 */
/** One browser a host can open a page in, as `list_browsers` reports it. */
export interface BrowserChoice {
	/** What `open`'s `browser` takes: "chrome", "firefox", "vscode", … */
	id: string;
	name: string;
	/** Where it is, or what it is: a path, a version, a note. */
	detail?: string;
	/** The one used when `open` names none. */
	isDefault?: boolean;
}

export interface BrowserLaunchOptions {
	/** A `BrowserChoice.id`; the host's default when absent. */
	browser?: string;
}

export interface BrowserDriver {
	/**
	 * Start a browser. With `options.browser`, that one or an error naming the
	 * ones there are -- never a silent substitute, since the caller asked for it
	 * to compare browsers.
	 */
	launchBrowser(options?: BrowserLaunchOptions): Promise<void>;
	/** The browsers the host can start. A host without it has only its default. */
	listBrowsers?(): Promise<BrowserChoice[]>;
	navigateToUrl(url: string): Promise<BrowserActionResult>;
	click(coordinate: string): Promise<BrowserActionResult>;
	type(text: string): Promise<BrowserActionResult>;
	scrollDown(): Promise<BrowserActionResult>;
	scrollUp(): Promise<BrowserActionResult>;
	closeBrowser(): Promise<unknown>;
	/**
	 * Run a script (an expression) in the open page and return its value.
	 * What element refs are built on; a driver without it offers coordinates
	 * only.
	 */
	evaluate?(script: string): Promise<unknown>;
}

export interface BrowserToolOptions {
	cwd: string;
	/** Built on first use, so a session that never browses never spawns Chrome. */
	createDriver: () => BrowserDriver | Promise<BrowserDriver>;
	/** Injection point for tests; defaults to reading the file off disk. */
	readFile?: (filePath: string) => Promise<string>;
	/**
	 * Where a failed action goes. Injected rather than imported: this tool is
	 * shared by the extension and the CLI, and each has its own logger.
	 */
	onError?: (message: string, error: unknown) => void;
}

interface BrowserToolInput {
	action?: unknown;
	browser?: unknown;
	url?: unknown;
	coordinate?: unknown;
	ref?: unknown;
	text?: unknown;
}

/** A text part, optionally followed by an image the model can actually see. */
type ToolOutput =
	| string
	| Array<
			| { type: "text"; text: string }
			| { type: "image"; data: string; mediaType: string }
	  >;

function readString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() !== ""
		? value.trim()
		: undefined;
}

/**
 * Turn what a model typed into something a browser will accept.
 *
 * Models pass local files three ways — a bare absolute path, a Windows path
 * with backslashes, and an already-correct `file://` URL — and only the third
 * works unaided. Rejecting the other two would teach the model to stop using
 * the tool rather than to write the third.
 */
export function toNavigableUrl(raw: string, cwd: string): string {
	if (
		/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ||
		raw.startsWith("about:") ||
		raw.startsWith("data:")
	) {
		return raw;
	}
	// `localhost:3000` is a host and port, not a scheme and path.
	if (/^(localhost|\d{1,3}(\.\d{1,3}){3})(:\d+)?(\/|$)/i.test(raw)) {
		return `http://${raw}`;
	}
	const windowsAbsolute = /^[a-zA-Z]:[\\/]/.test(raw);
	const posixAbsolute = raw.startsWith("/");
	const absolute = windowsAbsolute || posixAbsolute ? raw : joinPath(cwd, raw);
	const normalized = absolute.replace(/\\/g, "/");
	return `file://${normalized.startsWith("/") ? "" : "/"}${encodeURI(normalized)}`;
}

/** Join without importing `path`, which resolves for the *host* separator. */
function joinPath(cwd: string, relative: string): string {
	const base = cwd.replace(/[\\/]+$/, "");
	return `${base}/${relative}`.replace(/\\/g, "/");
}

/**
 * How a result reads to the model.
 *
 * The console block is the point of the tool, so it is labelled and never
 * silently omitted: "nothing" stated is a result, while nothing printed is
 * indistinguishable from the tool having failed — and a model that suspects a
 * tool failed goes back to asking the user.
 */
export function renderBrowserResult(
	action: string,
	result: BrowserActionResult,
	target?: string,
): string {
	const where = result.currentUrl ?? target;
	const label = result.browser ? `${action} (${result.browser})` : action;
	const heading = where ? `${label}: ${where}` : label;
	const logs = (result.logs ?? "").trim();
	if (logs === "") {
		return `${heading}\n\nConsole: nothing. The page printed no messages and threw no errors.`;
	}
	const lines = logs.split("\n");
	const failures = lines.filter((line) =>
		/^\[(error|Page Error)/.test(line),
	).length;
	const summary =
		failures > 0
			? `Console (${lines.length} message(s), ${failures} of them errors):`
			: `Console (${lines.length} message(s), no errors):`;
	return `${heading}\n\n${summary}\n${logs}`;
}

/**
 * Split a data URL into the parts an image content block needs.
 *
 * `BrowserSession` hands back `data:image/png;base64,…` because that is what
 * the webview renders. The model's message wants the media type and the
 * payload apart.
 */
export function splitDataUrl(
	dataUrl: string,
): { data: string; mediaType: string } | undefined {
	const match = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i.exec(dataUrl);
	return match ? { mediaType: match[1], data: match[2] } : undefined;
}

/**
 * A parse error the browser reports but cannot place.
 *
 * V8 says `SyntaxError: missing ) after argument list` and stops. There is no
 * line, no column, and for a parse failure there is no stack either — the
 * script never ran. That is the whole message the model gets.
 */
const PARSE_ERROR = /\bSyntaxError\b|\bUnexpected (token|end of input)\b/;

/**
 * Whether the console reports a script that did not parse.
 *
 * A `SyntaxError` from `JSON.parse` is a script that ran and was handed bad
 * data -- a fetch that got an HTML error page -- and reading it as a parse
 * failure sent the scan after a file that parses (automaticum audit
 * 2026-11-08, B17).
 */
function reportsParseError(logs: string): boolean {
	return logs
		.split("\n")
		.some((line) => PARSE_ERROR.test(line) && !/\bJSON\b/.test(line));
}

/**
 * The local scripts a page loads by `src`, resolved against the page.
 *
 * Only inline scripts were parsed, so a page whose own `game.js` did not
 * parse came back as a silent console and a pass (B3).
 */
function localScriptSources(pagePath: string, html: string): string[] {
	const found: string[] = [];
	for (const match of html.matchAll(/<script\b([^>]*)>/gi)) {
		const src = /(?:^|\s)src\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(
			match[1] ?? "",
		);
		const value = src?.[1] ?? src?.[2] ?? src?.[3];
		if (!value || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(value)) {
			continue;
		}
		const clean = value.split(/[?#]/)[0] ?? "";
		found.push(
			clean.startsWith("/")
				? clean
				: `${pagePath.slice(0, Math.max(pagePath.lastIndexOf("/"), pagePath.lastIndexOf("\\")) + 1)}${clean}`,
		);
	}
	return found;
}

/** The local path behind a `file://` URL, or nothing for anything remote. */
export function localPathOf(url: string | undefined): string | undefined {
	if (!url?.startsWith("file://")) {
		return undefined;
	}
	try {
		const decoded = decodeURI(url.slice("file://".length));
		// `file:///C:/x` -> `C:/x`, but `file:///repo/x` -> `/repo/x`.
		return /^\/[a-zA-Z]:/.test(decoded) ? decoded.slice(1) : decoded;
	} catch {
		return undefined;
	}
}

/**
 * What an empty console means when the file itself does not parse.
 *
 * Said in the tool's own terms, because the model has just been told the page
 * printed nothing and read that as a pass — which is what the description says
 * it means. Contradicting that has to be explicit, and has to name why the
 * console was empty: the scripts never ran, so there was nothing to print.
 */
function silentNote(filePath: string, syntaxError: string): string {
	return (
		`That silence is not a pass: ${filePath} does not parse — ${syntaxError.replace(/\.+$/, "")}. ` +
		"A script that does not parse runs none of its code, so that script printed nothing and did nothing. " +
		"Fix the file and open it again: silence only counts once the page parses."
	);
}

/**
 * Locate a parse error the browser could only name.
 *
 * Measured, and this is why the tool exists in this shape: the browser
 * reported `SyntaxError: missing ) after argument list` on a 14 KB page, the
 * model had no position to work from, and it spent its entire 8,000-token
 * thinking budget counting brackets by hand — `forEach(` (1), `e=>{` (2) — and
 * still had not finished when the budget ran out. The scanner answers the same
 * question in milliseconds and it was already in this extension, one import
 * away, answering it for `check_file`.
 *
 * It also answers the case the browser did not name at all. Measured on a run
 * that ended "Task is finished — the game HTML file loads with zero JavaScript
 * errors": the last `open` came back "Console: nothing", the file on disk did
 * not parse, and the transaction was kept on that evidence. A silent console
 * and a page that never ran look identical from here, so for a local file the
 * silence is checked against the file rather than trusted.
 *
 * Only for local files: a remote page's source is not ours to scan, and the
 * error may come from a script on another host entirely.
 */
async function locateParseError(
	url: string | undefined,
	logs: string,
	readFile: (filePath: string) => Promise<string>,
	onError?: (message: string, error: unknown) => void,
): Promise<string | null> {
	const filePath = localPathOf(url);
	if (!filePath) {
		return null;
	}
	const reported = reportsParseError(logs);
	// A console that printed nothing is the tool's own definition of a pass, so
	// it is the one result worth checking against the file itself. Anything the
	// page did print means it ran.
	const silent = logs.trim() === "";
	if (!reported && !silent) {
		return null;
	}
	try {
		const source = await readFile(filePath);
		// The page and every local script it loads: any of them can be the one
		// that never ran.
		const files: Array<{ path: string; text: string }> = [
			{ path: filePath, text: source },
		];
		if (/\.html?$/i.test(filePath)) {
			for (const script of localScriptSources(filePath, source)) {
				try {
					files.push({ path: script, text: await readFile(script) });
				} catch {
					// A script that cannot be read is the browser's to report.
				}
			}
		}
		const notes: string[] = [];
		for (const file of files) {
			const missed = reported
				? undefined
				: findScriptSyntaxError(file.path, file.text);
			if (!reported && !missed) {
				continue;
			}
			const scan = describeDelimiterBalance(file.path, file.text);
			notes.push(
				...(missed ? [silentNote(file.path, missed)] : []),
				...(scan ? [scan] : []),
			);
		}
		return notes.length > 0 ? notes.join("\n\n") : null;
	} catch (error) {
		// Never mask the console output this is appended to.
		onError?.(`[Browser] delimiter scan skipped for ${filePath}`, error);
		return null;
	}
}

/** `list_browsers`'s answer: one line per browser, the default marked. */
export function renderBrowserList(choices: BrowserChoice[]): string {
	if (choices.length === 0) {
		return "No browser is available on this machine.";
	}
	const lines = choices.map(
		(choice) =>
			`- \`${choice.id}\` — ${choice.name}${choice.isDefault ? " (default)" : ""}${choice.detail ? `: ${choice.detail}` : ""}`,
	);
	return `Browsers available (pass the id as \`browser\` on \`open\`):\n${lines.join("\n")}`;
}

export function createBrowserTool(options: BrowserToolOptions): AgentTool {
	// One browser per session, built on demand and reused: launching Chrome per
	// call would cost seconds each time and lose the page between them.
	let driver: BrowserDriver | undefined;
	let launched = false;
	/** The browser asked for at launch; undefined is the host's default. */
	let launchedWith: string | undefined;

	async function getDriver(): Promise<BrowserDriver> {
		if (!driver) {
			driver = await options.createDriver();
		}
		return driver;
	}

	/**
	 * The open browser, or a new one. `browser` is only read by `open`; when it
	 * names a different browser than the open one, that one is closed first.
	 */
	async function ensureLaunched(browser?: string): Promise<BrowserDriver> {
		const current = await getDriver();
		if (launched && browser !== undefined && browser !== launchedWith) {
			try {
				await current.closeBrowser();
			} catch (error) {
				options.onError?.("[Browser] failed to close before switching", error);
			}
			launched = false;
		}
		if (!launched) {
			await current.launchBrowser(
				browser !== undefined ? { browser } : undefined,
			);
			launched = true;
			launchedWith = browser;
		}
		return current;
	}

	return createTool({
		name: BROWSER_TOOL_NAME,
		description: BROWSER_TOOL_DESCRIPTION,
		inputSchema: BROWSER_TOOL_INPUT_SCHEMA,
		execute: async (input: unknown, context): Promise<ToolOutput> => {
			const request = (input ?? {}) as BrowserToolInput;
			const action = readString(request.action);
			if (!action) {
				return `No action was given. Pass one of: ${BROWSER_ACTIONS.join(", ")}.`;
			}
			if (!(BROWSER_ACTIONS as readonly string[]).includes(action)) {
				return `\`${action}\` is not a browser action. Use one of: ${BROWSER_ACTIONS.join(", ")}.`;
			}

			if (action === "list_browsers") {
				try {
					const current = await getDriver();
					if (!current.listBrowsers) {
						return "This host opens pages in its default browser only; `browser` is not available here.";
					}
					return renderBrowserList(await current.listBrowsers());
				} catch (error) {
					const message =
						error instanceof Error ? error.message : String(error);
					options.onError?.("[Browser] list_browsers failed", error);
					return `The browsers could not be listed: ${message}`;
				}
			}

			if (action === "close") {
				if (!driver || !launched) {
					return "The browser was not open.";
				}
				try {
					await driver.closeBrowser();
				} catch (error) {
					options.onError?.("[Browser] failed to close", error);
				}
				launched = false;
				driver = undefined;
				return "Browser closed.";
			}

			if (action === "snapshot") {
				if (!driver || !launched) {
					return "No page is open: `open` one first.";
				}
				if (!driver.evaluate) return NO_REFS;
				try {
					return renderSnapshot(
						(await driver.evaluate(SNAPSHOT_SCRIPT)) as PageSnapshot,
					);
				} catch (error) {
					const message =
						error instanceof Error ? error.message : String(error);
					return `The page's elements could not be listed: ${message}`;
				}
			}

			let result: BrowserActionResult;
			let target: string | undefined;
			let acted: BrowserDriver | undefined;
			try {
				const session = await ensureLaunched(
					action === "open"
						? readString(request.browser)?.toLowerCase()
						: undefined,
				);
				acted = session;
				switch (action) {
					case "open": {
						const url = readString(request.url);
						if (!url) {
							return "`open` needs a `url`. Pass the page to load, or the absolute path of a local file.";
						}
						target = toNavigableUrl(url, options.cwd);
						result = await session.navigateToUrl(target);
						break;
					}
					case "click": {
						const ref = readString(request.ref);
						if (ref !== undefined) {
							const found = await refCoordinate(session, ref);
							if ("error" in found) return found.error;
							result = await session.click(found.coordinate);
							break;
						}
						const coordinate = readString(request.coordinate);
						if (!coordinate || !/^\s*\d+\s*,\s*\d+\s*$/.test(coordinate)) {
							return '`click` needs a `ref` from the element list (e.g. "@e3") or a `coordinate` of the form "x,y" in page pixels.';
						}
						result = await session.click(coordinate.replace(/\s+/g, ""));
						break;
					}
					case "type": {
						const text = readString(request.text);
						if (text === undefined) {
							return "`type` needs `text` to type.";
						}
						const ref = readString(request.ref);
						if (ref !== undefined) {
							const found = await refCoordinate(session, ref);
							if ("error" in found) return found.error;
							await session.click(found.coordinate);
						}
						result = await session.type(text);
						break;
					}
					case "scroll_down":
						result = await session.scrollDown();
						break;
					default:
						result = await session.scrollUp();
						break;
				}
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				options.onError?.(`[Browser] ${action} failed`, error);
				return `The browser could not ${action}: ${message}`;
			}

			const rendered = renderBrowserResult(action, result, target);
			const located = await locateParseError(
				result.currentUrl ?? target,
				result.logs ?? "",
				options.readFile ?? ((filePath) => fs.readFile(filePath, "utf-8")),
				options.onError,
			);
			const elements = acted ? await elementsOf(acted) : "";
			const text = [rendered, located, elements]
				.filter((part) => part)
				.join("\n\n");

			// A screenshot is only worth its tokens to a model that can see it.
			// The metadata defaults to true when a model declares no capabilities
			// at all, so this asks for an explicit yes: sending an image to a
			// text-only model spends the context window on nothing it can read.
			if (
				context?.metadata?.modelSupportsImages !== true ||
				!result.screenshot
			) {
				return text;
			}
			const image = splitDataUrl(result.screenshot);
			if (!image) {
				return text;
			}
			const sizeNote = screenshotSizeNote(imageSizeFromBase64(image.data));
			return [
				{ type: "text", text: sizeNote ? `${text}\n\n${sizeNote}` : text },
				{ type: "image", data: image.data, mediaType: image.mediaType },
			];
		},
	});
}
