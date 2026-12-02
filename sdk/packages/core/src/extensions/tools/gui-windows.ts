/**
 * The windows a running command opened, seen and driven.
 *
 * A command can start a program with a window of its own (a game, an
 * installer, an editor) that then waits on a dialog nobody in the terminal can
 * see: pandorum, 2026-12-02, a Godot game stopped on an error box asking for a
 * click, and the command sat there. Here the command's process tree is walked
 * from its process id, the visible top-level windows owned by those processes
 * are listed, one can be captured as a PNG, clicked, typed into or closed.
 *
 * Only windows of the command's own processes are ever touched. Windows does
 * it through PowerShell with a small C# helper (compiled once into a temp
 * folder); Linux through xdotool, with ImageMagick's `import` for pictures.
 * Elsewhere, or without those tools, there is no driver and the tool says so.
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface CommandWindow {
	/** Opaque to the model: the platform's window id. */
	handle: string;
	title: string;
	pid: number;
	x: number;
	y: number;
	width: number;
	height: number;
}

export interface WindowPicture {
	png: Buffer;
	width: number;
	height: number;
}

export interface WindowDriver {
	/** Visible top-level windows of `rootPid` and its descendants. */
	list(rootPid: number): Promise<CommandWindow[]>;
	capture(window: CommandWindow): Promise<WindowPicture>;
	/** A click at window-relative pixels (as in the picture). */
	click(
		window: CommandWindow,
		x: number,
		y: number,
		options?: { double?: boolean; right?: boolean },
	): Promise<void>;
	/** Text typed, then named keys pressed, with the window in front. */
	type(window: CommandWindow, text: string, keys: string[]): Promise<void>;
	/** Asks it to close, as its close button would. */
	close(window: CommandWindow): Promise<void>;
}

const TIMEOUT_MS = 20_000;

function run(
	file: string,
	args: string[],
): Promise<{ stdout: Buffer; stderr: string }> {
	return new Promise((resolve, reject) => {
		execFile(
			file,
			args,
			{
				timeout: TIMEOUT_MS,
				maxBuffer: 64 * 1024 * 1024,
				encoding: "buffer",
				windowsHide: true,
			},
			(error, stdout, stderr) => {
				if (error) {
					const detail = stderr
						.toString()
						.trim()
						.split(/\r?\n/)
						.slice(-2)
						.join(" ");
					reject(new Error(detail || error.message));
					return;
				}
				resolve({ stdout, stderr: stderr.toString() });
			},
		);
	});
}

// ---------------------------------------------------------------------------
// Windows
// ---------------------------------------------------------------------------

const WIN_HELPER = String.raw`
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text;
public static class CbGui {
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint f);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern void mouse_event(uint f, uint dx, uint dy, uint d, UIntPtr e);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("user32.dll")] static extern bool ScreenToClient(IntPtr h, ref POINT p);
  [DllImport("user32.dll")] static extern IntPtr ChildWindowFromPointEx(IntPtr parent, POINT p, uint flags);
  [DllImport("user32.dll")] static extern bool PostMessageW(IntPtr h, uint m, IntPtr w, IntPtr l);
  public struct POINT { public int X, Y; }
  public struct RECT { public int L, T, R, B; }

  public static string List(int[] pids) {
    var set = new HashSet<uint>();
    foreach (var p in pids) set.Add((uint)p);
    var sb = new StringBuilder("[");
    bool first = true;
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h)) return true;
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (!set.Contains(pid)) return true;
      RECT r; GetWindowRect(h, out r);
      if (r.R - r.L < 2 || r.B - r.T < 2) return true;
      var t = new StringBuilder(512); GetWindowText(h, t, 512);
      if (!first) sb.Append(",");
      first = false;
      sb.Append("{\"handle\":\"" + h.ToInt64() + "\",\"pid\":" + pid + ",\"x\":" + r.L + ",\"y\":" + r.T +
        ",\"width\":" + (r.R - r.L) + ",\"height\":" + (r.B - r.T) + ",\"title\":\"" +
        t.ToString().Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\r", " ").Replace("\n", " ") + "\"}");
      return true;
    }, IntPtr.Zero);
    return sb.Append("]").ToString();
  }

  static IntPtr H(string handle) { return new IntPtr(long.Parse(handle)); }

  // Windows lets a background process bring a window forward only just after
  // a key press: an Alt tap first is the known way through that lock.
  static bool Front(IntPtr h) {
    if (IsIconic(h)) ShowWindow(h, 9);
    keybd_event(0x12, 0, 0, UIntPtr.Zero);
    SetForegroundWindow(h);
    keybd_event(0x12, 0, 2, UIntPtr.Zero);
    System.Threading.Thread.Sleep(150);
    return GetForegroundWindow() == h;
  }

  // The deepest control under a screen point, and the point in its own coordinates.
  static IntPtr ControlAt(IntPtr h, int sx, int sy, out POINT local) {
    IntPtr target = h;
    while (true) {
      var p = new POINT { X = sx, Y = sy };
      ScreenToClient(target, ref p);
      var child = ChildWindowFromPointEx(target, p, 1 | 4);
      if (child == IntPtr.Zero || child == target) { local = p; return target; }
      target = child;
    }
  }

  static IntPtr Pack(int x, int y) { return new IntPtr((y << 16) | (x & 0xFFFF)); }

  public static void Capture(string handle, string path) {
    var h = H(handle);
    if (IsIconic(h)) { ShowWindow(h, 9); System.Threading.Thread.Sleep(300); }
    RECT r; GetWindowRect(h, out r);
    int w = Math.Max(1, r.R - r.L), ht = Math.Max(1, r.B - r.T);
    using (var bmp = new Bitmap(w, ht, PixelFormat.Format32bppArgb)) {
      bool ok;
      using (var g = Graphics.FromImage(bmp)) {
        var hdc = g.GetHdc();
        ok = PrintWindow(h, hdc, 2);
        g.ReleaseHdc(hdc);
      }
      if (!ok || Blank(bmp)) {
        // A window drawn by the GPU can print black: copy it off the screen.
        Front(h);
        using (var g = Graphics.FromImage(bmp)) g.CopyFromScreen(r.L, r.T, 0, 0, new Size(w, ht));
      }
      bmp.Save(path, ImageFormat.Png);
    }
  }

  static bool Blank(Bitmap b) {
    int step = Math.Max(1, Math.Min(b.Width, b.Height) / 16);
    for (int y = 0; y < b.Height; y += step)
      for (int x = 0; x < b.Width; x += step) {
        var c = b.GetPixel(x, y);
        if (c.R > 8 || c.G > 8 || c.B > 8) return false;
      }
    return true;
  }

  // Returns how the click went in: "mouse" (the real pointer, window in
  // front) or "posted" (straight to the control, when it could not come forward).
  public static string Click(string handle, int x, int y, bool dbl, bool right) {
    var h = H(handle);
    RECT r; GetWindowRect(h, out r);
    int sx = r.L + x, sy = r.T + y;
    if (Front(h)) {
      SetCursorPos(sx, sy);
      uint down = right ? 0x0008u : 0x0002u, up = right ? 0x0010u : 0x0004u;
      for (int i = 0; i < (dbl ? 2 : 1); i++) {
        mouse_event(down, 0, 0, 0, UIntPtr.Zero);
        mouse_event(up, 0, 0, 0, UIntPtr.Zero);
        System.Threading.Thread.Sleep(60);
      }
      return "mouse";
    }
    POINT local;
    var control = ControlAt(h, sx, sy, out local);
    uint md = right ? 0x0204u : 0x0201u, mu = right ? 0x0205u : 0x0202u;
    var keyState = new IntPtr(right ? 0x0002 : 0x0001);
    for (int i = 0; i < (dbl ? 2 : 1); i++) {
      PostMessageW(control, md, keyState, Pack(local.X, local.Y));
      PostMessageW(control, mu, IntPtr.Zero, Pack(local.X, local.Y));
      System.Threading.Thread.Sleep(60);
    }
    return "posted";
  }

  // SendKeys with the window in front; otherwise characters and key codes
  // posted to the window (vks: virtual-key codes, comma-separated).
  public static string Keys(string handle, string sendKeys, string text, string vks) {
    var h = H(handle);
    if (Front(h)) {
      System.Windows.Forms.SendKeys.SendWait(sendKeys);
      return "keyboard";
    }
    foreach (var c in text) PostMessageW(h, 0x0102, new IntPtr(c), IntPtr.Zero);
    foreach (var part in vks.Split(new[] { ',' }, StringSplitOptions.RemoveEmptyEntries)) {
      var vk = new IntPtr(int.Parse(part));
      PostMessageW(h, 0x0100, vk, IntPtr.Zero);
      PostMessageW(h, 0x0101, vk, new IntPtr(unchecked((int)0xC0000001)));
    }
    return "posted";
  }

  public static void Close(string handle) { PostMessage(H(handle), 0x0010, IntPtr.Zero, IntPtr.Zero); }
}
`;

const WIN_KEYS: Record<string, string> = {
	enter: "{ENTER}",
	tab: "{TAB}",
	escape: "{ESC}",
	space: " ",
	backspace: "{BACKSPACE}",
	delete: "{DEL}",
	up: "{UP}",
	down: "{DOWN}",
	left: "{LEFT}",
	right: "{RIGHT}",
	home: "{HOME}",
	end: "{END}",
	"alt-f4": "%{F4}",
	"ctrl-c": "^c",
	"ctrl-a": "^a",
	"ctrl-s": "^s",
};

/** Text for SendKeys: its special characters taken literally. */
export function sendKeysText(text: string): string {
	return text
		.replace(/[+^%~(){}[\]]/g, (c) => `{${c}}`)
		.replace(/\n/g, "{ENTER}");
}

/** Virtual-key codes, for keys posted to a window that cannot come forward. */
const WIN_VK: Record<string, number> = {
	enter: 0x0d,
	tab: 0x09,
	escape: 0x1b,
	space: 0x20,
	backspace: 0x08,
	delete: 0x2e,
	up: 0x26,
	down: 0x28,
	left: 0x25,
	right: 0x27,
	home: 0x24,
	end: 0x23,
};

export function windowsVirtualKeys(keys: string[]): string {
	return keys
		.map((key) => WIN_VK[key.toLowerCase()])
		.filter((code): code is number => code !== undefined)
		.join(",");
}

export function windowsKeys(text: string, keys: string[]): string {
	let out = text ? sendKeysText(text) : "";
	for (const key of keys) {
		const mapped = WIN_KEYS[key.toLowerCase()];
		if (mapped === undefined) throw new Error(`no key "${key}" for a window`);
		out += mapped;
	}
	return out;
}

function psString(value: string): string {
	return `'${value.replace(/'/g, "''")}'`;
}

function createWindowsDriver(): WindowDriver {
	const hash = createHash("sha256")
		.update(WIN_HELPER)
		.digest("hex")
		.slice(0, 12);
	const dll = join(tmpdir(), `cerebriline-gui-${hash}.dll`);
	const prelude = [
		"$ErrorActionPreference='Stop'",
		`$dll=${psString(dll)}`,
		"if (-not (Test-Path $dll)) {",
		`  $src=@'\n${WIN_HELPER}\n'@`,
		"  Add-Type -TypeDefinition $src -ReferencedAssemblies System.Drawing,System.Windows.Forms -OutputAssembly $dll -OutputType Library",
		"}",
		"Add-Type -Path $dll",
		"Add-Type -AssemblyName System.Windows.Forms",
		"[void][CbGui]::SetProcessDPIAware()",
	].join("\n");
	const ps = async (body: string): Promise<string> => {
		const script = `${prelude}\n${body}`;
		const encoded = Buffer.from(script, "utf16le").toString("base64");
		const { stdout } = await run("powershell.exe", [
			"-NoProfile",
			"-NonInteractive",
			"-ExecutionPolicy",
			"Bypass",
			"-EncodedCommand",
			encoded,
		]);
		return stdout.toString("utf8").trim();
	};
	return {
		async list(rootPid) {
			const out = await ps(
				[
					`$root=${Math.trunc(rootPid)}`,
					"$all=Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId",
					"$kids=@{}; foreach ($p in $all) { $k=[int]$p.ParentProcessId; if (-not $kids.ContainsKey($k)) { $kids[$k]=@() }; $kids[$k]+= [int]$p.ProcessId }",
					"$seen=New-Object System.Collections.Generic.List[int]; $queue=New-Object System.Collections.Generic.Queue[int]; $queue.Enqueue($root)",
					"while ($queue.Count -gt 0) { $p=$queue.Dequeue(); if ($seen.Contains($p)) { continue }; $seen.Add($p); if ($kids.ContainsKey($p)) { foreach ($c in $kids[$p]) { $queue.Enqueue($c) } } }",
					"[CbGui]::List($seen.ToArray())",
				].join("\n"),
			);
			const parsed = JSON.parse(
				out.split(/\r?\n/).pop() || "[]",
			) as CommandWindow[];
			return parsed;
		},
		async capture(window) {
			const file = join(
				tmpdir(),
				`cerebriline-window-${process.pid}-${Date.now()}.png`,
			);
			try {
				await ps(
					`[CbGui]::Capture(${psString(window.handle)}, ${psString(file)})`,
				);
				const png = await readFile(file);
				return { png, ...pngSize(png) };
			} finally {
				await rm(file, { force: true }).catch(() => undefined);
			}
		},
		async click(window, x, y, options = {}) {
			await ps(
				`[CbGui]::Click(${psString(window.handle)}, ${Math.round(x)}, ${Math.round(y)}, $${options.double === true}, $${options.right === true})`,
			);
		},
		async type(window, text, keys) {
			await ps(
				`[CbGui]::Keys(${psString(window.handle)}, ${psString(windowsKeys(text, keys))}, ${psString(text)}, ${psString(windowsVirtualKeys(keys))})`,
			);
		},
		async close(window) {
			await ps(`[CbGui]::Close(${psString(window.handle)})`);
		},
	};
}

// ---------------------------------------------------------------------------
// Linux (X11)
// ---------------------------------------------------------------------------

const X_KEYS: Record<string, string> = {
	enter: "Return",
	tab: "Tab",
	escape: "Escape",
	space: "space",
	backspace: "BackSpace",
	delete: "Delete",
	up: "Up",
	down: "Down",
	left: "Left",
	right: "Right",
	home: "Home",
	end: "End",
	"alt-f4": "alt+F4",
	"ctrl-c": "ctrl+c",
	"ctrl-a": "ctrl+a",
	"ctrl-s": "ctrl+s",
};

async function descendants(rootPid: number): Promise<number[]> {
	const { stdout } = await run("ps", ["-eo", "pid=,ppid="]);
	const kids = new Map<number, number[]>();
	for (const line of stdout.toString().split("\n")) {
		const [pid, ppid] = line.trim().split(/\s+/).map(Number);
		if (!pid || ppid === undefined) continue;
		kids.set(ppid, [...(kids.get(ppid) ?? []), pid]);
	}
	const seen = new Set<number>();
	const queue = [rootPid];
	while (queue.length > 0) {
		const pid = queue.shift() as number;
		if (seen.has(pid)) continue;
		seen.add(pid);
		queue.push(...(kids.get(pid) ?? []));
	}
	return [...seen];
}

function createX11Driver(): WindowDriver {
	return {
		async list(rootPid) {
			const windows: CommandWindow[] = [];
			for (const pid of await descendants(rootPid)) {
				let ids: string[] = [];
				try {
					const { stdout } = await run("xdotool", [
						"search",
						"--onlyvisible",
						"--pid",
						String(pid),
					]);
					ids = stdout.toString().split(/\s+/).filter(Boolean);
				} catch {
					continue; // xdotool exits 1 when nothing matches
				}
				for (const id of ids) {
					const geometry = (
						await run("xdotool", ["getwindowgeometry", "--shell", id])
					).stdout.toString();
					const field = (name: string) =>
						Number(new RegExp(`${name}=(\\d+)`).exec(geometry)?.[1] ?? 0);
					const title = (
						await run("xdotool", ["getwindowname", id]).catch(() => ({
							stdout: Buffer.from(""),
						}))
					).stdout
						.toString()
						.trim();
					if (field("WIDTH") < 2 || field("HEIGHT") < 2) continue;
					windows.push({
						handle: id,
						title,
						pid,
						x: field("X"),
						y: field("Y"),
						width: field("WIDTH"),
						height: field("HEIGHT"),
					});
				}
			}
			return windows;
		},
		async capture(window) {
			const { stdout } = await run("import", [
				"-window",
				window.handle,
				"png:-",
			]);
			return { png: stdout, ...pngSize(stdout) };
		},
		async click(window, x, y, options = {}) {
			await run("xdotool", [
				"windowactivate",
				"--sync",
				window.handle,
				"mousemove",
				"--window",
				window.handle,
				String(Math.round(x)),
				String(Math.round(y)),
				"click",
				...(options.double ? ["--repeat", "2"] : []),
				options.right ? "3" : "1",
			]);
		},
		async type(window, text, keys) {
			await run("xdotool", ["windowactivate", "--sync", window.handle]);
			if (text)
				await run("xdotool", ["type", "--window", window.handle, "--", text]);
			for (const key of keys) {
				const mapped = X_KEYS[key.toLowerCase()];
				if (!mapped) throw new Error(`no key "${key}" for a window`);
				await run("xdotool", ["key", "--window", window.handle, mapped]);
			}
		},
		async close(window) {
			await run("xdotool", ["windowclose", window.handle]).catch(async () => {
				await run("xdotool", ["windowkill", window.handle]);
			});
		},
	};
}

/** Width and height from a PNG's header. */
export function pngSize(png: Buffer): { width: number; height: number } {
	if (png.length < 24 || png.readUInt32BE(12) !== 0x49484452) {
		return { width: 0, height: 0 };
	}
	return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

let cached: Promise<WindowDriver | undefined> | undefined;

/** The driver for this machine, or undefined where windows cannot be reached. */
export function windowDriver(
	platform: NodeJS.Platform = process.platform,
): Promise<WindowDriver | undefined> {
	cached ??= (async () => {
		if (platform === "win32") return createWindowsDriver();
		if (platform === "linux" && process.env.DISPLAY) {
			try {
				await run("xdotool", ["version"]);
				return createX11Driver();
			} catch {
				return undefined;
			}
		}
		return undefined;
	})();
	return cached;
}

export const WINDOW_KEY_NAMES = Object.keys(WIN_KEYS);

/** The C# helper, for a check on a real Windows desktop. */
export const WINDOWS_HELPER_SOURCE = WIN_HELPER;
