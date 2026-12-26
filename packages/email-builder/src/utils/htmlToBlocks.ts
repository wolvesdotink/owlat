import type {
	BlockType,
	EditorBlock,
	EmailTheme,
	ImageBlockContent,
	TableBlockContent,
	TextBlockContent,
} from '../types';
import { normalizePastedHtml } from '@owlat/ui/utils/pastedHtml';
import { createBlock } from './blocks';
import { pastedHostImages, type ImageUrl } from './hostImages';
import { editorHtmlOf } from './textClipboard';
import { sanitizeEditorHtml } from '@owlat/email-renderer';

/** Heading tag → blockType + default fontSize */
const HEADING_FONT_SIZE = { h1: 32, h2: 24, h3: 20 } as const;

/**
 * Convert HTML pasted onto the canvas into Blocks: one per paragraph, heading,
 * list, picture and table.
 */
export function htmlToBlocks(
	html: string,
	theme?: EmailTheme,
	imageUrl?: ImageUrl
): { blocks: EditorBlock[]; droppedImages: number } {
	if (typeof DOMParser === 'undefined') return { blocks: [], droppedImages: 0 };

	const own = editorHtmlOf(html);
	if (own !== null) {
		const text = pastedHostImages(own, html, imageUrl);
		return { blocks: [textBlock(text, 'paragraph', theme)], droppedImages: 0 };
	}

	const pasted = normalizePastedHtml(html, 'blocks');
	const { body } = new DOMParser().parseFromString(
		pastedHostImages(pasted.html, html, imageUrl),
		'text/html'
	);
	return {
		blocks: Array.from(body.children, (el) => toBlock(el, theme)),
		droppedImages: pasted.droppedImages,
	};
}

/** One element of the flat list `normalizePastedHtml` writes for the canvas. */
function toBlock(el: Element, theme?: EmailTheme): EditorBlock {
	const tag = el.localName;
	switch (tag) {
		case 'h1':
		case 'h2':
		case 'h3':
			return textBlock(el.innerHTML, tag, theme);
		case 'ul':
		case 'ol':
			return textBlock(el.outerHTML, 'paragraph', theme);
		case 'hr':
			return createBlock('divider', theme);
		case 'br':
			return createBlock('spacer', theme);
		case 'img':
			return blockWith<ImageBlockContent>('image', theme, {
				src: el.getAttribute('src') ?? '',
				alt: el.getAttribute('alt') ?? '',
			});
		case 'table': {
			const [headers = [], ...rows] = Array.from(el.querySelectorAll('tr'), (row) =>
				Array.from(row.children, (cell) => cell.textContent ?? '')
			);
			return blockWith<TableBlockContent>('table', theme, { headers, rows });
		}
		default:
			return textBlock(el.innerHTML, 'paragraph', theme);
	}
}

function textBlock(
	html: string,
	blockType: TextBlockContent['blockType'],
	theme?: EmailTheme
): EditorBlock {
	return blockWith<TextBlockContent>('text', theme, {
		html: sanitizeEditorHtml(html),
		blockType,
		...(blockType === 'paragraph' ? {} : { fontSize: HEADING_FONT_SIZE[blockType] }),
	});
}

function blockWith<C>(type: BlockType, theme: EmailTheme | undefined, content: Partial<C>) {
	const block = createBlock(type, theme);
	return { ...block, content: { ...block.content, ...content } } as EditorBlock;
}
