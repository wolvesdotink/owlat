import { describe, expect, it } from 'vitest';
import type { EditorBlock } from '@owlat/shared';
import { measureOutlookLayout, overflowingBoxes } from '../../../__tests__/outlookLayout';
import { renderBlockFragment, renderEmailHtml } from '../../../renderer';

const PICTURE = 'https://example.com/picture.png';

const image = {
	id: 'image',
	type: 'image',
	content: { src: PICTURE, alt: 'Picture', width: 100, align: 'center', paddingLeft: 0 },
};
const container = (extra: object, items: object[] = [image]): EditorBlock =>
	({
		id: 'box',
		type: 'container',
		content: {
			items,
			paddingTop: 10,
			paddingRight: 20,
			paddingBottom: 10,
			paddingLeft: 20,
			...extra,
		},
	}) as unknown as EditorBlock;

/** The two places a container can sit in. */
const PLACEMENTS: Record<string, (extra: object) => EditorBlock> = {
	'at root': (extra) => container(extra),
	'in another container': (extra) =>
		container({ paddingLeft: 0, paddingRight: 0 }, [container(extra)]),
};

const outlookWidths = (block: EditorBlock, tag: string): number[] =>
	measureOutlookLayout(renderEmailHtml([block], { inlineCss: false }), 600)
		.filter((box) => box.tag === tag)
		.map((box) => box.width);

describe.each(Object.keys(PLACEMENTS))('a container %s', (placement) => {
	const render = (extra: object) => renderBlockFragment(PLACEMENTS[placement]!(extra));

	it('takes maxWidth as a percentage of the space around it', () => {
		const html = render({ maxWidth: 80, backgroundColor: '#336699' });
		expect(html).toMatch(
			/<div style="max-width:80%;margin:0 auto;?"><!--<!\[endif\]--><table[^>]*background-color:#336699/
		);
		const block = PLACEMENTS[placement]!({ maxWidth: 80 });
		expect(outlookWidths(block, 'table')).toContain(480);
		expect(outlookWidths(block, 'img')).toEqual([440]);
	});

	it.each([100, 600])('fills the space around it with a maxWidth of %i', (maxWidth) => {
		expect(outlookWidths(PLACEMENTS[placement]!({ maxWidth }), 'img')).toEqual([560]);
	});

	it('paints its background image over its colour, in Outlook as a shape inside the colour', () => {
		const html = render({
			backgroundImage: PICTURE,
			backgroundPosition: 'top',
			backgroundSize: 'contain',
			backgroundColor: '#336699',
		});
		expect(html).toContain(
			`background-image:url('${PICTURE}');background-position:top;background-size:contain;background-repeat:no-repeat`
		);
		const shape = html.indexOf('<v:rect');
		expect(shape).toBeGreaterThan(html.indexOf('background-color:#336699'));
		expect(html.slice(shape)).toContain(`src="${PICTURE}" color="#336699"`);
		expect(html.slice(shape)).toContain('style="padding:10px 20px 10px 20px"');
	});

	it('keeps the picture, border and padding within maxWidth in Outlook', () => {
		const block = PLACEMENTS[placement]!({
			backgroundImage: PICTURE,
			maxWidth: 50,
			borderWidth: 5,
			borderStyle: 'solid',
		});
		const boxes = measureOutlookLayout(renderEmailHtml([block]), 600);
		expect(overflowingBoxes(boxes)).toEqual([]);
		expect(outlookWidths(block, 'v:rect')).toEqual([290]);
		expect(outlookWidths(block, 'img')).toEqual([250]);
	});
});

describe('a full-width container', () => {
	const wide = (extra: object) => container({ fullWidth: true, ...extra });

	it('keeps its colour and picture edge to edge and narrows its content to maxWidth', () => {
		const html = renderBlockFragment(
			wide({ maxWidth: 80, backgroundColor: '#336699', backgroundImage: PICTURE })
		);
		expect(html).toMatch(
			/^<table width="100%"[^>]*background-color:#336699;background-image:url\('[^']*'\)/
		);
		expect(html).toContain('<table width="480"');
		expect(outlookWidths(wide({ maxWidth: 80 }), 'img')).toEqual([440]);
	});
});
