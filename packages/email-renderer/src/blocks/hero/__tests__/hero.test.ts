import { describe, expect, it } from 'vitest';
import type { EditorBlock } from '@owlat/shared';
import { renderBlockFragment } from '../../../renderer';

const hero = (extra: object): string =>
	renderBlockFragment({
		id: 'hero',
		type: 'hero',
		content: {
			backgroundImage: '',
			height: 300,
			mode: 'fluid-height',
			paddingTop: 30,
			paddingBottom: 20,
			items: [
				{ id: 't', type: 'text', content: { html: 'Hi', blockType: 'paragraph', fontSize: 16 } },
			],
			...extra,
		},
	} as unknown as EditorBlock);

describe('hero vertical alignment', () => {
	// A percentage height does not resolve against `min-height`, so the cell
	// that aligns the blocks needs a height of its own to have room to align in.
	it.each(['top', 'middle', 'bottom'])('gives a fluid hero room to align to the %s', (align) => {
		expect(hero({ verticalAlign: align })).toContain(
			`<td valign="${align}" style="padding:30px 24px 20px 24px;vertical-align:${align};height:250px">`
		);
	});

	it('sets no negative height when the padding is taller than the hero', () => {
		expect(hero({ height: 40 })).toContain('vertical-align:middle;height:0px">');
	});

	it('leaves a fixed-height hero to its own height', () => {
		expect(hero({ mode: 'fixed-height', verticalAlign: 'middle' })).toContain(
			'<td valign="middle" style="padding:30px 24px 20px 24px;vertical-align:middle">'
		);
	});
});
