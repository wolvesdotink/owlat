/**
 * The lines `../pastedHtml.ts` reads pasted HTML into, and the clean markup
 * written from them.
 */
import { escapeHtml } from '@owlat/shared/html';

/**
 * - `inline`: text with marks only, its lines parted by `<br>`. For headings.
 * - `text`: block-level markup for a paragraph text block. A lone paragraph
 *   comes back without its `<p>`, so it joins the sentence it is pasted into.
 * - `blocks`: a flat list of `<p>`, `<h1>`-`<h3>`, `<ul>`, `<ol>`, `<img>`,
 *   `<table>`, `<hr>` and, for a blank line, `<br>`. For callers that make a
 *   block of each.
 */
export type PasteTarget = 'inline' | 'text' | 'blocks';

/** A piece of a line: text, or finished markup (a line break, a chip, a picture). */
export interface Run {
	/** Opening tags around it, without the brackets, outermost first. */
	open: readonly string[];
	text?: string;
	atom?: string;
}

export interface ListItem {
	level: number;
	ordered: boolean;
	/** The source list. A new one restarts the numbering; none continues it. */
	list?: unknown;
	/** Its number, where the source says. Counts when the item opens a list. */
	number?: number;
	/** The typed bullet or number still in front of the text. */
	marker?: string;
}

export interface Line {
	kind: 'p' | 'h1' | 'h2' | 'h3' | 'li' | 'hr' | 'img' | 'table';
	runs: Run[];
	item?: ListItem;
	/** Starts a new paragraph, rather than a new line of the one before. */
	startsParagraph: boolean;
	afterBlank: boolean;
	/** The source had this line in a block of its own. */
	isBlock: boolean;
}

/** A line break between two tags outside any block, where the browser shows a space. */
export const GAP: Run = { open: [], text: ' ' };
/** What the letters of the Wingdings font that Office types on its own look like. */
export const WINGDINGS: Readonly<Record<string, string>> = {
	J: '☺',
	K: '😐',
	L: '☹',
	à: '→',
	ß: '←',
	ó: '↔',
	ü: '✓',
	Ø: '➢',
	'§': '▪',
};

export const closing = (tag: string) => `</${tag.split(' ', 1)[0]}>`;

export const isBreak = (run: Run) => run.atom === '<br>';

/** Without the spaces and line breaks at either end. */
export function trimRuns(runs: readonly Run[]): Run[] {
	const isSpace = (run: Run) => isBreak(run) || (run.atom === undefined && !run.text!.trim());
	let start = 0;
	let end = runs.length;
	while (start < end && isSpace(runs[start]!)) start++;
	while (end > start && isSpace(runs[end - 1]!)) end--;
	const trimmed = runs.slice(start, end);
	const first = trimmed[0];
	if (first?.text !== undefined) trimmed[0] = { ...first, text: first.text.trimStart() };
	const last = trimmed.at(-1);
	if (last?.text !== undefined) {
		trimmed[trimmed.length - 1] = { ...last, text: last.text.trimEnd() };
	}
	return trimmed;
}

/** Without a typed `marker`, which can be spread over several runs. */
export function dropMarker(runs: readonly Run[], marker: string): Run[] {
	let rest = marker;
	const dropped = runs.map((run) => {
		if (!rest || run.text === undefined) return run;
		const text = run.text.trimStart();
		let taken = 0;
		while (
			taken < Math.min(text.length, rest.length) &&
			// Word's square bullet is the letter `§` in Wingdings, which reading has replaced.
			(text[taken] === rest[taken] || (rest[taken] === '§' && text[taken] === WINGDINGS['§']))
		) {
			taken++;
		}
		rest = rest.slice(taken);
		return { ...run, text: text.slice(taken) };
	});
	return rest ? [...runs] : dropped;
}

export function runsToHtml(runs: readonly Run[]): string {
	const out: string[] = [];
	let open: readonly string[] = [];
	const switchTo = (next: readonly string[]) => {
		let shared = 0;
		while (shared < open.length && shared < next.length && open[shared] === next[shared]) shared++;
		for (let i = open.length - 1; i >= shared; i--) out.push(closing(open[i]!));
		for (let i = shared; i < next.length; i++) out.push(`<${next[i]!}>`);
		open = next;
	};
	for (const run of runs) {
		if (run.atom === undefined && !run.text) continue;
		switchTo(run.open);
		out.push(run.atom ?? escapeHtml(run.text!));
	}
	switchTo([]);
	return out.join('');
}

export const lineHtml = (line: Line) => runsToHtml(trimRuns(line.runs));

export const writeInline = (lines: readonly Line[]) =>
	lines.map(lineHtml).filter(Boolean).join('<br>');

/** Writes lines as blocks, with their list items nested. */
export function writeBlocks(lines: readonly Line[], target: PasteTarget): string {
	const out: string[] = [];
	/** The lists open at this point, each with the item its open `<li>` is for. */
	const lists: (ListItem & { current: ListItem })[] = [];
	const closeList = () => out.push('</li>', lists.pop()!.ordered ? '</ol>' : '</ul>');
	let paragraph = false;
	let previous: Line | undefined;

	const writeItem = (item: ListItem) => {
		while (lists.length > 1 && lists.at(-1)!.level > item.level) closeList();
		const open = lists.at(-1);
		if (open && open.level >= item.level) {
			// A copy can start in the middle of a nested list: the first item sets the depth.
			open.level = item.level;
			const restarts = item.ordered && item.list !== undefined && item.list !== open.list;
			if (open.ordered === item.ordered && !restarts) {
				out.push('</li><li>');
				open.current = item;
				return;
			}
			closeList();
		}
		lists.push({ ...item, current: item });
		const start = item.number && item.number > 1 ? ` start="${item.number}"` : '';
		out.push(item.ordered ? `<ol${start}><li>` : '<ul><li>');
	};

	for (const line of lines) {
		const continues = previous?.kind === line.kind && !line.startsParagraph;
		if (line.kind === 'li' && lists.some((list) => list.current === line.item)) {
			if (previous?.item === line.item) out.push('<br>');
			while (lists.at(-1)!.current !== line.item) closeList();
			out.push(lineHtml(line));
			previous = line;
			continue;
		}
		if (paragraph && !(line.kind === 'p' && continues)) {
			out.push('</p>');
			paragraph = false;
		}
		if (line.kind !== 'li') while (lists.length > 0) closeList();
		if (target === 'blocks' && line.afterBlank && previous) out.push('<br>');

		if (line.kind === 'li') writeItem(line.item!);
		else if (line.kind === 'p') out.push(paragraph ? '<br>' : '<p>');
		if (line.kind === 'p') paragraph = true;

		if (line.kind === 'hr') out.push('<hr>');
		else if (line.kind === 'table') out.push(`<table>${lineHtml(line)}</table>`);
		else if (/^h[1-3]$/.test(line.kind)) out.push(`<${line.kind}>${lineHtml(line)}</${line.kind}>`);
		else out.push(lineHtml(line));
		previous = line;
	}
	if (paragraph) out.push('</p>');
	while (lists.length > 0) closeList();
	return out.join('');
}
