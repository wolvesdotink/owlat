import { describe, expect, it } from 'vitest';
import type { Id } from '../../_generated/dataModel';
import { selectSendContent } from '../../transactional/dispatchContent';
import { templateContentForLanguage } from '../templateLanguageContent';

/** An email in its default language and the given translations. */
function email(defaultLanguage: string, translations: string[], isListed = true) {
	return {
		_id: 'template' as Id<'emailTemplates'>,
		subject: defaultLanguage,
		htmlContent: `<p>${defaultLanguage}</p>`,
		defaultLanguage,
		supportedLanguages: isListed ? [defaultLanguage, ...translations] : undefined,
		htmlTranslations: JSON.stringify(
			Object.fromEntries(
				translations.map((language) => [
					language,
					{ subject: language, htmlContent: `<p>${language}</p>` },
				])
			)
		),
	};
}

type Email = ReturnType<typeof email>;

describe.each([
	[
		'a campaign or automation email',
		(template: Email, language: string) => {
			const content = templateContentForLanguage(template, language);
			return [content?.resolvedLanguage, content?.subject, content?.htmlContent];
		},
	],
	[
		'a transactional email to a contact',
		(template: Email, language: string) => {
			const content = selectSendContent(template, undefined, language);
			return [content.language, content.subject, content.html];
		},
	],
	[
		'a transactional email that names the language',
		(template: Email, language: string) => {
			const content = selectSendContent(template, language, 'en');
			return [content.language, content.subject, content.html];
		},
	],
])('the language of %s', (_name, deliver) => {
	it.each([
		['the language itself', 'pt-BR', email('en', ['pt', 'pt-BR']), 'pt-BR'],
		['the base of a regional language', 'pt-BR', email('en', ['pt']), 'pt'],
		['a regional form of a base language', 'pt', email('en', ['de', 'pt-BR']), 'pt-BR'],
		['the first regional form of several', 'pt', email('en', ['pt-PT', 'pt-BR']), 'pt-PT'],
		['the regional default before other forms', 'en', email('en-GB', ['en-US']), 'en-GB'],
		['the base default for a regional language', 'pt-BR', email('pt', ['en']), 'pt'],
		['a script before the bare language', 'zh-Hant-TW', email('en', ['zh', 'zh-Hant']), 'zh-Hant'],
		['a tag in another spelling', 'PT_br', email('en', ['pt-BR']), 'pt-BR'],
		['the default instead of another region', 'pt-BR', email('en', ['pt-PT']), 'en'],
		['the default for a language that only starts alike', 'fi', email('en', ['fil']), 'en'],
		['the default for an empty language', '', email('en', ['pt']), 'en'],
		['a translation when no languages are listed', 'pt-BR', email('en', ['pt'], false), 'pt'],
	])('is %s', (_case, language, template, expected) => {
		expect(deliver(template, language)).toEqual([expected, expected, `<p>${expected}</p>`]);
	});
});
