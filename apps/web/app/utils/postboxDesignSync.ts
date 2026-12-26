/**
 * Keeps the composer's design and its message body in step.
 *
 * The body is a written part and a tail (signature, quoted or forwarded mail).
 * The tail is never part of the design: it is foreign HTML that has to reach the
 * recipient as it is, so it stays in the body, is shown below the builder and is
 * appended when the mail is rendered (`renderDraftBodies`). The written part and
 * the blocks hold the same words, and this module moves changes between them:
 *
 *  - blocks → body: the written part is rewritten from the blocks, marked as the
 *    design's (`postboxDesignBody`);
 *  - body → blocks: text the design did not write goes into it. That is what was
 *    written before the design was opened, a share link added at the end, and an
 *    AI draft that replaces the written text or is taken back out.
 *
 * Loaded with the builder, never by the composer itself.
 */
// Types only: the designer loads the builder on its own, and imports this module.
import type { EditorBlock, TextBlockContent } from '@owlat/email-builder';
import { renderPlainText, sanitizeEditorHtml } from '@owlat/email-renderer';
import { aiTextToHtml, splitAnswerBody } from '@owlat/shared/answerMode';
import { resolveInlineImageSrcs } from '@owlat/shared/inlineImages';
import { composeRandomId } from '~/composables/postbox/usePostboxComposeNav';
import { INLINE_CONTENT_ID_SUFFIX } from './postboxInlineImageSrc';
import { isDesignText, markDesignText } from './postboxDesignBody';

/**
 * The Block that holds the text written outside the design. A fixed id, so text
 * that replaces it later finds it, also after the draft was reopened.
 */
const WRITTEN_BLOCK_ID = 'postbox-written';

/** The content of a new text Block in the builder, without its text. */
export const TEXT_LOOK = {
	blockType: 'paragraph',
	fontSize: 16,
	textColor: '#374151',
	lineHeight: 1.5,
	paddingTop: 16,
	paddingRight: 24,
	paddingBottom: 16,
	paddingLeft: 24,
	paddingLinked: false,
	marginTop: 0,
	marginRight: 0,
	marginBottom: 0,
	marginLeft: 0,
} satisfies Omit<TextBlockContent, 'html'>;

const CID_IMAGE = /(<img\b[^>]*?)\ssrc="cid:([^"]+)"/gi;
const DIV_OPEN = /<div\b[^>]*>/gi;
const BLOCK_START = /^\s*<(?:p|div|ul|ol|h[1-6]|blockquote|table|pre)\b/i;

function textBlock(html: string, id?: string): EditorBlock {
	return {
		id: id ?? `postbox-text-${composeRandomId()}`,
		type: 'text',
		content: {
			...TEXT_LOOK,
			// A pasted picture is named by its part, as in the mail that goes out.
			html: sanitizeEditorHtml(resolveInlineImageSrcs(html, (cid) => `cid:${cid}`)),
		},
	};
}

/** Whether there is anything to see in a piece of the body. */
function hasContent(html: string): boolean {
	if (/<(?:img|hr)\b/i.test(html)) return true;
	return renderPlainText([textBlock(html)]) !== '';
}

/**
 * The pasted pictures inside a layout Block. The send leaves out an inline part
 * the body does not name.
 */
function nestedPictures(block: EditorBlock): string {
	const cids = new Set(
		[...JSON.stringify(block.content).matchAll(/cid:([^"\\]+)/g)].map((match) => match[1]!)
	);
	return [...cids]
		.filter((cid) => cid.endsWith(INLINE_CONTENT_ID_SUFFIX))
		.map((cid) => `<p><img data-inline-cid="${cid}"></p>`)
		.join('');
}

/** The words of one Block as plain writing holds them. */
function blockText(block: EditorBlock): string {
	if (block.type !== 'text') {
		return `${aiTextToHtml(renderPlainText([block]))}${nestedPictures(block)}`;
	}
	const { html = '', blockType } = block.content as { html?: string; blockType?: string };
	if (!html) return '';
	const text = html
		.replace(CID_IMAGE, (image: string, start: string, cid: string) =>
			cid.endsWith(INLINE_CONTENT_ID_SUFFIX) ? `${start} data-inline-cid="${cid}"` : image
		)
		// A quote pasted into the design is the design's: the body's tail starts at
		// the first of these.
		.replace(DIV_OPEN, (tag) =>
			tag.replace(/\bgmail_quote\b/g, '').replace(/\sdata-postbox-signature(?:="[^"]*")?/g, '')
		);
	if (blockType && blockType !== 'paragraph') return `<${blockType}>${text}</${blockType}>`;
	return BLOCK_START.test(text) ? text : `<div>${text}</div>`;
}

function designText(blocks: readonly EditorBlock[]): string {
	return markDesignText(blocks.map(blockText).join(''));
}

/** Whether plain writing can hold all of a design: nothing but text in its default look. */
export function isPlainDesign(blocks: readonly EditorBlock[]): boolean {
	const plain: Record<string, unknown> = TEXT_LOOK;
	return blocks.every(
		(block) =>
			block.type === 'text' &&
			Object.entries(block.content).every(
				([name, value]) =>
					name === 'html' || name === 'blockType' || value === undefined || value === plain[name]
			)
	);
}

export interface DesignBody {
	blocks: EditorBlock[];
	bodyHtml: string;
}

/**
 * One open design. The returned function takes the blocks and the body as they
 * are and gives both back in step; what needed no change comes back identical.
 */
export function createDesignSync(): (current: DesignBody) => DesignBody {
	/** The written part this design last wrote; null until the first call. */
	let own: string | null = null;
	/** The design as it was before text from outside replaced the written text. */
	let replaced: { fresh: string; blocks: EditorBlock[] } | null = null;

	function takeIn(fresh: string, blocks: EditorBlock[]): EditorBlock[] {
		if (replaced?.fresh === fresh) {
			const { blocks: before } = replaced;
			replaced = null;
			return before;
		}
		if (own && fresh.startsWith(own)) {
			const added = fresh.slice(own.length);
			return hasContent(added) ? [...blocks, textBlock(added)] : blocks;
		}
		if (isDesignText(fresh)) return blocks;
		if (own !== null) replaced ??= { fresh: own, blocks };
		const held = blocks.find((block) => block.id === WRITTEN_BLOCK_ID);
		if (!hasContent(fresh)) {
			return own !== null && held ? blocks.filter((block) => block !== held) : blocks;
		}
		const written = textBlock(fresh, WRITTEN_BLOCK_ID);
		return held ? blocks.map((block) => (block === held ? written : block)) : [written, ...blocks];
	}

	return ({ blocks, bodyHtml }) => {
		const { fresh, tail } = splitAnswerBody(bodyHtml);
		const next = fresh === own ? blocks : takeIn(fresh, blocks);
		own = designText(next);
		return { blocks: next, bodyHtml: own === fresh ? bodyHtml : `${own}${tail}` };
	};
}
