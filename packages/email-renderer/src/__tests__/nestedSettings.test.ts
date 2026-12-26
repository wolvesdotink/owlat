import { describe, expect, it } from 'vitest';
import type { BlockType, EditorBlock, EmailTheme } from '@owlat/shared';
import { registeredBlockTypes } from '../blocks/_registry';
import { registerBlock, unregisterBlock } from '../blocks';
import { canvasBlockStyles, renderBlockFragment, renderEmailHtml } from '../renderer';

const PICTURE = 'https://example.com/picture.png';
const LINK = 'https://example.com/marker';

let nextId = 0;
const block = (type: string, content: object): EditorBlock =>
	({ id: `b${nextId++}`, type, content }) as unknown as EditorBlock;

const text = (html: string, extra: object = {}) =>
	block('text', { html, blockType: 'paragraph', fontSize: 16, textColor: '#333333', ...extra });
const button = (extra: object = {}) =>
	block('button', { text: 'Marker', url: LINK, align: 'center', ...extra });
const image = (extra: object = {}) =>
	block('image', { src: PICTURE, alt: 'Marker', width: 100, align: 'center', ...extra });
const container = (items: EditorBlock[], extra: object = {}) =>
	block('container', { items, maxWidth: 100, ...extra });
const columns = (perColumn: EditorBlock[][], extra: object = {}) =>
	block('columns', {
		columnCount: perColumn.length,
		ratio: 'equal',
		columnGap: 20,
		mobileStacking: true,
		columns: perColumn,
		...extra,
	});
const hero = (items: EditorBlock[], extra: object = {}) =>
	block('hero', { backgroundImage: PICTURE, height: 200, mode: 'fixed-height', items, ...extra });
const accordion = (items: EditorBlock[]) =>
	block('accordion', { sections: [{ id: `s${nextId++}`, title: 'Title', items }] });

/** Every block whose items are blocks, and two levels of them. */
const PARENTS: Record<string, (item: EditorBlock) => EditorBlock> = {
	column: (item) => columns([[item], [text('Next')]]),
	container: (item) => container([item]),
	hero: (item) => hero([item]),
	accordion: (item) => accordion([item]),
	'column in a container': (item) => container([columns([[item], []])]),
};

describe('theme defaults on nested blocks', () => {
	const theme: Partial<EmailTheme> = {
		buttonDefaults: { backgroundColor: '#55744b', textColor: '#fefefe', borderRadius: 21 },
		headingDefaults: { h2: { fontSize: 33, textColor: '#a85545' } },
		bodyFontSize: 19,
		blockDefaults: { divider: { color: '#46748f' } },
	};
	const render = (item: EditorBlock, parent: string) =>
		renderBlockFragment(PARENTS[parent]!(item), { theme });

	describe.each(Object.keys(PARENTS))('in a %s', (parent) => {
		it('fill what the block leaves unset', () => {
			const themedButton = render(button(), parent);
			expect(themedButton).toContain('background-color:#55744b');
			expect(themedButton).toContain('color:#fefefe');
			const heading = block('text', { html: 'Heading', blockType: 'h2' });
			expect(render(heading, parent)).toContain('font-size:33px;color:#a85545');
			const paragraph = block('text', { html: 'Body', blockType: 'paragraph' });
			expect(render(paragraph, parent)).toContain('font-size:19px');
			const divider = block('divider', { thickness: 1, width: 100, style: 'solid' });
			expect(render(divider, parent)).toContain('#46748f');
		});

		it('leave what the block sets', () => {
			const own = render(button({ backgroundColor: '#112233', textColor: '#ffeedd' }), parent);
			expect(own).toContain('background-color:#112233');
			expect(own).toContain('color:#ffeedd');
			expect(own).not.toContain('#55744b');
			const heading = text('Heading', { blockType: 'h2', fontSize: 20 });
			expect(render(heading, parent)).toContain('font-size:20px;color:#333333');
		});
	});
});

describe('nested headings', () => {
	const theme: Partial<EmailTheme> = { headingFontFamily: 'Georgia, serif' };
	const render = (item: EditorBlock, parent: string) =>
		renderBlockFragment(PARENTS[parent]!(item), { theme });

	it.each(Object.keys(PARENTS))('are headings to a screen reader in a %s', (parent) => {
		for (const blockType of ['h1', 'h2', 'h3']) {
			const html = render(text('Heading', { blockType, fontSize: 20 }), parent);
			const [, style, inner] =
				new RegExp(`<${blockType} style="([^"]*)">(.*?)</${blockType}>`).exec(html) ?? [];
			expect(inner).toBe('Heading');
			// The tag brings the bold, and none of a client's own spacing.
			expect(style).toContain('font-size:20px;color:#333333');
			expect(style).toContain('font-family:Georgia, serif');
			expect(style).toMatch(/;margin:0;padding:0$/);
		}
	});

	it("keep the block's own font, phone size and marker on the heading", () => {
		const content = { blockType: 'h2', fontFamily: 'Verdana', mobileFontSize: 18 };
		const html = render(text('Heading', content), 'column');
		expect(html).toMatch(/<h2 class="owlat-fs-18" style="[^"]*font-family:Verdana[^"]*">Heading</);
		expect(html).not.toContain('Georgia');
	});

	it('do not go around a heading in their own text, which would end them', () => {
		const html = render(text('<h3>Inner</h3>', { blockType: 'h2' }), 'column');
		expect(html).not.toContain('<h2');
		expect(html).toMatch(/<td style="[^"]*color:#333333[^"]*font-weight:bold"><h3[^>]*>Inner</);
	});

	it('take the dark text colour in Outlook.com, as the cell around them does', () => {
		const html = renderEmailHtml([container([text('Heading', { blockType: 'h2' })])]);
		const rule = /[^}]*\[data-ogsc\] td\b[^{]*\{[^}]*\}/.exec(html)?.[0];
		for (const tag of ['h1', 'h2', 'h3']) expect(rule).toContain(`[data-ogsc] ${tag}`);
	});

	it('leave a nested paragraph in its cell', () => {
		expect(render(text('Body'), 'column')).toMatch(/<td style="[^"]*font-size:16px[^"]*">Body</);
	});
});

/** Every block type, filled so that it renders all its markup and shows a marker. */
const SAMPLES: Record<BlockType, (extra: object) => EditorBlock[]> = {
	text: (extra) => [text('Marker', extra)],
	image: (extra) => [image(extra)],
	button: (extra) => [
		button({ backgroundColor: '#336699', textColor: '#ffffff', ...extra }),
		button({ align: 'full', borderRadius: 8, backgroundColor: '#336699', ...extra }),
	],
	divider: (extra) => [
		block('divider', { color: '#c0ffee', thickness: 1, width: 100, style: 'solid', ...extra }),
	],
	spacer: (extra) => [block('spacer', { height: 37, ...extra })],
	columns: (extra) => [
		columns([[image(), button()], [text('Marker')]], extra),
		columns([[button()], [image()]], { mobileStacking: false, ...extra }),
	],
	social: (extra) => [
		block('social', {
			links: [{ platform: 'github', url: LINK, enabled: true }],
			iconStyle: 'filled',
			align: 'center',
			...extra,
		}),
	],
	container: (extra) => [
		container([button(), container([image()], { maxWidth: 80 })], extra),
		container([button()], { backgroundImage: PICTURE, maxWidth: 60, ...extra }),
	],
	hero: (extra) => [
		hero([button()], extra),
		hero([columns([[button()], [image()]])], { backgroundImage: '', ...extra }),
	],
	table: (extra) => [block('table', { headers: ['A'], rows: [['Marker']], ...extra })],
	rawHtml: (extra) => [
		block('rawHtml', {
			html: '<!--[if mso]><p>Old</p><![endif]--><p>Marker</p><!--[if !mso]><!--><p>New</p><!--<![endif]-->',
			...extra,
		}),
	],
	video: (extra) => [
		block('video', { thumbnailUrl: PICTURE, videoUrl: LINK, alt: 'Marker', width: 100, ...extra }),
	],
	accordion: (extra) => [
		{
			...accordion([button(), columns([[image()], [button()]])]),
			content: { ...accordion([button()]).content, ...extra },
		} as EditorBlock,
	],
	menu: (extra) => [
		block('menu', { items: [{ label: 'Marker', url: LINK }], hamburgerOnMobile: true, ...extra }),
	],
	carousel: (extra) => [
		block('carousel', {
			images: [
				{ src: PICTURE, alt: 'Marker' },
				{ src: PICTURE, alt: 'Two' },
			],
			...extra,
		}),
	],
	list: (extra) => [block('list', { items: ['Marker'], listType: 'bullet', ...extra })],
	progressBar: (extra) => [
		block('progressBar', {
			value: 41,
			height: 20,
			showLabel: true,
			labelPosition: 'right',
			...extra,
		}),
	],
};
const TYPES = Object.keys(SAMPLES) as BlockType[];
const NESTED_IN: Partial<Record<BlockType, string[]>> = {
	text: Object.keys(PARENTS),
	image: Object.keys(PARENTS),
	button: Object.keys(PARENTS),
	divider: Object.keys(PARENTS),
	spacer: Object.keys(PARENTS),
	columns: ['container', 'hero', 'accordion'],
	social: ['container', 'hero', 'accordion'],
	container: ['container', 'hero', 'accordion'],
};
const NESTED_CASES = Object.entries(NESTED_IN).flatMap(([type, parents]) =>
	parents.map((parent) => [type as BlockType, parent] as const)
);

/**
 * The markup as Outlook on Windows reads it: a conditional comment ends at the
 * first `endif`, so one inside another cuts the outer one short.
 */
const asOutlook = (html: string): string => {
	const resolved = html.replace(
		/<!--\[if ([^\]]*)\]>([\s\S]*?)<!\[endif\]-->/g,
		(_, condition: string, body: string) => (condition.startsWith('!') ? '' : body)
	);
	expect(resolved).not.toMatch(/\[(?:end)?if/);
	return resolved;
};
/** The element around a block that only phones show. */
const MOBILE_ONLY_OPEN =
	'<div class="owlat-hide-desktop" style="display:none;max-height:0;overflow:hidden">';
/** The markup as every other client reads it: conditional comments are comments. */
const asBrowser = (html: string): string => {
	const resolved = html.replace(/<!--[\s\S]*?-->/g, '');
	expect(resolved).not.toMatch(/\[(?:end)?if/);
	return resolved;
};

const VOID_TAGS = new Set(['img', 'br', 'hr', 'input', 'v:fill']);
const expectWellFormed = (html: string): void => {
	const open: string[] = [];
	for (const [, closing, name, selfClosing] of html.matchAll(
		/<(\/?)([a-z][\w:]*)(?:\s+[\w:-]+(?:="[^"]*")?)*\s*(\/?)>/gi
	)) {
		if (closing) expect(name).toBe(open.pop());
		else if (!selfClosing && !VOID_TAGS.has(name!)) open.push(name!);
	}
	expect(open).toEqual([]);
};

describe('visibility of nested blocks', () => {
	it.each(NESTED_CASES)('hides a %s in a %s on phones or desktops', (type, parent) => {
		for (const [flag, open] of [
			['hideOnMobile', '<div class="owlat-hide-mobile">'],
			['hideOnDesktop', MOBILE_ONLY_OPEN],
		] as const) {
			for (const item of SAMPLES[type]({ [flag]: true })) {
				const root = PARENTS[parent]!(item);
				const hidden = asBrowser(renderBlockFragment(root));
				Object.assign(item.content, { [flag]: false });
				const shown = asBrowser(renderBlockFragment(root));
				expect(hidden).toContain(open);
				expectWellFormed(hidden);
				// The wrapper is the whole difference, so it holds the whole item.
				const start = hidden.indexOf(open);
				const unwrapped = hidden.replace(open, '');
				expect(unwrapped.slice(0, start)).toBe(shown.slice(0, start));
				expect(unwrapped.length).toBe(shown.length + '</div>'.length);
			}
		}
	});
});

describe('hideOnDesktop in clients that read styles', () => {
	const css = (html: string) => /<style>([\s\S]*?)<\/style>/.exec(html)![1]!;

	it('is shown again by the phone rules, unless the block is hidden there too', () => {
		const base = css(renderEmailHtml([text('Marker', { hideOnDesktop: true })]));
		const phone = base.slice(base.indexOf('@media only screen and (max-width:480px)'));
		const show =
			'.owlat-hide-desktop{display:block!important;max-height:none!important;overflow:visible!important}';
		expect(phone).toContain(show);
		// The later rule wins, so a block hidden on both stays hidden.
		expect(phone.indexOf('.owlat-hide-mobile{')).toBeGreaterThan(phone.indexOf(show));
		expect(base).not.toContain('min-width:481px');
	});

	it('shows on the editor canvas', () => {
		expect(canvasBlockStyles()).toContain('.owlat-hide-desktop{display:block!important');
	});
});

describe('hideOnDesktop in Outlook on Windows, which has no media queries', () => {
	it('has a sample of every built-in block type', () => {
		expect([...TYPES].sort()).toEqual([...registeredBlockTypes()].sort());
	});

	it.each(TYPES)('leaves out a %s at the root', (type) => {
		for (const extra of [{}, { marginTop: 10 }, { fullWidth: true }]) {
			for (const item of SAMPLES[type](extra)) {
				const hidden = {
					...item,
					content: { ...item.content, hideOnDesktop: true },
				} as EditorBlock;
				const html = renderBlockFragment(hidden);
				expect(asOutlook(html)).toBe('');
				expectWellFormed(asBrowser(html));
				// Every other client gets the whole block, inside the element that hides it.
				expect(asBrowser(html)).toBe(
					`${MOBILE_ONLY_OPEN}${asBrowser(renderBlockFragment(item))}</div>`
				);
			}
		}
	});

	it.each(NESTED_CASES)('leaves out a %s in a %s and keeps the parent whole', (type, parent) => {
		for (const item of SAMPLES[type]({ hideOnDesktop: true })) {
			const html = renderBlockFragment(PARENTS[parent]!(item));
			const outlook = asOutlook(html);
			expectWellFormed(outlook);
			expectWellFormed(asBrowser(html));
			expect(outlook).not.toMatch(/Marker|marker|picture\.png" alt|#c0ffee|height:37px/);
		}
	});

	it('leaves out a parent that holds an already hidden block', () => {
		const inner = container([button({ hideOnDesktop: true }), text('Marker')], {
			hideOnDesktop: true,
		});
		const html = renderBlockFragment(container([inner, text('After')]));
		expect(asOutlook(html)).not.toContain('Marker');
		expect(asOutlook(html)).toContain('After');
		expectWellFormed(asOutlook(html));
		expectWellFormed(asBrowser(html));
	});

	it('keeps a block that is hidden on phones', () => {
		const html = renderBlockFragment(container([text('Marker', { hideOnMobile: true })]));
		expect(asOutlook(html)).toContain('Marker');
	});

	it('keeps the markup whole between the send region markers', () => {
		const blocks = [
			text('Before'),
			container([button()], {
				hideOnDesktop: true,
				condition: { variable: 'plan', operator: 'equals', value: 'pro' },
			}),
			text('After'),
		];
		const html = renderEmailHtml(blocks, { sendTimeBlockLogic: true });
		expect(html).toMatch(/<!--owlat:[^>]*--><!--\[if !mso\]><!-->/);
		const body = html.slice(html.indexOf('<body'), html.indexOf('</html>'));
		const outlook = asOutlook(body);
		expect(outlook).not.toContain('Marker');
		expect(outlook).toContain('After');
		expectWellFormed(outlook);
		expectWellFormed(asBrowser(body));
	});

	it('leaves out a block drawn by a custom renderer', () => {
		registerBlock('badge', () => '<!--[if mso]><i>Old</i><![endif]--><p>Marker</p>');
		try {
			const html = renderBlockFragment(block('badge', { hideOnDesktop: true }));
			expect(asOutlook(html)).toBe('');
			expect(asBrowser(html)).toContain('<p>Marker</p>');
		} finally {
			unregisterBlock('badge');
		}
	});
});
