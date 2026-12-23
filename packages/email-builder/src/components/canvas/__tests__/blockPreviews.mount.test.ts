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
			expect(host.innerHTML.length).toBeGreaterThan(20);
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
	// Vue's patchStyle turns `undefined` style values into '' — and assigning
	// '' to the `background` SHORTHAND clears the background-color longhand set
	// just before it. That left every button white-on-white in real browsers
	// (happy-dom's CSSOM doesn't emulate shorthand clearing, so we assert on
	// the serialized style attribute instead of computed style).
	it('emits background-color inline and never the background shorthand', () => {
		const block = createBlock('button', defaultTheme);
		const { host } = mountBlock(block);
		const span = host.querySelector('span');
		const style = span?.getAttribute('style') ?? '';
		expect(style).toContain('background-color');
		expect(style).not.toMatch(/(?:^|;)\s*background\s*:/);
	});

	it('uses backgroundImage (not the shorthand) for gradient fills', () => {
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
		const style = host.querySelector('span')?.getAttribute('style') ?? '';
		expect(style).toContain('background-color');
		expect(style).toContain('background-image');
		expect(style).not.toMatch(/(?:^|;)\s*background\s*:/);
	});

	it('paints blockBackgroundColor on the wrapper, matching the renderer section band', () => {
		const block = createBlock('button', defaultTheme);
		Object.assign(block.content, { blockBackgroundColor: '#fef3c7' });
		const { host } = mountBlock(block);
		const wrapper = host.querySelector('span')?.parentElement;
		expect(wrapper?.getAttribute('style') ?? '').toContain('background-color: #fef3c7');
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
		const icon = host.querySelector('img')!;
		expect(icon.getAttribute('src')).toBe('/social-icons/filled/twitter.png');
		expect(icon.getAttribute('alt')).toBe('X');
		expect(icon.style.width).toBe('64px');
		expect(host.textContent).not.toContain('Instagram');

		Object.assign(block.content, { showLabels: true });
		const labelled = mountBlock(block).host;
		expect(labelled.textContent).toContain('Instagram');
		expect(labelled.querySelector('img')!.getAttribute('alt')).toBe('');
	});

	it('starts a spacer without padding and paints the padding an author sets', () => {
		const spacer = createBlock('spacer', defaultTheme);
		expect(spacer.content).toMatchObject({ paddingTop: 0, paddingBottom: 0 });
		const boxOf = (extra: object) =>
			mountBlock({
				...spacer,
				content: { ...spacer.content, ...extra },
			} as EditorBlock).host.querySelector<HTMLElement>('[style*="padding"]')!.style;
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
		const heading = host.querySelector('h2');
		expect(heading).toBeTruthy();
		expect(heading?.getAttribute('style') ?? '').toContain('font-weight: bold');
	});

	it('keeps paragraphs at normal weight', () => {
		const block = createBlock('text', defaultTheme);
		const { host } = mountBlock(block);
		const el = host.querySelector('.text-preview');
		expect(el?.getAttribute('style') ?? '').toContain('font-weight: normal');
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
		const style = host.querySelector('h2')?.getAttribute('style') ?? '';
		expect(style).toContain('font-weight: 800');
		expect(style).toContain('color: #111111');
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
		expect(host.textContent).toContain('Summer Sale');
		expect(host.textContent).toContain('Shop the sale');
		const buttonSpan = host.querySelector('[data-block-id="t-1c"] span');
		expect(buttonSpan?.getAttribute('style') ?? '').toContain('background-color: #2563eb');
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
		const el = Array.from(host.querySelectorAll<HTMLElement>('[style]')).find(
			(node) => node.style.paddingTop !== ''
		);
		return el?.style;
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
			expect(box?.marginTop).toBe(`${DEFAULT_BLOCK_MARGIN.marginTop}px`);
			expect(box?.marginLeft).toBe(`${DEFAULT_BLOCK_MARGIN.marginLeft}px`);
		}
	);

	it('keeps the hero block its own 40px vertical padding default, as the renderer does', () => {
		const { host, errors } = mountBlock(legacyBlock('hero'));
		expect(errors).toEqual([]);
		const box = boxOf(host);
		expect(box?.paddingTop).toBe('40px');
		expect(box?.paddingBottom).toBe('40px');
		expect(box?.paddingRight).toBe(`${DEFAULT_BLOCK_PADDING.paddingRight}px`);
		expect(box?.paddingLeft).toBe(`${DEFAULT_BLOCK_PADDING.paddingLeft}px`);
		expect(box?.marginTop).toBe(`${DEFAULT_BLOCK_MARGIN.marginTop}px`);
	});
});
