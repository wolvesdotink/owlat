/**
 * The clipboard of the text editors, and dragged text: the canvas's inline
 * editor and the panel's rich-text field. What comes from elsewhere is
 * normalised; what was copied or dragged in one of these editors is marked, and
 * comes back as it was.
 */
import {
	normalizePastedHtml,
	plainTextToHtml,
	type NormalizedPaste,
	type PasteTarget,
} from '@owlat/ui/utils/pastedHtml';
import { sanitizeEditorHtml } from '@owlat/email-renderer';
import { CARET_SPACER } from '../composables/useVariableTrigger';
import { pastedHostImages, showHostImages, type ImageUrl } from './hostImages';
import { runJoiningCommand, WRITTEN_HREF } from './textCommands';

const COPY_MARK = 'data-owlat-text';
/** Dragged text has its own type instead: the browser inserts the HTML of a move as it is. */
const DRAG_TYPE = 'application/x-owlat-text';

const INLINE =
	'a, b, strong, i, em, u, s, strike, del, ins, sub, sup, code, small, mark, font, span';
const HAS_BLOCKS = /<(?:p|div|h[1-6]|ul|ol|table|blockquote|pre|hr|img)\b/i;

/** A space at the start of a paste, which Chrome drops after the last word of a paragraph. */
const LEADING_SPACE = /^((?:<[^>]+>)*) /;
/** A chip or coloured text at the start of a paste or of a paragraph in it. */
const LEADING_SPAN = /(^|<(?:p|li|h[1-6])>|<br \/>)(?=<span\b)/g;
/** A variable chip the paste ends with. A chip formatted alone has the marks inside. */
const LAST_CHIP =
	/(<span\b[^>]*\bdata-variable="[^>]*>[^<]*(?:<(?!\/?span\b)[^>]*>[^<]*)*<\/span>)(?=(?:<\/\w+>)*$)/;

/**
 * The selection as the editor holds it, or null without one. The browser's own
 * copy writes every computed font and colour onto it, and then nothing tells a
 * colour that was set from one that was inherited.
 */
function selectedText(root: HTMLElement): { holder: HTMLElement; plain: string } | null {
	const selection = window.getSelection();
	if (!selection || selection.rangeCount === 0) return null;
	const range = selection.getRangeAt(0);
	if (range.collapsed || !root.contains(range.commonAncestorContainer)) return null;

	const holder = document.createElement('div');
	holder.append(range.cloneContents());
	// The fragment starts below the common ancestor: put back the marks around
	// it, and the list when it is a run of items.
	const wrap = (el: Element) => {
		const outer = el.cloneNode(false) as Element;
		outer.append(...holder.childNodes);
		holder.append(outer);
	};
	const from = range.commonAncestorContainer;
	let el = from instanceof Element ? from : from.parentElement;
	if (el && el !== root && el.matches('ul, ol')) {
		wrap(el);
	} else {
		for (; el && el !== root && el.matches(INLINE); el = el.parentElement) wrap(el);
	}
	return { holder, plain: selection.toString() };
}

/** Copy or cut the selection. */
export function copyFromEditor(event: ClipboardEvent, root: HTMLElement): void {
	const selected = event.clipboardData && selectedText(root);
	if (!selected) return;
	event.preventDefault();
	selected.holder.setAttribute(COPY_MARK, '');
	event.clipboardData.setData('text/html', selected.holder.outerHTML);
	event.clipboardData.setData('text/plain', selected.plain);
	if (event.type === 'cut') runJoiningCommand(root, 'delete');
}

/**
 * Start dragging the selection, in the form the browser can insert: dropped in
 * the same editor it moves the text itself, as one undo step. A link or a
 * picture dragged by itself is left alone. Returns whether text is dragged.
 */
export function dragFromEditor(event: DragEvent, root: HTMLElement): boolean {
	const isSelection = window.getSelection()?.containsNode(event.target as Node, true);
	const selected = event.dataTransfer && isSelection && selectedText(root);
	if (!selected) return false;
	const { holder } = selected;
	event.dataTransfer.setData(DRAG_TYPE, holder.innerHTML);
	for (const link of holder.querySelectorAll('a[href]')) {
		link.setAttribute(WRITTEN_HREF, link.getAttribute('href')!);
	}
	event.dataTransfer.setData('text/html', toInsertable(holder.innerHTML));
	event.dataTransfer.setData('text/plain', selected.plain);
	return true;
}

/** The HTML inside the mark {@link copyFromEditor} leaves, or null. */
export function editorHtmlOf(html: string): string | null {
	if (!html.includes(COPY_MARK)) return null;
	const { body } = new DOMParser().parseFromString(html, 'text/html');
	// A page can carry the mark too. Around the whole copy only an editor puts it.
	const only = body.children.length === 1 ? body.children[0]! : null;
	return only?.hasAttribute(COPY_MARK) ? only.innerHTML : null;
}

/**
 * The picture a paste is about, or null when it is about text. Office adds a
 * picture of the copied cells or words next to their HTML.
 */
export function pastedImage(data: DataTransfer): DataTransferItem | null {
	const image = Array.from(data.items ?? []).find((item) => item.type.startsWith('image/'));
	if (!image) return null;
	const html = data.getData('text/html');
	const text = html && new DOMParser().parseFromString(html, 'text/html').body.textContent;
	return text?.trim() ? null : image;
}

/** What to insert for a paste into a text editor, or null to leave it to the browser. */
export function readTextPaste(data: DataTransfer, target: PasteTarget): NormalizedPaste | null {
	const html = data.getData('text/html');
	const own = data.getData(DRAG_TYPE) || editorHtmlOf(html);
	if (own !== null && !(target === 'inline' && HAS_BLOCKS.test(own))) {
		return { html: own, droppedImages: 0 };
	}
	const pasted = html ? normalizePastedHtml(html, target) : null;
	if (pasted?.html) return pasted;
	const text = data.getData('text/plain');
	// One line of plain text has nothing to normalise.
	if (!pasted && !text.trim().includes('\n')) return null;
	return {
		html: normalizePastedHtml(plainTextToHtml(text), target).html,
		droppedImages: pasted?.droppedImages ?? 0,
	};
}

/**
 * HTML the browser can insert. Chrome mishandles variable chips on the way: it
 * drops a non-editable element where it joins the paste to the text after the
 * caret, unwraps a span that starts a paste into a list item, and leaves the
 * caret inside a chip that comes last. So chips go in editable, with text next
 * to them, and `settleInserted` follows on the `input` event.
 */
function toInsertable(html: string): string {
	return html
		.replace(LEADING_SPAN, `$1${CARET_SPACER}`)
		.replace(LAST_CHIP, `$1${CARET_SPACER}`)
		.replace(LEADING_SPACE, '$1\u00a0')
		.replace(/(<span\b[^>]*) contenteditable="false"/g, '$1');
}

/**
 * Insert what `data` was read as, as one step of the browser's undo. Returns how
 * many pictures were left out.
 */
function insertAtSelection(
	root: HTMLElement,
	pasted: NormalizedPaste,
	data: DataTransfer,
	imageUrl: ImageUrl
): number {
	const written = pastedHostImages(pasted.html, data.getData('text/html'), imageUrl);
	const html = showHostImages(sanitizeEditorHtml(written), imageUrl);
	if (html) runJoiningCommand(root, 'insertHTML', toInsertable(html));
	return pasted.droppedImages;
}

/**
 * Insert a paste at the caret or over the selection, as one step of the
 * browser's undo. Returns how many pictures were left out.
 */
export function pasteIntoEditor(
	event: ClipboardEvent,
	root: HTMLElement,
	target: PasteTarget,
	imageUrl?: ImageUrl
): number {
	const data = event.clipboardData;
	if (!data) return 0;
	if (pastedImage(data)) {
		// The browser would insert it as a `data:` URL, which mail cannot carry.
		// From the canvas editor the event goes on to the canvas or the host,
		// which can store it; nothing takes it from the panel's field.
		event.preventDefault();
		return root.matches('[data-inline-text]') ? 0 : 1;
	}
	const pasted = readTextPaste(data, target);
	if (!pasted) return 0;
	event.preventDefault();
	// A host that attaches pasted files would add the picture of the same text.
	event.stopPropagation();
	return insertAtSelection(root, pasted, data, imageUrl);
}

/**
 * Insert text dropped from elsewhere where the browser is about to: it has put
 * the caret there. Returns how many pictures were left out.
 */
export function dropIntoEditor(
	event: InputEvent,
	root: HTMLElement,
	target: PasteTarget,
	imageUrl?: ImageUrl
): number {
	const data = event.dataTransfer;
	const dropped = data && readTextPaste(data, target);
	if (!dropped) return 0;
	event.preventDefault();
	return insertAtSelection(root, dropped, data, imageUrl);
}
