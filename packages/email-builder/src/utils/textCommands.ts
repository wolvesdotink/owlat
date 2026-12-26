/**
 * The one way the text editors change their text: the canvas's inline editor
 * and the panel's rich-text field, from their toolbars and the keyboard.
 *
 * Everything runs through the browser's own editing commands. They are the
 * only changes its undo knows about, and one made to the DOM behind its back
 * also breaks the undo of what was typed before. They format a selection over
 * several paragraphs, or the text about to be typed, as well.
 */
import { sanitizeEditorHtml } from '@owlat/email-renderer';
import { writtenHostImages } from './hostImages';

export type TextFormat = 'bold' | 'italic' | 'underline' | 'strikeThrough';

/** The inherited properties Chrome's editing commands compare. */
const INHERITED_STYLE = [
	'color',
	'font-family',
	'font-size',
	'font-style',
	'font-weight',
	'letter-spacing',
	'line-height',
	'text-align',
	'text-transform',
	'white-space',
	'word-spacing',
];

/** The browsers' names for the marks that a paste brings under the other one. */
const STORED_TAG: Readonly<Record<string, string>> = { b: 'strong', i: 'em', strike: 's' };

/** What a text editor stores for the HTML it holds. */
export function storedTextHtml(html: string): string {
	// Past the sanitizer a `<` only starts a tag.
	return sanitizeEditorHtml(writtenHostImages(html)).replace(
		/<(\/?)(b|i|strike)(?=[\s>])/g,
		(_tag, slash: string, name: string) => `<${slash}${STORED_TAG[name]}`
	);
}

const NORMAL_WEIGHT = /font-weight:\s*(?:normal|[1-5]00)/;

/** Whether an edit puts text with a normal weight of its own into a heading, or brings it along. */
function movesNormalWeight(root: HTMLElement, range: AbstractRange | undefined, html: string) {
	if (NORMAL_WEIGHT.test(html)) return true;
	const start = range?.startContainer;
	const heading = (start instanceof Element ? start : start?.parentElement)?.closest(
		'h1, h2, h3, h4, h5, h6'
	);
	if (!heading || !root.contains(heading)) return false;
	const end = [...root.children].find((block) => block.contains(range!.endContainer));
	return !!end && NORMAL_WEIGHT.test(end.outerHTML);
}

/**
 * Give `root` the style its text has, until the returned function is called.
 * The canvas editor gets the email's text style through a shadow root's slot,
 * where Chrome's editing code does not look: it finds the page's font instead
 * and writes it onto any text it joins to another paragraph. With the style on
 * the editor itself there is nothing to make up for. The attribute does the
 * same for headings (see `utilities.css`), whose size would go along.
 *
 * Chrome also drops a style that the text around it has too, such as the normal
 * weight of a part of a heading, now that the heading is held as plain text.
 * When such a part moves, all text is held bold instead. `range` is what the
 * edit replaces, and `html` what it puts there.
 */
export function holdTextStyle(
	root: HTMLElement,
	range: AbstractRange | undefined,
	html = ''
): () => void {
	const computed = getComputedStyle(root);
	for (const property of INHERITED_STYLE) {
		root.style.setProperty(property, computed.getPropertyValue(property));
	}
	if (movesNormalWeight(root, range, html)) root.style.fontWeight = 'bold';
	root.setAttribute('data-text-joining', '');
	return () => {
		for (const property of INHERITED_STYLE) root.style.removeProperty(property);
		root.removeAttribute('data-text-joining');
	};
}

/** Run an editing command that can join text to other text. */
export function runJoiningCommand(root: HTMLElement, command: string, value?: string): void {
	const release = holdTextStyle(root, selectionIn(root) ?? undefined, value);
	document.execCommand(command, false, value);
	release();
}

/** Carries a link's address through a move: the browser resolves the `href` it inserts. */
export const WRITTEN_HREF = 'data-written-href';

/**
 * Set right what the browser has put in: chips are non-editable again, and moved
 * links have their address as it was written. For the editors' `input`.
 */
export function settleInserted(root: HTMLElement): void {
	for (const chip of root.querySelectorAll('[data-variable]:not([contenteditable])')) {
		chip.setAttribute('contenteditable', 'false');
	}
	for (const link of root.querySelectorAll(`[${WRITTEN_HREF}]`)) {
		link.setAttribute('href', link.getAttribute(WRITTEN_HREF)!);
		link.removeAttribute(WRITTEN_HREF);
	}
}

/** Run a command on the selected text. Chrome leaves out what is not editable, so chips are. */
function runFormatCommand(root: HTMLElement, command: string, value?: string): void {
	for (const chip of root.querySelectorAll('[data-variable]')) {
		chip.removeAttribute('contenteditable');
	}
	document.execCommand(command, false, value);
	settleInserted(root);
}

/** The selected range, or null when it is not in `root`. */
function selectionIn(root: HTMLElement): Range | null {
	const selection = window.getSelection();
	const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
	return range && root.contains(range.commonAncestorContainer) ? range : null;
}

/** Switch a mark on or off for the selected text, or for what is typed next. */
export function toggleTextFormat(root: HTMLElement, format: TextFormat): void {
	if (!selectionIn(root)) return;
	root.focus();
	runFormatCommand(root, format);
}

/** The link around the selection. */
export function linkAtSelection(root: HTMLElement): HTMLAnchorElement | null {
	const from = selectionIn(root)?.commonAncestorContainer;
	const link = (from instanceof Element ? from : from?.parentElement)?.closest('a');
	return link && root.contains(link) ? link : null;
}

/** Link the selected text to `url`, or change the link around it. Null takes that link away. */
export function setTextLink(root: HTMLElement, url: string | null): void {
	const range = selectionIn(root);
	if (!range) return;
	root.focus();
	// The commands would put a second link inside this one, or cut it in two.
	const link = linkAtSelection(root);
	const isCaret = range.collapsed;
	const selection = window.getSelection()!;
	if (link) selection.selectAllChildren(link);
	if (url === null) runFormatCommand(root, 'unlink');
	else runFormatCommand(root, 'createLink', url);
	if (isCaret) selection.collapseToEnd();
}

/**
 * A typed address as a link target. One that starts with a variable gets its
 * scheme from the variable's value or fallback at send time.
 */
export function withScheme(url: string): string {
	return /^(https?:\/\/|mailto:|tel:|\{\{)/.test(url) ? url : `https://${url}`;
}

const KEY_FORMATS: Readonly<Partial<Record<string, TextFormat | 'link'>>> = {
	b: 'bold',
	i: 'italic',
	u: 'underline',
	k: 'link',
};

/** What a key press asks a text editor for: a format, the link dialog, or null. */
export function formatOfKey(event: KeyboardEvent): TextFormat | 'link' | null {
	if (!event.metaKey && !event.ctrlKey) return null;
	const key = event.key.toLowerCase();
	if (event.shiftKey) return key === 's' ? 'strikeThrough' : null;
	return KEY_FORMATS[key] ?? null;
}
