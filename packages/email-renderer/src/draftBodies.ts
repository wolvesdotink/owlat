import type { EditorBlock } from '@owlat/shared';
import { renderBlockFragment, renderEmailHtml } from './renderer';
import { renderAmpEmail } from './amp';
import { resolvePlainText } from './plaintext';
import { isPlainMail, renderPlainMail } from './plainMail';
import { buildRenderOptions, type OrganizationRenderSettings } from './renderOptions';
import { sanitizeRawHtml } from './sanitize';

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
	/** Only for block designs that use an interactive block. */
	amp?: string;
}

export interface RenderDraftBodiesOptions extends Pick<OrganizationRenderSettings, 'assetBaseUrl'> {
	/**
	 * BCP 47 tag of the language the text is in. Sends and the preview leave it
	 * out, and the mail then names no language: nothing records one for a draft,
	 * and the interface language of its author says nothing about a mail to
	 * someone else. The stored-block corpus sets it.
	 */
	language?: string;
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
 * Resolve the final HTML + plain-text (+ optional AMP) bodies for a draft.
 *
 *   - composerMode='full': bodyBlocks holds the block document built by the
 *     @owlat/email-builder; render it through the pipeline directly. Block
 *     designs also get an AMP4Email rendering so interactive blocks (accordion,
 *     carousel) ship as a `text/x-amp-html` alternative for AMP-capable
 *     clients — but only when the design actually uses one, since otherwise the
 *     AMP body is byte-for-byte the static fallback and just inflates the
 *     message. A design of nothing but text goes out as a plain mail
 *     (`isPlainMail`).
 *   - composerMode='simple' (or unset): bodyHtml holds rich-text HTML from the
 *     in-house PostboxBasicEditor, always a plain mail. No AMP variant — the
 *     simple editor has no interactive blocks.
 */
export function renderDraftBodies(
	draft: DraftBodySource,
	options: RenderDraftBodiesOptions
): DraftBodies {
	// A draft stores no preview line, and its mail goes out in the renderer's
	// default theme.
	const renderOptions = buildRenderOptions(
		{ variableType: 'personalization', language: options.language ?? null, previewText: undefined },
		{ theme: undefined, assetBaseUrl: options.assetBaseUrl },
		{ darkMode: options.darkMode ?? false }
	);
	const wantsFull =
		draft.composerMode === 'full' ||
		(!draft.composerMode && draft.bodyBlocks && draft.bodyBlocks !== '[]');

	if (wantsFull && draft.bodyBlocks) {
		try {
			const blocks = parseDraftBlocks(draft.bodyBlocks);
			if (blocks.length > 0) {
				const html = isPlainMail(blocks)
					? renderPlainMail(
							blocks.map((block) => renderBlockFragment(block, renderOptions)).join(''),
							renderOptions
						)
					: renderEmailHtml(blocks, renderOptions);
				const text = resolvePlainText(blocks, draft.bodyText);
				const amp = blocks.some((b) => b.type === 'accordion' || b.type === 'carousel')
					? renderAmpEmail(blocks, { title: draft.subject })
					: undefined;
				return { html, text, amp };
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
		html: renderPlainMail(sanitizeRawHtml(draft.bodyHtml || ''), renderOptions),
		text: resolvePlainText([wrapped], draft.bodyText),
	};
}
