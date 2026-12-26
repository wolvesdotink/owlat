/**
 * What the `/api/v1/transactional-emails` routes read and write
 * (`transactionalEmailsHttp.ts`), in the public contract's shape.
 *
 * Every write goes through the editor's own path (`transactional/editing.ts`,
 * `transactional/lifecycle.ts`): the blocks are sanitised and rendered on the
 * server, a published email is scanned, and the audit log names the API key
 * as the actor the way contact writes through a key do. The `transactional`
 * feature flag gates these as it gates the dashboard pages.
 *
 * Each write is one mutation that also spends the key's template-write token,
 * so a refused write costs nothing and a request commits once.
 */

import { v, type Infer } from 'convex/values';
import type {
	PreviewLink,
	TransactionalEmail,
	TransactionalEmailBlocksResult,
	TransactionalEmailSummary,
} from '@owlat/public-contract';
import { internal } from '../_generated/api';
import type { Doc, Id } from '../_generated/dataModel';
import { internalQuery, type MutationCtx, type QueryCtx } from '../_generated/server';
import { internalMutation } from '../lib/writeFence';
import {
	throwAlreadyExists,
	throwConflict,
	throwForbidden,
	throwInternal,
	throwInvalidInput,
	throwInvalidState,
	throwNotFound,
} from '../_utils/errors';
import { featureDisabledMessage, isFeatureEnabled } from '../lib/featureFlags';
import {
	dataVariableExamplesValidator,
	dataVariablesSchemaValidator,
} from '../lib/convexValidators';
import { currentContentRevision } from '../lib/contentRevision';
import { decodeStoredTranslations } from '../lib/emailJson';
import { paginateClientCursor } from '../lib/pagination';
import { insertTransactionalEmail } from '../transactional/lifecycle';
import {
	applyTransactionalEmailEdit,
	publishTransactionalEmail,
	unpublishTransactionalEmail,
} from '../transactional/editing';
import { insertShareLink } from '../shareLinks/links';
import { assertMayChangeEmail } from './templateLiveness';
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

function toSummary(row: Doc<'transactionalEmails'>): TransactionalEmailSummary {
	return {
		id: row._id,
		slug: row.slug,
		name: row.name,
		status: row.status,
		subject: row.subject,
		...languagesOf(row),
		revision: currentContentRevision(row),
		publishedAt: row.publishedAt === undefined ? null : iso(row.publishedAt),
		createdAt: iso(row.createdAt),
		updatedAt: iso(row.updatedAt),
	};
}

/** A stored row in the contract's shape. */
export function toTransactionalEmail(row: Doc<'transactionalEmails'>): TransactionalEmail {
	const decoded = row.translations ? decodeStoredTranslations(row.translations) : null;
	const translations: TransactionalEmail['translations'] = {};
	if (decoded?.ok) {
		for (const [language, overlay] of Object.entries(decoded.value)) {
			translations[language] = { subject: overlay.subject ?? null, blocks: overlay.blocks ?? {} };
		}
	}
	return {
		...toSummary(row),
		blocks: blocksOf(row.content),
		translations,
		dataVariablesSchema: { ...row.dataVariablesSchema },
		dataVariableExamples: { ...row.dataVariableExamples },
		showUnsubscribe: row.showUnsubscribe === true,
		isLightOnly: row.isLightOnly ?? null,
	};
}

/**
 * The dashboard's floor for transactional emails, with the refusal reason the
 * API's other transactional routes answer with.
 */
async function assertTransactionalEnabled(ctx: QueryCtx | MutationCtx): Promise<void> {
	if (await isFeatureEnabled(ctx, 'transactional')) return;
	throwForbidden(featureDisabledMessage('transactional'), {
		reason: 'feature_disabled',
		feature: 'transactional',
	});
}

async function findBySlug(
	ctx: { db: QueryCtx['db'] },
	slug: string
): Promise<Doc<'transactionalEmails'> | null> {
	return await ctx.db
		.query('transactionalEmails')
		.withIndex('by_slug', (q) => q.eq('slug', slug))
		.first();
}

async function findOrThrow(
	ctx: { db: QueryCtx['db'] },
	slug: string
): Promise<Doc<'transactionalEmails'>> {
	const email = await findBySlug(ctx, slug);
	if (!email) throwNotFound('Transactional email');
	return email;
}

// ─── Reads ──────────────────────────────────────────────────────────────────

export const listForApi = internalQuery({
	args: { limit: v.number(), cursor: v.union(v.string(), v.null()) },
	handler: async (ctx, args) => {
		await assertTransactionalEnabled(ctx);
		const page = await paginateClientCursor(ctx.db.query('transactionalEmails').order('asc'), {
			numItems: args.limit,
			cursor: args.cursor,
		});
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
	args: { slug: v.string() },
	handler: async (ctx, args): Promise<TransactionalEmail | null> => {
		await assertTransactionalEnabled(ctx);
		const email = await findBySlug(ctx, args.slug);
		return email ? toTransactionalEmail(email) : null;
	},
});

// ─── Writes ─────────────────────────────────────────────────────────────────

/** The editable fields of a write, already checked and serialised by the route. */
const editableFields = {
	name: v.string(),
	subject: v.string(),
	/** The sanitised blocks the content check returned, as stored JSON. */
	content: v.string(),
	/** The translation overlays as stored JSON. */
	translations: v.string(),
	defaultLanguage: v.string(),
	dataVariablesSchema: dataVariablesSchemaValidator,
	/** Left out, each stored example stays while it still matches its variable's type. */
	dataVariableExamples: v.optional(dataVariableExamplesValidator),
	showUnsubscribe: v.boolean(),
	/** Left out, the stored choice stays. */
	isLightOnly: v.optional(v.union(v.boolean(), v.null())),
};

const editableFieldsValidator = v.object(editableFields);

type EditableFields = Infer<typeof editableFieldsValidator>;

type WriteOutcome = { ok: true; email: TransactionalEmail; created: boolean } | RateLimited;

type TransitionOutcome = { ok: true; email: TransactionalEmail } | RateLimited;

/** Write every editable field of `email` through the editor's update path. */
async function replaceEditableFields(
	ctx: MutationCtx,
	email: Doc<'transactionalEmails'>,
	fields: EditableFields,
	forceWhilePublished: boolean
): Promise<void> {
	await applyTransactionalEmailEdit(
		ctx,
		email,
		{
			name: fields.name,
			subject: fields.subject,
			content: fields.content,
			translations: fields.translations,
			supportedLanguages: supportedLanguagesOf(fields.translations, fields.defaultLanguage),
			defaultLanguage: fields.defaultLanguage,
			dataVariablesSchema: fields.dataVariablesSchema,
			...(fields.dataVariableExamples !== undefined && {
				dataVariableExamples: fields.dataVariableExamples,
			}),
			showUnsubscribe: fields.showUnsubscribe,
			...(fields.isLightOnly !== undefined && { isLightOnly: fields.isLightOnly }),
			linkedBlockIds: await linkedSavedBlocks(ctx, fields.content),
			forceWhilePublished,
		},
		API_KEY_ACTOR
	);
}

/** Insert a draft under `slug` and give it every editable field. */
async function createEmail(
	ctx: MutationCtx,
	slug: string,
	fields: EditableFields
): Promise<Doc<'transactionalEmails'>> {
	const outcome = await insertTransactionalEmail(ctx, {
		name: fields.name,
		slug,
		subject: fields.subject,
		content: '[]',
		defaultLanguage: fields.defaultLanguage,
		userId: API_KEY_ACTOR,
	});
	if (!outcome.ok) {
		if (outcome.reason === 'invalid_slug_format') {
			throwInvalidInput('slug must hold only lowercase letters, digits and hyphens', {
				field: 'slug',
			});
		}
		throwAlreadyExists(`A transactional email with slug "${slug}" already exists`, {
			reason: 'slug_taken',
			field: 'slug',
		});
	}
	const inserted = await ctx.db.get(outcome.emailId);
	if (!inserted) throwInternal('The created email was not found');
	await replaceEditableFields(ctx, inserted, fields, false);
	return inserted;
}

async function reread(ctx: MutationCtx, emailId: Id<'transactionalEmails'>) {
	const row = await ctx.db.get(emailId);
	if (!row) throwInternal('The written email was not found');
	return toTransactionalEmail(row);
}

export const createForApi = internalMutation({
	args: { keyId: v.id('apiKeys'), slug: v.string(), fields: editableFieldsValidator },
	handler: async (ctx, args): Promise<WriteOutcome> => {
		const token = await spendWriteToken(ctx, args.keyId);
		if (!token.ok) return token;
		await assertTransactionalEnabled(ctx);
		const created = await createEmail(ctx, args.slug, args.fields);
		return { ok: true, email: await reread(ctx, created._id), created: true };
	},
});

export const putForApi = internalMutation({
	args: {
		keyId: v.id('apiKeys'),
		slug: v.string(),
		fields: editableFieldsValidator,
		expectedRevision: v.optional(v.number()),
		whilePublished: v.boolean(),
		canPublish: v.boolean(),
	},
	handler: async (ctx, args): Promise<WriteOutcome> => {
		const token = await spendWriteToken(ctx, args.keyId);
		if (!token.ok) return token;
		await assertTransactionalEnabled(ctx);

		const email = await findBySlug(ctx, args.slug);
		if (!email) {
			if (args.expectedRevision !== undefined) {
				throwConflict('No transactional email has this slug, so If-Match cannot match.', {
					reason: 'revision_mismatch',
					currentRevision: null,
				});
			}
			const created = await createEmail(ctx, args.slug, args.fields);
			return { ok: true, email: await reread(ctx, created._id), created: true };
		}

		assertRevision(email, args.expectedRevision);
		assertMayChangeEmail(email, args.canPublish);
		assertWhilePublished(email, args.whilePublished);
		assertLanguageKept(
			email,
			args.fields.defaultLanguage,
			supportedLanguagesOf(args.fields.translations, args.fields.defaultLanguage)
		);
		await replaceEditableFields(ctx, email, args.fields, args.whilePublished);
		return { ok: true, email: await reread(ctx, email._id), created: false };
	},
});

export const publishForApi = internalMutation({
	args: {
		keyId: v.id('apiKeys'),
		slug: v.string(),
		expectedRevision: v.optional(v.number()),
	},
	handler: async (ctx, args): Promise<TransitionOutcome> => {
		const token = await spendWriteToken(ctx, args.keyId);
		if (!token.ok) return token;
		await assertTransactionalEnabled(ctx);
		const email = await findOrThrow(ctx, args.slug);
		assertRevision(email, args.expectedRevision);
		// Publishing a live email is a no-op, so a script can publish
		// unconditionally after every import. An email the content scan held
		// for review stays held: only an admin's approval publishes it, as in
		// the editor, which offers no publish while it waits.
		if (email.status === 'draft') {
			await publishTransactionalEmail(ctx, email, API_KEY_ACTOR);
		}
		return { ok: true, email: await reread(ctx, email._id) };
	},
});

export const unpublishForApi = internalMutation({
	args: { keyId: v.id('apiKeys'), slug: v.string() },
	handler: async (ctx, args): Promise<TransitionOutcome> => {
		const token = await spendWriteToken(ctx, args.keyId);
		if (!token.ok) return token;
		await assertTransactionalEnabled(ctx);
		const email = await findOrThrow(ctx, args.slug);
		if (email.status === 'pending_review') {
			// The editor offers no way out of review but an admin's decision.
			throwInvalidState('The email is waiting for an admin to review it.', {
				reason: 'email_in_review',
			});
		}
		if (email.status === 'published') {
			await unpublishTransactionalEmail(ctx, email._id, API_KEY_ACTOR);
		}
		return { ok: true, email: await reread(ctx, email._id) };
	},
});

export const editBlocksForApi = internalMutation({
	args: { ...blockEditArgs, slug: v.string() },
	handler: async (
		ctx,
		args
	): Promise<{ ok: true; result: TransactionalEmailBlocksResult } | RateLimited> => {
		const token = await spendWriteToken(ctx, args.keyId);
		if (!token.ok) return token;
		await assertTransactionalEnabled(ctx);
		const email = await findOrThrow(ctx, args.slug);
		assertRevision(email, args.expectedRevision);
		assertMayChangeEmail(email, args.canPublish);
		assertWhilePublished(email, args.whilePublished);
		const { content, linkedBlockIds, issues, operations } = await editStoredBlocks(
			ctx,
			email,
			args.operationsJson,
			'data'
		);
		await applyTransactionalEmailEdit(
			ctx,
			email,
			{ content, linkedBlockIds, forceWhilePublished: args.whilePublished },
			API_KEY_ACTOR
		);
		return { ok: true, result: { email: await reread(ctx, email._id), issues, operations } };
	},
});

export const deleteForApi = internalMutation({
	args: { keyId: v.id('apiKeys'), slug: v.string(), canPublish: v.boolean() },
	handler: async (ctx, args): Promise<{ ok: true; id: string } | RateLimited> => {
		const token = await spendWriteToken(ctx, args.keyId);
		if (!token.ok) return token;
		await assertTransactionalEnabled(ctx);
		const email = await findOrThrow(ctx, args.slug);
		assertMayChangeEmail(email, args.canPublish);
		await ctx.runMutation(internal.transactional.lifecycle.remove, {
			emailId: email._id,
			userId: API_KEY_ACTOR,
		});
		return { ok: true, id: email._id };
	},
});

export const previewLinkForApi = internalMutation({
	args: { keyId: v.id('apiKeys'), slug: v.string() },
	handler: async (ctx, args): Promise<{ ok: true; link: PreviewLink } | RateLimited> => {
		const token = await spendWriteToken(ctx, args.keyId);
		if (!token.ok) return token;
		await assertTransactionalEnabled(ctx);
		const email = await findOrThrow(ctx, args.slug);
		const link = await insertShareLink(ctx, { transactionalEmailId: email._id }, API_KEY_ACTOR);
		return { ok: true, link: { url: link.url, expiresAt: iso(link.expiresAt) } };
	},
});
