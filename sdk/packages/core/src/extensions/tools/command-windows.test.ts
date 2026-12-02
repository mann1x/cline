import { describe, expect, it, vi } from "vitest";
import {
	noteCommandWindows,
	runWindowRequest,
	windowNote,
} from "./command-windows";
import type { CommandWindow, WindowDriver } from "./gui-windows";
import { pngSize, sendKeysText, windowsKeys } from "./gui-windows";
import type { RunningCommand } from "./running-commands";

const dialog: CommandWindow = {
	handle: "101",
	title: "Godot Engine - Error",
	pid: 42,
	x: 10,
	y: 20,
	width: 400,
	height: 150,
};

function png(width: number, height: number): Buffer {
	const buffer = Buffer.alloc(24);
	buffer.writeUInt32BE(0x89504e47, 0);
	buffer.writeUInt32BE(0x49484452, 12);
	buffer.writeUInt32BE(width, 16);
	buffer.writeUInt32BE(height, 20);
	return buffer;
}

function fakeDriver(windows: CommandWindow[]): WindowDriver & {
	list: ReturnType<typeof vi.fn>;
	click: ReturnType<typeof vi.fn>;
	close: ReturnType<typeof vi.fn>;
	type: ReturnType<typeof vi.fn>;
} {
	let open = [...windows];
	return {
		list: vi.fn(async () => open),
		capture: vi.fn(async () => ({
			png: png(400, 150),
			width: 400,
			height: 150,
		})),
		click: vi.fn(async () => undefined),
		type: vi.fn(async () => undefined),
		close: vi.fn(async (window: CommandWindow) => {
			open = open.filter((entry) => entry.handle !== window.handle);
		}),
	};
}

function entry(extra: Partial<RunningCommand> = {}): RunningCommand {
	return {
		id: "cmd-3",
		startedAt: 0,
		done: false,
		writer: { write: () => {}, key: () => {}, processId: async () => 42 },
		...extra,
	} as RunningCommand;
}

const noSleep = async () => {};

describe("a command's windows", () => {
	it("lists them with a picture of the first", async () => {
		const driver = fakeDriver([dialog]);
		const parts = (await runWindowRequest(
			entry(),
			{},
			{
				driver,
				seesImages: true,
				sleep: noSleep,
			},
		)) as Array<{ type: string; text?: string; data?: string }>;
		expect(driver.list).toHaveBeenCalledWith(42);
		expect(parts[0]?.text).toContain('101: "Godot Engine - Error" 400×150');
		expect(parts[0]?.text).toContain("click takes [x, y] in it");
		expect(parts[1]?.type).toBe("image");
	});

	it("clicks inside the window and refuses a point outside it", async () => {
		const driver = fakeDriver([dialog]);
		await runWindowRequest(
			entry(),
			{ click: [200, 120] },
			{ driver, seesImages: false, sleep: noSleep },
		);
		expect(driver.click).toHaveBeenCalledWith(dialog, 200, 120, {
			double: false,
			right: false,
		});
		const refused = (await runWindowRequest(
			entry(),
			{ click: [500, 10] },
			{
				driver,
				seesImages: false,
				sleep: noSleep,
			},
		)) as Array<{ error?: string }>;
		expect(refused[0]?.error).toContain("inside the window, which is 400×150");
	});

	it("closes it and says no window is left", async () => {
		const driver = fakeDriver([dialog]);
		const result = (await runWindowRequest(
			entry(),
			{ close: true },
			{
				driver,
				seesImages: true,
				sleep: noSleep,
			},
		)) as Array<{ result?: string }>;
		expect(driver.close).toHaveBeenCalled();
		expect(result[0]?.result).toContain("asked it to close");
		expect(result[0]?.result).toContain("cmd-3 has no window open now.");
	});

	it("says why when it cannot look", async () => {
		const none = (await runWindowRequest(
			entry(),
			{},
			{ driver: undefined, seesImages: true },
		)) as Array<{
			error?: string;
		}>;
		expect(none[0]?.error).toContain("needs Windows, or Linux with X11");
		const noPid = (await runWindowRequest(
			entry({ writer: { write: () => {}, key: () => {} } }),
			{},
			{
				driver: fakeDriver([dialog]),
				seesImages: true,
			},
		)) as Array<{ error?: string }>;
		expect(noPid[0]?.error).toContain("cannot tell which process");
	});

	it("notes a window on a still-running result, looking at most every 15 s", async () => {
		const driver = fakeDriver([dialog]);
		const command = entry();
		expect(await windowNote(command, driver, 1000)).toBeUndefined();
		expect(await windowNote(command, driver, 5000)).toContain(
			'"Godot Engine - Error" 400×150',
		);
		await windowNote(command, driver, 10_000);
		expect(driver.list).toHaveBeenCalledTimes(1);
		const results = await noteCommandWindows(
			[
				{
					query: "godot",
					result: "[Still running as cmd-3 after 5.0 s.]",
					success: true,
				},
			],
			() => command,
			async () => driver,
		);
		expect(results[0]?.result).toContain(
			'{"input": {"id": "cmd-3", "window": {}}}',
		);
	});

	it("maps keys and text for Windows, and reads a PNG's size", () => {
		expect(windowsKeys("a+b (1)", ["enter", "alt-f4"])).toBe(
			"a{+}b {(}1{)}{ENTER}%{F4}",
		);
		expect(sendKeysText("50%")).toBe("50{%}");
		expect(() => windowsKeys("", ["f13"])).toThrow('no key "f13"');
		expect(pngSize(png(640, 480))).toEqual({ width: 640, height: 480 });
	});
});
