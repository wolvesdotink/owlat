import type { EditorBlock } from '@owlat/shared';
import { splitAnswerBody } from '@owlat/shared/answerMode';
import { renderBlockFragment, renderEmailHtml } from './renderer';
import { resolvePlainText } from './plaintext';
import { withVisiblePreview } from './preheader';
import { isPlainMail, renderPlainMail } from './plainMail';
import { buildRenderOptions, type OrganizationRenderSettings } from './renderOptions';
import { authorMarkup } from './helpers/authorHtml';

/**
 * The ONE place a Postbox draft becomes wire bodies.
 *
 * Dispatch and the composer's "Preview as sent" both call it, so the sender is
 * shown what will actually leave the building, the `text/plain` alternative
 * (which terminal clients and screen readers get) included. Kept out of the
 * Node dispatch action for that reason: a preview that disagrees with the send
 * is then a bug in one shared implementation rather than a drift between two.
 *
 * Pure and runtime-agnostic (no Convex, no Node, no DOM), so the browser can
 * render exactly what the action renders.
 */

/** The draft fields the bodies are derived from — a structural subset of the row. */
export interface DraftBodySource {
	composerMode?: string;
	/** Rich-text HTML from the Simple composer. */
	bodyHtml?: string;
	/** Serialized EditorBlock[] from the full block designer. */
	bodyBlocks?: string;
	/** The author's manual text/plain override, when they wrote one. */
	bodyText?: string;
	subject?: string;
}

export interface DraftBodies {
	html: string;
	text: string;
}

export interface RenderDraftBodiesOptions extends Pick<OrganizationRenderSettings, 'assetBaseUrl'> {
	/**
	 * BCP 47 tag of the language the text is in. Sends and the preview leave it
	 * out, and the mail then names no language: nothing records one for a draft,
	 * and the interface language of its author says nothing about a mail to
	 * someone else. The stored-block corpus sets it.
	 */
	language?: string;
	/**
	 * The brand kit's light-only setting (`EmailTheme.isLightOnly`). It applies to a
	 * design. A plain mail has no dark styles and leaves the look to the client.
	 */
	isLightOnly: boolean;
	/** Render the dark-mode variant (the composer preview's third pane). */
	darkMode?: boolean;
	/**
	 * Called when `bodyBlocks` will not parse, just before falling back to
	 * `bodyHtml`. Dispatch logs it; the preview ignores it.
	 */
	onBlockParseError?: (err: unknown) => void;
}

/**
 * The Blocks a draft's `bodyBlocks` holds. Throws when it is not JSON or not a
 * list of Blocks, so the caller reports it and falls back to `bodyHtml`.
 *
 * Each entry needs a string `type` and an object `content`: the renderer
 * dispatches on the one and every block module reads its fields off the other.
 * The type is not checked against the registry (a plugin Block is rendered by
 * its own module, and a type nothing renders comes out empty), the id may be
 * missing (the renderer fills it), and what a block module reads inside
 * `content` stays that module's to check.
 */
function parseDraftBlocks(json: string): EditorBlock[] {
	const parsed: unknown = JSON.parse(json);
	if (!Array.isArray(parsed)) throw new TypeError('bodyBlocks is not a list of Blocks');
	if (!parsed.every(isRenderableBlock)) {
		throw new TypeError('bodyBlocks holds an entry that is not a Block');
	}
	return parsed;
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRenderableBlock(value: unknown): value is EditorBlock {
	return isObject(value) && typeof value['type'] === 'string' && isObject(value['content']);
}

/**
 * What follows a design (signature, quoted or forwarded mail) as its last Block.
 *
 * The background is its own, so it stays light in dark mode: a quoted mail
 * brings colours chosen for a light page, and the design's forced dark text
 * colour would make parts of it unreadable.
 */
function tailBlock(html: string): EditorBlock {
	return {
		id: 'postbox-tail',
		type: 'text',
		content: {
			html,
			blockType: 'paragraph',
			fontSize: 16,
			textColor: '#374151',
			lineHeight: 1.5,
			backgroundColor: '#ffffff',
		},
	};
}

/**
 * Resolve the final HTML + plain-text bodies for a draft.
 *
 *   - composerMode='full': bodyBlocks holds the block document built by the
 *     @owlat/email-builder; render it through the pipeline directly. A design
 *     of nothing but text goes out as a plain mail (`isPlainMail`). The
 *     signature and the quoted or forwarded mail are not part of the design:
 *     they are the tail of bodyHtml and follow it (`tailBlock`).
 *   - composerMode='simple' (or unset): bodyHtml holds rich-text HTML from the
 *     in-house PostboxBasicEditor, always a plain mail.
 */
export function renderDraftBodies(
	draft: DraftBodySource,
	options: RenderDraftBodiesOptions
): DraftBodies {
	// A draft stores no preview line, and its mail goes out in the renderer's
	// default theme.
	const renderOptions = buildRenderOptions(
		{
			variableType: 'personalization',
			language: options.language ?? null,
			previewText: undefined,
			isLightOnly: undefined,
		},
		{ theme: undefined, assetBaseUrl: options.assetBaseUrl },
		{ darkMode: options.darkMode ?? false, title: draft.subject }
	);
	const wantsFull =
		draft.composerMode === 'full' ||
		(!draft.composerMode && draft.bodyBlocks && draft.bodyBlocks !== '[]');

	if (wantsFull && draft.bodyBlocks) {
		try {
			const blocks = parseDraftBlocks(draft.bodyBlocks);
			if (blocks.length > 0) {
				const { tail } = splitAnswerBody(draft.bodyHtml ?? '');
				const all = tail ? [...blocks, tailBlock(tail)] : blocks;
				const html = isPlainMail(blocks)
					? renderPlainMail(
							blocks.map((block) => renderBlockFragment(block, renderOptions)).join('') +
								authorMarkup(tail),
							renderOptions
						)
					: withVisiblePreview(
							renderEmailHtml(all, { ...renderOptions, isLightOnly: options.isLightOnly })
						);
				const text = resolvePlainText(all, draft.bodyText);
				return { html, text };
			}
		} catch (err) {
			options.onBlockParseError?.(err);
		}
	}

	// Simple mode (or an empty designer). The plain text is derived from blocks,
	// so it reads bodyHtml as a single text block.
	const wrapped: EditorBlock = {
		id: 'postbox-body',
		type: 'text',
		content: { html: draft.bodyHtml || '' },
	} as unknown as EditorBlock;
	return {
		html: renderPlainMail(authorMarkup(draft.bodyHtml || ''), renderOptions),
		text: resolvePlainText([wrapped], draft.bodyText),
	};
}
