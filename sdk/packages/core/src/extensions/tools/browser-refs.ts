/**
 * Element refs for the local browser: what to click by name, not by pixel.
 *
 * The browser tool clicked only at "x,y" read off a screenshot, and a model
 * reads positions in an image only approximately: GLM placed a button at
 * y≈255 in a 900×600 screenshot whose page had it at 207-248, and its clicks
 * landed on the body (1795897838789_ifdbk, confirmed by the page's own
 * event log). The remote browser answers with an accessibility snapshot whose
 * elements carry refs, and GLM's ref clicks never missed. This gives the
 * local one the same.
 *
 * Both scripts run in the page through the driver's `evaluate`. A ref is kept
 * on its element as `data-cline-ref`, so it stays the same across snapshots
 * until the page is replaced; it is resolved to the element's centre after
 * scrolling it into view, and the click is an ordinary mouse click there --
 * a trusted event, exactly as a coordinate click is.
 */

/** `@e12` or `e12`. */
export const REF_PATTERN = /^@?e\d+$/;

export function normalizeRef(raw: string): string | undefined {
	const trimmed = raw.trim();
	return REF_PATTERN.test(trimmed) ? trimmed.replace(/^@/, "") : undefined;
}

/** The longest snapshot a result carries; past it the list says so. */
export const SNAPSHOT_CHAR_LIMIT = 6000;

/**
 * The page's interactive elements, its headings and its live messages, one
 * per line in document order, each interactive one with its ref.
 */
export const SNAPSHOT_SCRIPT = `(() => {
	const w = window;
	w.__clineRefSeq = w.__clineRefSeq || 0;
	const interactive = 'a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[role=menuitem],[role=switch],[role=option],[role=combobox],[role=textbox],[role=slider],[contenteditable=""],[contenteditable=true],[onclick],[tabindex]:not([tabindex="-1"])';
	const context = 'h1,h2,h3,h4,h5,h6,[role=heading],[role=alert],[role=status],[role=dialog]';
	const shown = (el) => {
		const r = el.getBoundingClientRect();
		if (r.width < 1 || r.height < 1) return false;
		const cs = getComputedStyle(el);
		return cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) !== 0;
	};
	const clean = (text) => String(text || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
	const nameOf = (el) => clean(
		el.getAttribute('aria-label') ||
		(el.labels && el.labels[0] && el.labels[0].innerText) ||
		el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('alt') ||
		(el.tagName === 'INPUT' && /^(submit|button|reset)$/.test(el.type) ? el.value : '') ||
		el.innerText || ''
	);
	const roleOf = (el) => {
		const explicit = el.getAttribute('role');
		if (explicit) return explicit;
		const tag = el.tagName;
		if (tag === 'A') return 'link';
		if (tag === 'BUTTON' || tag === 'SUMMARY') return 'button';
		if (tag === 'SELECT') return 'combobox';
		if (tag === 'TEXTAREA') return 'textbox';
		if (tag === 'INPUT') return ({ checkbox: 'checkbox', radio: 'radio', submit: 'button', button: 'button', reset: 'button', range: 'slider', file: 'file' })[el.type] || 'textbox';
		if (/^H[1-6]$/.test(tag)) return 'heading ' + tag[1];
		if (el.isContentEditable) return 'textbox';
		return tag.toLowerCase();
	};
	const lines = [];
	const vw = innerWidth, vh = innerHeight;
	for (const el of document.querySelectorAll(interactive + ',' + context)) {
		if (!shown(el)) continue;
		const isInteractive = el.matches(interactive);
		const parts = [];
		if (isInteractive) {
			if (!el.dataset.clineRef) el.dataset.clineRef = 'e' + (++w.__clineRefSeq);
			parts.push('@' + el.dataset.clineRef);
		}
		parts.push(roleOf(el));
		const name = nameOf(el);
		if (name) parts.push(JSON.stringify(name));
		if ('value' in el && el.tagName !== 'BUTTON' && typeof el.value === 'string' && el.value && !/^(submit|button|reset)$/.test(el.type || '')) parts.push('value=' + JSON.stringify(clean(el.value)));
		if (el.checked) parts.push('checked');
		if (el.disabled) parts.push('disabled');
		if (document.activeElement === el) parts.push('focused');
		const r = el.getBoundingClientRect();
		if (r.bottom < 0 || r.top > vh || r.right < 0 || r.left > vw) parts.push('(off screen)');
		lines.push(parts.join(' '));
		if (lines.length >= 400) { lines.push('… more elements not listed'); break; }
	}
	return { title: document.title, lines };
})()`;

/** Scroll the element with `ref` into view and say where its centre is. */
export function refCentreScript(ref: string): string {
	return `((ref) => {
	const el = document.querySelector('[data-cline-ref="' + ref + '"]');
	if (!el) return null;
	el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
	const r = el.getBoundingClientRect();
	return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), width: Math.round(r.width), height: Math.round(r.height) };
})(${JSON.stringify(ref)})`;
}

export interface PageSnapshot {
	title?: string;
	lines?: string[];
}

/** The snapshot as the model reads it, within {@link SNAPSHOT_CHAR_LIMIT}. */
export function renderSnapshot(snapshot: PageSnapshot): string {
	const lines = Array.isArray(snapshot.lines) ? snapshot.lines : [];
	if (lines.length === 0) {
		return "Elements: none that can be clicked or typed into are showing.";
	}
	const head = `Elements (click or type by \`ref\`, e.g. "${lines.find((line) => line.startsWith("@"))?.split(" ")[0] ?? "@e1"}"):`;
	let out = head;
	for (const [index, line] of lines.entries()) {
		if (out.length + line.length + 1 > SNAPSHOT_CHAR_LIMIT) {
			out += `\n… ${lines.length - index} more not shown; scroll and take a snapshot to see them.`;
			break;
		}
		out += `\n${line}`;
	}
	return out;
}
