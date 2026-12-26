/**
 * What the `/api/v1/campaigns` routes read and write (`campaignsHttp.ts`), in
 * the public contract's shape.
 *
 * Only a draft can be changed or deleted here, and nothing here schedules or
 * sends: a key prepares a campaign, a person reviews and starts it in the app.
 */

import { v, type Infer } from 'convex/values';
import type { Campaign } from '@owlat/public-contract';
import type { Doc, Id } from '../_generated/dataModel';
import { internalQuery, type MutationCtx, type QueryCtx } from '../_generated/server';
import { internalMutation } from '../lib/writeFence';
import {
	throwForbidden,
	throwInvalidInput,
	throwInvalidState,
	throwNotFound,
} from '../_utils/errors';
import { insertDraftCampaign } from '../campaigns/campaigns';
import { activeSendPause } from '../campaigns/pauseGuard';
import { cancelledRest } from '../campaigns/unsentMail';
import { softDeleteCampaign } from '../campaigns/deletion';
import {
	isCampaignSenderAllowed,
	seedDefaultSenderIfNeeded,
	senderNotAllowedMessage,
} from '../campaigns/senders';
import { featureDisabledMessage, isFeatureEnabled } from '../lib/featureFlags';
import { isValidEmail, sanitizeEmailHeaderValue } from '../lib/inputGuards';
import { paginateClientCursor } from '../lib/pagination';
import { buildSearchableText } from '../lib/queryHelpers';
import { getLive, getLiveOrThrow } from '../lib/softDelete';
import { API_KEY_ACTOR, isoTime as iso, spendWriteToken, type RateLimited } from './templateWrites';

const NOUN = 'Campaign';

function audienceOf(audience: Doc<'campaigns'>['audience']): Campaign['audience'] {
	if (!audience) return null;
	return audience.kind === 'topic'
		? { kind: 'topic', topicId: audience.topicId }
		: { kind: 'segment', segmentId: audience.segmentId };
}

function toCampaign(row: Doc<'campaigns'>): Campaign {
	const pause = activeSendPause(row);
	const rest = cancelledRest(row, undefined);
	return {
		id: row._id,
		name: row.name,
		status: row.status,
		pause: pause && {
			reason: pause.reason,
			pausedAt: iso(pause.pausedAt),
			sent: pause.sent,
			count: pause.count,
		},
		restCancelled: row.sendCancel
			? {
					cancelledAt: iso(row.sendCancel.cancelledAt),
					notSent: rest?.isComplete ? rest.count : null,
				}
			: null,
		templateId: row.emailTemplateId ?? null,
		// The app stores a cleared text field as an empty string.
		subject: row.subject || null,
		fromName: row.fromName || null,
		fromEmail: row.fromEmail || null,
		replyTo: row.replyTo || null,
		audience: audienceOf(row.audience),
		scheduledAt: row.scheduledAt === undefined ? null : iso(row.scheduledAt),
		sentAt: row.sentAt === undefined ? null : iso(row.sentAt),
		createdAt: iso(row.createdAt),
		updatedAt: iso(row.updatedAt),
	};
}

/** The dashboard's floor for campaigns, with the reason the contract names. */
async function assertCampaignsEnabled(ctx: QueryCtx | MutationCtx): Promise<void> {
	if (await isFeatureEnabled(ctx, 'campaigns')) return;
	throwForbidden(featureDisabledMessage('campaigns'), {
		reason: 'feature_disabled',
		feature: 'campaigns',
	});
}

export const listForApi = internalQuery({
	args: { limit: v.number(), cursor: v.union(v.string(), v.null()) },
	handler: async (ctx, args) => {
		await assertCampaignsEnabled(ctx);
		const page = await paginateClientCursor(
			ctx.db
				.query('campaigns')
				.withIndex('by_deleted_at_and_updated_at', (q) => q.eq('deletedAt', undefined))
				.order('desc'),
			{ numItems: args.limit, cursor: args.cursor }
		);
		return {
			data: page.page.map(toCampaign),
			pagination: {
				limit: args.limit,
				cursor: page.isDone ? null : page.continueCursor,
				isDone: page.isDone,
			},
		};
	},
});

export const getForApi = internalQuery({
	args: { campaignId: v.string() },
	handler: async (ctx, args): Promise<Campaign | null> => {
		await assertCampaignsEnabled(ctx);
		const campaignId = ctx.db.normalizeId('campaigns', args.campaignId);
		const campaign = campaignId && (await getLive(ctx, campaignId));
		return campaign ? toCampaign(campaign) : null;
	},
});

const clearableString = v.optional(v.union(v.string(), v.null()));

/** The fields a write names: one left out keeps its value, `null` clears it. */
const campaignFieldsValidator = v.object({
	name: v.optional(v.string()),
	templateId: clearableString,
	subject: clearableString,
	fromName: clearableString,
	fromEmail: clearableString,
	replyTo: clearableString,
	audience: v.optional(
		v.union(
			v.null(),
			v.object({ kind: v.literal('topic'), topicId: v.string() }),
			v.object({ kind: v.literal('segment'), segmentId: v.string() })
		)
	),
});

type CampaignFields = Infer<typeof campaignFieldsValidator>;

async function templateOf(ctx: MutationCtx, templateId: string): Promise<Id<'emailTemplates'>> {
	const id = ctx.db.normalizeId('emailTemplates', templateId);
	if (!id || !(await getLive(ctx, id))) {
		throwInvalidInput(`The template "${templateId}" does not exist`, { field: 'templateId' });
	}
	return id;
}

async function audienceFrom(
	ctx: MutationCtx,
	audience: NonNullable<CampaignFields['audience']>
): Promise<NonNullable<Doc<'campaigns'>['audience']>> {
	if (audience.kind === 'topic') {
		const topicId = ctx.db.normalizeId('topics', audience.topicId);
		if (!topicId || !(await ctx.db.get(topicId))) {
			throwInvalidInput(`The topic "${audience.topicId}" does not exist`, {
				field: 'audience.topicId',
			});
		}
		return { kind: 'topic', topicId };
	}
	const segmentId = ctx.db.normalizeId('segments', audience.segmentId);
	if (!segmentId || !(await ctx.db.get(segmentId))) {
		throwInvalidInput(`The segment "${audience.segmentId}" does not exist`, {
			field: 'audience.segmentId',
		});
	}
	return { kind: 'segment', segmentId };
}

/** A sender address as the app's own campaign form accepts it. */
async function senderOf(ctx: MutationCtx, value: string): Promise<string | undefined> {
	const fromEmail = value.trim();
	if (!fromEmail) return undefined;
	if (!isValidEmail(fromEmail)) {
		throwInvalidInput('fromEmail must be an email address', { field: 'fromEmail' });
	}
	await seedDefaultSenderIfNeeded(ctx);
	if (!(await isCampaignSenderAllowed(ctx, fromEmail))) {
		throwForbidden(senderNotAllowedMessage(fromEmail), {
			reason: 'sender_not_allowed',
			field: 'fromEmail',
		});
	}
	return fromEmail;
}

/** The columns a write changes. A cleared column is set to `undefined`, which removes it. */
async function patchOf(
	ctx: MutationCtx,
	campaign: Doc<'campaigns'>,
	fields: CampaignFields
): Promise<Partial<Doc<'campaigns'>>> {
	const patch: Partial<Doc<'campaigns'>> = {};
	if (fields.name !== undefined) patch.name = fields.name.trim();
	if (fields.templateId !== undefined) {
		patch.emailTemplateId =
			fields.templateId === null ? undefined : await templateOf(ctx, fields.templateId);
	}
	if (fields.subject !== undefined) patch.subject = fields.subject?.trim() || undefined;
	if (fields.fromName !== undefined) {
		patch.fromName = sanitizeEmailHeaderValue(fields.fromName ?? '') || undefined;
	}
	if (fields.fromEmail !== undefined) {
		patch.fromEmail = await senderOf(ctx, fields.fromEmail ?? '');
	}
	if (fields.replyTo !== undefined) {
		const replyTo = sanitizeEmailHeaderValue(fields.replyTo ?? '');
		if (replyTo && !isValidEmail(replyTo)) {
			throwInvalidInput('replyTo must be an email address', { field: 'replyTo' });
		}
		patch.replyTo = replyTo || undefined;
	}
	if (fields.audience !== undefined) {
		patch.audience =
			fields.audience === null ? undefined : await audienceFrom(ctx, fields.audience);
	}
	const subject = 'subject' in patch ? patch.subject : campaign.subject;
	patch.searchableText = buildSearchableText(patch.name ?? campaign.name, subject);
	patch.updatedAt = Date.now();
	return patch;
}

/** The live campaign, refused unless it is still a draft. */
async function draftOrThrow(ctx: MutationCtx, campaignId: string): Promise<Doc<'campaigns'>> {
	const id = ctx.db.normalizeId('campaigns', campaignId);
	if (!id) throwNotFound(NOUN);
	const campaign = await getLiveOrThrow(ctx, id, NOUN);
	if (campaign.status !== 'draft') {
		throwInvalidState(
			`The campaign is ${campaign.status.replace('_', ' ')}. The API changes and deletes only drafts.`,
			{ reason: 'campaign_not_draft', status: campaign.status }
		);
	}
	return campaign;
}

type WriteOutcome = { ok: true; campaign: Campaign } | RateLimited;

export const createForApi = internalMutation({
	args: { keyId: v.id('apiKeys'), fields: campaignFieldsValidator },
	handler: async (ctx, args): Promise<WriteOutcome> => {
		const token = await spendWriteToken(ctx, args.keyId);
		if (!token.ok) return token;
		await assertCampaignsEnabled(ctx);
		const campaignId = await insertDraftCampaign(
			ctx,
			{ userId: API_KEY_ACTOR },
			{ name: args.fields.name ?? '' }
		);
		const campaign = await getLiveOrThrow(ctx, campaignId, NOUN);
		await ctx.db.patch(campaignId, await patchOf(ctx, campaign, args.fields));
		return { ok: true, campaign: toCampaign(await getLiveOrThrow(ctx, campaignId, NOUN)) };
	},
});

export const updateForApi = internalMutation({
	args: {
		keyId: v.id('apiKeys'),
		campaignId: v.string(),
		fields: campaignFieldsValidator,
	},
	handler: async (ctx, args): Promise<WriteOutcome> => {
		const token = await spendWriteToken(ctx, args.keyId);
		if (!token.ok) return token;
		await assertCampaignsEnabled(ctx);
		const campaign = await draftOrThrow(ctx, args.campaignId);
		await ctx.db.patch(campaign._id, await patchOf(ctx, campaign, args.fields));
		return { ok: true, campaign: toCampaign(await getLiveOrThrow(ctx, campaign._id, NOUN)) };
	},
});

export const deleteForApi = internalMutation({
	args: { keyId: v.id('apiKeys'), campaignId: v.string() },
	handler: async (ctx, args): Promise<{ ok: true; id: string } | RateLimited> => {
		const token = await spendWriteToken(ctx, args.keyId);
		if (!token.ok) return token;
		await assertCampaignsEnabled(ctx);
		await softDeleteCampaign(ctx, await draftOrThrow(ctx, args.campaignId), API_KEY_ACTOR);
		return { ok: true, id: args.campaignId };
	},
});
