/**
 * Turns HTML from the clipboard into what the rich-text editors themselves
 * write: paragraphs, headings, lists, links and the inline marks.
 *
 * Programs put their page styling on the clipboard along with the text: Word's
 * classes and typed bullets, the `<b>` Google Docs wraps a whole document in,
 * computed colours in units mail clients do not know. So nothing is filtered
 * here. The source is read for structure and marks, and new markup is written
 * from that. Fonts, sizes, colours and alignment are left behind: the editors
 * set those for a whole block, not for a run of text.
 *
 * Not a sanitiser. Callers still pass the result through their allowlist.
 */
import { escapeHtml } from '@owlat/shared/html';
import {
	type Line,
	type ListItem,
	type PasteTarget,
	type Run,
	GAP,
	WINGDINGS,
	dropMarker,
	isBreak,
	lineHtml,
	runsToHtml,
	trimRuns,
	writeBlocks,
	writeInline,
} from './pastedHtml/lines';
import {
	type Context,
	HEADINGS,
	LINES,
	NUMBER_MARKER,
	PARAGRAPHS,
	ROOT,
	SKIPPED,
	TYPED_MARKER,
	VARIABLE,
	dataRows,
	isHidden,
	isWebUrl,
	markerNumber,
	marksOf,
	openTags,
	readImage,
	readStyle,
	toPx,
} from './pastedHtml/source';

export type { PasteTarget };

export interface NormalizedPaste {
	html: string;
	/** Pictures left out because a mail cannot load them or the target takes none. */
	droppedImages: number;
}

/** Reads the source into lines. */
class Reader {
	readonly lines: Line[] = [];
	droppedImages = 0;
	private runs: Run[] = [];
	private startsParagraph = false;
	private afterBlank = false;

	constructor(private readonly target: PasteTarget) {}

	read(parent: Node, ctx: Context): void {
		for (let node = parent.firstChild; node; node = node.nextSibling) {
			if (node.nodeType === 3) this.addText(node.nodeValue ?? '', ctx);
			else if (node.nodeType === 1) this.readElement(node as Element, ctx);
		}
	}

	/** End the current line. `ctx` is where its text sat. */
	flush(ctx: Context): void {
		let runs = this.runs;
		this.runs = [];
		if (runs.at(-1) === GAP) runs.pop();
		if (trimRuns(runs).length === 0) {
			// Word and Docs write an empty paragraph as a lone no-break space.
			if (runs.some((run) => run.text?.includes('\u00a0'))) this.addBlank();
			return;
		}
		if (ctx.item?.marker) {
			runs = dropMarker(runs, ctx.item.marker);
			// The lines after the first have none.
			ctx.item.marker = undefined;
		}
		this.push(ctx.item ? 'li' : (ctx.heading ?? 'p'), runs, ctx);
	}

	private push(kind: Line['kind'], runs: Run[], ctx: Context): void {
		this.lines.push({
			kind,
			runs,
			...(kind === 'li' ? { item: ctx.item } : {}),
			startsParagraph: this.startsParagraph,
			afterBlank: this.afterBlank,
			isBlock: ctx.isBlock,
		});
		this.startsParagraph = false;
		this.afterBlank = false;
	}

	private addBlank(): void {
		this.startsParagraph = true;
		this.afterBlank = true;
	}

	private addBreak(ctx: Context): void {
		const last = this.runs.at(-1);
		if (last && !isBreak(last)) {
			this.runs.push({ open: [], atom: '<br>' });
			return;
		}
		this.flush(ctx);
		this.addBlank();
	}

	private addText(source: string, ctx: Context): void {
		if (!ctx.isBlock && !ctx.keepsSpaces && source.includes('\n') && !source.trim()) {
			const last = this.runs.at(-1);
			if (last && !isBreak(last) && last !== GAP) this.runs.push(GAP);
			return;
		}
		const open = openTags(ctx);
		const parts = ctx.keepsSpaces ? source.split(/\r?\n/) : [source.replace(/[ \t\r\n\f]+/g, ' ')];
		for (const [index, part] of parts.entries()) {
			if (index > 0) this.addBreak(ctx);
			let text = ctx.keepsSpaces ? part.replace(/\t/g, ' ').replace(/ (?= )/g, '\u00a0') : part;
			if (ctx.isSymbolFont) text = text.replace(/./gu, (char) => WINGDINGS[char] ?? char);
			if (text) this.runs.push({ open, text });
		}
	}

	private readElement(el: Element, outer: Context): void {
		const tag = el.localName;
		if (SKIPPED.has(tag)) return;
		const style = readStyle(el);
		if (isHidden(style)) return;
		if (style['mso-list'] === 'ignore') {
			const marker = (el.textContent ?? '').trim();
			if (outer.item) {
				outer.item.ordered = NUMBER_MARKER.test(marker);
				outer.item.number = markerNumber(marker);
			}
			return;
		}
		if (tag === 'br') return this.addBreak(outer);
		if (tag === 'img') return this.addImage(el, outer);
		if (tag === 'span' && this.addVariable(el, outer)) return;
		if (el.className === 'Apple-converted-space') return this.addText(' ', outer);

		const isParagraph = PARAGRAPHS.has(tag);
		if (!isParagraph && !LINES.has(tag) && tag !== 'hr') {
			return this.read(el, { ...outer, ...marksOf(tag, el, style) });
		}

		this.flush(outer);
		if (isParagraph || tag === 'hr') this.startsParagraph = true;
		if (tag === 'hr') {
			if (this.target === 'blocks') this.push('hr', [], outer);
			this.startsParagraph = true;
			return;
		}
		const ctx: Context = { ...outer, ...marksOf(tag, el, style), isBlock: true };
		if (HEADINGS[tag]) ctx.heading = HEADINGS[tag]!;
		if (tag === 'ul' || tag === 'ol') {
			ctx.listLevel = outer.listLevel + 1;
			ctx.isOrdered = tag === 'ol';
			const start = el.getAttribute('start') ?? '';
			ctx.numbering = { next: /^[1-9]\d{0,8}$/.test(start) ? Number(start) : 1 };
			// Word for the web writes one list per item, and counts on with `start`.
			ctx.list = ctx.numbering.next > 1 ? undefined : el;
		} else if (tag === 'li') {
			const level = el.getAttribute('data-aria-level') ?? el.getAttribute('aria-level');
			ctx.item = {
				level: Number(level) || Math.max(outer.listLevel, 1),
				ordered: outer.isOrdered,
				list: outer.list,
				number: outer.numbering.next++,
			};
		} else if (!ctx.item && !HEADINGS[tag]) {
			ctx.item = this.wordItem(el, style);
		}

		const rows = tag === 'table' ? dataRows(el, this.target) : null;
		const linesBefore = this.lines.length;
		if (rows) {
			for (const child of el.children) {
				if (child.localName === 'caption') this.readElement(child, ctx);
			}
			this.addRows(rows, ctx);
		} else this.read(el, ctx);
		this.flush(ctx);
		if (tag === 'li' && ctx.item?.ordered && this.lines.length === linesBefore) {
			this.push('li', [], ctx);
		}
		if (isParagraph) this.startsParagraph = true;
	}

	/** The list item a Word paragraph stands for: Word lists are paragraphs with a typed marker. */
	private wordItem(el: Element, style: Readonly<Record<string, string>>): ListItem | undefined {
		const msoList = style['mso-list'];
		const level = /\blevel(\d+)/.exec(msoList ?? '');
		if (level) {
			return {
				level: Number(level[1]),
				ordered: false,
				list: msoList!.replace(level[0], ''),
			};
		}
		const isWordList = /MsoList/.test(el.className);
		if (!isWordList && toPx(style['text-indent']) >= 0) return undefined;
		const marker = TYPED_MARKER.exec(el.textContent ?? '')?.[1];
		if (marker) {
			return {
				level: Math.max(1, Math.round(toPx(style['margin-left']) / 48)),
				ordered: NUMBER_MARKER.test(marker),
				number: markerNumber(marker),
				marker,
			};
		}
		// A further paragraph of the item above it.
		return isWordList && !this.afterBlank ? this.lines.at(-1)?.item : undefined;
	}

	private addRows(rows: readonly Element[][], ctx: Context): void {
		/** Per column, how many more rows a cell above reaches into. */
		const reach: number[] = [];
		const cells = rows.map((row) => {
			const out: string[] = [];
			const skipCovered = () => {
				while (reach[out.length]! > 0) {
					reach[out.length]!--;
					out.push('');
				}
			};
			for (const cell of row) {
				skipCovered();
				const nested = new Reader('inline');
				const inner = {
					...ctx,
					...marksOf(cell.localName, cell, readStyle(cell)),
					item: undefined,
				};
				nested.read(cell, inner);
				nested.flush(inner);
				this.droppedImages += nested.droppedImages;
				const [columns, rowCount] = ['colspan', 'rowspan'].map((name) =>
					Math.min(Number(cell.getAttribute(name)) || 1, 1000)
				);
				for (let i = 0; i < columns!; i++) {
					reach[out.length] = rowCount! - 1;
					out.push(i === 0 ? writeInline(nested.lines) : '');
				}
			}
			skipCovered();
			return out;
		});
		if (this.target === 'blocks') {
			const plain = (html: string) => html.replace(/<br>/g, ' ').replace(/<[^>]*>/g, '');
			const atom = cells
				.map((row) => `<tr>${row.map((cell) => `<td>${plain(cell)}</td>`).join('')}</tr>`)
				.join('');
			this.push('table', [{ open: [], atom }], ctx);
			return;
		}
		for (const row of cells) {
			if (!row.some(Boolean)) continue;
			this.startsParagraph = true;
			this.push(ctx.item ? 'li' : 'p', [{ open: [], atom: row.join(' | ') }], ctx);
		}
	}

	/** One of the editors' own variable chips. Its text is what a send fills in. */
	private addVariable(el: Element, ctx: Context): boolean {
		const key = el.getAttribute('data-variable');
		const text = (el.textContent ?? '').trim();
		if (!key || !VARIABLE.test(text)) return false;
		const atom = `<span class="variable-tag" contenteditable="false" data-variable="${escapeHtml(key)}">${escapeHtml(text)}</span>`;
		this.runs.push({ open: openTags(ctx), atom });
		return true;
	}

	private addImage(el: Element, ctx: Context): void {
		const { src, alt, width, isEmoji, isPicture } = readImage(el);
		if (isEmoji) return this.addText(alt, ctx);
		if (!isPicture) return;
		if (this.target === 'inline' || !isWebUrl(src)) {
			this.droppedImages++;
			return;
		}
		const base = `<img src="${escapeHtml(src)}" alt="${escapeHtml(alt)}"`;
		if (this.target === 'blocks') {
			this.flush(ctx);
			this.push('img', [{ open: [], atom: `${base}>` }], ctx);
			this.startsParagraph = true;
			return;
		}
		const size = width === Infinity ? '' : ` width="${width}"`;
		const open = ctx.href ? [`a href="${escapeHtml(ctx.href)}"`] : [];
		this.runs.push({ open, atom: `${base}${size} style="max-width:100%">` });
	}
}

export function normalizePastedHtml(html: string, target: PasteTarget): NormalizedPaste {
	const { body } = new DOMParser().parseFromString(html, 'text/html');
	const reader = new Reader(target);
	const root = { ...ROOT, numbering: { next: 1 } };
	reader.read(body, root);
	reader.flush(root);
	const { lines, droppedImages } = reader;
	const only = lines.length === 1 && lines[0]!.kind === 'p' ? lines[0]! : null;
	if (only && target !== 'blocks') {
		// Part of a sentence keeps the space it was copied with.
		const joined = only.isBlock ? lineHtml(only) : runsToHtml(only.runs);
		return { html: joined, droppedImages };
	}
	return {
		html: target === 'inline' ? writeInline(lines) : writeBlocks(lines, target),
		droppedImages,
	};
}

/** Plain text as HTML for {@link normalizePastedHtml}: its line breaks and spaces count. */
export function plainTextToHtml(text: string): string {
	return `<div style="white-space:pre-wrap">${escapeHtml(text)}</div>`;
}
