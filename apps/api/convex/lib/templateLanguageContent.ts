/**
 * Which content of a marketing template a contact receives: the one decision
 * campaigns (`campaigns/sendQueries.ts`) and automation email steps
 * (`automations/steps/email`) share.
 */

import type { Doc } from '../_generated/dataModel';
import { pickHtmlTranslation } from './emailJson';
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
 * The template's content in `language`, or in its default language when none is
 * given or no translation can be delivered; `null` when it has no HTML yet.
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
	const requestedLanguage = language ?? defaultLanguage;
	if (requestedLanguage === defaultLanguage) return defaultContent;

	// A language removed from the template is not delivered even while HTML
	// rendered for it is still stored; its recipients get the default language.
	// A row without the list restricts nothing.
	const supported = template.supportedLanguages?.includes(requestedLanguage) ?? true;
	if (!supported || !template.htmlTranslations) return defaultContent;

	const translation = pickHtmlTranslation(template.htmlTranslations, requestedLanguage);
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
		resolvedLanguage: requestedLanguage,
	};
}
