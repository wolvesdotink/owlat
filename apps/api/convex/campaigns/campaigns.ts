import { v } from 'convex/values';
import { campaignsQuery, campaignsMutation } from './_helpers';
import { paginationOptsValidator } from 'convex/server';
import { hasPermission, requirePermission } from '../lib/sessionOrganization';
import type { MutationCtx } from '../_generated/server';
import type { Doc, Id } from '../_generated/dataModel';
import { getLive, getLiveOrThrow } from '../lib/softDelete';
import { restoreCampaign, softDeleteCampaign } from './deletion';
import { listResources } from '../lib/listing';
import { campaignListing } from './listing';
import { buildSearchableText } from '../lib/queryHelpers';
import { validateStringLength, STRING_LIMITS, sanitizeEmailHeaderValue } from '../lib/inputGuards';
import { trackEvent } from '../lib/posthogHelpers';
import { recordAuditLog } from '../lib/auditLog';
import { recordListingCounter } from '../lib/listingCounters';
import { getOrThrow, throwForbidden, throwInvalidState } from '../_utils/errors';
import { campaignStatusValidator } from '../lib/convexValidators';
import { audienceValidator } from './audience';
import {
	seedDefaultSenderIfNeeded,
	isCampaignSenderAllowed,
	senderNotAllowedMessage,
} from './senders';
import { requireDraftCampaign } from './guards';

// Query to get campaign with related data (template, topic, segment)
// all-members: every member may manage and send campaigns (campaigns:manage
// includes editors); the joined template, topic and segment are member-readable.
export const getWithRelations = campaignsQuery({
	args: { campaignId: v.id('campaigns') },
	handler: async (ctx, args) => {
		const campaign = await getLive(ctx, args.campaignId);
		if (!campaign) return null;

		// Derive the targeted topic/segment id from the discriminated audience.
		const topicId = campaign.audience?.kind === 'topic' ? campaign.audience.topicId : undefined;
		const segmentId =
			campaign.audience?.kind === 'segment' ? campaign.audience.segmentId : undefined;

		// Get related entities in parallel
		const [emailTemplate, topic, segment] = await Promise.all([
			// A template in Recently deleted reads as none: the send would refuse it.
			campaign.emailTemplateId ? getLive(ctx, campaign.emailTemplateId) : null,
			topicId ? ctx.db.get(topicId) : null,
			segmentId ? ctx.db.get(segmentId) : null,
		]);

		// The wizard and the report show one language of the email. The archived
		// copy and the translations are each as large as the email again, and
		// nothing that reads this query renders them.
		const { archiveHtmlContent: _archive, ...fields } = campaign;
		return {
			...fields,
			emailTemplate: emailTemplate && withoutUnshownBodies(emailTemplate),
			topic,
			segment,
		};
	},
});

function withoutUnshownBodies(template: Doc<'emailTemplates'>) {
	const {
		translations: _translations,
		htmlTranslations: _htmlTranslations,
		plainTextContent: _plainText,
		...shown
	} = template;
	return shown;
}

// Mutation to update campaign basics (step 1 of wizard)
export const updateBasics = campaignsMutation({
	args: {
		campaignId: v.id('campaigns'),
		name: v.optional(v.string()),
		fromName: v.optional(v.string()),
		fromEmail: v.optional(v.string()),
		replyTo: v.optional(v.string()),
		archiveEnabled: v.optional(v.boolean()),
	},
	handler: async (ctx, args, session) => {
		// Validate input lengths
		if (args.name) validateStringLength(args.name, STRING_LIMITS.NAME, 'Name');

		// authz: requireDraftCampaign enforces campaigns:manage
		const campaign = await requireDraftCampaign(ctx, session, args.campaignId, 'edit campaigns');

		const updates: {
			name?: string;
			fromName?: string;
			fromEmail?: string;
			replyTo?: string;
			archiveEnabled?: boolean;
			searchableText?: string;
			updatedAt: number;
		} = { updatedAt: Date.now() };

		if (args.name !== undefined) {
			updates.name = args.name.trim();
		}

		if (args.fromName !== undefined) {
			updates.fromName = sanitizeEmailHeaderValue(args.fromName);
		}

		if (args.fromEmail !== undefined) {
			const fromEmail = args.fromEmail.trim();
			updates.fromEmail = fromEmail;
			if (fromEmail) {
				// Self-heal an upgraded deployment (empty curated list) so the org's own
				// default address stays usable, then enforce the curated-sender gate so
				// there is no way to persist an off-list address from the API — the
				// wizard offers only on-list senders (or a custom one when the toggle is
				// on). The verified-domain floor is enforced separately at send time
				// (preflight / testSend), keeping its dedicated "domain not verified" copy.
				await seedDefaultSenderIfNeeded(ctx);
				if (!(await isCampaignSenderAllowed(ctx, fromEmail))) {
					throwForbidden(senderNotAllowedMessage(fromEmail));
				}
			}
		}

		if (args.replyTo !== undefined) {
			updates.replyTo = sanitizeEmailHeaderValue(args.replyTo);
		}

		if (args.archiveEnabled !== undefined) {
			updates.archiveEnabled = args.archiveEnabled;
		}

		// Update searchableText if name changed
		if (args.name !== undefined) {
			const newName = updates.name ?? campaign.name;
			const newSubject = campaign.subject ?? '';
			updates.searchableText = buildSearchableText(newName, newSubject);
		}

		await ctx.db.patch(args.campaignId, updates);
		return args.campaignId;
	},
});

/**
 * Take a sent campaign's public archive down, or put it back. Only a campaign
 * that was sent with an archive has one to switch: `archiveToken` is the link
 * its readers got. The draft's own choice is `updateBasics`.
 */
export const setArchiveEnabled = campaignsMutation({
	args: { campaignId: v.id('campaigns'), archiveEnabled: v.boolean() },
	handler: async (ctx, { campaignId, archiveEnabled }, session): Promise<null> => {
		requirePermission(
			hasPermission(session.role, 'campaigns:manage'),
			'You do not have permission to change the campaign archive'
		);
		const campaign = await getLiveOrThrow(ctx, campaignId, 'Campaign');
		if (!campaign.archiveToken) {
			throwInvalidState('This campaign was not sent with a public archive');
		}
		// Not `updatedAt`: on a sent campaign the report reads it as the end of the send.
		await ctx.db.patch(campaignId, { archiveEnabled });
		await recordAuditLog(ctx, {
			userId: session.userId,
			action: 'campaign.updated',
			resource: 'campaign',
			resourceId: campaignId,
			details: { archiveEnabled },
		});
		return null;
	},
});

// Mutation to update campaign audience (step 2 of wizard). Speaks the
// snapshot-free `Audience`; the `frozenFilters` send-time snapshot
// is written by the orchestrator/preflight, not here.
export const updateAudience = campaignsMutation({
	args: {
		campaignId: v.id('campaigns'),
		audience: audienceValidator,
	},
	handler: async (ctx, args, session) => {
		// authz: requireDraftCampaign enforces campaigns:manage
		await requireDraftCampaign(ctx, session, args.campaignId, 'edit campaign audience');

		// Validate the referenced segment exists (parity with the old
		// behaviour, which loaded the segment to snapshot its filters).
		if (args.audience.kind === 'segment') {
			await getOrThrow(ctx, args.audience.segmentId, 'Segment');
		}

		await ctx.db.patch(args.campaignId, {
			audience: args.audience,
			updatedAt: Date.now(),
		});

		return args.campaignId;
	},
});

// Mutation to update campaign content (step 3 of wizard)
export const updateContent = campaignsMutation({
	args: {
		campaignId: v.id('campaigns'),
		emailTemplateId: v.id('emailTemplates'),
		subject: v.optional(v.string()),
	},
	handler: async (ctx, args, session) => {
		// Validate input lengths
		if (args.subject) validateStringLength(args.subject, STRING_LIMITS.SUBJECT, 'Subject');

		// authz: requireDraftCampaign enforces campaigns:manage
		const campaign = await requireDraftCampaign(
			ctx,
			session,
			args.campaignId,
			'edit campaign content'
		);

		// Verify template exists (and is not in Recently deleted)
		await getLiveOrThrow(ctx, args.emailTemplateId, 'Email template');

		// Update searchableText if subject changed
		const newSubject = args.subject?.trim() ?? campaign.subject ?? '';
		const searchableText = buildSearchableText(campaign.name, newSubject);

		await ctx.db.patch(args.campaignId, {
			emailTemplateId: args.emailTemplateId,
			subject: args.subject?.trim(),
			searchableText,
			updatedAt: Date.now(),
		});

		return args.campaignId;
	},
});

/**
 * The audience without the segment filters a send froze (`sendQueries.ts:
 * freezeAudience`): a copy goes to who is in the segment when it is sent.
 */
function unfrozenAudience(audience: Doc<'campaigns'>['audience']): Doc<'campaigns'>['audience'] {
	return audience?.kind === 'segment'
		? { kind: 'segment', segmentId: audience.segmentId }
		: audience;
}

/**
 * Duplicate a campaign: everything its author set up for the mail itself goes
 * with the copy. When it goes out does not (`scheduledAt`, the recipient's time
 * zone or best hour, sending over several days): those are answers to one
 * schedule, chosen again when the copy is scheduled.
 */
export const duplicate = campaignsMutation({
	args: { campaignId: v.id('campaigns') },
	handler: async (ctx, args, session) => {
		requirePermission(
			hasPermission(session.role, 'campaigns:manage'),
			'You do not have permission to duplicate campaigns'
		);

		const campaign = await getLiveOrThrow(ctx, args.campaignId, 'Campaign');

		const now = Date.now();
		const newName = `Copy of ${campaign.name}`;

		// Build searchable text for full-text search
		const searchableText = buildSearchableText(newName, campaign.subject);

		const duplicateId = await ctx.db.insert('campaigns', {
			name: newName,
			emailTemplateId: campaign.emailTemplateId,
			status: 'draft', // Duplicates always start as drafts
			fromName: campaign.fromName,
			fromEmail: campaign.fromEmail,
			replyTo: campaign.replyTo,
			subject: campaign.subject,
			audience: unfrozenAudience(campaign.audience),
			gmailPromotion: campaign.gmailPromotion,
			archiveEnabled: campaign.archiveEnabled,
			// The test as it was set up, without its result.
			...(campaign.isABTest && campaign.abTestConfig
				? { isABTest: true, abTestConfig: campaign.abTestConfig, abTestStatus: 'pending' as const }
				: {}),
			searchableText,
			createdAt: now,
			updatedAt: now,
		});
		await recordListingCounter(ctx, 'campaignStatus', null, { status: 'draft' });
		return duplicateId;
	},
});

// Mutation to delete a campaign: it moves to Recently deleted, restorable for
// 30 days (campaigns/deletion.ts). Deleting one already there is a no-op.
export const remove = campaignsMutation({
	args: { campaignId: v.id('campaigns') },
	handler: async (ctx, args, session) => {
		requirePermission(
			hasPermission(session.role, 'campaigns:manage'),
			'You do not have permission to delete campaigns'
		);

		const campaign = await getOrThrow(ctx, args.campaignId, 'Campaign');
		await softDeleteCampaign(ctx, campaign, session.userId);
	},
});

// Bring a campaign back from Recently deleted. The permission a delete needs,
// whoever deleted it. Restoring a live campaign is a no-op.
export const restore = campaignsMutation({
	args: { campaignId: v.id('campaigns') },
	handler: async (ctx, args, session) => {
		requirePermission(
			hasPermission(session.role, 'campaigns:manage'),
			'You do not have permission to restore campaigns'
		);
		await restoreCampaign(ctx, args.campaignId, session.userId);
	},
});

// ==========================================
// SESSION-BASED QUERIES AND MUTATIONS (US-405)
// These derive auth from the BetterAuth session.
// ==========================================

/**
 * List campaigns with cursor-based pagination.
 */
// all-members: every member may manage and send campaigns (campaigns:manage includes editors).
export const list = campaignsQuery({
	args: {
		status: v.optional(campaignStatusValidator),
		search: v.optional(v.string()),
		paginationOpts: paginationOptsValidator,
	},
	handler: async (ctx, args) => {
		return listResources(ctx.db, campaignListing, {
			search: args.search,
			filters: { status: args.status },
			paginationOpts: args.paginationOpts,
		});
	},
});

/**
 * Create a new campaign.
 */
export const create = campaignsMutation({
	args: {
		name: v.string(),
	},
	handler: async (ctx, args, session) => {
		// Validate input lengths
		validateStringLength(args.name, STRING_LIMITS.NAME, 'Name');

		requirePermission(
			hasPermission(session.role, 'campaigns:manage'),
			'You do not have permission to create campaigns'
		);
		return await insertDraftCampaign(ctx, session, { name: args.name });
	},
});

/**
 * Insert a campaign at `draft`, optionally with its email attached: the row
 * `create` makes, and the one the AI drafting commit (`emailGeneration/commit.ts`)
 * makes inside its own transaction. The public API (`publicApi/campaigns.ts`)
 * inserts through it too, with an API key as the actor. No audience, sender or schedule: those
 * stay the author's to set. The caller checks `campaigns:manage` and that the
 * template is live.
 */
export async function insertDraftCampaign(
	ctx: MutationCtx,
	session: { userId: string },
	args: {
		name: string;
		subject?: string;
		emailTemplateId?: Id<'emailTemplates'>;
		generatedBy?: 'ai';
	}
): Promise<Id<'campaigns'>> {
	const now = Date.now();
	const name = args.name.trim();
	const subject = args.subject?.trim();

	// Build searchable text for full-text search
	const searchableText = buildSearchableText(name, subject);

	const campaignId = await ctx.db.insert('campaigns', {
		name,
		status: 'draft',
		...(args.emailTemplateId ? { emailTemplateId: args.emailTemplateId } : {}),
		...(subject ? { subject } : {}),
		searchableText,
		createdAt: now,
		updatedAt: now,
	});
	await recordListingCounter(ctx, 'campaignStatus', null, { status: 'draft' });

	await recordAuditLog(ctx, {
		userId: session.userId,
		action: 'campaign.created',
		resource: 'campaign',
		resourceId: campaignId,
		details: { name, ...(args.generatedBy ? { generatedBy: args.generatedBy } : {}) },
	});

	await trackEvent(ctx, session, 'campaign_created', { campaignId });

	return campaignId;
}
