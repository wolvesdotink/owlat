/**
 * Rendering a publishable email (`emailTemplates`, `transactionalEmails`) on
 * the server: the default-language HTML, each translation's HTML and the
 * text/plain body, all from the stored (sanitized) blocks and overlays. The
 * editor save, publish, duplicate, translation writes (lib/publishableEmail.ts)
 * and the saved-block rerender (emailBlocks/rendering.ts) all render here.
 */

import {
	buildRenderOptions,
	moduleFor,
	renderEmailHtml,
	renderPlainText,
	type EmailRenderSource,
	type OrganizationRenderSettings,
	type RenderOptionExtras,
} from '@owlat/email-renderer';
import type { EmailTheme } from '@owlat/shared';
import type { BlockTreeNode } from '@owlat/shared/blockTree';
import { brandKitEmailTheme, resolveBrandKitDesign } from '@owlat/shared/brandKit';
import { emailFontUrls } from '@owlat/shared/emailFonts';
import type { QueryCtx } from '../_generated/server';
import { throwInvalidInput } from '../_utils/errors';
import { parseContentBlocks } from '../emailBlocks/consumers';
import {
	mergeTranslationIntoItem,
	type BlockLikeItem,
	type TranslatableBlockContent,
} from '../emailTemplates/translationMerge';
import { decodeStoredTranslations, type HtmlTranslation } from './emailJson';
import { getOptional } from './env';
import { CURRENT_RENDERER_VERSION } from './constants';
import { UNSTAMPED_RENDERER_VERSION } from './rendererVersion';

/** Templates personalize per contact; transactional emails interpolate data. */
export type PublishableEmailVariableType = 'personalization' | 'data';

/** The columns a render reads. */
export type RenderablePublishableEmail = {
	content: string;
	subject: string;
	/**
	 * The inbox preview line, rendered as the hidden preheader at the top of the
	 * body. Its `{{name}}` tokens stay in the stored HTML, escaped like a block's,
	 * so the send personalizes them with the body and the missing-variable check
	 * and the content scan read them there. Never part of the text/plain body.
	 */
	previewText?: string;
	/** Without dark-mode styles, or with them; absent, as the brand kit says. */
	isLightOnly?: boolean;
	translations?: string;
	supportedLanguages?: string[];
	defaultLanguage?: string;
	/** Author's hand-written text/plain body — never overwritten by a render. */
	plainTextOverride?: string;
};

export interface RenderedPublishableEmail {
	html: string;
	htmlTranslations: string | undefined;
	/** Regenerated text/plain body; absent when the author wrote their own. */
	plainTextContent: string | undefined;
}

/**
 * What a server render takes from the organisation. HTML rendered here reaches
 * mail clients, so the renderer's own assets (the social block's default icons)
 * load from the web app's public origin. A changed SITE_URL reaches a stored
 * row only when it is rendered again.
 */
export function organizationRenderSettings(
	theme: EmailTheme | undefined
): OrganizationRenderSettings {
	return { theme, assetBaseUrl: getOptional('SITE_URL') };
}

/**
 * The options that render the HTML a row stores. A transactional email's
 * conditions and repeats depend on the data each request sends, so they stay in
 * the stored body as regions the send resolves (`@owlat/shared/sendRegions`). A
 * template's are decided by the render.
 */
export function storedRenderOptions(
	blocks: readonly BlockTreeNode[],
	email: EmailRenderSource,
	theme: EmailTheme | undefined,
	extras: Omit<RenderOptionExtras, 'sendTimeBlockLogic' | 'fontUrls'> = {}
) {
	return buildRenderOptions(email, organizationRenderSettings(theme), {
		...extras,
		fontUrls: emailFontUrls(blocks, theme),
		sendTimeBlockLogic: email.variableType === 'data',
	});
}

/**
 * Overlay a language's translated text onto the default-language blocks. Falls
 * back to the unmerged blocks if the translation has no per-block map.
 */
function mergeTranslatedBlocks(
	defaultBlocks: BlockLikeItem[],
	translationBlocks: Record<string, TranslatableBlockContent> | undefined
): BlockLikeItem[] {
	if (!translationBlocks) return defaultBlocks;
	return defaultBlocks.map((block) => mergeTranslationIntoItem(block, translationBlocks));
}

/**
 * Render a publishable email row: the default-language body, then each
 * supported language's translated text overlaid onto the default block
 * structure, exactly as `getForLanguage` merges at save time. The two tables
 * differ only by `variableType`.
 *
 * Cost: one full render per language with an overlay, plus the default, and
 * every render walks every block. The editor save, publish and duplicate run
 * this inside a mutation, so a large template translated into many languages
 * spends that many renders of the mutation's execution budget. Measured on the
 * seed fixtures repeated to 200 blocks, one render took about 13 ms (Bun, warm
 * JIT; the Convex isolate is slower cold). There is no cap on
 * `supportedLanguages`; if very large multi-language templates start to time
 * out, cap the languages or move the translation renders to the rerender pool.
 */
export function renderPublishableEmail(
	row: RenderablePublishableEmail,
	variableType: PublishableEmailVariableType,
	theme: EmailTheme | undefined
): RenderedPublishableEmail {
	const blocks = parseContentBlocks(row.content);
	const options = storedRenderOptions(
		blocks as BlockTreeNode[],
		{
			variableType,
			language: row.defaultLanguage,
			previewText: row.previewText,
			isLightOnly: row.isLightOnly,
		},
		theme
	);
	const html = renderEmailHtml(blocks as Parameters<typeof renderEmailHtml>[0], options);
	// The text/plain body tracks the blocks exactly as the html does — EXCEPT
	// when the author wrote their own, which a render must not clobber.
	const plainTextContent = row.plainTextOverride?.trim()
		? undefined
		: renderPlainText(blocks as Parameters<typeof renderPlainText>[0], options);

	let htmlTranslations: string | undefined;
	// Overlays that do not decode are skipped, and so are the translated renders
	// when one of them throws: the default-language render still proceeds.
	const translations = row.translations ? decodeStoredTranslations(row.translations) : undefined;
	if (translations?.ok && row.supportedLanguages?.length) {
		const translationsObj: Record<string, HtmlTranslation> = {};
		try {
			for (const lang of row.supportedLanguages) {
				if (lang === row.defaultLanguage) continue;
				const langTranslation = translations.value[lang];
				if (!langTranslation) continue;

				const translatedBlocks = mergeTranslatedBlocks(
					blocks as BlockLikeItem[],
					langTranslation.blocks
				);
				translationsObj[lang] = {
					htmlContent: renderEmailHtml(
						translatedBlocks as unknown as Parameters<typeof renderEmailHtml>[0],
						storedRenderOptions(
							blocks as BlockTreeNode[],
							{
								variableType,
								language: lang,
								// A language without its own preview text keeps the default's; the
								// settings page stores an empty field as '', so that counts as none.
								previewText: langTranslation.previewText || row.previewText,
								isLightOnly: row.isLightOnly,
							},
							theme
						)
					),
					subject: langTranslation.subject ?? row.subject,
				};
			}
		} catch {
			// Skip the translated renders, as for an unreadable overlay.
		}

		if (Object.keys(translationsObj).length > 0) {
			htmlTranslations = JSON.stringify(translationsObj);
		}
	}

	return { html, htmlTranslations, plainTextContent };
}

/**
 * `renderPublishableEmail` for a mutation: a row whose blocks the renderer
 * cannot handle is refused as invalid input instead of failing the write with
 * an internal error. The editor renders the same blocks with the same renderer
 * before it saves, so only a malformed API payload lands here.
 */
export function renderForWrite(
	row: RenderablePublishableEmail,
	variableType: PublishableEmailVariableType,
	theme: EmailTheme | undefined
): RenderedPublishableEmail {
	try {
		return renderPublishableEmail(row, variableType, theme);
	} catch {
		throwInvalidInput('The email content could not be rendered.');
	}
}

/**
 * Whether a row stores HTML from an older renderer that its blocks can replace
 * (`emailBlocks/rendererRefresh.ts`). Content that does not parse, holds no
 * block, or holds a root block this renderer has no module for renders to
 * nothing where the stored HTML may show something, so such a row keeps its
 * HTML. A template in Recently deleted is frozen.
 */
export function needsRendererRefresh(row: {
	content: string;
	htmlContent?: string;
	rendererVersion?: number;
	deletedAt?: number;
}): boolean {
	if (!row.htmlContent || row.deletedAt !== undefined) return false;
	if ((row.rendererVersion ?? UNSTAMPED_RENDERER_VERSION) >= CURRENT_RENDERER_VERSION) return false;
	const blocks = parseContentBlocks(row.content);
	return (
		blocks.length > 0 &&
		blocks.every((block) => moduleFor(block?.type as Parameters<typeof moduleFor>[0]) !== undefined)
	);
}

/** The instance's email theme, which every render of a stored email uses. */
export async function loadEmailTheme(ctx: { db: QueryCtx['db'] }): Promise<EmailTheme | undefined> {
	const settings = await ctx.db.query('instanceSettings').first();
	if (!settings?.emailTheme && !settings?.brandKit) return undefined;
	// The brand kit's projection, the same one the editors build their theme
	// from; without a saved kit it is the four email-theme values alone.
	return brandKitEmailTheme(resolveBrandKitDesign(settings.emailTheme, settings.brandKit));
}
