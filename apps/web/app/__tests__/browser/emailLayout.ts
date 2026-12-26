/**
 * Lays a rendered email out in a frame the way one mail client shows it, and
 * measures the boxes. Used by emailLayout.browser.test.ts.
 */
import { onTestFinished } from 'vitest';
import { renderEmailHtml, type RenderOptions, type TargetClient } from '@owlat/email-renderer';
import { simulateEmailClient } from '@owlat/email-renderer/client-simulation';
import type { EditorBlock } from '@owlat/shared';
import { nextEvent } from './events';

/** Percentages and collapsed borders do not land on whole pixels. */
const TOLERANCE_PX = 0.5;

const displayOf = (el: Element): string => getComputedStyle(el).display;

/** The element whose content box `el` is laid out in. */
const boxAround = (el: Element): Element | null => {
	let parent = el.parentElement;
	while (parent && ['inline', 'contents'].includes(displayOf(parent))) {
		parent = parent.parentElement;
	}
	return parent;
};

const contentBox = (el: Element): { left: number; right: number; width: number } => {
	const rect = el.getBoundingClientRect();
	const style = getComputedStyle(el);
	// A table and its cells share a collapsed border, so half of it is outside each.
	const collapsed = /^table(?:-cell)?$/.test(style.display) && style.borderCollapse === 'collapse';
	const borderShare = collapsed ? 0.5 : 1;
	const inset = (side: 'Left' | 'Right') =>
		Number.parseFloat(style[`padding${side}`]) +
		Number.parseFloat(style[`border${side}Width`]) * borderShare;
	const left = rect.left + inset('Left');
	const right = rect.right - inset('Right');
	return { left, right, width: right - left };
};

const describeElement = (el: Element): string =>
	`<${el.localName}${el.className ? ` class="${el.className}"` : ''}>`;

/** Every element that sticks out of the box it is laid out in, one readable line each. */
export function overflowingElements(page: Document): string[] {
	const found: string[] = [];
	for (const el of page.body.querySelectorAll('*')) {
		const rect = el.getBoundingClientRect();
		const parent = boxAround(el);
		// A hidden element has no box, inline text breaks instead of overflowing,
		// and an absolutely placed one is not laid out in its parent.
		if (!parent || rect.width === 0 || displayOf(el) === 'inline') continue;
		if (getComputedStyle(el).position === 'absolute') continue;
		const available = contentBox(parent);
		if (rect.left < available.left - TOLERANCE_PX || rect.right > available.right + TOLERANCE_PX) {
			found.push(
				`${describeElement(el)} is ${Math.round(rect.width)}px wide in the ` +
					`${Math.round(available.width)}px of ${describeElement(parent)}`
			);
		}
	}
	return found;
}

/**
 * Where the one-word texts of `labels` stand, as a reader sees them: `A B` is
 * one line from left to right, `A / B` is B below A, and a hidden one is left out.
 */
export function arrangement(page: Document, labels: readonly string[]): string {
	const texts = page.createTreeWalker(page.body, NodeFilter.SHOW_TEXT);
	const placed: { label: string; rect: DOMRect }[] = [];
	while (texts.nextNode()) {
		const label = texts.currentNode.nodeValue?.trim() ?? '';
		if (!labels.includes(label)) continue;
		const range = page.createRange();
		range.selectNodeContents(texts.currentNode);
		const rect = range.getBoundingClientRect();
		if (rect.height > 0) placed.push({ label, rect });
	}
	const lines: (typeof placed)[] = [];
	for (const text of placed.sort((a, b) => a.rect.top - b.rect.top)) {
		const line = lines.at(-1);
		if (line && text.rect.top < line[0]!.rect.bottom) line.push(text);
		else lines.push([text]);
	}
	return lines
		.map((line) =>
			line
				.sort((a, b) => a.rect.left - b.rect.left)
				.map(({ label }) => label)
				.join(' ')
		)
		.join(' / ');
}

/** The space `selector`'s element leaves unused in its container, in whole pixels. */
export function unusedWidth(page: Document, selector: string): number {
	const el = page.querySelector(selector);
	if (!el) throw new Error(`No ${selector} in the email`);
	return Math.round(contentBox(boxAround(el)!).width - el.getBoundingClientRect().width);
}

/** The email as `client` shows it in a window of `width` px. */
export async function showEmail(
	blocks: EditorBlock[],
	client: TargetClient,
	width: number,
	options?: RenderOptions
): Promise<Document> {
	const frame = document.createElement('iframe');
	frame.style.cssText = `display:block;border:0;width:${width}px;height:800px`;
	frame.srcdoc = simulateEmailClient(renderEmailHtml(blocks, options), client).html;
	const loaded = nextEvent(frame, 'load');
	document.body.append(frame);
	onTestFinished(() => frame.remove());
	await loaded;
	return frame.contentDocument!;
}
