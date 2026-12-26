import type { EditorBlock } from '@owlat/email-builder';
import { parseStoredBlocks } from '@owlat/email-builder/stored-blocks';
import {
	buildRenderOptions,
	renderEmailHtml,
	resolvePlainText,
	type EmailRenderSource,
	type OrganizationRenderSettings,
	type RenderOptionExtras,
} from '@owlat/email-renderer';
import { emailFontUrls } from '@owlat/shared/emailFonts';
import { api } from '@owlat/api';
import type { Id } from '@owlat/api/dataModel';

/** What one render needs: the email's part and the organization's (`useEmailTheme().renderSettings`). */
export interface RenderOptions extends EmailRenderSource {
	organization: OrganizationRenderSettings;
	/** Comparison previews only: the Blocks to outline, by id. Never set on HTML that is saved or sent. */
	diffOutlines?: RenderOptionExtras['diffOutlines'];
}

/** The part of `RenderOptions` that is the same for every language of an email. */
export type SharedRenderOptions = Pick<
	RenderOptions,
	'variableType' | 'organization' | 'isLightOnly'
>;

interface LanguageRenderContent {
	content: string;
	subject: string;
	previewText: string | undefined;
}

interface RenderedTranslation {
	htmlContent: string;
	subject: string;
}

export type EmailIdentifier =
	| { emailType: 'marketing'; emailId: Id<'emailTemplates'> }
	| { emailType: 'transactional'; emailId: Id<'transactionalEmails'> };

export function useEmailHtmlRendering() {
	const renderBlocksToHtml = (blocks: EditorBlock[], options: RenderOptions): string => {
		const { organization, diffOutlines, ...email } = options;
		return renderEmailHtml(
			blocks,
			buildRenderOptions(email, organization, {
				diffOutlines,
				fontUrls: emailFontUrls(blocks, organization.theme),
				// As the server stores it (`lib/publishableEmailRender.ts`): a transactional
				// email holds every block, and each send decides what it shows.
				sendTimeBlockLogic: email.variableType === 'data',
			})
		);
	};

	/**
	 * The text/plain body persisted beside the html: the author's manual
	 * override when they wrote one, else the body generated from the blocks.
	 * Variable tokens are left intact — the send path personalizes per recipient.
	 */
	const renderBlocksToPlainText = (blocks: EditorBlock[], override: string | undefined): string => {
		return resolvePlainText(blocks, override);
	};

	const renderContentToHtml = (content: string, options: RenderOptions): string => {
		const blocks = parseStoredBlocks(content);
		return renderBlocksToHtml(blocks, options);
	};

	const loadLanguageContentForEmail = async (
		identifier: EmailIdentifier,
		language: string
	): Promise<LanguageRenderContent | null> => {
		const convex = useConvex();
		if (!convex) {
			throw new Error('Convex client is not available');
		}

		if (identifier.emailType === 'marketing') {
			const result = await convex.query(api.emailTemplates.i18n.getForLanguage, {
				templateId: identifier.emailId,
				language,
			});
			if (!result) return null;
			return {
				content: result.content,
				subject: result.subject,
				previewText: result.previewText,
			};
		}

		const result = await convex.query(api.transactional.translations.getForLanguage, {
			id: identifier.emailId,
			language,
		});
		if (!result) return null;
		return {
			content: result.content,
			subject: result.subject,
			previewText: result.previewText,
		};
	};

	const buildHtmlTranslations = async (
		languages: string[],
		loadLanguageContent: (language: string) => Promise<LanguageRenderContent | null>,
		defaultPreviewText: string | undefined,
		options: SharedRenderOptions
	): Promise<Record<string, RenderedTranslation>> => {
		if (languages.length === 0) {
			return {};
		}

		const entries = await Promise.all(
			languages.map(async (language) => {
				const languageContent = await loadLanguageContent(language);
				if (!languageContent) return null;
				const htmlContent = renderContentToHtml(languageContent.content, {
					...options,
					language,
					previewText: languageContent.previewText || defaultPreviewText,
				});
				return [language, { htmlContent, subject: languageContent.subject }] as const;
			})
		);

		return Object.fromEntries(
			entries.filter((entry): entry is readonly [string, RenderedTranslation] => entry !== null)
		);
	};

	const buildHtmlTranslationsForEmail = async (
		identifier: EmailIdentifier,
		supportedLanguages: string[],
		defaultLanguage: string,
		defaultPreviewText: string | undefined,
		options: SharedRenderOptions
	): Promise<Record<string, RenderedTranslation>> => {
		const languages = supportedLanguages.filter((lang) => lang !== defaultLanguage);
		return await buildHtmlTranslations(
			languages,
			(language) => loadLanguageContentForEmail(identifier, language),
			defaultPreviewText,
			options
		);
	};

	return {
		renderBlocksToHtml,
		renderBlocksToPlainText,
		renderContentToHtml,
		loadLanguageContentForEmail,
		buildHtmlTranslationsForEmail,
	};
}
