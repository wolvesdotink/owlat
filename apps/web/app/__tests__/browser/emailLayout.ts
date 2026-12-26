/**
 * Lays a rendered email out in a frame the way one mail client shows it, and
 * measures the boxes. Used by emailLayout.browser.test.ts.
 */
import { onTestFinished } from 'vitest';
import { renderEmailHtml, type RenderOptions, type TargetClient } from '@owlat/email-renderer';
import {
	simulateEmailClient,
	type ClientSimulationOptions,
} from '@owlat/email-renderer/client-simulation';
import type { EditorBlock } from '@owlat/shared';
import { composite, contrastRatio, parseCssColor, WHITE, type Rgba } from '@owlat/shared/cssColor';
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
		// The reader scrolls to what sticks out of a scroll box. In a client that
		// cannot, the simulation hides it instead.
		if (['auto', 'scroll'].includes(getComputedStyle(parent).overflowX)) continue;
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

/** Every table and cell whose collapsed border is drawn square in spite of its corner radius. */
export function squaredCorners(page: Document): string[] {
	return Array.from(page.body.querySelectorAll('*'))
		.filter((el) => {
			const style = getComputedStyle(el);
			return (
				/^table(?:-cell)?$/.test(style.display) &&
				style.borderCollapse === 'collapse' &&
				style.borderTopLeftRadius !== '0px' &&
				style.borderTopWidth !== '0px'
			);
		})
		.map(describeElement);
}

/** The solid colour behind the text in `el`. */
const colorBehind = (el: Element): Rgba => {
	const layers: Rgba[] = [];
	for (let at: Element | null = el; at; at = at.parentElement) {
		const layer = parseCssColor(getComputedStyle(at).backgroundColor);
		if (!layer) throw new Error(`Unknown background of ${describeElement(at)}`);
		layers.push(layer);
		if (layer.a === 1) break;
	}
	return layers.reduceRight((under, layer) => composite(layer, under), WHITE);
};

/** Zero-width characters fill cells that hold no text. */
const isText = (text: string): boolean => /[^\s\u200b-\u200d\ufeff]/.test(text);

/**
 * The colour contrast of every text in the email, and of the text shown for
 * each blocked picture, in document order. Text a reader has to unfold counts.
 */
export function textContrasts(
	page: Document
): { text: string; color: string; behind: string; ratio: number }[] {
	const found: ReturnType<typeof textContrasts> = [];
	const nodes = page.createTreeWalker(page.body, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
	while (nodes.nextNode()) {
		const node = nodes.currentNode;
		const isElement = node instanceof page.defaultView!.Element;
		const text = (isElement ? node.getAttribute('alt') : node.nodeValue)?.trim() ?? '';
		if (!isText(text)) continue;
		const el = isElement ? node : node.parentElement!;
		const { color } = getComputedStyle(el);
		const ink = parseCssColor(color);
		if (!ink) throw new Error(`Unknown text colour of ${describeElement(el)}`);
		const behind = colorBehind(el);
		found.push({
			text,
			color,
			behind: `rgb(${behind.r}, ${behind.g}, ${behind.b})`,
			ratio: contrastRatio(composite(ink, behind), behind),
		});
	}
	return found;
}

/** The email as `client` shows it in a window of `width` px. */
export async function showEmail(
	blocks: EditorBlock[],
	client: TargetClient,
	width: number,
	options?: RenderOptions,
	simulation?: ClientSimulationOptions
): Promise<Document> {
	const frame = document.createElement('iframe');
	frame.style.cssText = `display:block;border:0;width:${width}px;height:800px`;
	frame.srcdoc = simulateEmailClient(renderEmailHtml(blocks, options), client, simulation).html;
	const loaded = nextEvent(frame, 'load');
	document.body.append(frame);
	onTestFinished(() => frame.remove());
	await loaded;
	return frame.contentDocument!;
}
