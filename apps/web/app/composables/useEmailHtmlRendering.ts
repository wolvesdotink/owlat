import type { EditorBlock, EmailTheme, VariableType } from '@owlat/email-builder';
import { parseStoredBlocks } from '@owlat/email-builder/stored-blocks';
import { renderEmailHtml, resolvePlainText, type BlockChangeKind } from '@owlat/email-renderer';
import { languageDirection } from '@owlat/shared/languageDirection';
import { api } from '@owlat/api';
import type { Id } from '@owlat/api/dataModel';

export interface RenderOptions {
	theme?: EmailTheme;
	variableType: VariableType;
	minify?: boolean;
	/** Language the HTML declares and takes its direction from; the renderer falls back to 'en'. */
	lang?: string;
	/** Comparison previews only: the Blocks to outline, by id. Never set on HTML that is saved or sent. */
	diffOutlines?: Readonly<Record<string, BlockChangeKind>>;
}

interface LanguageRenderContent {
	content: string;
	subject: string;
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
		return renderEmailHtml(blocks, {
			theme: options.theme,
			variableType: options.variableType,
			minify: options.minify,
			lang: options.lang,
			direction: languageDirection(options.lang),
			diffOutlines: options.diffOutlines,
		});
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
			return { content: result.content, subject: result.subject };
		}

		const result = await convex.query(api.transactional.translations.getForLanguage, {
			id: identifier.emailId,
			language,
		});
		if (!result) return null;
		return { content: result.content, subject: result.subject };
	};

	const buildHtmlTranslations = async (
		languages: string[],
		loadLanguageContent: (language: string) => Promise<LanguageRenderContent | null>,
		options: RenderOptions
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
					lang: language,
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
		options: RenderOptions
	): Promise<Record<string, RenderedTranslation>> => {
		const languages = supportedLanguages.filter((lang) => lang !== defaultLanguage);
		return await buildHtmlTranslations(
			languages,
			(language) => loadLanguageContentForEmail(identifier, language),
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
