/**
 * The pre-send checks engine: the HTML and Blocks in, the list the panel shows
 * out. Asserted through the real English catalog, so a check that names the
 * wrong key, or a key that lost its words, fails here.
 */
import { describe, expect, it } from 'vitest';
import {
	DEFAULT_THEME,
	moduleFor,
	registeredBlockTypes,
	renderEmailHtml,
} from '@owlat/email-renderer';
import type { EditorBlock } from '@owlat/shared';
import { DEFAULT_EMAIL_THEME } from '@owlat/shared/emailDefaults';
import { createTestI18n, localizedWith } from '~/__tests__/i18n';
import { buildPresendChecks, scanForPresend, summarizePresend } from '../checks';
import type { PresendInput } from '../input';
import type { PresendRemote, PresendRemoteResult } from '../remote';
import { estimateDeliveredBytes } from '../size';
import type { PresendCheck, PresendCheckId } from '../types';

const i18n = createTestI18n();
const words = localizedWith(i18n.global.t);

const ADDRESS = '<p>Owlat GmbH, Hauptstraße 5, 10115 Berlin</p>';

function block(id: string, type: string, content: Record<string, unknown>): EditorBlock {
	return { id, type, content } as unknown as EditorBlock;
}

const text = (id: string, html: string, extra: Record<string, unknown> = {}) =>
	block(id, 'text', { html, blockType: 'paragraph', fontSize: 16, textColor: '#333333', ...extra });

const image = (id: string, src: string, alt = 'A photo') =>
	block(id, 'image', { src, alt, width: 600, align: 'center' });

function doc(body: string): string {
	return `<!doctype html><html><head><style>p{margin:0}</style></head><body>${body}</body></html>`;
}

function done(result: Partial<PresendRemoteResult> = {}): PresendRemote {
	return {
		status: 'done',
		result: {
			links: [],
			images: [],
			screening: {
				status: 'ready',
				verdict: { enabled: true, verdict: 'accept', sizeLimitKb: 500 },
			},
			...result,
		},
	};
}

function run(html: string, overrides: Partial<PresendInput> = {}): PresendCheck[] {
	return buildPresendChecks(
		{
			blocks: [],
			subject: 'What shipped this week',
			theme: DEFAULT_EMAIL_THEME,
			remote: done(),
			...overrides,
		},
		scanForPresend(html)
	);
}

const find = (checks: PresendCheck[], id: PresendCheckId) => {
	const check = checks.find((c) => c.id === id);
	if (!check) throw new Error(`no ${id} check`);
	return check;
};

describe('size (Gmail clipping)', () => {
	it('passes a small email and states the estimate as delivered', () => {
		const check = find(run(doc(`<p>Hello</p>${ADDRESS}`)), 'size');
		expect(check.status).toBe('pass');
		expect(words(check.summary)).toMatch(/^About \d+ KB as delivered, under Gmail's 102 KB/);
	});

	it('warns near the limit and when Gmail will clip', () => {
		const near = find(run(doc(`<p>${'x'.repeat(92 * 1024)}</p>`)), 'size');
		expect(near.status).toBe('warning');
		expect(words(near.summary)).toContain('close to Gmail');

		const clipped = find(run(doc(`<p>${'x'.repeat(110 * 1024)}</p>`)), 'size');
		expect(clipped.status).toBe('warning');
		expect(words(clipped.summary)).toContain('Gmail clips messages above 102 KB');
	});

	it('counts what the send path adds: the footer on every copy, tracking per link', () => {
		const bare = scanForPresend(doc('<p>a</p>')).html;
		const linked = scanForPresend(doc('<p>a</p><a href="https://example.com/a">a</a>')).html;
		expect(estimateDeliveredBytes(bare)).toBeGreaterThan(bare.bytes + 1200);
		expect(estimateDeliveredBytes(linked) - linked.bytes).toBeGreaterThan(
			estimateDeliveredBytes(bare) - bare.bytes + 130
		);
	});

	it('counts the tracking of a link drawn again for Outlook', () => {
		const shape = (href: string) =>
			scanForPresend(
				doc(`<!--[if mso]><v:rect alt="a" href="${href}" arcsize="8%"></v:rect><![endif]-->`)
			).html;
		const added = (href: string) => estimateDeliveredBytes(shape(href)) - shape(href).bytes;
		expect(added('https://example.com/a')).toBeGreaterThan(added('mailto:a@example.com') + 130);
	});

	it('finds the links rendered blocks draw again for Outlook', () => {
		const shop = 'https://example.com/shop';
		const tour = 'https://example.com/tour';
		const blocks = [
			{
				type: 'button',
				content: { text: 'Shop', url: shop, borderRadius: 8, buttonWidth: '200px' },
			},
			{ type: 'video', content: { videoUrl: tour, thumbnailUrl: 'https://example.com/a.png' } },
		].map((block, index) => ({ id: `b${index}`, ...block }) as EditorBlock);
		const { html } = scanForPresend(renderEmailHtml(blocks));
		expect(html.links.map((link) => link.href)).toEqual([shop, tour]);
		expect(html.outlookLinks).toEqual([shop, tour]);
	});
});

describe('links', () => {
	const html = doc(
		'<a href="https://example.com/ok">ok</a><a href="https://example.com/gone">gone</a>' +
			'<a href="https://example.com/p?u={{contactId}}">personal</a>' +
			'<a href="https://{{domain}}/x">host tag</a>'
	);

	it('waits for the server, then lists the broken ones with "Show me"', () => {
		const blocks = [text('t1', '<p><a href="https://example.com/gone">gone</a></p>')];
		expect(find(run(html, { remote: { status: 'pending' } }), 'links').status).toBe('pending');

		const checks = run(html, {
			blocks,
			remote: done({
				links: [
					{ url: 'https://example.com/ok', status: 'ok', httpStatus: 200 },
					{ url: 'https://example.com/gone', status: 'broken', httpStatus: 404 },
					{ url: 'https://example.com/p?u=', status: 'unverified', httpStatus: 403 },
				],
			}),
		});
		const links = find(checks, 'links');
		expect(links.status).toBe('warning');
		expect(links.items).toEqual([
			{
				label: 'https://example.com/gone',
				reason: expect.anything(),
				blockId: 't1',
			},
		]);
		expect(words(links.items[0]!.reason)).toBe('the site answers 404');
		// The host-tag link is not probed, the refused one is not verified.
		expect(words(links.note!)).toContain('Not verified: 2');
	});

	it('probes a query-string merge tag without the tag, never a host tag', () => {
		const scan = scanForPresend(html);
		expect([...scan.links.probes.keys()]).toEqual([
			'https://example.com/ok',
			'https://example.com/gone',
			'https://example.com/p?u=',
		]);
		expect(scan.links.notProbed).toBe(1);
	});

	it('checks the link of the Gmail promotion and says where it is', () => {
		const sale = 'https://example.com/sale';
		const remote = done({ links: [{ url: sale, status: 'broken', httpStatus: 404 }] });
		const linksOf = (body: string, blocks: EditorBlock[] = []) =>
			find(
				buildPresendChecks(
					{ blocks, subject: 'Hi', theme: DEFAULT_EMAIL_THEME, remote },
					scanForPresend(doc(body), sale)
				),
				'links'
			);
		// The email itself has no link at all.
		const [item] = linksOf('<p>Hi</p>').items;
		expect(words(item!.label)).toBe(`${sale} (link of the image in the Gmail promotion)`);
		expect(item!.blockId).toBeUndefined();

		// The same page linked in the email: its Block is the place to look.
		const anchor = `<a href="${sale}">sale</a>`;
		expect(linksOf(anchor, [text('t1', `<p>${anchor}</p>`)]).items).toEqual([
			{ label: sale, reason: expect.anything(), blockId: 't1' },
		]);
	});

	it('says so when the server half could not run', () => {
		const links = find(run(html, { remote: { status: 'failed' } }), 'links');
		expect(links.status).toBe('skipped');
		expect(words(links.summary)).toContain('Check again');
	});

	it('flags addresses that cannot work, wherever they are', () => {
		const checks = run(
			doc(
				'<a href="">empty</a><a href="#">hash</a><a href="mailto:not-an-address">mail</a>' +
					'<a href="mailto:hello@example.com">ok mail</a><a href="www.example.com">bare</a>' +
					'<a href="https://example.com/{{firstName">tag</a><a href="tel:+491234">call</a>'
			)
		);
		const syntax = find(checks, 'linkSyntax');
		expect(syntax.status).toBe('warning');
		expect(syntax.items.map((item) => words(item.reason))).toEqual([
			'the link has no address',
			'the link points to “#” and goes nowhere',
			'not a valid email address',
			'not a full web address; start it with https://',
			"a merge tag isn't closed or isn't valid",
		]);
	});
});

describe('images', () => {
	it('finds missing alt text on image Blocks, honouring "decorative"', () => {
		const blocks = [
			image('i1', 'https://cdn.example/a.png', ''),
			block('i2', 'image', {
				src: 'https://cdn.example/b.png',
				alt: '',
				decorative: true,
				width: 600,
			}),
		];
		const html = doc(
			'<img src="https://cdn.example/a.png" alt="" width="600"><img src="https://cdn.example/b.png" alt="" width="600">'
		);
		const alt = find(run(html, { blocks }), 'imageAlt');
		expect(alt.items).toEqual([
			{ label: expect.anything(), reason: expect.anything(), blockId: 'i1' },
		]);
		expect(words(alt.items[0]!.label)).toBe('Image block');
	});

	it('flags an <img> with no alt attribute at all and one without a width', () => {
		const blocks = [block('r1', 'rawHtml', { html: '<img src="https://cdn.example/raw.png">' })];
		const checks = run(doc('<img src="https://cdn.example/raw.png">'), { blocks });
		expect(find(checks, 'imageAlt').items[0]).toMatchObject({ label: 'raw.png', blockId: 'r1' });
		expect(find(checks, 'imageWidth').items[0]).toMatchObject({ label: 'raw.png', blockId: 'r1' });
		expect(
			find(run(doc('<img src="x.png" alt="" style="width:100px">')), 'imageWidth').status
		).toBe('pass');
	});

	it('reports heavy and broken images from the probes', () => {
		const html = doc(
			'<img src="https://cdn.example/hero.jpg" alt="Hero" width="600"><img src="https://cdn.example/x.png" alt="X" width="10">'
		);
		const check = find(
			run(html, {
				remote: done({
					images: [
						{ url: 'https://cdn.example/hero.jpg', status: 'ok', bytes: 2.4 * 1024 * 1024 },
						{ url: 'https://cdn.example/x.png', status: 'broken', httpStatus: 404 },
					],
				}),
			}),
			'imageLoad'
		);
		expect(check.items.map((item) => `${words(item.label)}: ${words(item.reason)}`)).toEqual([
			'hero.jpg: 2.4 MB, keep images under 1.0 MB',
			'x.png: the site answers 404',
		]);
	});

	const probe = (url: string, contentType?: string) => ({
		url,
		status: 'ok' as const,
		httpStatus: 200,
		bytes: 9,
		contentType,
	});
	const reasons = (check: PresendCheck) =>
		check.items.map((item) => `${item.blockId}, ${words(item.label)}: ${words(item.reason)}`);

	it('names pictures some mail apps do not show, by what the server sends', () => {
		// A media library address carries no file extension.
		const library = 'https://api.example.com/api/storage/4f1c';
		const blocks = [image('i1', library), image('i2', 'https://cdn.example/a.webp')];
		const check = find(
			run(
				doc(
					`<img src="${library}" alt="" width="600"><img src="https://cdn.example/a.webp" alt="" width="600">`
				),
				{
					blocks,
					remote: done({
						images: [
							probe(library, 'image/svg+xml'),
							// A server may send another format than the name says.
							probe('https://cdn.example/a.webp', 'image/jpeg'),
						],
					}),
				}
			),
			'imageFormat'
		);
		expect(check.status).toBe('warning');
		expect(reasons(check)).toEqual([
			'i1, 4f1c: SVG does not show in Outlook 2016 (Windows), Mail.ru',
		]);
	});

	it('finds them in background pictures and dark-mode pictures too', () => {
		const hero = 'https://cdn.example/hero.webp';
		const dark = 'https://cdn.example/dark.svg';
		const blocks = [
			block('h1', 'hero', { backgroundImage: hero, items: [] }),
			block('i1', 'image', {
				src: 'https://cdn.example/a.png',
				darkSrc: dark,
				alt: '',
				width: 600,
			}),
		];
		const html = doc(
			`<div style="background-image:url('${hero}');background-size:cover"></div><img src="https://cdn.example/a.png" alt=""><img src="${dark}" alt="">`
		);
		const check = find(
			run(html, { blocks, remote: done({ images: [probe(hero), probe(dark)] }) }),
			'imageFormat'
		);
		expect(check.items.map((item) => item.blockId)).toEqual(['i1', 'h1']);
		expect(scanForPresend(html).images).toContain(hero);
	});

	it('finds the picture of every block, and the block it is in', () => {
		const at = (name: string) => `https://files.example/${name}?a=1&b=2`;
		const blocks = [
			block('hero', 'hero', { backgroundImage: at('hero'), height: 200, items: [] }),
			block('box', 'container', { backgroundImage: at('box'), items: [text('t', '<p>Hi</p>')] }),
			block('slides', 'carousel', {
				thumbnailWidth: 60,
				images: [
					{ src: at('slide-1'), alt: 'One', thumbnailSrc: at('thumb-1') },
					{ src: at('slide-2'), alt: 'Two' },
				],
			}),
			block('list', 'list', { listType: 'icon', iconUrl: at('bullet'), items: ['One'] }),
			block('video', 'video', {
				thumbnailUrl: at('still'),
				videoUrl: 'https://example.com/v',
				alt: 'Video',
				width: 100,
				align: 'center',
			}),
			block('social', 'social', {
				links: [
					{ platform: 'github', url: 'https://example.com', enabled: true, iconUrl: at('icon') },
				],
				iconSize: 32,
				iconSpacing: 8,
				align: 'center',
			}),
			block('image', 'image', {
				src: at('photo'),
				srcset: `${at('photo-1x')} 1x, ${at('photo-2x')} 2x`,
				alt: 'Photo',
				width: 100,
				align: 'center',
			}),
		];
		const html = renderEmailHtml(blocks, { theme: DEFAULT_EMAIL_THEME });
		const { images } = scanForPresend(html);
		const svg = done({ images: images.map((url) => probe(url, 'image/svg+xml')) });
		const check = find(run(html, { blocks, remote: svg }), 'imageFormat');
		expect(check.items.map((item) => `${item.blockId} ${words(item.label)}`).sort()).toEqual([
			'box box',
			'hero hero',
			'image photo',
			'image photo-1x',
			'image photo-2x',
			'list bullet',
			'slides slide-1',
			'slides slide-2',
			'slides thumb-1',
			'social icon',
			'video still',
		]);
	});

	it('says it plainly for a format most mail apps do not show', () => {
		const src = 'https://cdn.example/photo.heic';
		const check = find(run(doc(`<img src="${src}" alt="" width="600">`)), 'imageFormat');
		expect(words(check.items[0]!.reason)).toBe('HEIC does not show in most mail apps');
	});

	it('does not call a format fine that nobody could read', () => {
		const stored = 'https://files.example/api/storage/4f1c';
		const html = doc(
			`<img src="${stored}" alt="" width="600"><img src="https://cdn.example/a.png" alt="" width="600">`
		);
		const check = find(
			run(html, { remote: done({ images: [{ url: stored, status: 'skipped' }] }) }),
			'imageFormat'
		);
		expect(check.status).toBe('skipped');
		expect(words(check.summary)).toBe('Pictures whose format could not be read: 1.');
	});

	it('looks at pictures the server is not asked about, too', () => {
		const named = doc('<img src="https://cdn.example/{{city}}.webp" alt="" width="600">');
		expect(find(run(named), 'imageFormat').status).toBe('warning');
		const unnamed = doc('<img src="https://cdn.example/{{city}}" alt="" width="600">');
		expect(find(run(unnamed), 'imageFormat').status).toBe('skipped');
	});

	it('passes PNG, JPEG and GIF, waits for the server, and still reads names without it', () => {
		const png = doc('<img src="https://cdn.example/a.png" alt="" width="600">');
		expect(find(run(png), 'imageFormat').status).toBe('pass');
		expect(find(run(png, { remote: { status: 'pending' } }), 'imageFormat').status).toBe('pending');
		expect(find(run(png, { remote: { status: 'failed' } }), 'imageFormat').status).toBe('skipped');
		const svg = doc('<img src="https://cdn.example/a.svg" alt="" width="600">');
		expect(find(run(svg, { remote: { status: 'failed' } }), 'imageFormat').status).toBe('warning');
	});
});

describe('contrast', () => {
	it('measures text against the nearest background in light mode', () => {
		const blocks = [
			block('c1', 'container', {
				backgroundColor: '#ffffff',
				items: [text('t1', '<p>pale</p>', { textColor: '#dddddd' })],
			}),
			text('t2', '<p>fine</p>'),
			block('b1', 'button', {
				text: 'Buy',
				url: 'https://example.com',
				backgroundColor: '#ffcc00',
				textColor: '#ffffff',
			}),
			block('b2', 'button', {
				text: 'Go',
				url: 'https://example.com',
				backgroundColor: '#1d4ed8',
				textColor: '#ffffff',
			}),
		];
		const light = find(run(doc(ADDRESS), { blocks }), 'contrastLight');
		expect(light.items.map((item) => item.blockId)).toEqual(['t1', 'b1']);
		expect(light.items[0]).toMatchObject({ label: '#dddddd / #ffffff', blockId: 't1' });
		expect(words(light.items[0]!.reason)).toBe('contrast 1.3:1, needs 4.5:1');
	});

	it('measures text in a coloured column or accordion section against that colour', () => {
		const blocks = [
			block('cols', 'columns', {
				columnCount: 2,
				ratio: 'equal',
				mobileStacking: true,
				columnStyles: [{ backgroundColor: '#1e3a8a' }, {}],
				columns: [
					[text('navy', '<p>a</p>', { textColor: '#ffffff' })],
					[text('page', '<p>b</p>', { textColor: '#ffffff' })],
				],
			}),
			block('acc', 'accordion', {
				contentBackgroundColor: '#222222',
				sections: [
					{ id: 's1', title: 'Q', items: [text('answer', '<p>c</p>', { textColor: '#ffffff' })] },
				],
			}),
			block('hero', 'hero', {
				overlayColor: 'rgba(0,0,0,0.8)',
				items: [text('overlay', '<p>d</p>', { textColor: '#ffffff' })],
			}),
		];
		const light = find(run(doc(ADDRESS), { blocks }), 'contrastLight');
		expect(light.items.map((item) => item.blockId)).toEqual(['page']);
	});

	it("measures table cells in the theme's text colour, or in the client's black without one", () => {
		const blocks = [
			block('table', 'table', {
				headers: ['Plan'],
				rows: [['Basic'], ['Pro']],
				striped: true,
				stripeColor: '#808080',
			}),
		];
		const labels = (theme: PresendInput['theme']) =>
			find(run(doc(ADDRESS), { blocks, theme }), 'contrastLight').items.map(({ label }) => label);
		expect(labels({ ...DEFAULT_THEME, bodyTextColor: '#dddddd' })).toEqual([
			'#dddddd / #ffffff',
			'#dddddd / #808080',
		]);
		expect(labels({ ...DEFAULT_THEME, bodyTextColor: '#1f2937' })).toEqual(['#1f2937 / #808080']);
		// Black on this grey is readable, the renderer's own dark grey would not be.
		expect(labels(DEFAULT_THEME)).toEqual([]);
	});

	it('skips a text colour it cannot measure', () => {
		const blocks = [
			text('t1', '<p>a</p>', { textColor: 'rgb(255,255,255)', backgroundColor: '#000000' }),
		];
		const checks = run(doc(ADDRESS), { blocks });
		expect(find(checks, 'contrastLight').items).toEqual([]);
		expect(find(checks, 'contrastDark').items).toEqual([]);
	});

	/** The blocks flagged in dark mode, with the colour pair of each. */
	const darkFindings = (blocks: EditorBlock[]) =>
		find(run(doc(ADDRESS), { blocks }), 'contrastDark').items.map((item) => [
			item.blockId,
			item.label,
		]);

	it('passes text on a light fill in dark mode, where it keeps its dark colour', () => {
		expect(
			darkFindings([
				text('root', '<p>a</p>', { backgroundColor: '#ffffff' }),
				block('c1', 'container', { backgroundColor: '#ffffff', items: [text('t1', '<p>b</p>')] }),
				block('c2', 'container', {
					items: [text('nested', '<p>c</p>', { backgroundColor: '#fff3c4' })],
				}),
				block('cols', 'columns', {
					columnCount: 1,
					columnStyles: [{ backgroundColor: '#ffffff' }],
					columns: [[text('col', '<p>d</p>')]],
				}),
				block('acc', 'accordion', {
					sections: [{ id: 's1', title: 'Q', items: [text('answer', '<p>e</p>')] }],
				}),
			])
		).toEqual([]);
	});

	it('flags text a light fill leaves pale in dark mode too', () => {
		expect(
			darkFindings([
				block('c1', 'container', {
					backgroundColor: '#ffffff',
					items: [text('t1', '<p>pale</p>', { textColor: '#dddddd' })],
				}),
			])
		).toEqual([['t1', '#dddddd / #ffffff']]);
	});

	it("measures a block's own dark-mode colours, which replace the ones it has", () => {
		expect(
			darkFindings([
				text('darkFill', '<p>a</p>', {
					backgroundColor: '#ffffff',
					darkBackgroundColor: '#1f1f1f',
				}),
				text('lightFill', '<p>b</p>', { darkBackgroundColor: '#fafafa' }),
				// A dark text colour alone keeps the light fill under it.
				text('textOnly', '<p>c</p>', { backgroundColor: '#ffffff', darkTextColor: '#eeeeee' }),
				text('onPage', '<p>d</p>', { darkTextColor: '#222222' }),
				block('c1', 'container', {
					darkBackgroundColor: '#ffffff',
					darkTextColor: '#111111',
					items: [text('inherits', '<p>e</p>')],
				}),
				block('acc', 'accordion', {
					darkTextColor: '#eeeeee',
					sections: [{ id: 's1', title: 'Q', items: [text('answer', '<p>f</p>')] }],
				}),
			])
		).toEqual([
			['lightFill', '#e4e4e7 / #fafafa'],
			['textOnly', '#eeeeee / #ffffff'],
			['onPage', '#222222 / #121212'],
			['answer', '#eeeeee / #ffffff'],
		]);
	});

	it('measures the dark-mode colours of a nested container and a column', () => {
		const white = { backgroundColor: '#ffffff' };
		const nested = (id: string, extra: Record<string, unknown>) =>
			block(`c-${id}`, 'container', { ...white, ...extra, items: [text(id, '<p>a</p>')] });
		const columnStyles = [
			{ ...white, darkBackgroundColor: '#1f1f1f' },
			{ ...white, darkTextColor: '#eeeeee' },
			{ backgroundImage: 'https://example.com/a.png', darkBackgroundColor: '#ffffff' },
		];
		const items = [
			nested('readable', { darkBackgroundColor: '#1f1f1f' }),
			nested('pale', { darkBackgroundColor: '#fafafa' }),
			nested('textOnly', { darkTextColor: '#dddddd' }),
			nested('named', { darkBackgroundColor: 'white' }),
			nested('overGradient', {
				backgroundGradient: { direction: 'to right', stops: [] },
				darkBackgroundColor: '#fafafa',
			}),
			// The renderer leaves out what is no colour yet.
			nested('placeholder', { darkBackgroundColor: '{{dark}}' }),
			nested('placeholderFill', { darkBackgroundColor: '{{dark}}', darkTextColor: '#dddddd' }),
			block('cols', 'columns', {
				columnCount: 3,
				columnStyles,
				columns: columnStyles.map((_, index) => [text(`column${index}`, '<p>b</p>')]),
			}),
		];
		expect(darkFindings([block('c1', 'container', { ...white, items })])).toEqual([
			['pale', '#e4e4e7 / #fafafa'],
			['textOnly', '#dddddd / #ffffff'],
			['named', '#e4e4e7 / #ffffff'],
			['overGradient', '#e4e4e7 / #fafafa'],
			['placeholderFill', '#dddddd / #ffffff'],
			['column1', '#eeeeee / #ffffff'],
		]);
	});

	it('flags what dark mode leaves unreadable in blocks other than text', () => {
		const url = 'https://example.com';
		const outlined = { text: 'Buy', url, backgroundColor: 'transparent', textColor: '#1f2937' };
		const table = { headers: ['Plan'], rows: [['Basic'], ['Pro']], striped: true };
		expect(
			darkFindings([
				block('button', 'button', outlined),
				block('hero', 'hero', { items: [block('nestedButton', 'button', outlined)] }),
				block('table', 'table', {
					...table,
					headerBackgroundColor: '#1e3a8a',
					headerTextColor: '#1f2937',
					stripeColor: '#1e3a8a',
				}),
				block('menu', 'menu', {
					items: [{ label: 'Home', url }],
					backgroundColor: '#ffffff',
					darkTextColor: '#111111',
				}),
				block('list', 'list', {
					items: ['One'],
					textColor: '#333333',
					backgroundColor: '#ffffff',
					darkTextColor: '#eeeeee',
				}),
				block('accordion', 'accordion', {
					headerBackgroundColor: 'transparent',
					darkBackgroundColor: '#fafafa',
					sections: [{ id: 's1', title: 'Question', items: [] }],
				}),
			])
		).toEqual([
			['button', '#1f2937 / #121212'],
			['nestedButton', '#1f2937 / #121212'],
			['table', '#1f2937 / #1e3a8a'],
			['table', '#333333 / #1e3a8a'],
			['menu', '#93c5fd / #ffffff'],
			['list', '#eeeeee / #ffffff'],
			['accordion', '#e4e4e7 / #fafafa'],
		]);
	});

	it('gives no hint in dark mode for stored blocks that are incomplete', () => {
		const broken: [string, Record<string, unknown>][] = [
			['social', { showLabels: true }],
			['social', { showLabels: true, links: [null] }],
			['menu', { items: [null] }],
			['list', { items: 'One' }],
			['accordion', { sections: [null] }],
			['table', { footerRow: {}, rows: ['One'] }],
			['table', { headers: 'One', cells: [null, [null]] }],
		];
		expect(
			darkFindings(broken.map(([type, content], index) => block(`b${index}`, type, content)))
		).toEqual([]);
	});

	it('gives no hint in dark mode for a new block of any type', () => {
		const blocks = registeredBlockTypes().map((type) => {
			const defaults = moduleFor(type)!.createDefault?.(DEFAULT_EMAIL_THEME) ?? {};
			return block(type, type, defaults as unknown as Record<string, unknown>);
		});
		expect(blocks.length).toBeGreaterThan(10);
		expect(darkFindings(blocks)).toEqual([]);
	});

	it('gives no hint in dark mode where a colour is unknown or nothing is written', () => {
		const url = 'https://example.com';
		const picture = { backgroundImage: 'https://example.com/a.png' };
		const dark = { textColor: '#1f2937' };
		expect(
			darkFindings([
				block('hero', 'hero', {
					...picture,
					items: [block('onPicture', 'button', { ...dark, text: 'Buy', url })],
				}),
				block('gradient', 'button', {
					...dark,
					text: 'Buy',
					url,
					backgroundGradient: { direction: 'to right', stops: [] },
				}),
				block('seeThrough', 'button', {
					...dark,
					text: 'Buy',
					url,
					backgroundColor: 'rgba(0,0,0,0.4)',
				}),
				block('unlabelled', 'button', { ...dark, text: ' ', url }),
				block('emptyCells', 'table', {
					headers: [''],
					rows: [['']],
					cells: [[{ content: '', backgroundColor: '#1e3a8a' }]],
					headerBackgroundColor: '#1e3a8a',
				}),
				block('box', 'container', {
					backgroundColor: '#ffffff',
					items: [
						// A list cannot stand in a container, so nobody sees it.
						block('notRendered', 'list', { items: ['One'], textColor: '#dddddd' }),
					],
				}),
				block('icons', 'social', {
					backgroundColor: '#ffffff',
					darkTextColor: '#eeeeee',
					links: [{ platform: 'github', url, enabled: true }],
				}),
			])
		).toEqual([]);
	});

	it('ignores dark-mode colours on another nested block, as the renderer does', () => {
		expect(
			darkFindings([
				block('c1', 'container', {
					items: [
						text('t1', '<p>a</p>', {
							backgroundColor: '#ffffff',
							darkBackgroundColor: '#ffffff',
							darkTextColor: '#ffffff',
						}),
					],
				}),
			])
		).toEqual([]);
	});

	it('agrees with the renderer on which text keeps its colour in dark mode', () => {
		// The renderer marks a surface whose text keeps its colour; there the
		// check measures the block's own colour, elsewhere the forced one. The
		// colours below fail on every surface, so each finding names its colour.
		const pale = '#dddddd';
		const forced = '#e0e0e0';
		const white = { backgroundColor: '#ffffff' };
		const child = (id: string, extra: Record<string, unknown> = {}) =>
			text(id, `<p>${id}</p>`, { textColor: pale, ...extra });
		const blocks = [
			child('plain', { darkBackgroundColor: '#ffffff' }),
			child('filled', white),
			child('restyled', { ...white, darkTextColor: forced }),
			block('c1', 'container', { ...white, items: [child('inFilled')] }),
			block('c2', 'container', {
				darkBackgroundColor: '#ffffff',
				items: [child('inRestyled'), child('filledInRestyled', white)],
			}),
			block('cols', 'columns', {
				columnCount: 1,
				ratio: 'equal',
				mobileStacking: true,
				columnStyles: [white],
				columns: [[child('inColumn')]],
			}),
			// Columns inside a container paint their own background, and their
			// dark-mode background does nothing.
			block('c3', 'container', {
				darkBackgroundColor: '#ffffff',
				items: [
					block('innerCols', 'columns', {
						columnCount: 1,
						ratio: 'equal',
						mobileStacking: true,
						...white,
						darkBackgroundColor: '#1e3a8a',
						columns: [[child('inInnerColumn')]],
					}),
					block('plainCols', 'columns', {
						columnCount: 1,
						ratio: 'equal',
						mobileStacking: true,
						columns: [[child('inPlainColumn')]],
					}),
				],
			}),
			block('c4', 'container', {
				...white,
				items: [
					block('c5', 'container', {
						darkBackgroundColor: '#ffffff',
						items: [child('inNested'), child('filledInNested', white)],
					}),
					block('darkCols', 'columns', {
						columnCount: 2,
						ratio: 'equal',
						mobileStacking: true,
						columnStyles: [{ darkTextColor: forced }, { ...white, darkBackgroundColor: '#ffffff' }],
						columns: [[child('inInkColumn')], [child('inDarkColumn')]],
					}),
				],
			}),
			block('acc', 'accordion', {
				sections: [{ id: 's1', title: 'Q', items: [child('inSection')] }],
			}),
			block('accDark', 'accordion', {
				darkTextColor: forced,
				sections: [{ id: 's2', title: 'Q', items: [child('inRestyledSection')] }],
			}),
		];
		const theme = { ...DEFAULT_EMAIL_THEME, darkModeTextColor: forced };
		const rendered = new DOMParser().parseFromString(
			renderEmailHtml(blocks, { theme }),
			'text/html'
		);
		const dark = find(run(doc(ADDRESS), { blocks, theme }), 'contrastDark');
		const keepsColor = (paragraph: Element) =>
			paragraph
				.closest('.owlat-own-bg, .owlat-dark-box, .owlat-dark-ink')
				?.matches(':not(.owlat-dark-box, .owlat-dark-ink)');
		const measured = Object.fromEntries(dark.items.map((item) => [item.blockId, item.label]));
		const expected = Object.fromEntries(
			[...rendered.querySelectorAll('p')].map((paragraph) => [
				paragraph.textContent,
				`${keepsColor(paragraph) ? pale : forced} / #ffffff`,
			])
		);
		expect(Object.keys(expected)).toHaveLength(15);
		expect(measured).toEqual(expected);
	});

	it("checks the theme's own dark-mode colours", () => {
		const dark = find(
			run(doc(ADDRESS), {
				theme: { ...DEFAULT_EMAIL_THEME, darkModeTextColor: '#333333' },
			}),
			'contrastDark'
		);
		expect(dark.items[0]).toMatchObject({ label: '#333333 / #121212' });
		expect(dark.items[0]!.blockId).toBeUndefined();
	});

	it('leaves dark mode out for HTML rendered light only, whatever the brand kit says now', () => {
		const blocks = [text('t1', `<p>Hi</p>${ADDRESS}`)];
		const ids = (rendered: boolean, brandKit: boolean) => {
			const theme = { ...DEFAULT_EMAIL_THEME, isLightOnly: brandKit };
			const html = renderEmailHtml(blocks, { theme, isLightOnly: rendered });
			return run(html, { blocks, theme }).map((check) => check.id);
		};
		expect(ids(true, false)).not.toContain('contrastDark');
		expect(ids(false, true)).toContain('contrastDark');
	});
});

describe('content screening', () => {
	it('passes with the spam score, and is skipped where it cannot run', () => {
		const scored = done({
			screening: {
				status: 'ready',
				verdict: {
					enabled: true,
					verdict: 'accept',
					sizeLimitKb: 500,
					spam: { score: 2.04, threshold: 15 },
				},
			},
		});
		expect(words(find(run(doc(ADDRESS), { remote: scored }), 'screening').summary)).toBe(
			'Accepted by content screening. Spam score 2.0 (rejected at 15).'
		);
		const off = done({
			screening: {
				status: 'ready',
				verdict: { enabled: false, verdict: 'accept', sizeLimitKb: 500 },
			},
		});
		expect(find(run(doc(ADDRESS), { remote: off }), 'screening').status).toBe('skipped');
		const none = done({ screening: { status: 'unavailable' } });
		expect(find(run(doc(ADDRESS), { remote: none }), 'screening').status).toBe('skipped');
	});

	it('says an email too large to screen is too large, not that the server is missing', () => {
		const big = find(
			run(doc(ADDRESS), { remote: done({ screening: { status: 'too_large' } }) }),
			'screening'
		);
		expect(big.status).toBe('skipped');
		expect(words(big.summary)).toBe('This email is too large for the content screening to check.');
	});

	it('warns, never blocks, on a rejection, pointing at the blocked link', () => {
		const html = doc(`<a href="https://bad.example/offer">Offer</a>${ADDRESS}`);
		const blocks = [text('t1', '<p><a href="https://bad.example/offer">Offer</a></p>')];
		const check = find(
			run(html, {
				blocks,
				remote: done({
					screening: {
						status: 'ready',
						verdict: {
							enabled: true,
							verdict: 'reject',
							reason: 'blocked_url',
							blockedPattern: 'bad.example',
							sizeLimitKb: 500,
						},
					},
				}),
			}),
			'screening'
		);
		expect(check.status).toBe('warning');
		expect(check.items[0]).toMatchObject({ label: 'https://bad.example/offer', blockId: 't1' });
	});
});

describe('subject, unsubscribe and postal address', () => {
	it('flags a long or shouting subject', () => {
		const long = find(run(doc(ADDRESS), { subject: 'a'.repeat(80) }), 'subject');
		expect(words(long.items[0]!.reason)).toBe('80 characters; Gmail shows about 70');
		expect(find(run(doc(ADDRESS), { subject: 'HUGE SALE NOW' }), 'subject').status).toBe('warning');
		expect(find(run(doc(ADDRESS), { subject: 'Hello there' }), 'subject').status).toBe('pass');
	});

	it('looks for a postal address and does not mistake a copyright year for one', () => {
		expect(find(run(doc(ADDRESS)), 'postalAddress').status).toBe('pass');
		expect(
			find(run(doc('<p>500 Fifth Avenue, New York, NY 10110</p>')), 'postalAddress').status
		).toBe('pass');
		expect(find(run(doc('<p>© 2026 Acme. All rights reserved.</p>')), 'postalAddress').status).toBe(
			'warning'
		);
	});

	it('passes on the brand kit address the footer carries, with no address in the email', () => {
		const check = find(
			run(doc('<p>No address here</p>'), { senderAddress: 'Owlat GmbH\nHauptstraße 5' }),
			'postalAddress'
		);
		expect(check.status).toBe('pass');
		expect(words(check.summary)).toBe(
			'Owlat adds your postal address from the brand kit to the footer of every campaign.'
		);
	});

	it('without either, points at the brand kit instead of asking for an address in each email', () => {
		const check = find(run(doc('<p>No address here</p>')), 'postalAddress');
		expect(check.status).toBe('warning');
		expect(check.action?.to).toBe('/dashboard/admin/instance/brand-kit');
		expect(words(check.action!.label)).toBe('Add it to the brand kit');
		expect(words(check.summary)).toContain('Owlat puts it in the footer of every campaign');
	});
});

describe('a transactional email', () => {
	const checkIds = (checks: PresendCheck[]) => checks.map((check) => check.id);
	const html = doc('<p>Your order shipped.</p>');

	it('is not asked for an unsubscribe link or a postal address', () => {
		const campaign = checkIds(run(html));
		expect(campaign).toEqual(expect.arrayContaining(['unsubscribe', 'postalAddress']));
		expect(checkIds(run(html, { transactional: { showUnsubscribe: false } }))).toEqual(
			campaign.filter((id) => id !== 'unsubscribe' && id !== 'postalAddress')
		);
	});

	it('may name the entries of a repeated block in a link', () => {
		const links = [
			'{{line.url}}',
			'https://example.com/items/{{line.id}}',
			'https://example.com/row?n={{$index}}',
			'{{other.url}}',
		];
		const body = links.map((href) => `<a href="${href}">Open</a>`).join('');
		const blocks = [text('t1', 'Line', { repeat: { variable: 'lines', itemAlias: 'line' } })];
		const scan = scanForPresend(doc(body), undefined, blocks);
		expect(scan.links.malformed.map(({ href }) => href)).toEqual(['{{other.url}}']);
		expect([...scan.links.probes]).toEqual([
			['https://example.com/row?n=', 'https://example.com/row?n={{$index}}'],
		]);
	});

	it('is measured with what its send adds: nothing, or the footer it opted into', () => {
		// Between Gmail's limit without the footer and the limit with it.
		const long = doc(`<p>${'x'.repeat(102 * 1024 - 500)}</p>`);
		const without = find(run(long, { transactional: { showUnsubscribe: false } }), 'size');
		expect(words(without.summary)).toContain('close to Gmail');
		const footer = find(run(long, { transactional: { showUnsubscribe: true } }), 'size');
		expect(words(footer.summary)).toContain('unsubscribe footer included');
	});
});

describe('blocks with a condition', () => {
	const html = doc(ADDRESS);
	const when = (id: string, variable: string, operator: string, value?: string) =>
		text(id, id, { condition: { variable, operator, ...(value ? { value } : {}) } });
	const conditions = (blocks: EditorBlock[], more: Partial<PresendInput> = {}) =>
		find(run(html, { blocks, ...more }), 'conditions');

	it('are only mentioned where there are any', () => {
		expect(run(html, { blocks: [text('a', 'A')] }).some(({ id }) => id === 'conditions')).toBe(
			false
		);
		const check = conditions([text('a', 'A'), when('b', 'firstName', 'exists')]);
		expect(check.status).toBe('pass');
		expect(words(check.summary)).toContain('1 block has a condition');
	});

	it('are flagged when a campaign does not have the value', () => {
		const blocks = [text('a', 'A'), when('b', 'company', 'exists')];
		const check = conditions(blocks);
		expect(check).toMatchObject({ status: 'warning', items: [{ label: 'company', blockId: 'b' }] });
		expect(words(check.items[0]!.reason)).toContain('counts as missing');
		// A transactional request may send any value.
		expect(conditions(blocks, { transactional: { showUnsubscribe: false } }).status).toBe('pass');
	});

	it('are flagged when someone can get an email without content', () => {
		const known = when('a', 'firstName', 'exists');
		expect(words(conditions([known]).summary)).toContain('without content');
		expect(conditions([known, when('b', 'firstName', 'notExists')]).status).toBe('pass');
		const ada = when('c', 'firstName', 'equals', 'Ada');
		expect(conditions([ada, when('d', 'firstName', 'notEquals', 'Ada')]).status).toBe('pass');
		expect(conditions([ada, when('e', 'firstName', 'notEquals', 'Bob')]).status).toBe('warning');
	});

	it('are not said to empty an email that always shows something', () => {
		const canBeEmpty = (...blocks: EditorBlock[]) =>
			words(conditions(blocks).summary).includes('without content');
		const notAda = when('a', 'firstName', 'notEquals', 'Ada');
		expect(canBeEmpty(notAda)).toBe(true);
		expect(canBeEmpty(notAda, when('b', 'firstName', 'notEquals', 'Bob'))).toBe(false);
		expect(canBeEmpty(notAda, when('b', 'firstName', 'exists'))).toBe(false);
		expect(canBeEmpty(notAda, when('b', 'lastName', 'notEquals', 'Bob'))).toBe(true);
		// Every contact a campaign reaches has an address, and none has a company.
		expect(canBeEmpty(when('a', 'email', 'exists'))).toBe(false);
		expect(canBeEmpty(when('a', 'company', 'notExists'))).toBe(false);
		expect(canBeEmpty(when('a', 'company', 'exists'))).toBe(true);
	});

	const lines = (id: string, html: string, itemAlias = 'item') =>
		text(id, html, { repeat: { variable: 'lines', itemAlias } });
	const transactional = { transactional: { showUnsubscribe: false } };

	it('a repeat needs a list, which no campaign has', () => {
		const blocks = [text('a', 'A'), lines('b', '{{$index}} {{item.name}}')];
		expect(conditions(blocks, transactional).status).toBe('pass');
		const check = conditions(blocks);
		expect(check).toMatchObject({ status: 'warning', items: [{ label: 'lines', blockId: 'b' }] });
		expect(words(check.items[0]!.reason)).toContain('have no lists');
	});

	it('a repeat alone can leave the email empty', () => {
		const named = when('a', 'name', 'exists');
		const summary = (...blocks: EditorBlock[]) => words(conditions(blocks, transactional).summary);
		expect(summary(lines('b', '{{item.name}}'))).toContain('without content');
		expect(summary(lines('b', 'x'), named)).toContain('without content');
		expect(summary(lines('b', 'x'), named, when('c', 'name', 'notExists'))).not.toContain(
			'without content'
		);
	});

	it('names the entry tokens that no repeat fills', () => {
		const tokens = (block: EditorBlock) =>
			conditions([text('a', 'A'), block], transactional).items.map(({ label }) => label);
		expect(tokens(text('b', '{{item.name}} {{item.name}} {{$index}}'))).toEqual([
			'{{item.name}}',
			'{{$index}}',
		]);
		expect(tokens(lines('b', '{{item.name}} {{line.name}} {{$index}}', 'line'))).toEqual([
			'{{item.name}}',
		]);
		expect(tokens(lines('b', '{{order.line.name}} {{order.name}}', 'order.line'))).toEqual([
			'{{order.name}}',
		]);
	});

	it('take a fallback with a dot for what it is', () => {
		const fallback = text('b', "{{firstName|'Dr. Smith'}} {{url|'https://example.com/a.png'}}");
		expect(run(html, { blocks: [text('a', 'A'), fallback] }).map(({ id }) => id)).not.toContain(
			'conditions'
		);
	});

	it('are flagged while there is nothing to compare with', () => {
		const blocks = [text('a', 'A'), when('b', 'firstName', 'equals')];
		const check = conditions(blocks, { transactional: { showUnsubscribe: false } });
		expect(check).toMatchObject({ status: 'warning', items: [{ blockId: 'b' }] });
		expect(words(check.items[0]!.reason)).toContain('nothing to compare with');
	});
});

describe('sending and the summary', () => {
	it('shows the refusal the send already makes as the one blocking item', () => {
		const blocked = find(run(doc(ADDRESS), { blockedReason: 'Domain not verified' }), 'sending');
		expect(blocked).toMatchObject({ status: 'blocking', summary: 'Domain not verified' });
		expect(find(run(doc(ADDRESS), { blockedReason: null }), 'sending').status).toBe('pass');
		expect(run(doc(ADDRESS)).some((check) => check.id === 'sending')).toBe(false);
	});

	it('changes its signature with the warnings, so a review goes stale', () => {
		const a = summarizePresend(run(doc('<p>no address</p>')));
		const b = summarizePresend(run(doc('<p>no address</p><a href="#">x</a>')));
		expect(a.warnings).toBe(1);
		expect(b.warnings).toBe(2);
		expect(a.signature).not.toBe(b.signature);
		expect(summarizePresend(run(doc('<p>no address</p>'))).signature).toBe(a.signature);
	});

	it('un-reviews a warning that got worse, but not one whose number moved', () => {
		const signature = (kb: number) =>
			summarizePresend(run(doc(`<p>${'x'.repeat(kb * 1024)}</p>${ADDRESS}`))).signature;
		expect(signature(92)).toBe(signature(93));
		expect(signature(110)).not.toBe(signature(92));
	});
});
