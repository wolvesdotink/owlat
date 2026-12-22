// @vitest-environment happy-dom
//
// Canvas rendering coverage for every registered block type.
//
// Each block is mounted through <DocumentBlock> — the exact dispatch the
// editor canvas uses — with the block's own registry `createDefault` content
// and the fully-populated default theme. A block that throws during render,
// resolves to nothing, or renders visually-empty output would previously slip
// through unit tests: the button block rendered fine under happy-dom while
// being invisible in real browsers (white text on a wiped background — see the
// background-shorthand regression below).
import { describe, it, expect, afterEach, vi } from 'vitest';
import { createApp, h, nextTick, type App, type VNode } from 'vue';
import DocumentBlock from '../DocumentBlock.vue';
import DocumentCanvas from '../DocumentCanvas.vue';
import { getRegisteredTypes } from '../../../registry';
import { createBlock } from '../../../utils/blocks';
import { defaultTheme } from '../../../defaults';
import { DEFAULT_BLOCK_MARGIN, DEFAULT_BLOCK_PADDING } from '@owlat/shared/emailDefaults';
import { findShown, shownElements, shownText } from '../../../__tests__/flatTree';
import type { EditorBlock, EmailTheme, BlockType } from '../../../types';

// table / rawHtml / video / carousel render through <IframePreview>, which
// delegates to the real email renderer inside an <iframe srcdoc>. happy-dom
// does not execute srcdoc documents, so for these we assert the iframe shell
// mounts; their HTML output is covered by the renderer package's own tests.
const IFRAME_TYPES: ReadonlySet<string> = new Set(['table', 'rawHtml', 'video', 'carousel']);

const mounted: { app: App; host: HTMLElement }[] = [];
afterEach(() => {
	for (const { app, host } of mounted.splice(0)) {
		app.unmount();
		host.remove();
	}
	vi.useRealTimers();
});

/**
 * Mount a plain app into a fresh host in the body. Plain apps are outside the
 * setup's wrapper auto-unmount, so the afterEach above unmounts each one and
 * removes its host, also after a failed assertion.
 */
function mountApp(render: () => VNode, configure?: (app: App) => void): HTMLElement {
	const host = document.createElement('div');
	document.body.appendChild(host);
	const app = createApp({ render });
	configure?.(app);
	app.mount(host);
	mounted.push({ app, host });
	return host;
}

/**
 * Run the debounced fragment render (and the resize it schedules) on the fake
 * clock, then let the canvas re-render with the result.
 */
async function finishRender() {
	await vi.runOnlyPendingTimersAsync();
	await nextTick();
}

function mountBlock(block: EditorBlock): { host: HTMLElement; errors: unknown[] } {
	const errors: unknown[] = [];
	const host = mountApp(
		() => h(DocumentBlock, { block, theme: defaultTheme as Required<EmailTheme> }),
		(app) => {
			app.config.errorHandler = (err) => errors.push(err);
			app.config.warnHandler = () => {}; // extraneous-prop warnings are asserted elsewhere
		}
	);
	return { host, errors };
}

describe('every registered block type renders on the canvas', () => {
	const types = getRegisteredTypes();

	it('has the full built-in registry available', () => {
		expect(types.length).toBeGreaterThanOrEqual(17);
	});

	it.each(getRegisteredTypes())('renders a default %s block without errors', async (type) => {
		vi.useFakeTimers();
		const block = createBlock(type as BlockType, defaultTheme);
		const { host, errors } = mountBlock(block);
		expect(errors).toEqual([]);
		if (IFRAME_TYPES.has(type)) {
			// Run the debounced renderBlockFragment call so the iframe /
			// empty-placeholder decision has settled.
			await finishRender();
			// A content-less default (video without URL, carousel without
			// images, comment-only rawHtml) must show the labelled
			// placeholder — never a zero-height invisible sliver.
			const iframe = host.querySelector('iframe');
			const placeholder = host.textContent?.includes('select to configure');
			expect(iframe || placeholder).toBeTruthy();
		} else {
			// Something visible must come out — an empty shell means the
			// canvas silently swallowed the block.
			expect(shownElements(host).some((el) => el.matches('td, img, [data-canvas-only]'))).toBe(
				true
			);
		}
	});

	it('shows the empty placeholder for a content-less video block, and a real iframe for a table', async () => {
		vi.useFakeTimers();
		const video = createBlock('video', defaultTheme);
		const { host: videoHost } = mountBlock(video);
		const table = createBlock('table', defaultTheme);
		const { host: tableHost } = mountBlock(table);
		await finishRender();
		expect(videoHost.textContent).toContain('select to configure');
		expect(videoHost.querySelector('iframe')).toBeNull();
		expect(tableHost.querySelector('iframe')).toBeTruthy();
	});

	it('shows the carousel dots on the canvas, which the block alone keeps hidden', async () => {
		vi.useFakeTimers();
		const block = createBlock('carousel', defaultTheme);
		Object.assign(block.content, {
			images: [
				{ src: 'https://example.com/1.png', alt: 'One' },
				{ src: 'https://example.com/2.png', alt: 'Two' },
			],
		});
		const { host } = mountBlock(block);
		await finishRender();
		const srcdoc = host.querySelector('iframe')?.getAttribute('srcdoc') ?? '';
		expect(srcdoc).toMatch(/<div class="owlat-car-nav" style="display:none/);
		expect(srcdoc).toContain('.owlat-car-nav { display: block !important; }');
	});
});

describe('button block canvas regression (background shorthand wipe)', () => {
	// An empty `background` SHORTHAND after the background-color longhand wipes
	// it and leaves a button white on white in real browsers (happy-dom's CSSOM
	// doesn't emulate that, so we assert on the serialized style attribute
	// instead of computed style). The fill is on the cell around the label.
	const fillOf = (host: HTMLElement) =>
		findShown(host, 'a')?.closest('td')?.getAttribute('style') ?? '';

	it('emits background-color inline and never the background shorthand', () => {
		const block = createBlock('button', defaultTheme);
		const { host } = mountBlock(block);
		const style = fillOf(host);
		expect(style).toContain('background-color');
		expect(style).not.toMatch(/(?:^|;)\s*background\s*:/);
	});

	it('keeps the fill colour under a gradient', () => {
		const block = createBlock('button', defaultTheme);
		Object.assign(block.content, {
			backgroundGradient: {
				direction: 'to bottom',
				stops: [
					{ color: '#ff0000', position: 0 },
					{ color: '#0000ff', position: 100 },
				],
			},
		});
		const { host } = mountBlock(block);
		const style = fillOf(host);
		// The renderer's order: a gradient after the colour, never an empty value.
		expect(style).toMatch(/background-color:[^;]+;.*background:\s*linear-gradient\(/);
	});

	it('paints blockBackgroundColor on the wrapper, matching the renderer section band', () => {
		const block = createBlock('button', defaultTheme);
		Object.assign(block.content, { blockBackgroundColor: '#fef3c7' });
		const { host } = mountBlock(block);
		const wrapper = findShown(host, 'table');
		expect(wrapper?.style.backgroundColor).toBe('#fef3c7');
		expect(fillOf(host)).not.toContain('#fef3c7');
	});
});

describe('social block edit↔render honesty', () => {
	// The renderer only emits icons with a URL; the default block has none, so
	// the canvas must flag that the icons won't be in the sent email.
	it('dims URL-less icons and shows the hint', () => {
		const block = createBlock('social', defaultTheme);
		const { host } = mountBlock(block);
		expect(host.textContent).toContain("won't appear in the sent email");
	});

	it('shows no hint once every enabled icon has a URL', () => {
		const block = createBlock('social', defaultTheme);
		const content = block.content as { links: { enabled: boolean; url: string }[] };
		content.links = content.links.map((l) => ({
			...l,
			url: l.enabled ? 'https://example.com' : l.url,
		}));
		const { host } = mountBlock(block);
		expect(host.textContent).not.toContain("won't appear in the sent email");
	});
});

describe('social and spacer previews show what the email shows', () => {
	it('draws the hosted icons, with the network names when labels are on', () => {
		const block = createBlock('social', defaultTheme);
		const { host } = mountBlock(block);
		const icon = findShown(host, 'img') as HTMLImageElement;
		expect(icon.getAttribute('src')).toBe('/social-icons/badge/twitter.png');
		expect(icon.getAttribute('alt')).toBe('X');
		expect(icon.style.width).toBe('32px');
		expect(shownText(host)).not.toContain('Instagram');

		Object.assign(block.content, { showLabels: true });
		const labelled = mountBlock(block).host;
		expect(shownText(labelled)).toContain('Instagram');
		expect(findShown(labelled, 'img')!.getAttribute('alt')).toBe('');
	});

	it('starts a spacer without padding and paints the padding an author sets', () => {
		const spacer = createBlock('spacer', defaultTheme);
		expect(spacer.content).toMatchObject({ paddingTop: 0, paddingBottom: 0 });
		const boxOf = (extra: object) =>
			findShown(
				mountBlock({
					...spacer,
					content: { ...spacer.content, ...extra },
				} as EditorBlock).host,
				'td'
			)!.style;
		expect(boxOf({}).paddingTop).toBe('0px');
		expect(boxOf(DEFAULT_BLOCK_PADDING).paddingTop).toBe('0px');
		expect(boxOf({ paddingTop: 10 }).paddingTop).toBe('10px');
	});
});

describe('text block edit↔render typography parity', () => {
	it('renders headings bold when fontWeight is unset (matching UA rendering of the emitted <h2>)', () => {
		const block = createBlock('text', defaultTheme);
		Object.assign(block.content, { blockType: 'h2', html: 'Heading' });
		const { host } = mountBlock(block);
		// The email relies on the browser's bold too, so the canvas shows the same
		// tag, with no weight of its own and none passed down by the page.
		const heading = findShown(host, 'h2');
		expect(heading).toBeTruthy();
		expect(heading!.style.fontWeight).toBe('');
		const css = (heading!.getRootNode() as ShadowRoot).querySelector('style')!.textContent!;
		expect(css).toContain(':host{all:initial');
		expect(css).not.toMatch(/h2[^{}]*\{[^}]*font-weight/);
	});

	it('keeps paragraphs at normal weight', () => {
		const block = createBlock('text', defaultTheme);
		const { host } = mountBlock(block);
		const shown = shownElements(host.querySelector('.text-preview')!);
		expect(shown.length).toBeGreaterThan(0);
		for (const el of shown) {
			expect(el.localName).not.toMatch(/^(?:h[1-6]|b|strong|th)$/);
			expect(el.style.fontWeight).toBe('');
		}
	});

	it('applies theme headingDefaults like the render Walker does', () => {
		const themed = {
			...defaultTheme,
			headingDefaults: { h2: { fontWeight: 800, textColor: '#111111' } },
		} as Required<EmailTheme>;
		const block = createBlock('text', themed);
		Object.assign(block.content, {
			blockType: 'h2',
			html: 'Heading',
			textColor: undefined,
		});
		const host = mountApp(() => h(DocumentBlock, { block, theme: themed }));
		const { style } = findShown(host, 'h2')!;
		expect(style.fontWeight).toBe('800');
		expect(style.color).toBe('#111111');
	});
});

describe('DocumentCanvas renders the seeded demo template', () => {
	// Regression for the exact "Summer Sale" seed the button bug was reported
	// against: heading + paragraph + button must all reach the canvas.
	const blocks = JSON.parse(
		'[{"id":"t-1a","type":"text","content":{"html":"Summer Sale: 20% off everything","blockType":"h2","fontSize":24,"textColor":"#374151","lineHeight":1.3}},{"id":"t-1b","type":"text","content":{"html":"Hi there, our biggest discount of the season is live.","blockType":"paragraph","fontSize":16,"textColor":"#374151","lineHeight":1.5}},{"id":"t-1c","type":"button","content":{"text":"Shop the sale","url":"https://example.com/sale","backgroundColor":"#2563eb","textColor":"#ffffff","align":"center","borderRadius":6,"paddingX":24,"paddingY":12}}]'
	) as EditorBlock[];

	it('renders all three blocks with a visible button fill', () => {
		const errors: unknown[] = [];
		const host = mountApp(
			() =>
				h(DocumentCanvas, {
					blocks,
					selectedBlockId: null,
					theme: defaultTheme as Required<EmailTheme>,
				}),
			(app) => {
				app.config.errorHandler = (err) => errors.push(err);
			}
		);
		expect(errors).toEqual([]);
		expect(shownText(host)).toContain('Summer Sale');
		expect(shownText(host)).toContain('Shop the sale');
		const button = findShown(host.querySelector('[data-block-id="t-1c"]')!, 'a')!;
		expect(button.closest('td')!.style.backgroundColor).toBe('#2563eb');
	});
});

describe('canvas previews fall back to the shared block box defaults', () => {
	const BOX_KEYS = [
		'paddingTop',
		'paddingRight',
		'paddingBottom',
		'paddingLeft',
		'marginTop',
		'marginRight',
		'marginBottom',
		'marginLeft',
	];

	// A legacy block saved before padding/margin existed: every box key unset.
	function legacyBlock(type: BlockType): EditorBlock {
		const block = createBlock(type, defaultTheme);
		const content = { ...(block.content as unknown as Record<string, unknown>) };
		for (const key of BOX_KEYS) delete content[key];
		return { ...block, content } as unknown as EditorBlock;
	}

	function boxOf(host: HTMLElement): CSSStyleDeclaration | undefined {
		return shownElements(host).find((node) => node.style.paddingTop !== '')?.style;
	}

	/** The default margin is zero, for which the email draws no cell and no margin. */
	function expectNoMargin(host: HTMLElement) {
		expect(
			Object.values(DEFAULT_BLOCK_MARGIN).filter((v) => typeof v === 'number' && v > 0)
		).toEqual([]);
		const wrappers = shownElements(host).filter(
			(el) => el.style.paddingTop !== '' || el.style.marginTop
		);
		expect(wrappers.filter((el) => parseFloat(el.style.marginTop) > 0)).toEqual([]);
		expect(wrappers[0]!.closest('table')?.parentElement?.closest('td') ?? null).toBeNull();
	}

	const BLOCK_BOX_TYPES: BlockType[] = [
		'text',
		'image',
		'button',
		'divider',
		'social',
		'menu',
		'list',
		'progressBar',
		'accordion',
		'columns',
		'container',
	];

	it.each(BLOCK_BOX_TYPES)(
		'paints a legacy %s block with the shared padding and margin',
		(type) => {
			const { host, errors } = mountBlock(legacyBlock(type));
			expect(errors).toEqual([]);
			const box = boxOf(host);
			expect(box?.paddingTop).toBe(`${DEFAULT_BLOCK_PADDING.paddingTop}px`);
			expect(box?.paddingRight).toBe(`${DEFAULT_BLOCK_PADDING.paddingRight}px`);
			expect(box?.paddingBottom).toBe(`${DEFAULT_BLOCK_PADDING.paddingBottom}px`);
			expect(box?.paddingLeft).toBe(`${DEFAULT_BLOCK_PADDING.paddingLeft}px`);
			expectNoMargin(host);
		}
	);

	it('keeps the hero block its own 40px vertical padding default, as the renderer does', () => {
		const { host, errors } = mountBlock(legacyBlock('hero'));
		expect(errors).toEqual([]);
		// The hero pads its content itself, inside an unpadded section.
		const box = findShown(host, 'td[valign]')?.style;
		expect(box?.paddingTop).toBe('40px');
		expect(box?.paddingBottom).toBe('40px');
		expect(box?.paddingRight).toBe(`${DEFAULT_BLOCK_PADDING.paddingRight}px`);
		expect(box?.paddingLeft).toBe(`${DEFAULT_BLOCK_PADDING.paddingLeft}px`);
		expectNoMargin(host);
	});
});
