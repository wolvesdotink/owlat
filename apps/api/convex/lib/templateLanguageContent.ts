/**
 * Which content of a marketing template a contact receives: the one decision
 * campaigns (`campaigns/sendQueries.ts`) and automation email steps
 * (`automations/steps/email`) share. Transactional sends
 * (`transactional/dispatchContent.ts`) share its language rule.
 */

import type { Doc } from '../_generated/dataModel';
import { htmlTranslationLanguages, pickHtmlTranslation } from './emailJson';
import { logError } from './runtimeLog';

export interface TemplateLanguageContent {
	htmlContent: string;
	subject: string;
	/**
	 * Pre-generated text/plain body. Carried for the DEFAULT language only — a
	 * translated arm has no translated text body, and shipping the default
	 * language's text beside translated html would send two languages in one
	 * message. Absent → `composeForSend` derives the text part from the html.
	 */
	plainTextContent?: string;
	resolvedLanguage: string;
}

/**
 * Which of an email's languages a recipient's language gets: the one rule for
 * campaigns, automations and transactional sends.
 *
 * Tags come from forms, imports and API requests, so letter case and `_` for
 * `-` make no difference. The first of these that `available` holds wins, in
 * its own spelling there:
 *   1. the language itself;
 *   2. the same language with less detail (`pt-BR` gets `pt`);
 *   3. a more detailed form of it (`pt` gets `pt-BR`), the earliest in
 *      `available` when there are several.
 * One region never gets another's: `pt-BR` does not get `pt-PT`.
 */
export function matchLanguage(requested: string, available: readonly string[]): string | undefined {
	const wanted = normalizeTag(requested);
	if (!wanted) return undefined;
	const subtags = wanted.split('-');
	for (let length = subtags.length; length > 0; length--) {
		const tag = subtags.slice(0, length).join('-');
		const match = available.find((language) => normalizeTag(language) === tag);
		if (match !== undefined) return match;
	}
	return available.find((language) => normalizeTag(language).startsWith(`${wanted}-`));
}

function normalizeTag(tag: string): string {
	return tag.trim().toLowerCase().replaceAll('_', '-');
}

/**
 * The languages besides its default an email may go out in. A language removed
 * from the email is not among them even while HTML rendered for it is still
 * stored. A row without the list restricts nothing.
 */
export function translatedLanguages(
	template: Pick<Doc<'emailTemplates'>, 'supportedLanguages' | 'htmlTranslations'>
): string[] {
	return template.supportedLanguages ?? htmlTranslationLanguages(template.htmlTranslations);
}

/**
 * The template's content in the language that fits `language` (see
 * {@link matchLanguage}), or in its default language when none is given or no
 * translation can be delivered; `null` when it has no HTML yet.
 */
export function templateContentForLanguage(
	template: Pick<
		Doc<'emailTemplates'>,
		| '_id'
		| 'subject'
		| 'htmlContent'
		| 'plainTextContent'
		| 'defaultLanguage'
		| 'supportedLanguages'
		| 'htmlTranslations'
	>,
	language: string | undefined
): TemplateLanguageContent | null {
	if (!template.htmlContent) return null;

	const defaultLanguage = template.defaultLanguage ?? 'en';
	const defaultContent: TemplateLanguageContent = {
		htmlContent: template.htmlContent,
		subject: template.subject,
		plainTextContent: template.plainTextContent,
		resolvedLanguage: defaultLanguage,
	};
	const deliveredLanguage =
		matchLanguage(language ?? defaultLanguage, [
			defaultLanguage,
			...translatedLanguages(template),
		]) ?? defaultLanguage;
	if (deliveredLanguage === defaultLanguage || !template.htmlTranslations) return defaultContent;

	const translation = pickHtmlTranslation(template.htmlTranslations, deliveredLanguage);
	if (!translation.ok) {
		logError(`Failed to read htmlTranslations for template ${template._id}:`, {
			issue: translation.issue,
		});
		return defaultContent;
	}
	if (!translation.value?.htmlContent) return defaultContent;
	return {
		htmlContent: translation.value.htmlContent,
		subject: translation.value.subject,
		resolvedLanguage: deliveredLanguage,
	};
}
