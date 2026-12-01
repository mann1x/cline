/**
 * A running command's screen, as a person at the terminal would see it.
 *
 * The text a model reads is the output with its escape sequences removed and
 * each redrawn line reduced to its last state. That is not the screen: a menu
 * that moves the cursor, colours that carry meaning, a full-screen program.
 * The output is replayed into xterm.js (the emulator VS Code's terminal is
 * built on, here without a display) and its screen is written out as HTML,
 * which the host's browser turns into an image for a model that can see.
 */

import { SerializeAddon } from "@xterm/addon-serialize";
import { Terminal } from "@xterm/headless";

export interface TerminalScreen {
	/** A whole HTML document showing the screen. */
	html: string;
	cols: number;
	/** Rows shown: the screen less its empty rows at the bottom. */
	rows: number;
	/** The screen's text, without colours: a check, and the text-only fallback. */
	text: string;
}

const DEFAULT_COLS = 120;
const DEFAULT_ROWS = 40;
/** CSS pixels per column of the 14 px monospace face the page sets. */
const PX_PER_COL = 8.5;

/** The screen after `raw` (the command's output, escape sequences and all). */
export async function renderTerminalScreen(
	raw: string,
	options: { cols?: number; rows?: number } = {},
): Promise<TerminalScreen> {
	const cols = options.cols ?? DEFAULT_COLS;
	const rows = options.rows ?? DEFAULT_ROWS;
	const terminal = new Terminal({
		cols,
		rows,
		scrollback: 0,
		allowProposedApi: true,
		// A pipe's output has bare line feeds; a terminal's has CR LF.
		convertEol: true,
	});
	try {
		const serializer = new SerializeAddon();
		terminal.loadAddon(serializer as never);
		await new Promise<void>((resolve) => terminal.write(raw, resolve));
		const buffer = terminal.buffer.active;
		const lines: string[] = [];
		for (let row = 0; row < rows; row++) {
			lines.push(
				buffer.getLine(buffer.viewportY + row)?.translateToString(true) ?? "",
			);
		}
		let used = lines.length;
		while (used > 1 && !lines[used - 1]?.trim()) used--;
		const fragment = serializer.serializeAsHTML({
			includeGlobalBackground: true,
		});
		const width = Math.ceil(cols * PX_PER_COL) + 24;
		const html = `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;background:#000;}
body{padding:12px;width:${width - 24}px;}
pre{margin:0;}
pre>div{font-family:Consolas,"DejaVu Sans Mono","Liberation Mono",Menlo,monospace!important;font-size:14px!important;line-height:1.25;}
pre>div>div:nth-child(n+${used + 1}){display:none;}
</style></head><body>${fragment.replace(/^<html><body>|<\/body><\/html>$/g, "")}</body></html>`;
		return {
			html,
			cols,
			rows: used,
			text: lines.slice(0, used).join("\n"),
		};
	} finally {
		terminal.dispose();
	}
}

/** The page width the screen needs, for the renderer. */
export function terminalScreenWidth(cols: number): number {
	return Math.ceil(cols * PX_PER_COL) + 24;
}
