import { describe, expect, it } from 'vitest';
import type { BlockType, EditorBlock } from '@owlat/shared';
import { registeredBlockTypes } from '../blocks/_registry';
import { renderEmailHtml } from '../renderer';
import { measureOutlookLayout, overflowingBoxes, type MeasuredBox } from './outlookLayout';

const PICTURE = 'https://example.com/picture.png';

/** Room every block takes from its own content: 2 × (20 + 10 + 3) = 66px. */
const BOX = {
	paddingTop: 4,
	paddingRight: 20,
	paddingBottom: 4,
	paddingLeft: 20,
	marginTop: 0,
	marginRight: 10,
	marginBottom: 0,
	marginLeft: 10,
	borderWidth: 3,
	borderStyle: 'solid',
	borderColor: '#333333',
};

let nextId = 0;
const block = (type: BlockType, content: object): EditorBlock =>
	({ id: `b${nextId++}`, type, content: { ...BOX, ...content } }) as unknown as EditorBlock;

const image = () => block('image', { src: PICTURE, alt: 'Picture', width: 100, align: 'center' });
const button = (extra: object = {}) =>
	block('button', {
		text: 'Read more',
		url: 'https://example.com',
		backgroundColor: '#336699',
		textColor: '#ffffff',
		align: 'full',
		borderRadius: 8,
		...extra,
	});
const container = (items: EditorBlock[], extra: object = {}) =>
	block('container', { items, maxWidth: 100, ...extra });
const columns = (perColumn: EditorBlock[][], extra: object = {}) =>
	block('columns', {
		columnCount: perColumn.length,
		ratio: 'equal',
		columnGap: 20,
		mobileStacking: true,
		columnStyles: [{ paddingLeft: 12, paddingRight: 12, borderWidth: 2, borderStyle: 'solid' }],
		columns: perColumn,
		...extra,
	});

/** Every block type, filled so that it draws each part that has a width. */
const SAMPLES: Record<BlockType, () => EditorBlock[]> = {
	text: () => [block('text', { html: '<p>Text</p>', blockType: 'paragraph', fontSize: 16 })],
	image: () => [image()],
	button: () => [button(), button({ align: 'center', buttonWidth: '100%' })],
	divider: () => [block('divider', { color: '#ccc', thickness: 1, width: 100, style: 'solid' })],
	spacer: () => [block('spacer', { height: 20 })],
	columns: () => [
		columns([[image(), button()], [image()]]),
		columns([[image()], [image()], [button()]], { mobileStacking: false }),
	],
	social: () => [
		block('social', {
			links: [{ platform: 'github', url: 'https://example.com', enabled: true }],
			iconStyle: 'filled',
			align: 'center',
			iconSize: 32,
			iconSpacing: 12,
		}),
	],
	container: () => [
		container([image(), button()]),
		container([image(), button()], { backgroundImage: PICTURE, maxWidth: 80 }),
	],
	hero: () => [
		block('hero', { height: 200, mode: 'fixed-height', items: [image(), button()] }),
		block('hero', {
			backgroundImage: PICTURE,
			height: 200,
			mode: 'fixed-height',
			items: [image(), container([image()])],
		}),
	],
	table: () => [
		block('table', {
			headers: ['A', 'B'],
			rows: [['1', '2']],
			columns: [{ width: '40%' }, { width: '60%' }],
			cellPadding: 8,
		}),
	],
	rawHtml: () => [block('rawHtml', { html: '<p>Raw</p>' })],
	video: () => [
		block('video', {
			thumbnailUrl: PICTURE,
			videoUrl: 'https://example.com/v',
			alt: 'Video',
			width: 100,
			align: 'center',
		}),
	],
	accordion: () => [
		block('accordion', {
			sections: [{ id: 's1', title: 'Section', items: [image(), button(), container([image()])] }],
		}),
	],
	menu: () => [
		block('menu', { items: [{ label: 'Home', url: 'https://example.com' }], align: 'center' }),
	],
	carousel: () => [block('carousel', { images: [{ src: PICTURE, alt: 'One' }] })],
	list: () => [block('list', { items: ['One'], listType: 'bullet', fontSize: 16, itemSpacing: 6 })],
	progressBar: () => [
		block('progressBar', { value: 40, height: 20, showLabel: true, labelPosition: 'right' }),
	],
};

const PLACEMENTS: Record<string, (blocks: EditorBlock[]) => EditorBlock[]> = {
	'at root': (blocks) => blocks,
	'at root, full width': (blocks) =>
		blocks.map((b) => ({ ...b, content: { ...b.content, fullWidth: true } }) as EditorBlock),
	'in a container': (blocks) => [container(blocks)],
	'in a column': (blocks) => [columns([blocks, []]), columns([[], blocks, []])],
	'in a nested container': (blocks) => [container([container([container(blocks)])])],
	'in columns in a nested container': (blocks) => [container([container([columns([blocks, []])])])],
};

const measure = (blocks: EditorBlock[]): MeasuredBox[] =>
	measureOutlookLayout(renderEmailHtml(blocks), 600);
const widthsOf = (tag: string, blocks: EditorBlock[]): number[] =>
	measure(blocks)
		.filter((box) => box.tag === tag)
		.map((box) => box.width);

describe('widths in Outlook on Windows', () => {
	it('has a sample of every built-in block type', () => {
		expect(Object.keys(SAMPLES).sort()).toEqual([...registeredBlockTypes()].sort());
	});

	describe.each(Object.keys(SAMPLES) as BlockType[])('%s', (type) => {
		it.each(Object.keys(PLACEMENTS))('fits its container %s', (placement) => {
			const boxes = measure(PLACEMENTS[placement]!(SAMPLES[type]()));
			expect(boxes.length).toBeGreaterThan(0);
			expect(overflowingBoxes(boxes)).toEqual([]);
		});
	});

	it('gives a full-size image all the space its container leaves', () => {
		expect(widthsOf('img', [image()])).toEqual([600 - 66]);
		expect(widthsOf('img', [container([image()])])).toEqual([600 - 2 * 66]);
		// A nested container draws no side margin.
		expect(widthsOf('img', [container([container([image()])])])).toEqual([600 - 66 - 46 - 66]);
	});

	it('takes no border off a full-width block, which draws none', () => {
		const wide = { ...image() } as EditorBlock;
		wide.content = { ...wide.content, fullWidth: true } as EditorBlock['content'];
		expect(widthsOf('img', [wide])).toEqual([600 - 60]);
	});

	it('sizes a hero without its padding, which the hero draws inside its background', () => {
		const hero = (items: EditorBlock[]) => [
			block('hero', { backgroundImage: PICTURE, height: 200, mode: 'fixed-height', items }),
		];
		expect(widthsOf('v:rect', hero([image()]))).toEqual([600 - 26]);
		expect(widthsOf('img', hero([image()]))).toEqual([600 - 26 - 40 - 66]);
	});

	it('draws no picture shape for a hero without an image, and keeps its height', () => {
		const html = renderEmailHtml(
			[
				block('hero', {
					backgroundImage: '',
					backgroundColor: '#336699',
					height: 200,
					mode: 'fixed-height',
					verticalAlign: 'middle',
					items: [image()],
				}),
			],
			{ inlineCss: false }
		);
		expect(html).not.toContain('<v:rect');
		expect(html).not.toContain('src=""');
		expect(html).toMatch(/<!--\[if mso\]>[^!]*<td height="200" valign="middle">/);
	});
});
