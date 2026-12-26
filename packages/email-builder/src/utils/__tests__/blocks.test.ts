import { describe, it, expect } from 'vitest';
import {
	createDefaultContent,
	createBlock,
	getBlockPadding,
	blockBoxStyle,
	getBlockBackgroundColor,
	blockSupportsBorderRadius,
	getColumnWidths,
	updateColumnsContent,
	withColumnCount,
	withPrimaryStoredImage,
} from '../blocks';
import {
	DEFAULT_BLOCK_MARGIN,
	DEFAULT_BLOCK_PADDING,
	DEFAULT_EMAIL_THEME,
} from '@owlat/shared/emailDefaults';
import { defaultMargin, defaultPadding, defaultTheme } from '../../defaults';
import type {
	TextBlockContent,
	ImageBlockContent,
	ButtonBlockContent,
	DividerBlockContent,
	ColumnsBlockContent,
	EditorBlock,
	BlockType,
} from '../../types';

describe('createDefaultContent', () => {
	it('uses custom theme for button color', () => {
		const content = createDefaultContent('button', {
			primaryColor: '#ff0000',
		}) as ButtonBlockContent;
		expect(content.backgroundColor).toBe('#ff0000');
	});
});

describe('createBlock', () => {
	it('creates unique ids', () => {
		const block1 = createBlock('text');
		const block2 = createBlock('text');
		expect(block1.id).not.toBe(block2.id);
	});

	it('creates block with correct type for each block type', () => {
		const types: BlockType[] = [
			'text',
			'image',
			'button',
			'divider',
			'spacer',
			'columns',
			'social',
			'container',
		];
		for (const type of types) {
			const block = createBlock(type);
			expect(block.type).toBe(type);
		}
	});
});

describe('withPrimaryStoredImage', () => {
	it('keeps the capability URL and durable storage ID paired for pasted images', () => {
		const content = createDefaultContent('image') as ImageBlockContent;

		expect(
			withPrimaryStoredImage(content, {
				url: 'https://capability.example/image',
				storageId: 'storage-image-1',
				mediaAssetId: 'media-image-1',
			})
		).toMatchObject({
			src: 'https://capability.example/image',
			storageId: 'storage-image-1',
			mediaAssetId: 'media-image-1',
		});
	});
});

describe('getBlockPadding', () => {
	it('returns padding from block content', () => {
		const block: EditorBlock = {
			id: 'test',
			type: 'text',
			content: {
				html: 'test',
				blockType: 'paragraph',
				fontSize: 16,
				textColor: '#000',
				paddingTop: 10,
				paddingRight: 20,
				paddingBottom: 30,
				paddingLeft: 40,
				paddingLinked: true,
			} as TextBlockContent,
		};
		const padding = getBlockPadding(block);
		expect(padding).toEqual({
			paddingTop: 10,
			paddingRight: 20,
			paddingBottom: 30,
			paddingLeft: 40,
			paddingLinked: true,
		});
	});

	it('returns defaults for missing padding values', () => {
		const block: EditorBlock = {
			id: 'test',
			type: 'text',
			content: {
				html: 'test',
				blockType: 'paragraph',
				fontSize: 16,
				textColor: '#000',
			} as TextBlockContent,
		};
		const padding = getBlockPadding(block);
		expect(padding.paddingTop).toBe(16);
		expect(padding.paddingRight).toBe(24);
		expect(padding.paddingBottom).toBe(16);
		expect(padding.paddingLeft).toBe(24);
		expect(padding.paddingLinked).toBe(false);
	});
});

describe('getBlockBackgroundColor', () => {
	it('returns transparent as default for non-button blocks', () => {
		const block: EditorBlock = {
			id: 'test',
			type: 'text',
			content: {
				html: 'test',
				blockType: 'paragraph',
				fontSize: 16,
				textColor: '#000',
			} as TextBlockContent,
		};
		expect(getBlockBackgroundColor(block)).toBe('transparent');
	});

	it('returns backgroundColor from non-button block', () => {
		const block: EditorBlock = {
			id: 'test',
			type: 'text',
			content: {
				html: 'test',
				blockType: 'paragraph',
				fontSize: 16,
				textColor: '#000',
				backgroundColor: '#ff0000',
			} as TextBlockContent,
		};
		expect(getBlockBackgroundColor(block)).toBe('#ff0000');
	});

	it('returns blockBackgroundColor for button blocks', () => {
		const block: EditorBlock = {
			id: 'test',
			type: 'button',
			content: {
				text: 'Click',
				url: 'https://',
				backgroundColor: '#c4785a',
				textColor: '#fff',
				align: 'center',
				borderRadius: 8,
				paddingX: 24,
				paddingY: 12,
				blockBackgroundColor: '#00ff00',
			} as ButtonBlockContent,
		};
		expect(getBlockBackgroundColor(block)).toBe('#00ff00');
	});

	it('returns transparent for button without blockBackgroundColor', () => {
		const block: EditorBlock = {
			id: 'test',
			type: 'button',
			content: {
				text: 'Click',
				url: 'https://',
				backgroundColor: '#c4785a',
				textColor: '#fff',
				align: 'center',
				borderRadius: 8,
				paddingX: 24,
				paddingY: 12,
			} as ButtonBlockContent,
		};
		expect(getBlockBackgroundColor(block)).toBe('transparent');
	});
});

describe('blockSupportsBorderRadius', () => {
	it('returns true for text', () => {
		expect(
			blockSupportsBorderRadius({ id: 't', type: 'text', content: {} as TextBlockContent })
		).toBe(true);
	});

	it('returns false for divider', () => {
		expect(
			blockSupportsBorderRadius({
				id: 't',
				type: 'divider',
				content: {} as DividerBlockContent,
			})
		).toBe(false);
	});
});

describe('blockBoxStyle', () => {
	const block = (content: Record<string, unknown>): EditorBlock =>
		({ id: 'b', type: 'divider', content }) as unknown as EditorBlock;

	it('fills unset sides with the shared block defaults', () => {
		expect(blockBoxStyle(block({}))).toEqual({
			paddingTop: `${DEFAULT_BLOCK_PADDING.paddingTop}px`,
			paddingRight: `${DEFAULT_BLOCK_PADDING.paddingRight}px`,
			paddingBottom: `${DEFAULT_BLOCK_PADDING.paddingBottom}px`,
			paddingLeft: `${DEFAULT_BLOCK_PADDING.paddingLeft}px`,
			marginTop: `${DEFAULT_BLOCK_MARGIN.marginTop}px`,
			marginRight: `${DEFAULT_BLOCK_MARGIN.marginRight}px`,
			marginBottom: `${DEFAULT_BLOCK_MARGIN.marginBottom}px`,
			marginLeft: `${DEFAULT_BLOCK_MARGIN.marginLeft}px`,
		});
		expect(blockBoxStyle(block({}))).toMatchObject({
			paddingTop: '16px',
			paddingLeft: '24px',
			marginTop: '0px',
		});
	});

	it('keeps explicit values, including 0', () => {
		expect(
			blockBoxStyle(
				block({
					paddingTop: 0,
					paddingRight: 5,
					paddingBottom: 7,
					paddingLeft: 9,
					marginTop: 2,
					marginRight: 0,
					marginBottom: 4,
					marginLeft: 6,
				})
			)
		).toEqual({
			paddingTop: '0px',
			paddingRight: '5px',
			paddingBottom: '7px',
			paddingLeft: '9px',
			marginTop: '2px',
			marginRight: '0px',
			marginBottom: '4px',
			marginLeft: '6px',
		});
	});
});

describe('builder defaults', () => {
	it('are the shared email defaults, not copies', () => {
		expect(defaultPadding).toBe(DEFAULT_BLOCK_PADDING);
		expect(defaultMargin).toBe(DEFAULT_BLOCK_MARGIN);
		expect(defaultTheme).toBe(DEFAULT_EMAIL_THEME);
	});
});

describe('column count and widths', () => {
	const item = (id: string) => ({
		id,
		type: 'text' as const,
		content: { html: `<p>${id}</p>` } as TextBlockContent,
	});
	const twoColumns = (): ColumnsBlockContent => ({
		columnCount: 2,
		ratio: 'equal',
		mobileStacking: true,
		columns: [[item('a')], [item('b')]],
		columnWidths: [15, 85],
	});

	it('grows the column lists to five and resets custom widths', () => {
		const next = withColumnCount(twoColumns(), 5);
		expect(next.columnCount).toBe(5);
		expect(next.columns.map((column) => column.map((i) => i.id))).toEqual([
			['a'],
			['b'],
			[],
			[],
			[],
		]);
		expect(next.columnWidths).toBeUndefined();
		expect(getColumnWidths(next.columnCount, next.ratio, next.columnWidths)).toEqual(
			Array(5).fill('20%')
		);
	});

	it('moves the items of removed columns into the last remaining column', () => {
		const five = withColumnCount(twoColumns(), 5);
		five.columns[4]!.push(item('e'));
		const next = withColumnCount(five, 1);
		expect(next.columns.map((column) => column.map((i) => i.id))).toEqual([['a', 'b', 'e']]);
	});

	it('does not change the content it was given', () => {
		const content = twoColumns();
		withColumnCount(content, 3);
		expect(content.columns).toHaveLength(2);
		expect(content.columnWidths).toEqual([15, 85]);
	});

	it('a column count write reshapes the columns', () => {
		const next = updateColumnsContent(twoColumns(), 'columnCount', 3);
		expect(next.columns).toHaveLength(3);
		expect(next.columnWidths).toBeUndefined();
	});

	it('re-selecting the current count keeps custom widths', () => {
		const next = updateColumnsContent(twoColumns(), 'columnCount', 2);
		expect(next.columnWidths).toEqual([15, 85]);
		expect(next.columns).toHaveLength(2);
	});

	it('picking a ratio preset replaces custom widths', () => {
		const next = updateColumnsContent(twoColumns(), 'ratio', 'left-wide');
		expect(next.ratio).toBe('left-wide');
		expect(next.columnWidths).toBeUndefined();
		expect(getColumnWidths(next.columnCount, next.ratio, next.columnWidths)).toEqual([
			'67%',
			'33%',
		]);
	});

	it('other writes keep custom widths', () => {
		const next = updateColumnsContent(twoColumns(), 'columnGap', 12);
		expect(next.columnGap).toBe(12);
		expect(next.columnWidths).toEqual([15, 85]);
		expect(updateColumnsContent(twoColumns(), 'columnWidths', [40, 60]).columnWidths).toEqual([
			40, 60,
		]);
	});
});
