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
import {
	renderEmailHtml,
	clientSimulators,
	moduleFor,
	type RenderOptions,
	type TargetClient,
} from '@owlat/email-renderer';
import type { BlockType, EditorBlock } from '@owlat/shared';
import { DEFAULT_EMAIL_THEME } from '@owlat/shared/emailDefaults';
import {
	arrangement,
	overflowingElements,
	showEmail,
	squaredCorners,
	textContrasts,
	unusedWidth,
} from './emailLayout';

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
const NO_MEDIA_QUERIES = new Set<TargetClient>(['thunderbird', 'laPoste']);
/**
 * Ignore `calc()` too. Orange reads media queries, but drops the `!important` that
 * every rule in ours carries.
 */
const NO_CALC = new Set<TargetClient>(['gmailOtherAccount', 'gmxWeb', 'orange']);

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

/** No client finds a place to break this by itself. */
const TOKEN = 'a1b2c3d4e5f6'.repeat(5);
const LONG_ADDRESS = `https://example.com/reset?token=${TOKEN}`;

const scrollTable = (headers: string[], rows: string[][]) =>
	block('table', { responsiveMode: 'scroll', headers, rows });

/** Seven columns whose longest words fit on a desktop, but not on a phone. */
const WIDE_TABLE = scrollTable(
	['Order number', 'Article', 'Size', 'Colour', 'Quantity', 'Price', 'Delivery date'],
	[
		['2026-0001', 'Waterproof jacket', 'Medium', 'Blue', '1', '129.00', '12 January'],
		['2026-0002', 'Hiking boots', '42', 'Brown', '1', '189.00', '15 January'],
	]
);

const CASES: Record<string, LayoutCase> = {
	'long addresses in columns': {
		blocks: [
			columns('A B C', {
				columns: [
					[text('A'), text(`Open <a href="https://example.com">${LONG_ADDRESS}</a>`)],
					[text('B'), text(TOKEN, { blockType: 'h2', fontSize: 28 })],
					[text('C'), button({ align: 'center', text: LONG_ADDRESS })],
				],
			}),
		],
		desktop: 'A B C',
		phone: 'A / B / C',
		noCalcNarrow: 'A B / C',
	},
	'long addresses in columns that do not stack': {
		blocks: [
			columns('A B', {
				mobileStacking: false,
				columnGap: 24,
				columnStyles: [box, box],
				columns: [
					[text('A'), text(LONG_ADDRESS)],
					[text('B'), button({ text: LONG_ADDRESS })],
				],
			}),
		],
		desktop: 'A B',
	},
	'long addresses from edge to edge': {
		blocks: [
			text(LONG_ADDRESS),
			text(LONG_ADDRESS, { blockType: 'h1', fontSize: 32 }),
			button({ align: 'center', text: LONG_ADDRESS }),
			block('list', { listType: 'numbered', items: ['Short', LONG_ADDRESS] }),
		],
	},
	'long addresses in tables, menus and accordions': {
		blocks: [
			...(['default', 'stack', 'scroll'] as const).map((responsiveMode) =>
				block('table', {
					responsiveMode,
					captionText: LONG_ADDRESS,
					headers: ['Name', LONG_ADDRESS],
					rows: [['Support', LONG_ADDRESS]],
					footerRow: ['Sum', TOKEN],
				})
			),
			block('table', {
				headers: ['Name', 'Address'],
				rows: [],
				cells: [[{ content: 'Support' }, { content: LONG_ADDRESS, fontWeight: 700 }]],
			}),
			block('menu', {
				align: 'center',
				items: [
					{ label: 'Shop', url: 'https://example.com' },
					{ label: LONG_ADDRESS, url: 'https://example.com' },
				],
			}),
			block('accordion', { sections: [{ id: 's', title: LONG_ADDRESS, items: [text('A')] }] }),
		],
	},
	'long words in narrow columns and large headings': {
		blocks: [
			text('kontakt@example.com', { blockType: 'h1', fontSize: 32 }),
			columns('A B C D', {
				columns: [
					[text('A'), text('Datenschutzbestimmungen')],
					[text('B'), button({ align: 'center', text: 'Datenschutzbestimmungen' })],
					[text('C')],
					[text('D')],
				],
			}),
		],
		desktop: 'A B C D',
		phone: 'A / B / C / D',
		noCalc: 'A B / C D',
		noCalcNarrow: 'A B C / D',
	},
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

/** The number of lines `word` takes. */
const linesOf = (page: Document, word: string): number => {
	const texts = page.createTreeWalker(page.body, NodeFilter.SHOW_TEXT);
	while (texts.nextNode()) {
		if (texts.currentNode.nodeValue !== word) continue;
		const range = page.createRange();
		range.selectNodeContents(texts.currentNode);
		return new Set(Array.from(range.getClientRects(), ({ top }) => top)).size;
	}
	throw new Error(`No ${word} in the email`);
};

describe('columns that do not stack', () => {
	// On a phone these words fit only because their column takes room from the
	// others, which it does for a word that cannot break.
	it.each([
		['Datenschutzbestimmungen', [text('Datenschutzbestimmungen')], 2],
		['Benachrichtigungen', [text('Benachrichtigungen')], 3],
		['Nutzungsbedingungen', [text('Nutzungsbedingungen')], 4],
		['Registrieren', [button({ align: 'center', text: 'Registrieren' })], 4],
	])('keep the ordinary word %s whole', async (word, items, count) => {
		const others = Array.from({ length: count - 1 }, () => [text('B')]);
		const row = columns('B '.repeat(count).trim(), {
			mobileStacking: false,
			columns: [items, ...others],
		});
		for (const width of [DESKTOP_WIDTH, PHONE_WIDTH]) {
			expect(linesOf(await showEmail([row], 'appleMail', width), word), `at ${width}px`).toBe(1);
		}
	});
});

describe('a table that scrolls', () => {
	const scrollBox = (page: Document) => {
		const table = page.querySelector<HTMLElement>('.owlat-data-table')!;
		return { box: table.parentElement!, table };
	};
	const address = scrollTable(['Name', 'Address'], [['Support', LONG_ADDRESS]]);

	it.each<TargetClient>(['appleMail', 'gmxIos'])(
		'scrolls to its end on an iPhone in %s, with its words whole',
		async (client) => {
			for (const table of [WIDE_TABLE, address]) {
				const page = await showEmail([table], client, PHONE_WIDTH);
				const { box } = scrollBox(page);
				box.scrollLeft = 10_000;
				expect(box.scrollLeft).toBe(box.scrollWidth - box.clientWidth);
				expect(box.scrollLeft).toBeGreaterThan(0);
				const word = table === WIDE_TABLE ? 'Quantity' : 'Support';
				expect(linesOf(page, word)).toBe(1);
			}
		}
	);

	it.each(CLIENTS)('keeps words whole that fit on a phone in %s', async (client) => {
		const small = scrollTable(['Order number', 'Quantity', 'Price'], [['2026', '1', '129.00']]);
		expect(linesOf(await showEmail([small], client, PHONE_WIDTH), 'Quantity')).toBe(1);
	});

	it('does not scroll on an iPhone where it fits', async () => {
		const small = scrollTable(['Article', 'Price'], [['Jacket', '129.00']]);
		const { box } = scrollBox(await showEmail([small], 'appleMail', PHONE_WIDTH));
		expect(box.scrollWidth).toBe(box.clientWidth);
	});

	it.each(CLIENTS)('looks like a table without a mode on a desktop in %s', async (client) => {
		const [scrolling, plain] = await Promise.all(
			['scroll', 'default'].map(async (responsiveMode) => {
				const table = block('table', { ...WIDE_TABLE.content, responsiveMode });
				const page = await showEmail([table], client, DESKTOP_WIDTH);
				const cells = Array.from(page.querySelectorAll('.owlat-data-table :is(th, td)'));
				return cells.map((cell) => cell.getBoundingClientRect());
			})
		);
		expect(scrolling).toEqual(plain);
	});

	// Without media queries, breaking words on a phone would break them on a desktop
	// too, so there the email gets wider instead.
	const WIDER = new Set<TargetClient>(['gmailOtherAccount', 'gmxWeb', 'thunderbird', 'laPoste']);

	it.each(CLIENTS.filter((client) => !NO_PHONE.has(client)))(
		'can be read in full on a phone in %s',
		async (client) => {
			const page = await showEmail([WIDE_TABLE], client, PHONE_WIDTH);
			// The box of a client that cannot scroll reports what it cuts off.
			const cutOff = overflowingElements(page).filter((line) =>
				line.includes('owlat-table-scroll')
			);
			expect(cutOff).toEqual([]);
			const { scrollWidth, clientWidth } = page.documentElement;
			expect(scrollWidth > clientWidth).toBe(WIDER.has(client));
		}
	);
});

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

/** A block as the editor inserts it, with `content` on top. */
const inserted = (type: BlockType, content: object = {}): EditorBlock =>
	block(type, { ...moduleFor(type)!.createDefault!(DEFAULT_EMAIL_THEME), ...content });

const richText = () =>
	inserted('text', {
		html:
			'Plain <a href="https://example.com">link</a> <strong>bold</strong>' +
			'<p style="background-color:#fef3c7">coloured <b>paragraph</b></p>',
	});
const picture = { src: 'data:image/gif;base64,R0lGODlhAQABAAAAACw=', alt: 'Picture' };
const items = () => [richText(), inserted('button'), inserted('image', picture)];

/** Every block type in its default colours, with text in each place that holds some. */
const DEFAULT_BLOCKS: Record<BlockType, () => EditorBlock[]> = {
	text: () => [
		richText(),
		inserted('text', { html: 'Heading', blockType: 'h1' }),
		inserted('text', { html: 'On a light block', backgroundColor: '#f1f5f9' }),
	],
	image: () => [inserted('image', picture)],
	button: () => [inserted('button'), inserted('button', { blockBackgroundColor: '#f1f5f9' })],
	divider: () => [inserted('divider')],
	spacer: () => [inserted('spacer')],
	columns: () => [
		inserted('columns', { columns: [items(), items()] }),
		inserted('columns', {
			columns: [items(), items()],
			columnStyles: [{ backgroundColor: '#f1f5f9' }, {}],
		}),
	],
	container: () => [
		inserted('container', { items: items() }),
		inserted('container', { items: items(), backgroundColor: '#f1f5f9' }),
	],
	hero: () => [inserted('hero', { items: items() })],
	social: () =>
		[false, true].map((showLabels) =>
			inserted('social', {
				showLabels,
				links: [{ platform: 'facebook', url: 'https://example.com', enabled: true }],
			})
		),
	rawHtml: () => [
		inserted('rawHtml', {
			html:
				'<p>Plain <a href="https://example.com">link</a></p><table bgcolor="#ffffff"><tr>' +
				'<td>on white<p>paragraph</p></td><td style="background:#fef3c7">on yellow</td>' +
				'<td style="background-color:#1e3a8a;color:#ffffff">on blue</td></tr></table>' +
				'<a href="https://example.com" style="background:#1e3a8a;color:#ffffff">Order</a>',
		}),
	],
	table: () => [
		inserted('table', { captionText: 'Caption', footerRow: ['Total', '', '3'] }),
		inserted('table', { responsiveMode: 'stack' }),
	],
	list: () => [inserted('list'), inserted('list', { listType: 'numbered' })],
	menu: () => [inserted('menu'), inserted('menu', { hamburgerOnMobile: true })],
	video: () => [inserted('video', { videoUrl: 'https://example.com' })],
	carousel: () => [inserted('carousel', { images: [picture, picture], thumbnailWidth: 60 })],
	accordion: () => [
		inserted('accordion', { sections: [{ id: 's1', title: 'Question', items: items() }] }),
		inserted('accordion', {
			sections: [{ id: 's2', title: 'Question', items: items() }],
			darkBackgroundColor: '#1e293b',
		}),
		inserted('accordion', {
			sections: [{ id: 's3', title: 'Question', items: items() }],
			headerBackgroundColor: 'transparent',
			contentBackgroundColor: 'transparent',
		}),
	],
	progressBar: () => [
		inserted('progressBar'),
		inserted('progressBar', { labelPosition: 'inside' }),
	],
};

describe('rounded borders', () => {
	const frame = { ...border, borderRadius: 12 };
	const nested = () => [
		text('A', frame),
		button({ align: 'center', buttonBorderWidth: 2 }),
		block('container', { ...frame, items: [text('B')] }),
	];

	it.each(CLIENTS)('have no square corners in %s', async (client) => {
		const everyType = Object.entries(DEFAULT_BLOCKS).flatMap(([type, defaults]) =>
			defaults().map(({ content }) =>
				block(type as BlockType, { ...content, ...frame, buttonBorderWidth: 2 })
			)
		);
		const page = await showEmail(
			[
				...everyType,
				button({ borderRadius: 12, buttonBorderWidth: 2 }),
				block('container', { ...frame, items: nested() }),
				...[true, false].map((mobileStacking) =>
					columns('A B', {
						mobileStacking,
						columnStyles: [frame, frame],
						columns: [nested(), nested()],
					})
				),
			],
			client,
			DESKTOP_WIDTH
		);
		expect(squaredCorners(page)).toEqual([]);
	});
});

/** Text contrast WCAG asks for at small sizes. */
const MIN_CONTRAST = 4.5;

describe('the default colours in dark mode', () => {
	// The clients whose dark mode follows the email's own rules. Outlook.com
	// recolours light backgrounds itself, which the simulation leaves out.
	it.each<[string, TargetClient, RenderOptions]>([
		['appleMail', 'appleMail', {}],
		['samsungMail', 'samsungMail', {}],
		['fastmail', 'fastmail', {}],
		['the dark preview', 'appleMail', { darkMode: true }],
	])('keep every text readable in %s', async (_name, client, options) => {
		for (const [type, defaults] of Object.entries(DEFAULT_BLOCKS)) {
			const blocks = defaults();
			const contrasts = async (colorScheme: 'light' | 'dark', shown?: RenderOptions) =>
				textContrasts(await showEmail(blocks, client, DESKTOP_WIDTH, shown, { colorScheme }));
			const light = await contrasts('light');
			const dark = await contrasts(options.darkMode ? 'light' : 'dark', options);
			const unreadable = dark.filter(
				// The author's own pair of colours may be weaker than that already.
				({ ratio }, i) => ratio < Math.min(MIN_CONTRAST, light[i]!.ratio)
			);
			expect(unreadable, type).toEqual([]);
		}
	});

	it('recolour links but no button label in Outlook.com', async () => {
		const blocks = [
			inserted('text', { html: '<a href="https://example.com">link</a>' }),
			inserted('menu'),
			inserted('button'),
		];
		const page = await showEmail(blocks, 'outlookNew', DESKTOP_WIDTH, {}, { colorScheme: 'dark' });
		const colors = Array.from(page.querySelectorAll('a'), (link) => getComputedStyle(link).color);
		const linkColor = 'rgb(147, 197, 253)';
		expect(colors).toEqual([...Array(4).fill(linkColor), 'rgb(255, 255, 255)']);
	});
});

describe('colours an author gave parts of a text in dark mode', () => {
	const ink = 'rgb(31, 41, 55)';
	const dark = '#1f2937';
	const plain = `<ul style="color:${dark}"><li style="color:${dark}">list item</li></ul>
		<blockquote style="color:${dark}">quote</blockquote>
		<p><strong style="color:${dark}">bold</strong> <font color="${dark}">font tag</font></p>`;
	const fontHighlight = `<p><font color="${dark}" style="background-color:#fef08a">own</font></p>`;
	const links = [
		'<b>part</b>',
		'<span>part</span>',
		`<span style="color:${dark}">part</span>`,
		`<strong style="color:${dark}">part</strong>`,
		`<font color="${dark}">part</font>`,
		'<b style="background-color:transparent">part</b>',
	].map((part) => `<p><a href="https://example.com">${part}</a></p>`);
	const highlight = 'background-color:#fef08a;color:#1f2937';
	const highlights = [
		`<strong style="${highlight}">marked</strong>`,
		`<strong style="${highlight}"><em style="color:${dark}">marked</em></strong>`,
		`<a href="https://example.com" style="${highlight}"><b style="color:${dark}">marked</b></a>`,
		`<mark><strong style="color:${dark}">marked</strong></mark>`,
		`<mark><font color="${dark}">marked</font></mark>`,
		`<a href="https://example.com"><mark><b style="color:${dark}">marked</b></mark></a>`,
	].map((part) => `<p>${part}</p>`);
	const html = [plain, ...links, ...highlights, fontHighlight].join('');
	const surfaces: Record<string, (text: EditorBlock) => EditorBlock> = {
		'a text block': (text) => text,
		'a raw HTML block': () => inserted('rawHtml', { html }),
		'a block with a dark text colour': ({ content }) =>
			inserted('text', { ...content, darkTextColor: '#fde68a' }),
		'a container with dark colours': (text) =>
			inserted('container', { items: [text], darkBackgroundColor: '#1e293b' }),
		'a container with a dark text colour': (text) =>
			inserted('container', { items: [text], darkTextColor: '#fde68a' }),
	};

	it('are recoloured by rules an engine without :where() can parse', () => {
		const fallback = /@supports not \(selector\(:where\(a\)\)\)\{([\s\S]*?\})\s*\}/;
		const [, css] = fallback.exec(renderEmailHtml([inserted('text', { html })]))!;
		const sheet = new CSSStyleSheet();
		sheet.replaceSync(css!);
		expect(css).not.toMatch(/:(?:is|where)\(/);
		expect(sheet.cssRules).toHaveLength(css!.split('{').length - 1);
	});

	it.each<[string, TargetClient, RenderOptions]>([
		['appleMail', 'appleMail', {}],
		['samsungMail', 'samsungMail', {}],
		['fastmail', 'fastmail', {}],
		['the dark preview', 'appleMail', { darkMode: true }],
	])('give way to the dark colours in %s', async (_name, client, options) => {
		for (const [name, surface] of Object.entries(surfaces)) {
			const page = await showEmail(
				[surface(inserted('text', { html }))],
				client,
				DESKTOP_WIDTH,
				options,
				{ colorScheme: options.darkMode ? 'light' : 'dark' }
			);
			const texts = textContrasts(page);
			const unreadable = texts.filter(({ ratio }) => ratio < MIN_CONTRAST);
			expect(unreadable, name).toEqual([]);
			const colors = (part: string) =>
				texts.filter(({ text }) => text === part).map(({ color }) => color);
			expect(colors('part'), name).toEqual(links.map(() => 'rgb(147, 197, 253)'));
			expect(colors('marked'), name).toEqual(highlights.map(() => ink));
		}
	});

	it('stay as they are in light mode', async () => {
		const page = await showEmail([inserted('text', { html: plain })], 'appleMail', DESKTOP_WIDTH);
		const colors = textContrasts(page).map(({ text, color }) => [text, color]);
		expect(colors).toEqual(['list item', 'quote', 'bold', 'font tag'].map((text) => [text, ink]));
	});
});

describe('dark colours of nested surfaces', () => {
	const LIGHT = '#d0e2e2';
	const PAGE = 'rgb(18, 18, 18)';
	const BODY_TEXT = 'rgb(55, 65, 81)';
	const DARK_TEXT = 'rgb(228, 228, 231)';
	const DARK_LINK = 'rgb(147, 197, 253)';
	const NAVY = 'rgb(30, 41, 59)';
	const GOLD = 'rgb(253, 230, 138)';
	const navy = { darkBackgroundColor: '#1e293b', darkTextColor: '#fde68a' };
	const paragraph = (html: string, content: object = {}) => inserted('text', { html, ...content });
	const container = (content: object, ...items: EditorBlock[]) =>
		inserted('container', { backgroundColor: LIGHT, items, ...content });

	/** Each text with its colour and the colour under it. */
	const shown = async (
		blocks: EditorBlock[],
		client: TargetClient = 'appleMail',
		options: RenderOptions = {}
	) => {
		const page = await showEmail(blocks, client, DESKTOP_WIDTH, options, {
			colorScheme: options.darkMode ? 'light' : 'dark',
		});
		return Object.fromEntries(
			textContrasts(page).map(({ text: label, color, behind }) => [label, [color, behind]])
		);
	};

	it.each<[string, TargetClient, RenderOptions]>([
		['appleMail', 'appleMail', {}],
		['samsungMail', 'samsungMail', {}],
		['fastmail', 'fastmail', {}],
		['outlookNew', 'outlookNew', {}],
		['the dark preview', 'appleMail', { darkMode: true }],
	])('reach a nested container and a column in %s', async (_name, client, options) => {
		const items = () => [paragraph('text <a href="https://example.com">link</a>')];
		const expected = { text: [GOLD, NAVY], link: [DARK_LINK, NAVY] };
		for (const backgroundColor of [undefined, LIGHT]) {
			for (const mobileStacking of [true, false]) {
				const row = inserted('columns', {
					mobileStacking,
					columns: [items(), []],
					columnStyles: [{ backgroundColor, ...navy }, {}],
				});
				expect(await shown([row], client, options)).toEqual(expected);
				expect(await shown([container({}, row)], client, options)).toEqual(expected);
			}
			for (const outer of [{}, { backgroundColor: undefined }, { darkTextColor: '#ff0000' }]) {
				const nested = container({ backgroundColor, ...navy }, ...items());
				expect(await shown([container(outer, nested)], client, options)).toEqual(expected);
			}
		}
	});

	it('leave what paints a surface of its own inside them alone', async () => {
		const nested = container(
			navy,
			paragraph('around'),
			paragraph('<span style="background-color:#fef08a">highlight</span>'),
			paragraph('<span style="background-color:#fef08a">red highlight</span>', {
				textColor: '#b91c1c',
			}),
			inserted('button', { text: 'button', backgroundColor: '#ffffff', textColor: '#000000' }),
			container({}, paragraph('light'), container(navy, paragraph('dark in light'))),
			container(navy, paragraph('same again')),
			container(
				{ backgroundColor: undefined, darkTextColor: '#ff0000' },
				paragraph('only a text colour <a href="https://example.com">its link</a>')
			)
		);
		expect(await shown([container({}, nested)])).toEqual({
			around: [GOLD, NAVY],
			highlight: [BODY_TEXT, 'rgb(254, 240, 138)'],
			'red highlight': ['rgb(185, 28, 28)', 'rgb(254, 240, 138)'],
			button: ['rgb(0, 0, 0)', 'rgb(255, 255, 255)'],
			light: [BODY_TEXT, 'rgb(208, 226, 226)'],
			'dark in light': [GOLD, NAVY],
			'same again': [GOLD, NAVY],
			'only a text colour': ['rgb(255, 0, 0)', NAVY],
			'its link': [DARK_LINK, NAVY],
		});
	});

	it('work with one of the two set', async () => {
		const { darkBackgroundColor, darkTextColor } = navy;
		const outer = container(
			{},
			container({ darkBackgroundColor }, paragraph('background')),
			container({ darkTextColor }, paragraph('text <a href="https://example.com">link</a>')),
			container({}, paragraph('neither'))
		);
		expect(await shown([outer])).toEqual({
			background: [DARK_TEXT, NAVY],
			text: [GOLD, 'rgb(208, 226, 226)'],
			link: ['rgb(37, 99, 235)', 'rgb(208, 226, 226)'],
			neither: [BODY_TEXT, 'rgb(208, 226, 226)'],
		});
	});

	it('take the place of a gradient', async () => {
		const backgroundGradient = {
			direction: 'to right',
			stops: [
				{ color: '#ffffff', position: 0 },
				{ color: '#e2e8f0', position: 100 },
			],
		};
		const nested = container({ ...navy, backgroundGradient, cssClass: 'x' }, paragraph('text'));
		const page = await showEmail([container({}, nested)], 'appleMail', DESKTOP_WIDTH, undefined, {
			colorScheme: 'dark',
		});
		const surface = page.querySelector('.owlat-dark-box')!;
		expect(getComputedStyle(surface).backgroundImage).toBe('none');
	});

	it('leave a highlight in the colour of its block', async () => {
		const blocks = ['#b91c1c', '#374151'].map((textColor) =>
			paragraph(
				`plain ${textColor}<span style="background-color:#fef08a">on yellow ${textColor}</span>` +
					`<p style="background-color:#fef3c7">paragraph ${textColor}</p>`,
				{ textColor }
			)
		);
		expect(await shown(blocks)).toEqual({
			'plain #b91c1c': [DARK_TEXT, PAGE],
			'on yellow #b91c1c': ['rgb(185, 28, 28)', 'rgb(254, 240, 138)'],
			'paragraph #b91c1c': ['rgb(185, 28, 28)', 'rgb(254, 243, 199)'],
			'plain #374151': [DARK_TEXT, PAGE],
			'on yellow #374151': [BODY_TEXT, 'rgb(254, 240, 138)'],
			'paragraph #374151': [BODY_TEXT, 'rgb(254, 243, 199)'],
		});
	});

	it('swap the picture of a social icon', async () => {
		const [light, dark] = ['/social-icons/badge/github.png', '/social-icons/filled/github.png'];
		const social = inserted('social', {
			links: [
				{
					platform: 'github',
					url: 'https://example.com',
					enabled: true,
					iconUrl: light,
					darkIconUrl: dark,
				},
			],
		});
		const visible = async (colorScheme: 'light' | 'dark', options: RenderOptions = {}) => {
			const page = await showEmail([social], 'appleMail', DESKTOP_WIDTH, options, { colorScheme });
			return Array.from(page.images)
				.filter((image) => getComputedStyle(image).display !== 'none')
				.map((image) => image.getAttribute('src'));
		};
		expect(await visible('light')).toEqual([light]);
		expect(await visible('dark')).toEqual([dark]);
		expect(await visible('dark', { isLightOnly: true })).toEqual([light]);
	});
});

describe('a light-only email in dark mode', () => {
	// Left out: clients that recolour every email by themselves.
	it.each<TargetClient>(['appleMail', 'samsungMail', 'fastmail', 'thunderbird'])(
		'shows its light colours in %s',
		async (client) => {
			for (const [type, defaults] of Object.entries(DEFAULT_BLOCKS)) {
				const blocks = defaults();
				const shown = async (colorScheme: 'light' | 'dark') => {
					const page = await showEmail(
						blocks,
						client,
						DESKTOP_WIDTH,
						{ isLightOnly: true },
						{ colorScheme }
					);
					return { page: getComputedStyle(page.body).backgroundColor, texts: textContrasts(page) };
				};
				expect(await shown('dark'), type).toEqual(await shown('light'));
			}
		}
	);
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
		if (NO_CALC.has(client)) {
			await expectLayout(NARROW_WIDTH, noCalcNarrow);
			await expectLayout(PHONE_WIDTH, noCalc);
			return;
		}
		await expectLayout(NARROW_WIDTH, desktop);
		await expectLayout(PHONE_WIDTH, NO_MEDIA_QUERIES.has(client) ? noQueries : phone);
	});
});
