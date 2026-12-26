/**
 * What the `/api/v1/templates` routes read and write (`templatesHttp.ts`), in
 * the public contract's shape.
 *
 * Every write goes through the editor's own path (`emailTemplates/editing.ts`,
 * `emailTemplates/lifecycle.ts`): the blocks are sanitised and rendered on the
 * server, a template that is going out is scanned, the version history keeps a
 * snapshot, and the audit log names the API key as the actor.
 *
 * Each write is one mutation that also spends the key's write token, so a
 * refused write costs nothing and a request commits once.
 */

import { v, type Infer } from 'convex/values';
import type {
	PreviewLink,
	Template,
	TemplateBlocksResult,
	TemplateSummary,
} from '@owlat/public-contract';
import { internal } from '../_generated/api';
import type { Doc, Id } from '../_generated/dataModel';
import { internalQuery, type MutationCtx } from '../_generated/server';
import { internalMutation } from '../lib/writeFence';
import { throwNotFound } from '../_utils/errors';
import { currentContentRevision } from '../lib/contentRevision';
import { decodeStoredTranslations } from '../lib/emailJson';
import { paginateClientCursor } from '../lib/pagination';
import { getLive, getLiveOrThrow } from '../lib/softDelete';
import { applyTemplateEdit, publishTemplate, unpublishTemplate } from '../emailTemplates/editing';
import { insertEmailTemplate } from '../emailTemplates/lifecycle';
import { insertShareLink } from '../shareLinks/links';
import { assertMayChangeTemplate } from './templateLiveness';
import {
	API_KEY_ACTOR,
	assertLanguageKept,
	assertRevision,
	assertWhilePublished,
	blockEditArgs,
	blocksOf,
	editStoredBlocks,
	isoTime as iso,
	languagesOf,
	linkedSavedBlocks,
	spendWriteToken,
	supportedLanguagesOf,
	type RateLimited,
} from './templateWrites';

const NOUN = 'Template';

function toSummary(row: Doc<'emailTemplates'>): TemplateSummary {
	return {
		id: row._id,
		name: row.name,
		type: row.type,
		status: row.status,
		subject: row.subject,
		previewText: row.previewText ?? '',
		...languagesOf(row),
		revision: currentContentRevision(row),
		publishedAt: row.publishedAt === undefined ? null : iso(row.publishedAt),
		createdAt: iso(row.createdAt),
		updatedAt: iso(row.updatedAt),
	};
}

function toTemplate(row: Doc<'emailTemplates'>): Template {
	const decoded = row.translations ? decodeStoredTranslations(row.translations) : null;
	const translations: Template['translations'] = {};
	if (decoded?.ok) {
		for (const [language, overlay] of Object.entries(decoded.value)) {
			translations[language] = {
				subject: overlay.subject ?? null,
				previewText: overlay.previewText ?? null,
				blocks: overlay.blocks ?? {},
			};
		}
	}
	return {
		...toSummary(row),
		blocks: blocksOf(row.content),
		translations,
		isLightOnly: row.isLightOnly ?? null,
	};
}

export const listForApi = internalQuery({
	args: { limit: v.number(), cursor: v.union(v.string(), v.null()) },
	handler: async (ctx, args) => {
		const page = await paginateClientCursor(
			ctx.db
				.query('emailTemplates')
				.withIndex('by_deleted_at_and_created_at', (q) => q.eq('deletedAt', undefined))
				.order('asc'),
			{ numItems: args.limit, cursor: args.cursor }
		);
		return {
			data: page.page.map(toSummary),
			pagination: {
				limit: args.limit,
				cursor: page.isDone ? null : page.continueCursor,
				isDone: page.isDone,
			},
		};
	},
});

export const getForApi = internalQuery({
	args: { templateId: v.string() },
	handler: async (ctx, args): Promise<Template | null> => {
		const templateId = ctx.db.normalizeId('emailTemplates', args.templateId);
		const template = templateId && (await getLive(ctx, templateId));
		return template ? toTemplate(template) : null;
	},
});

/** The editable fields of a write, already checked and serialised by the route. */
const editableFieldsValidator = v.object({
	name: v.string(),
	subject: v.string(),
	previewText: v.string(),
	/** The sanitised blocks the content check returned, as stored JSON. */
	content: v.string(),
	/** The translation overlays as stored JSON. */
	translations: v.string(),
	defaultLanguage: v.string(),
	/** Left out, the stored choice stays. */
	isLightOnly: v.optional(v.union(v.boolean(), v.null())),
});

type EditableFields = Infer<typeof editableFieldsValidator>;

async function replaceEditableFields(
	ctx: MutationCtx,
	template: Doc<'emailTemplates'>,
	fields: EditableFields,
	forceWhilePublished: boolean
): Promise<void> {
	await applyTemplateEdit(
		ctx,
		template,
		{
			...fields,
			supportedLanguages: supportedLanguagesOf(fields.translations, fields.defaultLanguage),
			linkedBlockIds: await linkedSavedBlocks(ctx, fields.content),
			forceWhilePublished,
		},
		API_KEY_ACTOR
	);
}

/** The template an id from a path names. */
async function namedTemplate(ctx: MutationCtx, templateId: string): Promise<Doc<'emailTemplates'>> {
	const id = ctx.db.normalizeId('emailTemplates', templateId);
	if (!id) throwNotFound(NOUN);
	return await getLiveOrThrow(ctx, id, NOUN);
}

const reread = async (ctx: MutationCtx, templateId: Id<'emailTemplates'>) =>
	toTemplate(await getLiveOrThrow(ctx, templateId, NOUN));

type WriteOutcome = { ok: true; template: Template } | RateLimited;

export const createForApi = internalMutation({
	args: { keyId: v.id('apiKeys'), fields: editableFieldsValidator },
	handler: async (ctx, args): Promise<WriteOutcome> => {
		const token = await spendWriteToken(ctx, args.keyId);
		if (!token.ok) return token;
		const templateId = await insertEmailTemplate(ctx, {
			name: args.fields.name,
			type: 'marketing',
			defaultLanguage: args.fields.defaultLanguage,
			userId: API_KEY_ACTOR,
		});
		const inserted = await getLiveOrThrow(ctx, templateId, NOUN);
		await replaceEditableFields(ctx, inserted, args.fields, false);
		return { ok: true, template: await reread(ctx, templateId) };
	},
});

export const updateForApi = internalMutation({
	args: {
		keyId: v.id('apiKeys'),
		templateId: v.string(),
		fields: editableFieldsValidator,
		expectedRevision: v.optional(v.number()),
		whilePublished: v.boolean(),
		canPublish: v.boolean(),
	},
	handler: async (ctx, args): Promise<WriteOutcome> => {
		const token = await spendWriteToken(ctx, args.keyId);
		if (!token.ok) return token;
		const template = await namedTemplate(ctx, args.templateId);
		assertRevision(template, args.expectedRevision);
		await assertMayChangeTemplate(ctx, template, args.canPublish);
		assertWhilePublished(template, args.whilePublished);
		assertLanguageKept(
			template,
			args.fields.defaultLanguage,
			supportedLanguagesOf(args.fields.translations, args.fields.defaultLanguage)
		);
		await replaceEditableFields(ctx, template, args.fields, args.whilePublished);
		return { ok: true, template: await reread(ctx, template._id) };
	},
});

export const editBlocksForApi = internalMutation({
	args: { ...blockEditArgs, templateId: v.string() },
	handler: async (ctx, args): Promise<{ ok: true; result: TemplateBlocksResult } | RateLimited> => {
		const token = await spendWriteToken(ctx, args.keyId);
		if (!token.ok) return token;
		const template = await namedTemplate(ctx, args.templateId);
		assertRevision(template, args.expectedRevision);
		await assertMayChangeTemplate(ctx, template, args.canPublish);
		assertWhilePublished(template, args.whilePublished);
		const { content, linkedBlockIds, issues, operations } = await editStoredBlocks(
			ctx,
			template,
			args.operationsJson,
			'personalization'
		);
		await applyTemplateEdit(
			ctx,
			template,
			{ content, linkedBlockIds, forceWhilePublished: args.whilePublished },
			API_KEY_ACTOR
		);
		return {
			ok: true,
			result: { template: await reread(ctx, template._id), issues, operations },
		};
	},
});

export const publishForApi = internalMutation({
	args: {
		keyId: v.id('apiKeys'),
		templateId: v.string(),
		expectedRevision: v.optional(v.number()),
	},
	handler: async (ctx, args): Promise<WriteOutcome> => {
		const token = await spendWriteToken(ctx, args.keyId);
		if (!token.ok) return token;
		const template = await namedTemplate(ctx, args.templateId);
		assertRevision(template, args.expectedRevision);
		// A no-op on a published template, so a script can publish
		// unconditionally after every import.
		if (template.status === 'draft') await publishTemplate(ctx, template, API_KEY_ACTOR);
		return { ok: true, template: await reread(ctx, template._id) };
	},
});

export const unpublishForApi = internalMutation({
	args: { keyId: v.id('apiKeys'), templateId: v.string() },
	handler: async (ctx, args): Promise<WriteOutcome> => {
		const token = await spendWriteToken(ctx, args.keyId);
		if (!token.ok) return token;
		const template = await namedTemplate(ctx, args.templateId);
		if (template.status === 'published') {
			await unpublishTemplate(ctx, template._id, API_KEY_ACTOR);
		}
		return { ok: true, template: await reread(ctx, template._id) };
	},
});

export const deleteForApi = internalMutation({
	args: {
		keyId: v.id('apiKeys'),
		templateId: v.string(),
		canPublish: v.boolean(),
	},
	handler: async (ctx, args): Promise<{ ok: true; id: string } | RateLimited> => {
		const token = await spendWriteToken(ctx, args.keyId);
		if (!token.ok) return token;
		const template = await namedTemplate(ctx, args.templateId);
		await assertMayChangeTemplate(ctx, template, args.canPublish);
		const outcome = await ctx.runMutation(internal.emailTemplates.lifecycle.remove, {
			templateId: template._id,
			userId: API_KEY_ACTOR,
		});
		if (!outcome.ok) throwNotFound(NOUN);
		return { ok: true, id: template._id };
	},
});

export const previewLinkForApi = internalMutation({
	args: { keyId: v.id('apiKeys'), templateId: v.string() },
	handler: async (ctx, args): Promise<{ ok: true; link: PreviewLink } | RateLimited> => {
		const token = await spendWriteToken(ctx, args.keyId);
		if (!token.ok) return token;
		const template = await namedTemplate(ctx, args.templateId);
		const link = await insertShareLink(ctx, { emailTemplateId: template._id }, API_KEY_ACTOR);
		return { ok: true, link: { url: link.url, expiresAt: iso(link.expiresAt) } };
	},
});
