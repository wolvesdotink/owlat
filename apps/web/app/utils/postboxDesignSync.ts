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
 *    AI draft that replaces the written text or is taken back out. A copy of the
 *    draft that brings its own blocks is left as it is.
 *
 * Part of the composer, which already loads the renderer to preview what is sent.
 */
// Types only: the builder is loaded when a design opens, not with the composer.
import type { EditorBlock, TextBlockContent } from '@owlat/email-builder';
import { toRaw } from 'vue';
import { parseStoredBlocks } from '@owlat/email-builder/stored-blocks';
import { renderPlainText, sanitizeEditorHtml } from '@owlat/email-renderer';
import { aiTextToHtml, splitAnswerBody } from '@owlat/shared/answerMode';
import { resolveInlineImageSrcs } from '@owlat/shared/inlineImages';
import { composeRandomId } from '~/composables/postbox/usePostboxComposeNav';
import { INLINE_CONTENT_ID_SUFFIX } from './postboxInlineImageSrc';
import {
	afterDesignText,
	isDesignText,
	markDesignText,
	markPlaceholder,
	unmarkDesignText,
} from './postboxDesignBody';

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
const DIV_OPEN = /<div[^>]*/gi;
/** A line of the text part that stands for a picture or a rule. */
const PLACEHOLDER_LINE = /^(?:\[Image(?: \d+)?(?:: .*)?\](?: \(.*\))?|-{3,})$/;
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

/** The words of a layout Block; what stands for a picture or a rule is marked. */
function layoutText(block: EditorBlock): string {
	let html = '';
	let words: string[] = [];
	for (const line of renderPlainText([block]).split('\n')) {
		if (!PLACEHOLDER_LINE.test(line.trim())) {
			words.push(line);
			continue;
		}
		html += aiTextToHtml(words.join('\n')) + markPlaceholder(aiTextToHtml(line));
		words = [];
	}
	return `${html}${aiTextToHtml(words.join('\n'))}${nestedPictures(block)}`;
}

/** The words of one Block as plain writing holds them. */
function blockText(block: EditorBlock): string {
	if (block.type !== 'text') return layoutText(block);
	const { html = '', blockType } = block.content as { html?: string; blockType?: string };
	if (!html) return '';
	const text = html
		.replace(CID_IMAGE, (image: string, start: string, cid: string) =>
			cid.endsWith(INLINE_CONTENT_ID_SUFFIX) ? `${start} data-inline-cid="${cid}"` : image
		)
		// A quote or signature pasted into the design is the design's. These names,
		// anywhere in a tag, are where `splitAnswerBody` starts the tail, and text
		// taken for the tail would be written again on every pass.
		.replace(DIV_OPEN, (tag) =>
			tag
				.replace(/gmail_quote/gi, 'gmail-quote')
				.replace(/data-postbox-signature/gi, 'data-signature')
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

function copyOf(blocks: readonly EditorBlock[]): EditorBlock[] {
	return parseStoredBlocks(JSON.stringify(blocks));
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
	/** The blocks it was written from. */
	let ownBlocks: EditorBlock[] = [];
	/**
	 * The designs that text from outside replaced, by their written part. Putting
	 * that text back (Discard on an AI draft) brings the whole design back. Copies,
	 * because the builder changes the blocks it holds in place.
	 */
	const replaced = new Map<string, EditorBlock[]>();

	function takeIn(fresh: string, blocks: EditorBlock[]): EditorBlock[] {
		// Blocks that changed as well are a copy of the draft, whose marked text
		// says what they say. On the first call the saved blocks are such a copy.
		const isCopy = own === null || toRaw(blocks) !== toRaw(ownBlocks);
		if (isDesignText(fresh) && blocks.length > 0 && (isCopy || (own && fresh.startsWith(own)))) {
			const added = afterDesignText(fresh);
			return hasContent(added) ? [...blocks, textBlock(added)] : blocks;
		}
		const earlier = isCopy ? undefined : replaced.get(fresh);
		if (own !== null) replaced.set(own, copyOf(ownBlocks));
		else if (blocks.length > 0) replaced.set(designText(blocks), copyOf(blocks));
		if (earlier) {
			replaced.delete(fresh);
			return earlier;
		}

		const held = blocks.find((block) => block.id === WRITTEN_BLOCK_ID);
		const text = unmarkDesignText(fresh);
		if (!hasContent(text)) {
			return held && !isCopy ? blocks.filter((block) => block !== held) : blocks;
		}
		const written = textBlock(text, WRITTEN_BLOCK_ID);
		return held ? blocks.map((block) => (block === held ? written : block)) : [written, ...blocks];
	}

	return ({ blocks, bodyHtml }) => {
		const { fresh, tail } = splitAnswerBody(bodyHtml);
		const next = fresh === own ? blocks : takeIn(fresh, blocks);
		own = designText(next);
		ownBlocks = next;
		return { blocks: next, bodyHtml: own === fresh ? bodyHtml : `${own}${tail}` };
	};
}
