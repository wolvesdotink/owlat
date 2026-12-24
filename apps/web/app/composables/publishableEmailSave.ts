import type { EditorBlock } from '@owlat/email-builder';
import { plainClone } from '@owlat/email-builder/plain-clone';
import { mergeTranslationIntoItem, type BlockLikeItem } from '@owlat/api/translationMerge';
import { EMAIL_RENDERER_VERSION } from '@owlat/email-renderer/version';
import { requireTranslationOverlays } from '~/utils/translationOverlays';
import { useEmailHtmlRendering, type SharedRenderOptions } from './useEmailHtmlRendering';

/**
 * Publishable-email save — the app-side helper shared by the Email template and
 * Transactional email editors (the two surfaces whose `save()` renders HTML,
 * builds translations, derives `linkedBlockIds`, and writes a publishable
 * lifecycle). Kept out of the Email editor bridge so the bridge stays
 * envelope-agnostic — the Saved block editor renders nothing.
 *
 * Every persisted representation — the block JSON, the default HTML, each
 * language's HTML and the text/plain body — is derived from ONE frozen copy of
 * the draft plus the translation overlays of the row the draft was built on, and
 * written in ONE mutation that names that row's revision. Translations rendered
 * from the persisted content and patched in by a second write would leave new
 * blocks beside stale translated HTML when the second write fails, and would
 * leak edits typed while translations load into the payload.
 */

/** The editable fields, read from the editor refs when the save starts. */
export interface PublishableEmailDraft {
	name: string;
	subject: string;
	/** The inbox preview line, for the rendered HTML; the write stores it separately. */
	previewText: string | undefined;
	blocks: EditorBlock[];
	/** The author's manual text/plain body, or '' to ship the generated one. */
	plainTextOverride: string;
}

/** The server row the draft was built on. */
export interface PublishableEmailBase {
	/** The email's supported languages (translations are built for all but the default). */
	supportedLanguages: string[];
	/** The default language, excluded from the translation set. */
	defaultLanguage: string;
	/** The row's `translations` blob: per-language text overlays keyed by block id. */
	translations: string | undefined;
	/** The row's editor-content revision; the backend rejects the write if it moved. */
	revision: number | undefined;
}

/** The single write: everything the surface's update mutation needs. */
export interface PublishableEmailPayload {
	name: string;
	subject: string;
	content: string;
	htmlContent: string;
	htmlTranslations: string;
	/** The renderer version that produced `htmlContent` and `htmlTranslations`. */
	rendererVersion: number;
	linkedBlockIds: string[];
	plainTextContent: string;
	plainTextOverride: string;
	expectedContentRevision: number | undefined;
}

export interface PublishableEmailSaveArgs {
	draft: PublishableEmailDraft;
	base: PublishableEmailBase;
	/** What the default render and every translation share. */
	renderOptions: SharedRenderOptions;
	/**
	 * Persist the payload. Throw on failure so the editor stays dirty; resolve
	 * with the revision the write stored.
	 */
	commit: (payload: PublishableEmailPayload) => Promise<number>;
}

/** Derive the deduplicated saved-block ids referenced by the canvas blocks. */
function deriveLinkedBlockIds(blocks: EditorBlock[]): string[] {
	return [
		...new Set(
			blocks.filter((block) => block.savedBlockRef).map((block) => block.savedBlockRef!.blockId)
		),
	];
}

/**
 * Build the whole payload synchronously from the draft. Nothing here awaits, so
 * the payload cannot pick up an edit made after the save started.
 */
function buildPublishableEmailPayload(
	draft: PublishableEmailDraft,
	base: PublishableEmailBase,
	renderOptions: SharedRenderOptions
): PublishableEmailPayload {
	const { renderBlocksToHtml, renderBlocksToPlainText } = useEmailHtmlRendering();

	// The editor refs are shared with the live canvas, which mutates them in
	// place; one plain copy, taken synchronously, is the snapshot the stored
	// JSON and everything below are derived from.
	const blocks = plainClone(draft.blocks);
	const content = JSON.stringify(blocks);
	const plainTextOverride = draft.plainTextOverride;

	// Each language overlays its text onto THIS draft's structure, the same
	// merge the backend's getForLanguage applies. A language without an overlay
	// falls back to the default content and subject, as it does there.
	// Unreadable overlays throw here, before anything is committed: rendering
	// the languages without them would store default text as their HTML.
	const overlays = requireTranslationOverlays(base.translations);
	const htmlTranslations: Record<string, { htmlContent: string; subject: string }> = {};
	for (const language of base.supportedLanguages) {
		if (language === base.defaultLanguage) continue;
		const overlay = overlays[language];
		const languageBlocks = overlay
			? (blocks as unknown as BlockLikeItem[]).map((block) =>
					mergeTranslationIntoItem(block, overlay.blocks ?? {})
				)
			: blocks;
		htmlTranslations[language] = {
			htmlContent: renderBlocksToHtml(languageBlocks as unknown as EditorBlock[], {
				...renderOptions,
				language,
				previewText: overlay?.previewText || draft.previewText,
			}),
			subject: overlay?.subject ?? draft.subject,
		};
	}

	return {
		name: draft.name,
		subject: draft.subject,
		content,
		htmlContent: renderBlocksToHtml(blocks, {
			...renderOptions,
			language: base.defaultLanguage,
			previewText: draft.previewText,
		}),
		htmlTranslations: JSON.stringify(htmlTranslations),
		rendererVersion: EMAIL_RENDERER_VERSION,
		linkedBlockIds: deriveLinkedBlockIds(blocks),
		plainTextContent: renderBlocksToPlainText(blocks, plainTextOverride),
		plainTextOverride,
		expectedContentRevision: base.revision,
	};
}

/**
 * Whether a draft built on `base` can be saved over `latest` (the editor
 * bridge's `canKeepDraft`). Changing the default language swaps the row's
 * blocks and subject for another language's text, so a draft of the old
 * default saved over it would put one language's text under another's name.
 */
export function sameDefaultLanguage(
	base: { defaultLanguage?: string },
	latest: { defaultLanguage?: string }
): boolean {
	return (base.defaultLanguage ?? 'en') === (latest.defaultLanguage ?? 'en');
}

/** Build the payload and commit it; resolves with the revision the write stored. */
export async function publishableEmailSave(args: PublishableEmailSaveArgs): Promise<number> {
	return await args.commit(buildPublishableEmailPayload(args.draft, args.base, args.renderOptions));
}
