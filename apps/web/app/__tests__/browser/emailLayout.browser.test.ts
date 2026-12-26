/**
 * The email's real layout in each simulated mail client. The renderer's own
 * tests read its HTML; only a browser shows that columns fit on their line, or
 * that a button is as wide as its cell, once a client has dropped the CSS it
 * does not follow.
 *
 * To cover a layout, add an entry to `CASES`. Every case is laid out in every
 * client at desktop, narrow and phone width, and no element may stick out of its
 * container. Name one-word texts in `desktop` and `phone` to check where they
 * stand (`A B` side by side, `A / B` below each other); one left out of a width
 * must not show there. The other three widths are for clients that follow less
 * CSS and show something else. Name an element in `fills` that must be as wide as its
 * container. Use no remote images: the frame would wait for them.
 */
import { describe, expect, it } from 'vitest';
import { clientSimulators, type RenderOptions, type TargetClient } from '@owlat/email-renderer';
import type { EditorBlock } from '@owlat/shared';
import { arrangement, overflowingElements, showEmail, unusedWidth } from './emailLayout';

interface LayoutCase {
	blocks: EditorBlock[];
	options?: RenderOptions;
	desktop?: string;
	/** Same as `desktop` when left out. */
	phone?: string;
	/** A phone without media queries. Same as `phone` when left out. */
	noQueries?: string;
	/** A phone without media queries and `calc()`. Same as `noQueries` when left out. */
	noCalc?: string;
	/** A narrow window without both. Same as `noCalc` when left out. */
	noCalcNarrow?: string;
	fills?: string;
}

const DESKTOP_WIDTH = 700;
/** Wider than the breakpoint, but too narrow for the whole email. */
const NARROW_WIDTH = 500;
const PHONE_WIDTH = 375;

const CLIENTS = [...clientSimulators.keys()] as TargetClient[];
/** Runs on desktops only. */
const NO_PHONE = new Set<TargetClient>(['outlookDesktop']);
/** Ignore media queries. */
const NO_MEDIA_QUERIES = new Set<TargetClient>(['gmailOtherAccount', 'thunderbird']);
/** Ignores media queries and `calc()`. */
const NO_CALC: TargetClient = 'gmailOtherAccount';

let blockCount = 0;
const block = (type: EditorBlock['type'], content: object): EditorBlock =>
	({ id: `b${++blockCount}`, type, content }) as EditorBlock;

const text = (html: string, content: object = {}) =>
	block('text', { html, fontSize: 16, textColor: '#333333', ...content });

const button = (content: object = {}) =>
	block('button', {
		text: 'Order',
		url: 'https://example.com',
		backgroundColor: '#282d3a',
		textColor: '#ffffff',
		align: 'full',
		borderRadius: 4,
		paddingX: 24,
		paddingY: 12,
		...content,
	});

/** One column per word of `labels`, each holding that word. */
const columns = (labels: string, content: object = {}) => {
	const names = labels.split(' ');
	return block('columns', {
		columnCount: names.length,
		ratio: 'equal',
		mobileStacking: true,
		columns: names.map((name) => [text(name)]),
		...content,
	});
};

/** One version for wide windows and one for phones. */
const DESKTOP_ONLY = { hideOnMobile: true };
const MOBILE_ONLY = { hideOnDesktop: true };

const padding = { paddingTop: 12, paddingRight: 16, paddingBottom: 12, paddingLeft: 16 };
const border = { borderWidth: 2, borderStyle: 'solid', borderColor: '#94a3b8' };
const box = { ...padding, ...border, backgroundColor: '#e2e8f0' };

const CASES: Record<string, LayoutCase> = {
	'plain columns': { blocks: [columns('A B')], desktop: 'A B', phone: 'A / B' },
	'columns with a gap': {
		blocks: [columns('A B', { columnGap: 24 })],
		desktop: 'A B',
		phone: 'A / B',
	},
	'columns with padding': {
		blocks: [columns('A B', { columnStyles: [padding, padding] })],
		desktop: 'A B',
		phone: 'A / B',
	},
	'columns with a border': {
		blocks: [columns('A B', { columnStyles: [border, border] })],
		desktop: 'A B',
		phone: 'A / B',
	},
	'boxed columns with a gap': {
		blocks: [columns('A B C', { columnGap: 24, columnStyles: [box, box, box] })],
		desktop: 'A B C',
		phone: 'A / B / C',
		noCalcNarrow: 'A B / C',
	},
	'uneven boxed columns with a gap': {
		blocks: [columns('A B', { ratio: 'left-wide', columnGap: 16, columnStyles: [box, {}] })],
		desktop: 'A B',
		phone: 'A / B',
	},
	'five columns with a gap': {
		blocks: [columns('A B C D E', { columnGap: 10 })],
		desktop: 'A B C D E',
		phone: 'A / B / C / D / E',
		noCalc: 'A B C / D E',
		noCalcNarrow: 'A B C D / E',
	},
	'reversed boxed columns': {
		blocks: [
			columns('A B', { mobileStackOrder: 'reverse', columnGap: 24, columnStyles: [box, box] }),
		],
		desktop: 'A B',
		phone: 'B / A',
	},
	'right-to-left boxed columns': {
		blocks: [columns('A B', { columnGap: 24, columnStyles: [box, box] })],
		options: { direction: 'rtl' },
		desktop: 'B A',
		phone: 'A / B',
	},
	'boxed columns that do not stack': {
		blocks: [columns('A B', { mobileStacking: false, columnGap: 24, columnStyles: [box, box] })],
		desktop: 'A B',
	},
	'boxed columns of which one stacks': {
		blocks: [
			columns('A B', {
				mobileStacking: false,
				columnStyles: [box, { ...box, stackOnMobile: true }],
			}),
		],
		desktop: 'A B',
		phone: 'A / B',
		noQueries: 'A B',
	},
	'three columns': {
		blocks: [columns('A B C')],
		desktop: 'A B C',
		phone: 'A / B / C',
		noCalcNarrow: 'A B / C',
	},
	'four boxed columns with a gap': {
		blocks: [columns('A B C D', { columnGap: 16, columnStyles: [box, box, box, box] })],
		desktop: 'A B C D',
		phone: 'A / B / C / D',
		noCalc: 'A B / C D',
		noCalcNarrow: 'A B C / D',
	},
	'four uneven columns with a gap': {
		blocks: [columns('A B C D', { columnWidths: [10, 20, 30, 40], columnGap: 16 })],
		desktop: 'A B C D',
		phone: 'A / B / C / D',
		noCalc: 'A B / C / D',
		noCalcNarrow: 'A B C / D',
	},
	'four reversed columns with a gap': {
		blocks: [columns('A B C D', { mobileStackOrder: 'reverse', columnGap: 16 })],
		desktop: 'A B C D',
		phone: 'D / C / B / A',
		noCalc: 'C D / A B',
		noCalcNarrow: 'B C D / A',
	},
	'right-to-left columns in a left-to-right email': {
		blocks: [columns('A B', { direction: 'rtl', columnGap: 24, columnStyles: [box, box] })],
		desktop: 'B A',
		phone: 'A / B',
	},
	'reversed columns in a right-to-left email': {
		blocks: [columns('A B', { mobileStackOrder: 'reverse', columnGap: 24 })],
		options: { direction: 'rtl' },
		desktop: 'B A',
		phone: 'B / A',
	},
	'boxed columns of which one does not stack': {
		blocks: [
			columns('A B C', { columnGap: 24, columnStyles: [{ stackOnMobile: false }, box, box] }),
		],
		desktop: 'A B C',
		phone: 'A / B / C',
		noCalc: 'A B / C',
	},
	'columns that each do not stack': {
		blocks: [
			columns('A B C', {
				columnGap: 24,
				columnStyles: [box, box, box].map((style) => ({ ...style, stackOnMobile: false })),
			}),
		],
		desktop: 'A B C',
	},
	'four columns that do not stack': {
		blocks: [columns('A B C D', { mobileStacking: false, columnGap: 16 })],
		desktop: 'A B C D',
	},
	// Its row is narrower than the breakpoint on a desktop too.
	'columns in a container of half the width': {
		blocks: [block('container', { maxWidth: 50, items: [columns('A B', { columnGap: 24 })] })],
		desktop: 'A B',
		phone: 'A / B',
	},
	// The container is a fraction of a pixel narrower than its rounded width.
	'columns in a container in an email narrower than the breakpoint': {
		blocks: [block('container', { maxWidth: 45, items: [columns('A B')] })],
		options: { baseWidth: 450 },
		desktop: 'A B',
		phone: 'A / B',
		noCalcNarrow: 'A B',
	},
	'columns with a gap from edge to edge': {
		blocks: [columns('A B', { paddingLeft: 0, paddingRight: 0, columnGap: 24 })],
		desktop: 'A B',
		phone: 'A / B',
	},
	'uneven columns with a gap from edge to edge': {
		blocks: [
			columns('A B', { ratio: 'left-wide', paddingLeft: 0, paddingRight: 0, columnGap: 24 }),
		],
		desktop: 'A B',
		phone: 'A / B',
	},
	'right-to-left columns with a gap from edge to edge': {
		blocks: [columns('A B', { paddingLeft: 0, paddingRight: 0, columnGap: 24 })],
		options: { direction: 'rtl' },
		desktop: 'B A',
		phone: 'A / B',
	},
	'boxed columns in a container': {
		blocks: [
			block('container', {
				...box,
				items: [columns('A B', { columnGap: 24, columnStyles: [box, box] })],
			}),
		],
		desktop: 'A B',
		phone: 'A / B',
	},
	// Cells stand apart by default, which leaves room around them. Clients that
	// read no head styles need the inline reset to close it.
	'author table with borders': {
		blocks: [
			block('rawHtml', {
				html:
					'<table class="grid" width="100%" style="border:2px solid #94a3b8"><tr>' +
					'<td style="border:2px solid #94a3b8">A</td><td>B</td></tr></table>',
			}),
		],
		desktop: 'A B',
		fills: '.grid tbody',
	},
	'full-width button': { blocks: [button()], fills: '.owlat-button' },
	'full-width button with a border': {
		blocks: [button({ buttonBorderWidth: 2, buttonBorderColor: '#ff0000' })],
		fills: '.owlat-button',
	},
	'full-width button in a boxed column': {
		blocks: [
			columns('A B', {
				columnGap: 24,
				columnStyles: [box, box],
				columns: [[text('A'), button()], [text('B')]],
			}),
		],
		desktop: 'A B',
		phone: 'A / B',
		fills: '.owlat-button',
	},
	'button with a width in percent': {
		blocks: [button({ align: 'center', buttonWidth: '100%' })],
		fills: '.owlat-button',
	},
	'a text for each screen': {
		blocks: [text('A', DESKTOP_ONLY), text('B', MOBILE_ONLY)],
		desktop: 'A',
		phone: 'B',
		noQueries: 'A',
	},
	'boxed columns for each screen': {
		blocks: [
			columns('A B', { ...DESKTOP_ONLY, columnGap: 24, columnStyles: [box, box] }),
			columns('C D', { ...MOBILE_ONLY, ...box, marginTop: 16, columnStyles: [box, box] }),
		],
		desktop: 'A B',
		phone: 'C / D',
		noQueries: 'A / B',
	},
	'a mobile-only container in full width': {
		blocks: [
			text('A'),
			block('container', { ...MOBILE_ONLY, ...box, fullWidth: true, items: [text('B'), button()] }),
		],
		desktop: 'A',
		phone: 'A / B',
		noQueries: 'A',
	},
	'items for each screen in a column': {
		blocks: [
			columns('A B', {
				columnStyles: [box, box],
				columns: [
					[text('A', DESKTOP_ONLY), text('C', MOBILE_ONLY), button(MOBILE_ONLY)],
					[text('B')],
				],
			}),
		],
		desktop: 'A B',
		phone: 'C / B',
		noQueries: 'A / B',
	},
	'items for each screen in a container': {
		blocks: [
			block('container', {
				...box,
				items: [text('A', DESKTOP_ONLY), columns('B C', MOBILE_ONLY), text('D', MOBILE_ONLY)],
			}),
		],
		desktop: 'A',
		phone: 'B / C / D',
		noQueries: 'A',
	},
};

describe('the spacing of a text block', () => {
	const html =
		'<p>A</p><p>B</p><ul><li>C<ul><li>D</li></ul></li><li>E</li></ul>' +
		'<ol><li>F</li></ol><p style="margin:0 0 8px">G</p><p style="margin-top:4px">H</p>';
	const nested = columns('X Y', { columns: [[text(html)], [text('Y')]] });

	/** Where each line of the lists and paragraphs starts. */
	const tops = (page: Document) =>
		Array.from(page.querySelectorAll('p, li'), (el) => el.getBoundingClientRect().top);

	it('is the same under a webmail stylesheet, and as the browser shows it in the editor', async () => {
		const page = await showEmail([text(html), nested], 'gmailOtherAccount', DESKTOP_WIDTH);
		const sent = tops(page);
		expect(sent).toHaveLength(16);

		const webmail = page.createElement('style');
		webmail.textContent = 'p,ul,ol{margin:0 0 5px}ul ul{margin:9px 0}';
		page.head.prepend(webmail);
		expect(tops(page)).toEqual(sent);
		webmail.remove();

		// The editor shows the stored text, which holds only the author's margins.
		for (const block of page.querySelectorAll<HTMLElement>('p, ul, ol')) {
			if (block.textContent === 'G') continue;
			block.style.margin = '';
			if (block.textContent === 'H') block.style.marginTop = '4px';
		}
		expect(tops(page)).toEqual(sent);
	});
});

describe.each(Object.entries(CASES))('%s', (_name, layout) => {
	const { blocks, options, desktop, phone = desktop, fills } = layout;
	const { noQueries = phone, noCalc = noQueries, noCalcNarrow = noCalc } = layout;
	// Labels of the other widths too, so one that should be hidden is found.
	const labels = `${desktop ?? ''} ${phone ?? ''}`.split(/[ /]+/).filter(Boolean);

	it.each(CLIENTS)('fits in %s', async (client) => {
		const expectLayout = async (width: number, expected: string | undefined) => {
			const page = await showEmail(blocks, client, width, options);
			expect(overflowingElements(page), `at ${width}px`).toEqual([]);
			// A margin takes no part in the boxes above, but it can make the page scroll.
			const { scrollWidth, clientWidth } = page.documentElement;
			expect(scrollWidth, `page at ${width}px`).toBeLessThanOrEqual(clientWidth);
			if (expected) expect(arrangement(page, labels), `at ${width}px`).toBe(expected);
			// Outlook on Windows fills the shape around the label, not the link.
			if (fills && client !== 'outlookDesktop') expect(unusedWidth(page, fills)).toBe(0);
		};

		await expectLayout(DESKTOP_WIDTH, desktop);
		if (NO_PHONE.has(client)) return;
		if (client === NO_CALC) {
			await expectLayout(NARROW_WIDTH, noCalcNarrow);
			await expectLayout(PHONE_WIDTH, noCalc);
			return;
		}
		await expectLayout(NARROW_WIDTH, desktop);
		await expectLayout(PHONE_WIDTH, NO_MEDIA_QUERIES.has(client) ? noQueries : phone);
	});
});
