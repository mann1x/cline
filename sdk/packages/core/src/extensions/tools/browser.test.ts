import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	BROWSER_ACTIONS,
	BROWSER_TOOL_INPUT_SCHEMA,
	type BrowserActionResult,
	type BrowserDriver,
	createBrowserTool,
	localPathOf,
	renderBrowserResult,
	splitDataUrl,
	toNavigableUrl,
} from "./browser";

const CWD = "/repo";

const PNG = "data:image/png;base64,QkFTRTY0REFUQQ==";

function result(
	overrides: Partial<BrowserActionResult> = {},
): BrowserActionResult {
	return {
		logs: "",
		currentUrl: "file:///repo/game.html",
		screenshot: PNG,
		...overrides,
	} as BrowserActionResult;
}

function fakeDriver(overrides: Partial<BrowserDriver> = {}) {
	const driver = {
		launchBrowser: vi.fn(async () => {}),
		navigateToUrl: vi.fn(async () => result()),
		click: vi.fn(async () => result()),
		type: vi.fn(async () => result()),
		scrollDown: vi.fn(async () => result()),
		scrollUp: vi.fn(async () => result()),
		closeBrowser: vi.fn(async () => ({})),
		...overrides,
	};
	return driver as BrowserDriver & typeof driver;
}

function run(
	tool: ReturnType<typeof createBrowserTool>,
	input: unknown,
	modelSupportsImages = false,
) {
	return tool.execute(input, { metadata: { modelSupportsImages } } as never);
}

beforeEach(() => {
	vi.clearAllMocks();
});

describe("toNavigableUrl", () => {
	it("leaves a real URL alone", () => {
		expect(toNavigableUrl("http://localhost:5173/index.html", CWD)).toBe(
			"http://localhost:5173/index.html",
		);
		expect(toNavigableUrl("file:///c:/x/game.html", CWD)).toBe(
			"file:///c:/x/game.html",
		);
	});

	it("gives a bare host and port the scheme it is missing", () => {
		// `localhost:3000` parses as scheme `localhost`, which goes nowhere.
		expect(toNavigableUrl("localhost:3000", CWD)).toBe("http://localhost:3000");
		expect(toNavigableUrl("127.0.0.1:8080/app", CWD)).toBe(
			"http://127.0.0.1:8080/app",
		);
	});

	it("converts a Windows path, backslashes and all", () => {
		expect(toNavigableUrl("C:\\Users\\manni\\game.html", CWD)).toBe(
			"file:///C:/Users/manni/game.html",
		);
	});

	it("converts a POSIX path", () => {
		expect(toNavigableUrl("/repo/game.html", CWD)).toBe(
			"file:///repo/game.html",
		);
	});

	it("resolves a relative path against the working directory", () => {
		expect(toNavigableUrl("game.html", "/repo/src")).toBe(
			"file:///repo/src/game.html",
		);
	});

	it("escapes a path with a space in it", () => {
		expect(toNavigableUrl("/repo/my game.html", CWD)).toBe(
			"file:///repo/my%20game.html",
		);
	});
});

describe("renderBrowserResult", () => {
	it("says nothing was printed rather than printing nothing", () => {
		// Silence reads as a failed call, and a model that suspects a tool
		// failed goes back to asking the user.
		const text = renderBrowserResult("open", result({ logs: "" }));
		expect(text).toContain("Console: nothing");
		expect(text).toContain("printed no messages and threw no errors");
	});

	it("counts the errors it found", () => {
		const text = renderBrowserResult(
			"open",
			result({
				logs: "[Page Error] SyntaxError: Unexpected token ')'\nlevel loaded\n[error] boom",
			}),
		);
		expect(text).toContain("Console (3 message(s), 2 of them errors):");
		expect(text).toContain("SyntaxError: Unexpected token ')'");
	});

	it("says so when there were messages but no errors", () => {
		expect(
			renderBrowserResult("open", result({ logs: "level loaded" })),
		).toContain("1 message(s), no errors");
	});

	it("names where it ended up, not only where it was sent", () => {
		const text = renderBrowserResult(
			"open",
			result({ currentUrl: "http://localhost:3000/login" }),
			"http://localhost:3000",
		);
		expect(text).toContain("http://localhost:3000/login");
	});
});

describe("splitDataUrl", () => {
	it("separates the media type from the payload", () => {
		expect(splitDataUrl(PNG)).toEqual({
			mediaType: "image/png",
			data: "QkFTRTY0REFUQQ==",
		});
	});

	it("returns nothing for something that is not an image data URL", () => {
		expect(splitDataUrl("https://example.com/a.png")).toBeUndefined();
		expect(splitDataUrl("")).toBeUndefined();
	});
});

describe("localPathOf", () => {
	it("unwraps a Windows file URL", () => {
		expect(localPathOf("file:///C:/Users/manni/game.html")).toBe(
			"C:/Users/manni/game.html",
		);
	});

	it("unwraps a POSIX file URL and decodes escapes", () => {
		expect(localPathOf("file:///repo/my%20game.html")).toBe(
			"/repo/my game.html",
		);
	});

	it("declines anything remote", () => {
		// A remote page's source is not ours to scan, and the failing script may
		// live on another host entirely.
		expect(localPathOf("http://localhost:3000/app.js")).toBeUndefined();
		expect(localPathOf(undefined)).toBeUndefined();
	});
});

describe("the delimiter scan on a parse error", () => {
	const BROKEN =
		"<body><script>\nfoo.forEach(e=>{if(e){bar();}});\n</script></body>";

	function toolFor(logs: string, files: Record<string, string> = {}) {
		return createBrowserTool({
			cwd: CWD,
			createDriver: () =>
				fakeDriver({ navigateToUrl: vi.fn(async () => result({ logs })) }),
			readFile: async (filePath: string) => {
				const text = files[filePath];
				if (text === undefined) {
					throw new Error(`ENOENT ${filePath}`);
				}
				return text;
			},
		});
	}

	it("names the opener the browser could not", async () => {
		// Measured: the browser said `SyntaxError: missing ) after argument
		// list` with no line, and the model spent its entire 8,000-token
		// thinking budget counting brackets by hand rather than finding it.
		const tool = toolFor(
			"[Page Error] SyntaxError: missing ) after argument list",
			{
				"/repo/game.html":
					"<body><script>\nfoo.forEach(e=>{if(e){bar();}}});\n</script></body>",
			},
		);

		const output = await run(tool, { action: "open", url: "/repo/game.html" });

		expect(output).toContain("SyntaxError");
		expect(output).toContain("Delimiter scan");
		expect(output).toContain("line 2");
	});

	// automaticum audit 2026-11-08, B3: only inline scripts were parsed.
	it("checks a silent page's own src scripts too", async () => {
		const tool = toolFor("", {
			"/repo/game.html": '<body><script src="game.js"></script></body>',
			"/repo/game.js": "function f( {\n  go();\n",
		});

		const output = await run(tool, { action: "open", url: "/repo/game.html" });

		expect(output).toContain(
			"That silence is not a pass: /repo/game.js does not parse",
		);
	});

	// B17: a runtime JSON.parse SyntaxError is bad data, not a script that
	// did not parse.
	it("does not read a runtime JSON SyntaxError as a parse failure", async () => {
		const tool = toolFor(
			`[Page Error] SyntaxError: Unexpected token '<', "<!doctype "... is not valid JSON`,
			{ "/repo/game.html": BROKEN },
		);

		expect(
			await run(tool, { action: "open", url: "/repo/game.html" }),
		).not.toContain("Delimiter scan");
	});

	it("stays quiet when the page threw something that is not a parse error", async () => {
		const tool = toolFor("[Page Error] TypeError: x is not a function", {
			"/repo/game.html": BROKEN,
		});

		expect(
			await run(tool, { action: "open", url: "/repo/game.html" }),
		).not.toContain("Delimiter scan");
	});

	it("stays quiet for a remote page", async () => {
		const tool = toolFor("[Page Error] SyntaxError: Unexpected token )");

		const output = await run(tool, {
			action: "open",
			url: "http://localhost:3000",
		});

		expect(output).toContain("SyntaxError");
		expect(output).not.toContain("Delimiter scan");
	});

	it("is skipped, not fatal, when the file cannot be read", async () => {
		const tool = toolFor("[Page Error] SyntaxError: Unexpected token )");

		expect(
			await run(tool, { action: "open", url: "/repo/gone.html" }),
		).toContain("SyntaxError");
	});

	// The run this exists for: the browser reported nothing at all on a page
	// whose scripts do not parse, and the model read "nothing printed" as the
	// pass this tool's own description says it is.
	it("contradicts a silent console when the file does not parse", async () => {
		const tool = toolFor("", {
			"/repo/game.html":
				"<body><script>\nfoo.forEach(e=>{if(e){bar();}};\n});\n</script></body>",
		});

		const output = await run(tool, { action: "open", url: "/repo/game.html" });

		expect(output).toContain("That silence is not a pass");
		expect(output).toContain("does not parse");
		expect(output).toContain("Delimiter scan");
	});

	it("leaves a silent console alone when the file does parse", async () => {
		const tool = toolFor("", { "/repo/game.html": BROKEN });

		const output = await run(tool, { action: "open", url: "/repo/game.html" });

		expect(output).toContain("The page printed no messages");
		expect(output).not.toContain("That silence is not a pass");
	});

	// Anything printed is proof the scripts ran, so the file is not re-judged.
	it("leaves a console that printed something alone", async () => {
		const tool = toolFor("[console] ready", {
			"/repo/game.html":
				"<body><script>\nfoo.forEach(e=>{if(e){bar();}};\n});\n</script></body>",
		});

		expect(
			await run(tool, { action: "open", url: "/repo/game.html" }),
		).not.toContain("That silence is not a pass");
	});

	it("says nothing about a silent remote page", async () => {
		const tool = toolFor("");

		expect(
			await run(tool, { action: "open", url: "http://localhost:3000" }),
		).not.toContain("That silence is not a pass");
	});
});

describe("browser", () => {
	it("launches once and reuses the page across calls", async () => {
		// Relaunching per call would cost seconds each time and lose the page.
		const driver = fakeDriver();
		const tool = createBrowserTool({ cwd: CWD, createDriver: () => driver });

		await run(tool, { action: "open", url: "/repo/game.html" });
		await run(tool, { action: "scroll_down" });

		expect(driver.launchBrowser).toHaveBeenCalledTimes(1);
	});

	it("does not spawn a browser until it is called", () => {
		const createDriver = vi.fn(() => fakeDriver());
		createBrowserTool({ cwd: CWD, createDriver });

		expect(createDriver).not.toHaveBeenCalled();
	});

	it("reports the console output of the page it opened", async () => {
		const driver = fakeDriver({
			navigateToUrl: vi.fn(async () =>
				result({ logs: "[Page Error] SyntaxError: Unexpected token ')'" }),
			),
		});
		const tool = createBrowserTool({ cwd: CWD, createDriver: () => driver });

		const output = await run(tool, { action: "open", url: "/repo/game.html" });

		expect(output).toContain("SyntaxError");
		expect(driver.navigateToUrl).toHaveBeenCalledWith("file:///repo/game.html");
	});

	it("attaches a screenshot for a model that can see it", async () => {
		const tool = createBrowserTool({
			cwd: CWD,
			createDriver: () => fakeDriver(),
		});

		const output = await run(
			tool,
			{ action: "open", url: "/repo/game.html" },
			true,
		);

		expect(output).toEqual([
			{ type: "text", text: expect.stringContaining("Console") },
			{ type: "image", data: "QkFTRTY0REFUQQ==", mediaType: "image/png" },
		]);
	});

	it("states the screenshot's pixel size beside it", async () => {
		// GLM saw 900×600 screenshots ~1000 px wide and clicked 11% off.
		const tool = createBrowserTool({
			cwd: CWD,
			createDriver: () =>
				fakeDriver({
					navigateToUrl: vi.fn(async () =>
						result({
							screenshot:
								"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAA4QAAAJYCAIAAAC1p7+M",
						}),
					),
				}),
		});
		const output = (await run(
			tool,
			{ action: "open", url: "/repo/game.html" },
			true,
		)) as Array<{ text?: string }>;
		expect(output[0].text).toContain("Screenshot: 900×600 px.");
	});

	it("sends text only to a model that cannot", async () => {
		// An image a model cannot read is context window spent on nothing.
		const tool = createBrowserTool({
			cwd: CWD,
			createDriver: () => fakeDriver(),
		});

		expect(
			typeof (await run(
				tool,
				{ action: "open", url: "/repo/game.html" },
				false,
			)),
		).toBe("string");
	});

	it("withholds the image when the model declares no capabilities at all", async () => {
		// The metadata defaults to true in that case, so this asks for an
		// explicit yes rather than trusting the default.
		const tool = createBrowserTool({
			cwd: CWD,
			createDriver: () => fakeDriver(),
		});

		const output = await tool.execute(
			{ action: "open", url: "/repo/game.html" },
			{} as never,
		);

		expect(typeof output).toBe("string");
	});

	it("asks for a url instead of failing when open has none", async () => {
		const driver = fakeDriver();
		const tool = createBrowserTool({ cwd: CWD, createDriver: () => driver });

		expect(await run(tool, { action: "open" })).toContain("needs a `url`");
	});

	it("clicks where it is told", async () => {
		const driver = fakeDriver();
		const tool = createBrowserTool({ cwd: CWD, createDriver: () => driver });

		await run(tool, { action: "click", coordinate: " 450 , 300 " });

		expect(driver.click).toHaveBeenCalledWith("450,300");
	});

	it("rejects a coordinate that is not one", async () => {
		const tool = createBrowserTool({
			cwd: CWD,
			createDriver: () => fakeDriver(),
		});

		expect(
			await run(tool, { action: "click", coordinate: "the button" }),
		).toContain('"x,y"');
	});

	it("names the actions it has when given one it does not", async () => {
		const tool = createBrowserTool({
			cwd: CWD,
			createDriver: () => fakeDriver(),
		});

		const output = await run(tool, { action: "screenshot" });

		expect(output).toContain("is not a browser action");
		expect(output).toContain("scroll_down");
	});

	it("asks for an action when given none", async () => {
		const tool = createBrowserTool({
			cwd: CWD,
			createDriver: () => fakeDriver(),
		});

		expect(await run(tool, {})).toContain("No action was given");
	});

	it("closes the browser and can open a fresh one afterwards", async () => {
		const driver = fakeDriver();
		const tool = createBrowserTool({ cwd: CWD, createDriver: () => driver });

		await run(tool, { action: "open", url: "/repo/game.html" });
		expect(await run(tool, { action: "close" })).toBe("Browser closed.");
		await run(tool, { action: "open", url: "/repo/game.html" });

		expect(driver.closeBrowser).toHaveBeenCalledTimes(1);
		expect(driver.launchBrowser).toHaveBeenCalledTimes(2);
	});

	it("says the browser was not open rather than erroring", async () => {
		const tool = createBrowserTool({
			cwd: CWD,
			createDriver: () => fakeDriver(),
		});

		expect(await run(tool, { action: "close" })).toBe(
			"The browser was not open.",
		);
	});

	it("reports a browser that will not start, in words", async () => {
		const tool = createBrowserTool({
			cwd: CWD,
			createDriver: () =>
				fakeDriver({
					launchBrowser: vi.fn(async () => {
						throw new Error("Chrome not found");
					}),
				}),
		});

		expect(
			await run(tool, { action: "open", url: "/repo/game.html" }),
		).toContain("Chrome not found");
	});

	it("reports a navigation that failed without claiming the page is fine", async () => {
		const tool = createBrowserTool({
			cwd: CWD,
			createDriver: () =>
				fakeDriver({
					navigateToUrl: vi.fn(async () => {
						throw new Error("net::ERR_CONNECTION_REFUSED");
					}),
				}),
		});

		const output = await run(tool, {
			action: "open",
			url: "http://localhost:3000",
		});

		expect(output).toContain("could not open");
		expect(output).toContain("ERR_CONNECTION_REFUSED");
	});
});

describe("choosing a browser", () => {
	const choices = [
		{ id: "chrome", name: "Chrome", detail: "C:\\chrome.exe", isDefault: true },
		{ id: "firefox", name: "Firefox", detail: "C:\\firefox.exe" },
		{ id: "vscode", name: "VS Code's integrated browser" },
	];

	it("lists the browsers the host can start, default marked, without starting one", async () => {
		const driver = fakeDriver({ listBrowsers: vi.fn(async () => choices) });
		const tool = createBrowserTool({ cwd: CWD, createDriver: () => driver });
		const text = String(await run(tool, { action: "list_browsers" }));
		expect(text).toContain("- `chrome` — Chrome (default): C:\\chrome.exe");
		expect(text).toContain("- `firefox` — Firefox: C:\\firefox.exe");
		expect(text).toContain("- `vscode` — VS Code's integrated browser");
		expect(driver.launchBrowser).not.toHaveBeenCalled();
	});

	it("says so when the host has only its default browser", async () => {
		const tool = createBrowserTool({
			cwd: CWD,
			createDriver: () => fakeDriver(),
		});
		expect(String(await run(tool, { action: "list_browsers" }))).toContain(
			"default browser only",
		);
	});

	it("starts the browser `open` names, and names it in the answer", async () => {
		const driver = fakeDriver({
			navigateToUrl: vi.fn(async () => result({ browser: "Firefox" })),
		});
		const tool = createBrowserTool({ cwd: CWD, createDriver: () => driver });
		const text = String(
			await run(tool, {
				action: "open",
				url: "/repo/game.html",
				browser: "Firefox",
			}),
		);
		expect(driver.launchBrowser).toHaveBeenCalledWith({ browser: "firefox" });
		expect(text).toContain("open (Firefox): file:///repo/game.html");
	});

	it("closes the open browser and starts another when `open` names a different one", async () => {
		const driver = fakeDriver();
		const tool = createBrowserTool({ cwd: CWD, createDriver: () => driver });
		await run(tool, { action: "open", url: "/repo/game.html" });
		await run(tool, {
			action: "open",
			url: "/repo/game.html",
			browser: "brave",
		});
		await run(tool, {
			action: "open",
			url: "/repo/game.html",
			browser: "brave",
		});
		await run(tool, { action: "open", url: "/repo/game.html" });
		expect(vi.mocked(driver.launchBrowser).mock.calls).toEqual([
			[undefined],
			[{ browser: "brave" }],
		]);
		expect(driver.closeBrowser).toHaveBeenCalledTimes(1);
	});

	it("reports a browser that could not be started, and starts again next time", async () => {
		const driver = fakeDriver({
			launchBrowser: vi.fn(async (options?: { browser?: string }) => {
				if (options?.browser === "safari") {
					throw new Error(
						"`safari` is not a browser this host can start. Use one of: chrome, firefox.",
					);
				}
			}),
		});
		const tool = createBrowserTool({ cwd: CWD, createDriver: () => driver });
		const failed = String(
			await run(tool, {
				action: "open",
				url: "/repo/game.html",
				browser: "safari",
			}),
		);
		expect(failed).toContain("The browser could not open");
		expect(failed).toContain("Use one of: chrome, firefox");
		await run(tool, {
			action: "open",
			url: "/repo/game.html",
			browser: "firefox",
		});
		expect(driver.launchBrowser).toHaveBeenLastCalledWith({
			browser: "firefox",
		});
	});
});

describe("element refs", () => {
	it("the schema offers every action the tool takes, snapshot included", () => {
		// ol-199 added `snapshot` to BROWSER_ACTIONS and the description but
		// not to the schema's enum, so a validated call to it was refused.
		expect([...BROWSER_TOOL_INPUT_SCHEMA.properties.action.enum]).toEqual([
			...BROWSER_ACTIONS,
		]);
		expect(BROWSER_TOOL_INPUT_SCHEMA.properties).toHaveProperty("ref");
	});

	// 1795897838789_ifdbk: GLM read a button at y≈255 in a 900×600 screenshot
	// whose page had it at 207-248; its coordinate clicks hit the body.
	const page = {
		title: "Demo",
		lines: [
			'@e1 button "Click me"',
			'@e2 textbox "Name" value="x"',
			'heading 1 "Demo"',
		],
	};
	function refDriver(
		centre: { x: number; y: number } | null = { x: 68, y: 227 },
	) {
		return fakeDriver({
			evaluate: vi.fn(async (script: string) =>
				script.includes("data-cline-ref=\"' + ref") ? centre : page,
			),
		});
	}
	const toolWith = (driver: BrowserDriver) =>
		createBrowserTool({ cwd: CWD, createDriver: () => driver });

	it("lists the page's elements with refs after an action", async () => {
		const tool = toolWith(refDriver());
		const out = String(await run(tool, { action: "open", url: "http://x/" }));
		expect(out).toContain('@e1 button "Click me"');
		expect(out).toContain('click or type by `ref`, e.g. "@e1"');
	});

	it("clicks a ref at its element's centre", async () => {
		const driver = refDriver();
		const tool = toolWith(driver);
		await run(tool, { action: "open", url: "http://x/" });
		await run(tool, { action: "click", ref: "@e1" });
		expect(driver.click).toHaveBeenCalledWith("68,227");
	});

	it("types into a ref after clicking it", async () => {
		const driver = refDriver();
		const tool = toolWith(driver);
		await run(tool, { action: "open", url: "http://x/" });
		await run(tool, { action: "type", ref: "e2", text: "hello" });
		expect(driver.click).toHaveBeenCalledWith("68,227");
		expect(driver.type).toHaveBeenCalledWith("hello");
	});

	it("says a ref is gone instead of clicking anywhere", async () => {
		const driver = refDriver(null);
		const tool = toolWith(driver);
		await run(tool, { action: "open", url: "http://x/" });
		const out = String(await run(tool, { action: "click", ref: "@e9" }));
		expect(out).toMatch(/No element @e9 on this page.*snapshot/);
		expect(driver.click).not.toHaveBeenCalled();
	});

	it("answers snapshot with the list alone", async () => {
		const tool = toolWith(refDriver());
		await run(tool, { action: "open", url: "http://x/" });
		const out = String(await run(tool, { action: "snapshot" }));
		expect(out.startsWith("Elements")).toBe(true);
	});

	it("falls back to coordinates on a browser that cannot evaluate", async () => {
		const driver = fakeDriver();
		const tool = toolWith(driver);
		await run(tool, { action: "open", url: "http://x/" });
		expect(String(await run(tool, { action: "click", ref: "@e1" }))).toMatch(
			/no refs: click at a `coordinate`/,
		);
		expect(String(await run(tool, { action: "snapshot" }))).toMatch(/no refs/);
	});
});
