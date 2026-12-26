/**
 * Test-send content (module): what the editor's test email
 * (`campaigns/testSend.ts`) is made of.
 *
 * The editor hands over the blocks on its canvas, unsaved edits included, and
 * they are sanitized and rendered here exactly as a save would store them, so
 * the test shows the email a real send delivers. Blocks from a client are
 * untrusted, and a test of them needs the permission a save of them needs.
 */

import { v } from 'convex/values';
import { dataVariableExampleError } from '@owlat/shared/dataVariableExamples';
import { ownValue } from '@owlat/shared/sendRegions';
import { internalQuery } from '../_generated/server';
import { getOrThrow, throwInvalidInput } from '../_utils/errors';
import { pickHtmlTranslation } from '../lib/emailJson';
import { assertFeatureEnabled } from '../lib/featureFlags';
import { storedContentFields } from '../lib/publishableEmail';
import { loadEmailTheme, renderForWrite } from '../lib/publishableEmailRender';
import { carryRenewedBlockOverlays } from '../lib/repeatedBlockIds';
import { requireOrgPermission } from '../lib/sessionOrganization';
import { getLiveOrThrow } from '../lib/softDelete';
import { oversizedRepeatVariables } from '../transactional/dispatchContent';

export interface EditorTestContent {
	subject: string;
	htmlContent: string;
	plainTextContent?: string;
	/** The language the body is written in; undefined for a saved block. */
	language: string | undefined;
	/** Whether that is a translation rather than the default version. */
	isTranslation: boolean;
	/** Campaigns and automations send it, so its test carries their footer. */
	isMarketing: boolean;
	/** A transactional email's declared variables, by type. */
	dataVariablesSchema: Record<string, string>;
}

/**
 * Render the editor's canvas for a test. Neither id: a saved block, which has
 * no language or preview text of its own.
 */
export const renderEditorTest = internalQuery({
	args: {
		templateId: v.optional(v.id('emailTemplates')),
		transactionalEmailId: v.optional(v.id('transactionalEmails')),
		content: v.string(),
		subject: v.string(),
		previewText: v.optional(v.string()),
		// Omitted, the stored choice of the email; null follows the brand kit.
		isLightOnly: v.optional(v.union(v.boolean(), v.null())),
		plainTextOverride: v.optional(v.string()),
		// Omitted, or without a translation of the email: its default language.
		language: v.optional(v.string()),
	},
	handler: async (ctx, args): Promise<EditorTestContent> => {
		await requireOrgPermission(
			ctx,
			'templates:manage',
			'Only owners and admins can send a test from the email editor'
		);
		if (args.transactionalEmailId) await assertFeatureEnabled(ctx, 'transactional');
		const transactional = args.transactionalEmailId
			? await getOrThrow(ctx, args.transactionalEmailId, 'Transactional email')
			: null;
		const template =
			!transactional && args.templateId
				? await getLiveOrThrow(ctx, args.templateId, 'Email template')
				: null;
		const row = transactional ?? template;

		const { content = args.content, subject, previewText } = storedContentFields(args);
		const plainTextOverride = args.plainTextOverride?.trim() ? args.plainTextOverride : undefined;
		const language = args.language === (row?.defaultLanguage ?? 'en') ? undefined : args.language;
		const rendered = renderForWrite(
			{
				content,
				subject: subject ?? args.subject,
				previewText: previewText ?? row?.previewText,
				isLightOnly:
					args.isLightOnly !== undefined ? (args.isLightOnly ?? undefined) : row?.isLightOnly,
				defaultLanguage: row?.defaultLanguage,
				plainTextOverride,
				// Only the language asked for, laid over the canvas as a save lays it.
				translations: row
					? (carryRenewedBlockOverlays(row.content, content, row.translations) ?? row.translations)
					: undefined,
				supportedLanguages: row?.supportedLanguages?.filter((lang) => lang === language),
			},
			transactional ? 'data' : 'personalization',
			await loadEmailTheme(ctx)
		);
		const picked =
			language && rendered.htmlTranslations
				? pickHtmlTranslation(rendered.htmlTranslations, language)
				: undefined;
		const translation = picked?.ok ? picked.value : undefined;
		return {
			// A translation carries no text body of its own: the send derives it from
			// the HTML, and the default language's text would mix two languages.
			...(translation
				? {
						subject: translation.subject,
						htmlContent: translation.htmlContent,
						language,
						isTranslation: true,
					}
				: {
						subject: subject ?? args.subject,
						htmlContent: rendered.html,
						plainTextContent: plainTextOverride ?? rendered.plainTextContent,
						language: row?.defaultLanguage,
						isTranslation: false,
					}),
			isMarketing: template?.type === 'marketing',
			dataVariablesSchema: transactional?.dataVariablesSchema ?? {},
		};
	},
});

/**
 * The sample data as a request would send it. The test form holds every value
 * as text, but a repeated Block only reads a list, so a declared list is
 * parsed from its JSON. Text that is no list a send would accept stays text,
 * and the Block repeats zero times, as a send without a list repeats it.
 */
export function sampleRequestData(
	sample: Readonly<Record<string, string>>,
	schema: Readonly<Record<string, string>>
): Record<string, unknown> {
	const data: Record<string, unknown> = { ...sample };
	for (const [name, text] of Object.entries(sample)) {
		if (ownValue(schema, name) !== 'array') continue;
		try {
			const list: unknown = JSON.parse(text);
			if (dataVariableExampleError('array', list) === null) data[name] = list;
		} catch {
			// Not JSON: the text stands.
		}
	}
	return data;
}

/** Refuse sample lists that would repeat a Block past what a send accepts. */
export function assertRepeatsFit(
	content: Pick<EditorTestContent, 'htmlContent' | 'plainTextContent'>,
	data: Record<string, unknown>
): void {
	const oversized = oversizedRepeatVariables(
		{ html: content.htmlContent, plainText: content.plainTextContent },
		data
	);
	if (oversized.length > 0) {
		throwInvalidInput(`The sample data is too long to repeat: ${oversized.join(', ')}`);
	}
}
