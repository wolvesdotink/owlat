/**
 * Turns the renderer's HTML for one Block into nodes for the editor page.
 *
 * The canvas is not sandboxed: these nodes live in the page of a signed-in
 * author, in a shadow root that scopes styles but contains nothing else. The
 * renderer already escapes every field and sanitizes author HTML. What is
 * harmless in a mail client but not here is handled on parsed nodes that have
 * not reached the page yet: a link that navigates, and a colour field whose
 * text adds `position:fixed` to a style and covers the app.
 */
import { RAW_HTML_POLICY } from '@owlat/email-renderer/sanitize';

/** Text that marks the place of an editable part; see `slotAtMark`. */
export const EDITABLE_MARK = '\u2063owlat-editable\u2063';

/** Where a link's address goes, since an `<a>` without `href` cannot navigate. */
export const LINK_ATTRIBUTE = 'data-link';

const ALLOWED_TAGS = new Set([...RAW_HTML_POLICY.tags, 'label', 'slot']);

const ALLOWED_ATTRIBUTES = new Set([
	...Object.values(RAW_HTML_POLICY.attributes).flat(),
	'aria-hidden',
	'aria-label',
	'cellpadding',
	'cellspacing',
	'role',
	'sizes',
	'title',
]);
for (const name of ['href', 'target', 'rel', 'id', 'name']) ALLOWED_ATTRIBUTES.delete(name);

/** Presentation inside the Block's own box. `position`, `transform` and `z-index` are not. */
const ALLOWED_STYLE =
	/^(?:background|border|padding|margin|font|text|word|line-height$|letter-spacing$|color$|display$|(?:min-|max-)?(?:width|height)$|vertical-align$|direction$|float$|clear$|overflow|opacity$|white-space|box-sizing$|outline|object-|list-style|table-layout$|caption-side$|-webkit-text|-webkit-border)/;

function cleanStyle(el: HTMLElement): void {
	const { style } = el;
	for (const property of Array.from(style)) {
		const isAllowed =
			ALLOWED_STYLE.test(property) &&
			!(property.startsWith('margin') && style.getPropertyValue(property).trim().startsWith('-'));
		if (!isAllowed) style.removeProperty(property);
	}
}

function cleanElement(el: Element): void {
	const href = el.getAttribute('href');
	for (const name of el.getAttributeNames()) {
		const isSlotName = name === 'name' && el.localName === 'slot';
		if (!ALLOWED_ATTRIBUTES.has(name) && !isSlotName) el.removeAttribute(name);
	}
	if (href !== null) el.setAttribute(LINK_ATTRIBUTE, href);
	if (el.localName === 'img') el.setAttribute('draggable', 'false');
	if (el.hasAttribute('style')) cleanStyle(el as HTMLElement);
}

/** Parse renderer HTML into nodes that are safe to show on the canvas. */
export function parseCanvasFragment(html: string): DocumentFragment {
	const template = document.createElement('template');
	template.innerHTML = html;
	const visit = (parent: ParentNode) => {
		for (const node of Array.from(parent.childNodes)) {
			if (node.nodeType === Node.TEXT_NODE) continue;
			if (node.nodeType !== Node.ELEMENT_NODE || !ALLOWED_TAGS.has((node as Element).localName)) {
				node.remove();
				continue;
			}
			cleanElement(node as Element);
			visit(node as Element);
		}
	};
	visit(template.content);
	return template.content;
}

/** Replace the first `EDITABLE_MARK` text inside `root` with a slot. Says whether there was one. */
export function slotAtMark(root: ParentNode, name: string): boolean {
	for (const node of Array.from(root.childNodes)) {
		if (node.nodeType === Node.TEXT_NODE && node.textContent === EDITABLE_MARK) {
			const slot = document.createElement('slot');
			slot.name = name;
			node.replaceWith(slot);
			return true;
		}
		if (node.nodeType === Node.ELEMENT_NODE && slotAtMark(node as Element, name)) return true;
	}
	return false;
}

/**
 * Make `current`'s children equal to `next`'s, keeping every node that still
 * fits. A fresh `<img>` flashes and a fresh `<slot>` drops the caret, and a
 * slider drag renders the Block many times a second.
 */
export function patchChildren(current: ParentNode & Node, next: ParentNode & Node): void {
	const before = Array.from(current.childNodes);
	const after = Array.from(next.childNodes);
	for (const [i, node] of after.entries()) {
		const old = before[i];
		if (!old) {
			current.appendChild(node);
		} else if (old.nodeType === Node.TEXT_NODE && node.nodeType === Node.TEXT_NODE) {
			if (old.nodeValue !== node.nodeValue) old.nodeValue = node.nodeValue;
		} else if (old.nodeName === node.nodeName && old.nodeType === Node.ELEMENT_NODE) {
			patchAttributes(old as Element, node as Element);
			patchChildren(old as Element, node as Element);
		} else {
			current.replaceChild(node, old);
		}
	}
	for (const extra of before.slice(after.length)) extra.remove();
}

function patchAttributes(current: Element, next: Element): void {
	for (const name of current.getAttributeNames()) {
		if (!next.hasAttribute(name)) current.removeAttribute(name);
	}
	for (const name of next.getAttributeNames()) {
		const value = next.getAttribute(name)!;
		if (current.getAttribute(name) !== value) current.setAttribute(name, value);
	}
}
