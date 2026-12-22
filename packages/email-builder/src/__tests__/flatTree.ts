/**
 * Reads the canvas as it is shown. Blocks draw the email's HTML in shadow
 * roots, which `textContent` and `querySelector` do not look into.
 */

/** The nodes shown inside `node`: its shadow root, or what a slot holds. */
export function shownChildren(node: Node): Node[] {
	if (node.nodeType !== Node.ELEMENT_NODE) return Array.from(node.childNodes);
	const el = node as Element;
	if (el.shadowRoot) return Array.from(el.shadowRoot.childNodes);
	const root = el.getRootNode();
	if (el.localName !== 'slot' || !(root instanceof ShadowRoot)) return Array.from(el.childNodes);
	const name = el.getAttribute('name') ?? '';
	return Array.from(root.host.childNodes).filter((child) =>
		child.nodeType === Node.ELEMENT_NODE
			? ((child as Element).getAttribute('slot') ?? '') === name
			: child.nodeType === Node.TEXT_NODE && name === ''
	);
}

/** Every element shown inside `node`, in order. */
export function shownElements(node: Node): HTMLElement[] {
	return shownChildren(node).flatMap((child) =>
		child.nodeType === Node.ELEMENT_NODE && (child as Element).localName !== 'style'
			? [child as HTMLElement, ...shownElements(child)]
			: []
	);
}

/** The text shown inside `node`. */
export function shownText(node: Node): string {
	return shownChildren(node)
		.map((child) => {
			if (child.nodeType === Node.TEXT_NODE) return child.textContent ?? '';
			if (child.nodeType !== Node.ELEMENT_NODE) return '';
			return (child as Element).localName === 'style' ? '' : shownText(child);
		})
		.join('');
}

/** The first shown element that matches `selector`, which must not span a shadow root. */
export const findShown = (node: Node, selector: string): HTMLElement | undefined =>
	shownElements(node).find((el) => el.matches(selector));
