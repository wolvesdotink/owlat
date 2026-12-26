// @vitest-environment happy-dom
//
// A Block on the canvas looks like it does in the email. Every Block type is
// mounted at the root, in a container and in a column, and what the canvas
// shows is compared with `renderEmailHtml` for the same document: the same
// elements in the same order, with the same sizing attributes, inline styles,
// links, images and text. happy-dom computes no layout, so three things that
// would move a Block without changing its markup are checked on their own: the
// styles around the markup, the page's own elements between two Blocks, and
// the room the canvas gives a Block.
import { describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { canvasBlockStyles, renderEmailHtml } from '@owlat/email-renderer';
import DocumentBlock from '../DocumentBlock.vue';
import DocumentCanvas from '../DocumentCanvas.vue';
import InlineTextEditor from '../InlineTextEditor.vue';
import { getRegisteredTypes } from '../../../registry';
import { createBlock } from '../../../utils/blocks';
import { LINK_ATTRIBUTE } from '../../../utils/canvasFragment';
import { defaultTheme } from '../../../defaults';
import { shownChildren } from '../../../__tests__/flatTree';
import type { BlockType, EditorBlock, EmailTheme } from '../../../types';

const theme = {
	...defaultTheme,
	fontFamily: 'Georgia, serif',
	bodyTextColor: '#123456',
	linkColor: '#0a7d33',
	headingDefaults: { h2: { fontSize: 31, fontWeight: 800, textColor: '#7c2d12' } },
	buttonDefaults: { fontSize: 19, borderRadius: 3 },
} as Required<EmailTheme>;

type Content = Record<string, unknown>;

let nextId = 0;
function block(type: BlockType, content: Content = {}): EditorBlock {
	const created = createBlock(type, defaultTheme);
	nextId += 1;
	return {
		...created,
		id: `b${nextId}`,
		content: { ...created.content, ...content },
	} as EditorBlock;
}
const text = (html: string, content: Content = {}) => block('text', { html, ...content });

const BOX: Content = {
	paddingTop: 10,
	paddingRight: 30,
	paddingBottom: 14,
	paddingLeft: 12,
	marginTop: 6,
	marginRight: 8,
	marginBottom: 10,
	marginLeft: 12,
	backgroundColor: '#fde68a',
	borderWidth: 3,
	borderStyle: 'dashed',
	borderColor: '#7c3aed',
	borderRadius: 9,
};
const RICH =
	'<p>One <strong>bold</strong> <a href="https://example.com/a">link</a></p><ul><li>Item</li></ul>';
const GRADIENT = {
	type: 'linear',
	direction: 'to right',
	stops: [
		{ color: '#1d4ed8', position: 0 },
		{ color: '#dc2626', position: 100 },
	],
};
const IMAGE = 'https://example.com/picture.png';
const links = (content: Content = {}) =>
	block('social', {
		links: ['twitter', 'github', 'linkedin'].map((platform) => ({
			platform,
			url: `https://example.com/${platform}`,
			enabled: true,
		})),
		...content,
	});
const menuItems = ['Shop', 'About'].map((label) => ({
	label,
	url: `https://example.com/${label}`,
}));
const accordion = (content: Content = {}) =>
	block('accordion', {
		sections: [
			{ id: 's1', title: 'Shipping', items: [text(RICH), block('button', { text: 'Track' })] },
			{ id: 's2', title: 'Returns <30 days', items: [text('Back')] },
		],
		...content,
	});
const inside = () => [text('Body'), block('button', { text: 'Go' }), block('spacer', BOX)];

/** Content per type: what a new Block has (filled where the email needs it), then varied. */
const CASES: Record<string, (() => EditorBlock)[]> = {
	text: [
		() => block('text'),
		() =>
			text(RICH, { ...BOX, fontSize: 20, lineHeight: 1.8, letterSpacing: 1, textAlign: 'center' }),
		() => text('Heading', { blockType: 'h2', fontSize: undefined, textColor: '' }),
		() => text('Heading', { blockType: 'h3', fontWeight: 300, textTransform: 'uppercase' }),
	],
	image: [
		() => block('image', { src: IMAGE, alt: 'Picture' }),
		() => block('image', { ...BOX, src: IMAGE, width: 40, height: 90, align: 'right' }),
		() => block('image', { src: IMAGE, linkUrl: 'https://example.com', darkSrc: `${IMAGE}?dark` }),
	],
	button: [
		() => block('button'),
		() => block('button', { align: 'full', borderRadius: undefined, backgroundGradient: GRADIENT }),
		() =>
			block('button', {
				...BOX,
				align: 'left',
				buttonWidth: '60%',
				paddingX: 32,
				paddingY: 18,
				fontWeight: 700,
				buttonBorderWidth: 2,
				buttonBorderStyle: 'solid',
				buttonBorderColor: '#111111',
				blockBackgroundColor: '#fef3c7',
			}),
	],
	divider: [
		() => block('divider'),
		() => block('divider', { ...BOX, width: 40, align: 'right', thickness: 5, style: 'dashed' }),
	],
	spacer: [() => block('spacer'), () => block('spacer', { ...BOX, height: 34 })],
	social: [
		() => links(),
		() => links({ ...BOX, showLabels: true, iconSize: 32, iconSpacing: 24, align: 'left' }),
		() => links({ mode: 'vertical', iconSize: 40, align: 'right' }),
	],
	menu: [
		() => block('menu', { items: menuItems }),
		() =>
			block('menu', {
				...BOX,
				items: menuItems,
				separator: '|',
				itemSpacing: 30,
				fontSize: 18,
				align: 'right',
				hamburgerOnMobile: true,
			}),
	],
	list: [
		() => block('list', { items: ['One', 'Two'] }),
		() =>
			block('list', { ...BOX, items: ['One'], listType: 'numbered', fontSize: 20, bulletSize: 26 }),
		() =>
			block('list', { items: ['One', 'Two'], listType: 'icon', iconUrl: IMAGE, itemSpacing: 14 }),
	],
	progressBar: [
		() => block('progressBar'),
		() => block('progressBar', { ...BOX, value: 40, height: 28, labelPosition: 'inside' }),
	],
	accordion: [
		() => accordion(),
		() => accordion({ ...BOX, initialExpanded: 1, headerFontSize: 20, headerTextColor: '#ffffff' }),
	],
	columns: [
		() => block('columns', { columns: [inside(), inside()] }),
		() =>
			block('columns', {
				...BOX,
				columnCount: 3,
				columnGap: 20,
				verticalAlign: 'middle',
				direction: 'rtl',
				columns: [[text('A')], [text('B')], [text('C')]],
				columnStyles: [{ ...BOX, backgroundImage: IMAGE }, { backgroundColor: '#fef3c7' }],
			}),
		() => block('columns', { mobileStacking: false, columnGap: 12, columns: [inside(), inside()] }),
	],
	container: [
		() => block('container', { items: inside() }),
		() => block('container', { ...BOX, items: inside(), maxWidth: 60 }),
		() => block('container', { ...BOX, items: inside(), backgroundImage: IMAGE }),
		() => block('container', { items: inside(), backgroundGradient: GRADIENT }),
		() =>
			block('container', { items: [block('columns', { ...BOX, columns: [inside(), inside()] })] }),
	],
	hero: [
		() => block('hero', { items: inside() }),
		() =>
			block('hero', {
				...BOX,
				items: inside(),
				mode: 'fluid-height',
				height: 300,
				verticalAlign: 'bottom',
				backgroundImage: IMAGE,
				overlayColor: 'rgba(0, 0, 0, 0.4)',
			}),
		() => block('hero', { items: inside(), height: 260, backgroundGradient: GRADIENT }),
	],
};

/** Types that show the renderer's output in a sandboxed frame. */
const FRAMED = ['table', 'rawHtml', 'video', 'carousel'];
const IN_COLUMN = ['text', 'image', 'button', 'divider', 'spacer'];
const IN_CONTAINER = [...IN_COLUMN, 'social', 'columns', 'container'];

const COMPARED_ATTRIBUTES = [
	'width',
	'height',
	'align',
	'valign',
	'cellpadding',
	'cellspacing',
	'border',
	'src',
	'alt',
];
/** Not a difference in look: Outlook's own properties, dark mode's, and the pointer. */
const IGNORED_STYLE = /^(?:mso-|--|cursor$)/;

function describeElement(el: HTMLElement): string {
	const attributes = COMPARED_ATTRIBUTES.filter((name) => el.hasAttribute(name)).map(
		(name) => `${name}=${el.getAttribute(name)}`
	);
	const link = el.getAttribute('href') ?? el.getAttribute(LINK_ATTRIBUTE);
	const styles = Array.from(el.style)
		.filter((name) => !IGNORED_STYLE.test(name))
		.map((name) => `${name}:${el.style.getPropertyValue(name)}`)
		.sort();
	return [el.localName, ...attributes, ...(link ? [`link=${link}`] : []), ...styles].join(' ');
}

/**
 * An element of the text being edited, with the margins the browser shows it
 * with (`all: revert`) written out, as the email writes them. That the two are
 * the same distance is measured in `emailLayout.browser.test.ts`.
 */
function withBrowserMargins(el: HTMLElement): HTMLElement {
	if (!el.matches('p, ul, ol')) return el;
	const shown = el.cloneNode() as HTMLElement;
	const defaults = el.matches('p')
		? 'margin:1em 0'
		: el.matches(':is(ul, ol) *')
			? 'margin-top:0;margin-bottom:0'
			: 'margin-top:1em;margin-bottom:1em';
	shown.style.cssText = `${defaults};${el.style.cssText}`;
	return shown;
}

/** Tailwind classes that would give one of the page's own elements a size. */
const TAKES_SPACE = /^-?(?:[mp][trblxyse]?|border|min-h|h|w|gap|space-[xy])-(?!0$)/;

/**
 * What is shown inside `node`, one line per element and text. The page's own
 * elements between two Blocks (selection, drag and drop) are left out, but may
 * not take up space: they go to `takingSpace` when they do.
 */
function outline(node: Node, takingSpace: string[] = [], depth = 0, inEditor = false): string[] {
	return shownChildren(node).flatMap((child) => {
		if (child.nodeType === Node.TEXT_NODE) {
			const shown = (child.textContent ?? '').replace(/[\s\u00a0\u200b]+/g, ' ').trim();
			return shown ? [`${'  '.repeat(depth)}"${shown}"`] : [];
		}
		if (child.nodeType !== Node.ELEMENT_NODE) return [];
		const el = child as HTMLElement;
		if (el.localName === 'style' || el.hasAttribute('data-canvas-only')) return [];
		if (el.style.display === 'none') return [];
		// happy-dom adds the implied `<tbody>` to a document but not to a template.
		if (el.localName === 'tbody' && el.attributes.length === 0) {
			return outline(el, takingSpace, depth, inEditor);
		}
		const isInShadow = el.getRootNode() instanceof ShadowRoot;
		const isShadowBody = isInShadow && el.parentNode instanceof ShadowRoot;
		const isEmail = el.ownerDocument !== document || inEditor || (isInShadow && !isShadowBody);
		if (isEmail && el.localName !== 'slot') {
			return [
				`${'  '.repeat(depth)}${describeElement(inEditor ? withBrowserMargins(el) : el)}`,
				...outline(el, takingSpace, depth + 1, inEditor),
			];
		}
		const isEditor = el.hasAttribute('data-inline-text');
		if (!isShadowBody && !isEditor && Array.from(el.classList).some((c) => TAKES_SPACE.test(c))) {
			takingSpace.push(el.outerHTML.slice(0, 200));
		}
		return outline(el, takingSpace, depth, isEditor);
	});
}

/** The email's body, with accordions toggled as its head CSS toggles them. */
function emailOutline(source: EditorBlock): string[] {
	const html = renderEmailHtml([source], { theme, inlineCss: false });
	const email = new DOMParser().parseFromString(html, 'text/html');
	const open = (source.content as { initialExpanded?: number }).initialExpanded;
	for (const [i, header] of Array.from(email.querySelectorAll('label')).entries()) {
		if (header.classList.contains('owlat-menu-icon')) continue;
		const icon = header.querySelector<HTMLElement>('.owlat-acc-icon')!;
		icon.style.display = 'inline-block';
		if (i === open) icon.style.transform = 'rotate(180deg)';
		else email.querySelectorAll<HTMLElement>('.owlat-acc-content')[i]!.style.display = 'none';
	}
	return outline(email.querySelector('.owlat-wrap')!);
}

/** Let the lazily loaded nested previews mount, one level per round. */
async function settle() {
	for (let level = 0; level < 5; level++) {
		await vi.dynamicImportSettled();
		await flushPromises();
	}
}

async function expectParity(source: EditorBlock, inlineEditBlockId: string | null = null) {
	const w = mount(DocumentBlock, {
		attachTo: document.body,
		props: { block: source, theme, inlineEditBlockId },
	});
	await settle();
	const takingSpace: string[] = [];
	const canvas = outline(w.element.parentElement!, takingSpace);
	const email = emailOutline(source);
	expect(email.length).toBeGreaterThan(1);
	expect(canvas).toEqual(email);
	expect(takingSpace).toEqual([]);
	return w;
}

const variants = (types: string[]) =>
	types.flatMap((type) => CASES[type]!.map((make, i) => [type, i, make] as const));

describe('a Block on the canvas has the markup and styles of the email', () => {
	it('covers every registered type', () => {
		expect([...Object.keys(CASES), ...FRAMED].sort()).toEqual([...getRegisteredTypes()].sort());
	});

	it.each(variants(Object.keys(CASES)))('%s at the root, content %i', async (_type, _i, make) => {
		await expectParity(make());
	});

	it.each(variants(IN_CONTAINER))('%s in a container, content %i', async (_type, _i, make) => {
		await expectParity(block('container', { ...BOX, items: [text('Before'), make()] }));
	});

	it.each(variants(IN_COLUMN))('%s in a column, content %i', async (_type, _i, make) => {
		await expectParity(block('columns', { columnGap: 24, columns: [[make()], [text('B')]] }));
	});

	it.each(FRAMED)('%s in its frame', async (type) => {
		const filled: Record<string, Content> = {
			rawHtml: { html: '<p>Raw</p>' },
			video: { videoUrl: 'https://example.com/v', thumbnailUrl: IMAGE },
			carousel: { images: [{ src: IMAGE, alt: 'One' }] },
		};
		const source = block(type as BlockType, filled[type]);
		vi.useFakeTimers();
		try {
			const w = mount(DocumentBlock, { props: { block: source, theme } });
			await vi.runOnlyPendingTimersAsync();
			const srcdoc = w.get('iframe').attributes('srcdoc')!;
			const frame = new DOMParser().parseFromString(srcdoc, 'text/html');
			expect(outline(frame.body)).toEqual(emailOutline(source));
			expect(frame.querySelector('style')!.textContent).toContain(canvasBlockStyles(theme));
			expect(srcdoc).not.toContain('box-sizing: border-box;');
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('text keeps its look while it is edited', () => {
	it.each(CASES['text']!.map((make, i) => [i, make] as const))(
		'content %i at the root and nested',
		async (_i, make) => {
			const source = make();
			const root = mount(InlineTextEditor, {
				attachTo: document.body,
				props: { block: source, theme },
			});
			await settle();
			expect(outline(root.element.parentElement!)).toEqual(emailOutline(source));

			const nested = make();
			const w = await expectParity(block('container', { items: [nested] }), nested.id);
			expect(w.find('[data-inline-text]').exists()).toBe(true);
		}
	);
});

describe('the heading font of the theme', () => {
	const lora = { ...theme, headingFontFamily: "'Lora', Georgia, serif" };
	const fontOf = (root: ParentNode, tag: string) =>
		root.querySelector<HTMLElement>(tag)!.style.fontFamily;
	const mountText = async (
		component: typeof DocumentBlock | typeof InlineTextEditor,
		source: EditorBlock
	) => {
		const w = mount(component, {
			attachTo: document.body,
			props: { block: source, theme: lora },
		});
		await settle();
		return w;
	};

	it('shows on a heading Block, also while it is edited', async () => {
		const source = text('Heading', { blockType: 'h1' });
		for (const component of [DocumentBlock, InlineTextEditor]) {
			const w = await mountText(component, source);
			const root = w.element.shadowRoot ?? w.get('[data-rendered-block]').element.shadowRoot!;
			expect(fontOf(root, 'h1')).toContain('Lora');
		}
	});

	it('shows on a heading inside a text Block, also while it is edited', async () => {
		const html = '<h2>Heading</h2><p>Body</p>';
		const shown = await mountText(DocumentBlock, text(html));
		expect(fontOf(shown.element.shadowRoot!, 'h2')).toContain('Lora');
		expect(fontOf(shown.element.shadowRoot!, 'p')).toBe('');

		const headingFont = async (source: EditorBlock) =>
			(await mountText(InlineTextEditor, source))
				.get<HTMLElement>('[data-inline-text]')
				.element.style.getPropertyValue('--eb-heading-font');
		expect(await headingFont(text(html))).toContain('Lora');
		expect(await headingFont(text(html, { fontFamily: 'Verdana' }))).toBe('inherit');
	});
});

describe('what surrounds the markup', () => {
	it("applies the email's own head rules and nothing the page passes down", async () => {
		const w = mount(DocumentBlock, { props: { block: block('text'), theme } });
		await settle();
		const css = w.element.shadowRoot!.querySelector('style')!.textContent!;
		const rules = canvasBlockStyles(theme);
		expect(css).toContain(':host{all:initial;');
		expect(css).toContain(rules);
		expect(rules).toContain('a{color:#0a7d33}');
		const head = renderEmailHtml([block('text')], { theme, inlineCss: false });
		for (const rule of rules.split('\n').filter(Boolean)) expect(head).toContain(rule);
	});

	it('gives a Block as much room as the email has', () => {
		const w = mount(DocumentCanvas, {
			props: {
				blocks: [block('text')],
				selectedBlockId: null,
				theme: { ...theme, baseWidth: 640 },
			},
		});
		const sheet = w.get('.document-canvas__inner');
		// Side padding of the sheet (px-10) and the selection border (border-2).
		expect(sheet.get('div').classes()).toContain('px-10');
		expect(w.get('[data-block-id]').classes()).toContain('border-2');
		expect((sheet.element as HTMLElement).style.width).toBe(`${640 + 2 * 40 + 2 * 2}px`);
	});
});
