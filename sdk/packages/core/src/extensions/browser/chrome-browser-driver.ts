import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveClineDataDir } from "@cline/shared/storage";
import type {
	BrowserActionResult,
	BrowserChoice,
	BrowserDriver,
	BrowserLaunchOptions,
} from "../tools/browser";
import {
	engineOf,
	findLocalBrowser,
	findLocalBrowsers,
	identifyBrowser,
	LOCAL_BROWSER_NAMES,
	LOCAL_BROWSER_ORDER,
	type LocalBrowserId,
	puppeteerLaunchOptions,
} from "./browser-catalog";
import { launchWithFallback } from "./browser-launch";
import { startBrowserProcess } from "./browser-process";

/**
 * A `browser` driver for a host without VS Code: the seven methods the tool
 * needs, against a headless Chrome, through puppeteer.
 *
 * The extension drives the tool through its `BrowserSession`, which is wired
 * into the editor's state manager and webview. Moved here from the CLI so
 * every other host (the CLI, automaticum's runner) drives the same code.
 * Deliberately the same library the extension uses rather than a second
 * implementation over the DevTools protocol: `browser` decides whether a page
 * works, and two hosts answering that through different machinery is how
 * hosts drift apart.
 *
 * `puppeteer-core` is an optional peer of this package, loaded on the first
 * page opened: a host that never browses neither pays for it nor needs it.
 */

/** Matches the extension's `BrowserSession`, which reports PNG for the model. */
const SCREENSHOT_TYPE = "png" as const;

/** What the extension's default viewport is, so a screenshot means the same. */
const DEFAULT_VIEWPORT = { width: 1280, height: 800 };

export interface BrowserViewport {
	width: number;
	height: number;
}

/**
 * The viewport the person chose in the extension's browser settings, which
 * the CLI shares through `globalState.json`. This driver used 900×600 whatever
 * was chosen; GLM misjudged positions in those screenshots by about 1.12×
 * where it read 1280×800 ones 1:1 (1795897838789_ifdbk).
 */
export function storedBrowserViewport(
	globalStatePath = join(resolveClineDataDir(), "globalState.json"),
): BrowserViewport | undefined {
	try {
		const state = JSON.parse(readFileSync(globalStatePath, "utf8")) as {
			browserSettings?: { viewport?: { width?: unknown; height?: unknown } };
		};
		const viewport = state.browserSettings?.viewport;
		const width = Number(viewport?.width);
		const height = Number(viewport?.height);
		return Number.isInteger(width) &&
			Number.isInteger(height) &&
			width >= 200 &&
			height >= 200 &&
			width <= 4096 &&
			height <= 4096
			? { width, height }
			: undefined;
	} catch {
		return undefined;
	}
}

/**
 * How a page is waited for, as the extension's `BrowserSession` waits: until
 * the DOM is in and the network is nearly idle, for at most 7 s, then until
 * the HTML has stopped growing. The same page has to produce the same console
 * text on every host, and these waits decide what text there is.
 */
const NAVIGATION_TIMEOUT_MS = 7_000;
const NAVIGATION_WAIT_UNTIL = ["domcontentloaded", "networkidle2"];
const HTML_STABLE_TIMEOUT_MS = 5_000;
const HTML_STABLE_CHECK_MS = 500;
const HTML_STABLE_ITERATIONS = 3;
/** How long the console has to be quiet before the answer is taken. */
const CONSOLE_QUIET_MS = 500;
const CONSOLE_QUIET_TIMEOUT_MS = 3_000;
/** The extension's local-mode user agent. */
export const CHROME_USER_AGENT =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36";

const sleep = (ms: number) =>
	new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Where Chrome usually is, in the order a Linux or macOS box tends to have it.
 * Built on each call so an environment set after import is read.
 */
export function chromeCandidates(): string[] {
	return [
		process.env.CHROME_PATH,
		process.env.PUPPETEER_EXECUTABLE_PATH,
		"/usr/bin/google-chrome",
		"/usr/bin/google-chrome-stable",
		"/usr/bin/chromium",
		"/usr/bin/chromium-browser",
		"/snap/bin/chromium",
		"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
		"/Applications/Chromium.app/Contents/MacOS/Chromium",
		"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
		"C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
	].filter((candidate): candidate is string => Boolean(candidate));
}

/**
 * The browser this machine already has. No download: a host that silently
 * pulled 150 MB on the first tool call would be a worse surprise than a clear
 * message saying which paths were tried.
 */
export function findChrome(): string | undefined {
	return chromeCandidates().find((candidate) => existsSync(candidate));
}

export class MissingChromeError extends Error {
	constructor() {
		super(
			"No Chrome or Chromium was found, so the `browser` tool cannot open a page. " +
				`Install one, or set CHROME_PATH to its executable. Looked in: ${chromeCandidates().join(", ")}.`,
		);
		this.name = "MissingChromeError";
	}
}

/** Only the parts of puppeteer used here, so it can be typed without it. */
interface PuppeteerLike {
	launch: (options: Record<string, unknown>) => Promise<PuppeteerBrowser>;
	connect: (options: Record<string, unknown>) => Promise<PuppeteerBrowser>;
}
interface PuppeteerBrowser {
	newPage: () => Promise<PuppeteerPage>;
	close: () => Promise<void>;
}
interface PuppeteerPage {
	goto: (url: string, options: Record<string, unknown>) => Promise<unknown>;
	waitForNavigation: (options: Record<string, unknown>) => Promise<unknown>;
	content: () => Promise<string>;
	url: () => string;
	screenshot: (options: Record<string, unknown>) => Promise<string | Buffer>;
	evaluate: (fn: unknown, ...args: unknown[]) => Promise<unknown>;
	mouse: { click: (x: number, y: number) => Promise<void> };
	keyboard: { type: (text: string) => Promise<void> };
	on: (event: string, handler: (payload: unknown) => void) => void;
	off: (event: string, handler: (payload: unknown) => void) => void;
}
/**
 * How a host hands over puppeteer: `() => import("puppeteer-core")` written in
 * the host's own code, so its bundler sees the import and includes the module.
 */
export type PuppeteerLoader = () => Promise<unknown>;

/**
 * Named through a variable so neither this package's bundler nor a host's
 * pulls puppeteer in through core: it is an optional peer, resolved at run
 * time from where the host installed it, unless the host passes a loader.
 */
const PUPPETEER_MODULE: string = "puppeteer-core";

/**
 * Load puppeteer-core, or say what is missing. Kept in one place so both
 * drivers fail the same way when a host was installed without it.
 */
export async function loadPuppeteer(
	loader?: PuppeteerLoader,
): Promise<unknown> {
	try {
		const loaded = (await (loader ? loader() : import(PUPPETEER_MODULE))) as {
			launch?: unknown;
			default?: unknown;
		};
		// A CommonJS build seen through `import()` has its exports on `default`.
		return loaded.launch ? loaded : (loaded.default ?? loaded);
	} catch (error) {
		throw new Error(
			`puppeteer-core is not installed, so Chrome cannot be driven: ${
				error instanceof Error ? error.message : String(error)
			}. Install puppeteer-core beside @cline/core.`,
		);
	}
}

/**
 * Formatted exactly as the extension's `BrowserSession` formats it. Not
 * cosmetic: the tool scans this text for a parse failure and locates the
 * unbalanced bracket in the file. A plain `log` goes through unprefixed there,
 * so it does here.
 */
function describeConsoleMessage(message: unknown): string {
	const typed = message as { type?: () => string; text?: () => string };
	const kind = typed.type?.() ?? "log";
	const text = typed.text?.() ?? String(message);
	return kind === "log" ? text : `[${kind}] ${text}`;
}

export interface ChromeBrowserDriverOptions {
	headless?: boolean;
	/** Chrome's executable. Defaults to the first of `chromeCandidates()` that exists. */
	chromePath?: string;
	launchTimeoutMs?: number;
	/**
	 * Arguments Chrome starts with. The default disables the sandbox, because
	 * a CLI is routinely run as root in a container, where Chrome's sandbox
	 * refuses to start; this browser only opens pages the model could already
	 * read off disk.
	 */
	args?: string[];
	/** How to load puppeteer-core. Defaults to resolving the installed peer. */
	loadPuppeteer?: PuppeteerLoader;
	/**
	 * Where to tell the person what the launch did: an update applied, a
	 * fallback browser used. Never the model; a host without one stays quiet.
	 */
	warn?: (message: string) => void;
	/**
	 * The page size. Defaults to the browser settings' viewport (read at each
	 * launch, so a change applies to the next one), else 900×600.
	 */
	viewport?: BrowserViewport;
}

export const DEFAULT_CHROME_ARGS = [
	`--user-agent=${CHROME_USER_AGENT}`,
	"--no-sandbox",
	"--disable-setuid-sandbox",
	"--disable-dev-shm-usage",
	"--allow-file-access-from-files",
];

/**
 * Wait until the page's HTML has stopped growing: `networkidle0` may never
 * come, and not waiting could answer before a script has run.
 */
async function waitTillHtmlStable(page: PuppeteerPage): Promise<void> {
	const maxChecks = HTML_STABLE_TIMEOUT_MS / HTML_STABLE_CHECK_MS;
	let lastSize = 0;
	let stable = 0;
	for (let check = 1; check <= maxChecks; check++) {
		const size = (await page.content()).length;
		stable = lastSize !== 0 && size === lastSize ? stable + 1 : 0;
		if (stable >= HTML_STABLE_ITERATIONS) {
			return;
		}
		lastSize = size;
		await sleep(HTML_STABLE_CHECK_MS);
	}
}

function isTimeout(error: unknown): boolean {
	return error instanceof Error && error.name === "TimeoutError";
}

/**
 * A driver that launches Chrome on first use and keeps it for the session,
 * answering every action as the extension's `BrowserSession` (local mode)
 * does. The tool owns the lifecycle -- it builds the driver lazily and calls
 * `closeBrowser` at the end.
 */
export function createChromeBrowserDriver(
	options?: ChromeBrowserDriverOptions,
): BrowserDriver {
	let browser: PuppeteerBrowser | undefined;
	let page: PuppeteerPage | undefined;
	let mousePosition: string | undefined;
	/** What the next launch starts: a listed browser id, or the default. */
	let requested: string | undefined;
	let browserName: string | undefined;
	let viewport: BrowserViewport = options?.viewport ?? DEFAULT_VIEWPORT;

	/** The executable for `requested`, or for the default. */
	function resolveExecutable(): { executablePath: string; id: LocalBrowserId } {
		if (requested) {
			if (!(LOCAL_BROWSER_ORDER as readonly string[]).includes(requested)) {
				throw new Error(
					`\`${requested}\` is not a browser this host can start. Use one of: ${findLocalBrowsers()
						.map((found) => found.id)
						.join(", ")}.`,
				);
			}
			const found = findLocalBrowser(requested as LocalBrowserId);
			if (!found) {
				throw new Error(
					`${LOCAL_BROWSER_NAMES[requested as LocalBrowserId]} is not installed here. Installed: ${
						findLocalBrowsers()
							.map((other) => other.id)
							.join(", ") || "none"
					}.`,
				);
			}
			return { executablePath: found.executablePath, id: found.id };
		}
		const executablePath =
			options?.chromePath ??
			findChrome() ??
			findLocalBrowsers()[0]?.executablePath;
		if (!executablePath) {
			throw new MissingChromeError();
		}
		return { executablePath, id: identifyBrowser(executablePath) };
	}

	/**
	 * Start the browser through the shared launch chain: a named browser is
	 * that one (started again once if an update stopped its first start); the
	 * default is the configured one or Chrome, then every other installed
	 * browser. Messages about what happened go to `options.warn`, not the model.
	 */
	async function ensurePage(): Promise<PuppeteerPage> {
		if (page) {
			return page;
		}
		viewport = options?.viewport ?? storedBrowserViewport() ?? DEFAULT_VIEWPORT;
		const puppeteer = (await loadPuppeteer(
			options?.loadPuppeteer,
		)) as PuppeteerLike;
		const { browser: started, executablePath } = await launchWithFallback({
			resolvePrimary: async () => {
				const resolved = resolveExecutable();
				return {
					executablePath: resolved.executablePath,
					source: requested ? `asked for: ${requested}` : "default",
				};
			},
			resolveFallbacks: async () =>
				requested
					? []
					: findLocalBrowsers().map((found) => found.executablePath),
			launch: (path) => {
				const launchOptions = puppeteerLaunchOptions(
					engineOf(identifyBrowser(path)),
					{
						executablePath: path,
						chromiumArgs: options?.args ?? DEFAULT_CHROME_ARGS,
						defaultViewport: viewport,
						timeout: options?.launchTimeoutMs ?? 30_000,
					},
				);
				if (options?.headless === false) {
					launchOptions.headless = false;
				}
				return startBrowserProcess(puppeteer, launchOptions).then(
					(started) => started.browser,
				);
			},
			warn: (message) => options?.warn?.(message),
		});
		browser = started;
		browserName = LOCAL_BROWSER_NAMES[identifyBrowser(executablePath)];
		page = await started.newPage();
		return page;
	}

	/**
	 * Run one action and report what the page said during it: console output,
	 * uncaught errors (`[Page Error]`, by `toString()` so a parse failure keeps
	 * the `SyntaxError:` the tool's bracket locator keys on), a failure of the
	 * action (`[Error]`), and a timeout only when nothing else was said -- a
	 * page that polls never reaches networkidle2 and is working fine, but a
	 * timeout that is the only thing that happened may be a page that never
	 * loaded.
	 */
	async function doAction(
		action: (current: PuppeteerPage) => Promise<void>,
	): Promise<BrowserActionResult> {
		const current = await ensurePage();
		const logs: string[] = [];
		let lastLogAt = Date.now();
		const onConsole = (message: unknown) => {
			logs.push(describeConsoleMessage(message));
			lastLogAt = Date.now();
		};
		const onPageError = (error: unknown) => {
			logs.push(`[Page Error] ${String(error)}`);
			lastLogAt = Date.now();
		};
		current.on("console", onConsole);
		current.on("pageerror", onPageError);
		try {
			try {
				await action(current);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				if (!isTimeout(error)) {
					logs.push(`[Error] ${message}`);
				} else if (logs.length === 0) {
					logs.push(`[Timeout] ${message}`);
				}
			}
			const quietBy = Date.now() + CONSOLE_QUIET_TIMEOUT_MS;
			while (
				Date.now() - lastLogAt < CONSOLE_QUIET_MS &&
				Date.now() < quietBy
			) {
				await sleep(100);
			}
			let screenshot: string | undefined;
			try {
				const shot = await current.screenshot({
					encoding: "base64",
					type: SCREENSHOT_TYPE,
				});
				screenshot = shot ? `data:image/png;base64,${String(shot)}` : undefined;
			} catch {
				// The console output says whether the page works; losing the
				// image must not lose it.
				screenshot = undefined;
			}
			return {
				screenshot,
				logs: logs.join("\n"),
				currentUrl: current.url(),
				...(mousePosition ? { currentMousePosition: mousePosition } : {}),
				...(browserName ? { browser: browserName } : {}),
			};
		} finally {
			current.off("console", onConsole);
			current.off("pageerror", onPageError);
		}
	}

	const scrollBy = (delta: number) =>
		doAction(async (current) => {
			await current.evaluate((top: number) => {
				// biome-ignore lint/suspicious/noExplicitAny: the page's window
				(globalThis as any).scrollBy({ top, behavior: "auto" });
			}, delta);
			await sleep(300);
		});

	return {
		async launchBrowser(launch?: BrowserLaunchOptions) {
			requested = launch?.browser;
			await ensurePage();
		},
		async listBrowsers(): Promise<BrowserChoice[]> {
			const configured = options?.chromePath ?? findChrome();
			const defaultId = configured
				? identifyBrowser(configured)
				: findLocalBrowsers()[0]?.id;
			const choices: BrowserChoice[] = findLocalBrowsers().map((found) => ({
				id: found.id,
				name: found.name,
				detail: found.executablePath,
				...(found.id === defaultId ? { isDefault: true } : {}),
			}));
			if (
				configured &&
				!choices.some((choice) => choice.detail === configured)
			) {
				const id = identifyBrowser(configured);
				const listed = choices.find((choice) => choice.id === id);
				if (listed) {
					listed.detail = configured;
				} else {
					choices.unshift({
						id,
						name: LOCAL_BROWSER_NAMES[id],
						detail: configured,
						isDefault: true,
					});
				}
			}
			return choices;
		},
		navigateToUrl(url: string) {
			return doAction(async (current) => {
				await current.goto(url, {
					timeout: NAVIGATION_TIMEOUT_MS,
					waitUntil: NAVIGATION_WAIT_UNTIL,
				});
				await waitTillHtmlStable(current);
			});
		},
		async click(coordinate: string) {
			const [x, y] = coordinate.split(",").map((part) => Number(part.trim()));
			if (!Number.isFinite(x) || !Number.isFinite(y)) {
				throw new Error(
					`\`coordinate\` must be "x,y" in pixels; received ${coordinate}.`,
				);
			}
			return doAction(async (current) => {
				let networkActivity = false;
				const onRequest = () => {
					networkActivity = true;
				};
				current.on("request", onRequest);
				try {
					await current.mouse.click(x, y);
					mousePosition = coordinate;
					await sleep(100);
					// A click that started a load is waited for like a navigation.
					if (networkActivity) {
						await current
							.waitForNavigation({
								waitUntil: NAVIGATION_WAIT_UNTIL,
								timeout: NAVIGATION_TIMEOUT_MS,
							})
							.catch(() => {});
						await waitTillHtmlStable(current);
					}
				} finally {
					current.off("request", onRequest);
				}
			});
		},
		type(text: string) {
			return doAction(async (current) => {
				await current.keyboard.type(text);
			});
		},
		scrollDown: () => scrollBy(viewport.height),
		scrollUp: () => scrollBy(-viewport.height),
		async evaluate(script: string) {
			if (!page) throw new Error("No page is open: `open` one first.");
			return page.evaluate(script);
		},
		async closeBrowser() {
			const closing = browser;
			browser = undefined;
			page = undefined;
			mousePosition = undefined;
			browserName = undefined;
			await closing?.close();
			return {};
		},
	};
}
