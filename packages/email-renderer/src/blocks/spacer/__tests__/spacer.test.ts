import { describe, it, expect } from 'vitest';
import { spacerModule } from '../index';
import type { RenderArgs } from '../../_module';
import type { RenderContext } from '../../../types';
import type { EditorBlock, SpacerBlockContent } from '@owlat/shared';
import { DEFAULT_BLOCK_PADDING } from '@owlat/shared/emailDefaults';
import { renderBlockFragment } from '../../../renderer';

const ctx = {} as RenderContext;
const args = (content: SpacerBlockContent): RenderArgs<'spacer'> => ({
	block: { id: 'b1', type: 'spacer', content },
	content,
	ctx,
	width: 600,
	placement: 'root',
	walk: () => '',
});

describe('spacerModule.html', () => {
	it('renders spacer with correct height', () => {
		const result = spacerModule.html(args({ height: 40 }));
		expect(result).toContain('height:40px');
		expect(result).toContain('line-height:40px');
		expect(result).toContain('font-size:1px');
		expect(result).toContain('&nbsp;');
	});

	it('includes mso-height-rule:exactly', () => {
		const result = spacerModule.html(args({ height: 20 }));
		expect(result).toContain('mso-height-rule:exactly');
	});

	it('renders identically at column placement (no extra wrapping)', () => {
		const rootResult = spacerModule.html(args({ height: 40 }));
		const colResult = spacerModule.html({ ...args({ height: 40 }), placement: 'column' });
		expect(rootResult).toBe(colResult);
	});
});

describe('spacerModule.plaintext', () => {
	it('returns empty string (visual block only)', () => {
		expect(
			spacerModule.plaintext!({ block: {} as never, content: {} as never, walk: () => '' })
		).toBe('');
	});
});

describe('spacerModule.amp', () => {
	it('emits a height-styled div', () => {
		const result = spacerModule.amp!({
			block: { id: 'b', type: 'spacer', content: { height: 25 } },
			content: { height: 25 },
			walk: () => '',
		});
		expect(result).toContain('height:25px');
	});
});

describe('spacer height in the email', () => {
	const spacer = (content: Partial<SpacerBlockContent>): EditorBlock => ({
		id: 'gap',
		type: 'spacer',
		content: { height: 20, ...content },
	});
	const sectionPadding = (block: EditorBlock) =>
		/data-block-id="gap"><tr><td style="padding:([^;"]*)/.exec(renderBlockFragment(block))?.[1];

	it('adds no section padding of its own', () => {
		expect(sectionPadding(spacer({}))).toBe('0px 0px 0px 0px');
	});

	it('reads the padding the editor writes into every new block as not set', () => {
		expect(sectionPadding(spacer(DEFAULT_BLOCK_PADDING))).toBe('0px 0px 0px 0px');
	});

	it('draws padding the author set, and nothing on the sides left unset', () => {
		expect(sectionPadding(spacer({ paddingTop: 10 }))).toBe('10px 0px 0px 0px');
		expect(sectionPadding(spacer({ ...DEFAULT_BLOCK_PADDING, paddingTop: 0 }))).toBe(
			'0px 24px 16px 24px'
		);
	});

	it('gives Outlook an exact pixel height', () => {
		const html = renderBlockFragment(spacer({ height: 4 }));
		expect(html).toContain('<td height="4" style="height:4px;mso-height-rule:exactly;');
		expect(html).toContain('line-height:4px;mso-line-height-rule:exactly');
	});

	it('draws the padding and background of a nested spacer, but not the editor default', () => {
		const nested = (content: Partial<SpacerBlockContent>) =>
			spacerModule.html({ ...args({ height: 20, ...content }), placement: 'container' });
		const plain = nested({});
		expect(nested(DEFAULT_BLOCK_PADDING)).toBe(plain);
		expect(nested({ paddingTop: 16, paddingBottom: 16 })).toContain('padding:16px 0px 16px 0px');
		expect(nested({ backgroundColor: '#eeeeee' })).toContain('background-color:#eeeeee');
		expect(nested({ backgroundColor: '#eeeeee' })).toContain('padding:0px 0px 0px 0px');
	});
});
