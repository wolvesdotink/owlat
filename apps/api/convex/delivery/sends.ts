import { v, type Infer } from 'convex/values';
import { internalMutation } from '../lib/writeFence';
import type { MutationCtx, QueryCtx } from '../_generated/server';
import { authedQuery } from '../lib/authedFunctions';
import type { Id } from '../_generated/dataModel';
import { getLive, getLiveOrThrow } from '../lib/softDelete';
import { abVariantValidator } from '../lib/literalValidators';
import { sendTimeGroupValidator } from '../lib/validators/sendTime';
import {
	breakdownSampleSize,
	countRecipients,
	deliveredOf,
	readBreakdownSends,
	readCampaignSends,
	readEngagedSends,
	type CampaignCounters,
} from './campaignReportReads';
import { sendStageOf } from './sendStage';
import { hasClicked, hasOpened, hasReachedDelivered } from './sendEngagement';

// Get a single email send by ID
// all-members: campaign report data. Every role holds campaigns:manage, and
// the campaign report pages are open to editors.
export const get = authedQuery({
	args: { id: v.id('emailSends') },
	handler: async (ctx, args) => {
		const send = await ctx.db.get(args.id);
		// An erased send (contact erasure) reads as absent, as transactional
		// sends do.
		if (!send || send.deletedAt !== undefined) return null;

		// A campaign in Recently deleted reads as missing, the same as a purged
		// one: the send stays as delivery history without its name or subject.
		const campaign = await getLive(ctx, send.campaignId);

		return {
			...send,
			state: sendStageOf(send),
			// Use denormalized contact info
			contact: {
				email: send.contactEmail,
				firstName: send.contactFirstName,
				lastName: send.contactLastName,
			},
			campaign: campaign
				? {
						name: campaign.name,
						subject: campaign.subject,
					}
				: null,
		};
	},
});

/** `getStatsByCampaign` for a campaign with more sends than one query may read. */
function statsFromCounters(counters: CampaignCounters, total: number) {
	const { statsSent, statsFailed, statsOpened, statsClicked } = counters;
	return {
		total,
		// Neither sent nor failed yet. A send can fail after it went out, so the
		// two can add up to more than the recipients.
		queued: Math.max(0, total - statsSent - statsFailed),
		failed: statsFailed,
		sentThroughFallback: counters.statsFallback,
		delivered: deliveredOf(counters),
		bounced: counters.statsBounced,
		complained: counters.statsComplained,
		uniqueOpens: statsOpened,
		uniqueClicks: statsClicked,
		automatedOpens: counters.statsAutomatedOpened,
		automatedClicks: counters.statsAutomatedClicked,
		hardBounced: counters.statsHardBounced,
		softBounced: counters.statsSoftBounced,
		opensTimelineSampleSize: breakdownSampleSize(counters, 'opened'),
	};
}

// Get statistics for a campaign
// all-members: campaign report data. Every role holds campaigns:manage, and
// the campaign report pages are open to editors.
export const getStatsByCampaign = authedQuery({
	args: { campaignId: v.id('campaigns') },
	handler: async (ctx, args) => {
		await getLiveOrThrow(ctx, args.campaignId, 'Campaign');
		const { counters, all } = await readCampaignSends(ctx, args.campaignId);
		if (!all) {
			return statsFromCounters(counters, await countRecipients(ctx, args.campaignId, counters));
		}
		// Mail withdrawn with the rest of a cancelled campaign was addressed to nobody
		// in the end; the report's cancel notice counts it (`campaigns/sendHold.ts`).
		const sends = all.filter((send) => send.status !== 'cancelled');

		const stats = {
			total: sends.length,
			queued: 0,
			failed: 0,
			/** How many the fallback carried instead of the provider the route chose. */
			sentThroughFallback: 0,
			delivered: 0,
			bounced: 0,
			complained: 0,
			uniqueOpens: 0,
			uniqueClicks: 0,
			// Sends whose pixel an automated client fetched (Apple MPP, a
			// scanner). The fetch is not an open, but a reader may still have
			// opened the same send, so it can also be in `uniqueOpens`.
			automatedOpens: 0,
			// Sends whose tracked links an automated client followed (a
			// security gateway, a link scanner). Like `automatedOpens`, the
			// same send may also be in `uniqueClicks` from a reader click.
			automatedClicks: 0,
			hardBounced: 0,
			softBounced: 0,
			/** How many first recipients `getOpensTimeline` covers; `null` when all of them. */
			opensTimelineSampleSize: null,
		};

		for (const send of sends) {
			// Current-status buckets for the states a row LEAVES as it
			// progresses (queued → sent → … ). delivered/opened/clicked come
			// from the sendEngagement predicates below, which read monotonic
			// timestamps rather than `status` (see that module for why).
			if (send.status === 'queued') stats.queued++;
			else if (send.status === 'failed') stats.failed++;
			else if (send.status === 'complained') stats.complained++;
			if (send.fallbackReason) stats.sentThroughFallback++;

			// Count hard vs soft bounces from bounceType (canonical encoding;
			// see CONTEXT.md "Send status"). Sends written before the
			// sendLifecycle module may still encode the class in errorCode —
			// keep that fallback so old rows still classify.
			if (send.status === 'bounced') {
				stats.bounced++;
				const bounceClass = send.bounceType ?? (send.errorCode === 'hard_bounce' ? 'hard' : 'soft');
				if (bounceClass === 'hard') {
					stats.hardBounced++;
				} else {
					stats.softBounced++;
				}
			}

			// "Ever reached delivered" — the deliverability denominator.
			if (hasReachedDelivered(send)) stats.delivered++;
			if (hasOpened(send)) stats.uniqueOpens++;
			if (hasClicked(send)) stats.uniqueClicks++;
			if (send.automatedOpenedAt) stats.automatedOpens++;
			if (send.automatedClickedAt) stats.automatedClicks++;
		}

		return stats;
	},
});

// Batch create email send records. Accepts an optional `abVariant` per
// row — set by the Campaign send orchestrator (module) when running an
// A/B test fanout; left undefined for non-A/B campaigns.
//
// IDEMPOTENT: any contact that already has an emailSends row for this campaign
// is skipped (one `by_campaign_and_contact` point-read per row). This makes a
// retried/resumed page of the checkpointed send walker exactly-once — a hop
// that committed its sends but crashed before advancing the cursor re-runs the
// SAME page on resume and writes zero new rows. Harmless for the A/B
// materialize path (it passes a single, already-deduped array). The returned
// `ids` carry only the rows actually inserted this call.
const campaignSendInputValidator = v.object({
	campaignId: v.id('campaigns'),
	contactId: v.id('contacts'),
	personalizedSubject: v.optional(v.string()),
	// Allow passing denormalized contact info to avoid N+1 lookups during batch creation
	contactEmail: v.optional(v.string()),
	contactFirstName: v.optional(v.string()),
	contactLastName: v.optional(v.string()),
	abVariant: v.optional(abVariantValidator),
	sendTimeGroup: v.optional(sendTimeGroupValidator),
});

export type CampaignSendInput = Infer<typeof campaignSendInputValidator>;

// Kept for a send-walker hop of the previous release still running during the
// deploy; this release inserts inside the walker's page commit. Beside that
// commit it is safe: a row the commit already inserted is skipped, so it is
// never returned for a second enqueue. Remove after release N+1.
export const createBatch = internalMutation({
	args: { sends: v.array(campaignSendInputValidator) },
	handler: async (ctx, args) => await insertCampaignSends(ctx, args.sends),
});

/**
 * `createBatch` inside the caller's transaction: the send walker's page commit
 * inserts the rows together with the enqueue chunks and the checkpoint.
 */
export async function insertCampaignSends(
	ctx: MutationCtx,
	sends: readonly CampaignSendInput[]
): Promise<{ contactId: Id<'contacts'>; emailSendId: Id<'emailSends'> }[]> {
	const now = Date.now();
	// (contactId → emailSendId) for the rows actually inserted THIS call.
	// Returning the join (not a positional id array) lets callers enqueue
	// exactly the newly-created rows even when the idempotent guard skipped
	// some inputs — a bare positional array would misalign on resume.
	const created: { contactId: Id<'contacts'>; emailSendId: Id<'emailSends'> }[] = [];

	for (const send of sends) {
		// Exactly-once guard: skip a contact that already has a send row for
		// this campaign. The walker may re-run a committed page on resume.
		const existing = await ctx.db
			.query('emailSends')
			.withIndex('by_campaign_and_contact', (q) =>
				q.eq('campaignId', send.campaignId).eq('contactId', send.contactId)
			)
			.first();
		if (existing) continue;

		// Use provided contact info or fetch it
		let contactEmail = send.contactEmail;
		let contactFirstName = send.contactFirstName;
		let contactLastName = send.contactLastName;

		if (!contactEmail) {
			const contact = await ctx.db.get(send.contactId);
			if (!contact) {
				// Skip sends for deleted contacts
				continue;
			}
			contactEmail = contact.email;
			contactFirstName = contact.firstName;
			contactLastName = contact.lastName;
		}

		// Skip emailless contacts — emailSends is the email send-path
		// table; phone/SMS/WhatsApp/generic-only contacts can't receive
		// here and the SNAPSHOT field must be a real address.
		if (!contactEmail) continue;

		const id = await ctx.db.insert('emailSends', {
			campaignId: send.campaignId,
			contactId: send.contactId,
			// Denormalize contact info to avoid N+1 queries on read
			contactEmail,
			contactFirstName,
			contactLastName,
			status: 'queued',
			personalizedSubject: send.personalizedSubject,
			queuedAt: now,
			...(send.abVariant !== undefined ? { abVariant: send.abVariant } : {}),
			...(send.sendTimeGroup !== undefined ? { sendTimeGroup: send.sendTimeGroup } : {}),
		});
		created.push({ contactId: send.contactId, emailSendId: id });
	}

	return created;
}

// Status writes (markAsSent / markAsDelivered / recordOpen / recordClick /
// markAsBounced / markAsComplained / markAsFailed) were consolidated into
// `delivery/sendLifecycle.ts` — the single writer of `emailSends.status`.
// Callers should invoke `internal.delivery.sendLifecycle.transition` with a
// SendRef `{ kind: 'campaign', id }` and a typed transition input. See
// CONTEXT.md "Send lifecycle".

// Get opens timeline data for a campaign, grouped by hour. It may cover only the
// first recipients: `getStatsByCampaign.opensTimelineSampleSize`.
// all-members: campaign report data. Every role holds campaigns:manage, and
// the campaign report pages are open to editors.
export const getOpensTimeline = authedQuery({
	args: { campaignId: v.id('campaigns') },
	handler: async (ctx, args) => {
		await getLiveOrThrow(ctx, args.campaignId, 'Campaign');
		const { sends } = await readBreakdownSends(ctx, args.campaignId, 'opened');

		// Filter to only opened emails and group by hour
		const opensByHour: Record<string, number> = {};

		for (const send of sends) {
			if (hasOpened(send)) {
				// Round to hour
				const hourTimestamp = Math.floor(send.openedAt / (1000 * 60 * 60)) * (1000 * 60 * 60);
				const hourKey = hourTimestamp.toString();
				opensByHour[hourKey] = (opensByHour[hourKey] || 0) + 1;
			}
		}

		// Convert to sorted array
		const timeline = Object.entries(opensByHour)
			.map(([timestamp, count]) => ({
				timestamp: parseInt(timestamp),
				count,
			}))
			.sort((a, b) => a.timestamp - b.timestamp);

		return timeline;
	},
});

/** One page of the sends a reader opened or clicked, most recent first. */
async function readEngagedPage(
	ctx: QueryCtx,
	args: { campaignId: Id<'campaigns'>; limit?: number; offset?: number },
	engagement: 'opened' | 'clicked'
) {
	const offset = args.offset || 0;
	const end = offset + (args.limit || 10);
	const { counters, all } = await readCampaignSends(ctx, args.campaignId);
	if (!all) {
		const total = engagement === 'opened' ? counters.statsOpened : counters.statsClicked;
		// One more than the page tells whether another follows. Paging ends at the
		// newest sends one query can read.
		const newest = await readEngagedSends(ctx, args.campaignId, engagement, end + 1);
		return {
			paginatedSends: newest.slice(offset, end),
			total,
			hasMore: newest.length > end,
		};
	}
	const at = (send: (typeof all)[number]) =>
		(engagement === 'opened' ? send.openedAt : send.clickedAt) ?? 0;
	const engaged = all.filter(engagement === 'opened' ? hasOpened : hasClicked);
	engaged.sort((a, b) => at(b) - at(a));
	return {
		paginatedSends: engaged.slice(offset, end),
		total: engaged.length,
		hasMore: end < engaged.length,
	};
}

// Get contacts who opened a campaign (with pagination)
// all-members: campaign report data. Every role holds campaigns:manage, and
// the campaign report pages are open to editors.
export const getOpenedContacts = authedQuery({
	args: {
		campaignId: v.id('campaigns'),
		limit: v.optional(v.number()),
		offset: v.optional(v.number()),
	},
	handler: async (ctx, args) => {
		await getLiveOrThrow(ctx, args.campaignId, 'Campaign');
		const { paginatedSends, total, hasMore } = await readEngagedPage(ctx, args, 'opened');

		// Use denormalized contact info (no N+1 queries)
		const sendsWithContacts = paginatedSends.map((send) => ({
			_id: send._id,
			openedAt: send.openedAt,
			openCount: send.openCount || 1,
			contact: {
				_id: send.contactId,
				email: send.contactEmail,
				firstName: send.contactFirstName,
				lastName: send.contactLastName,
			},
		}));

		return {
			sends: sendsWithContacts,
			total,
			hasMore,
		};
	},
});

// Get contacts who clicked in a campaign (with pagination)
// all-members: campaign report data. Every role holds campaigns:manage, and
// the campaign report pages are open to editors.
export const getClickedContacts = authedQuery({
	args: {
		campaignId: v.id('campaigns'),
		limit: v.optional(v.number()),
		offset: v.optional(v.number()),
	},
	handler: async (ctx, args) => {
		await getLiveOrThrow(ctx, args.campaignId, 'Campaign');
		const { paginatedSends, total, hasMore } = await readEngagedPage(ctx, args, 'clicked');

		// Use denormalized contact info (no N+1 queries)
		const sendsWithContacts = paginatedSends.map((send) => ({
			_id: send._id,
			clickedAt: send.clickedAt,
			clickedLinks: send.clickedLinks || [],
			contact: {
				_id: send.contactId,
				email: send.contactEmail,
				firstName: send.contactFirstName,
				lastName: send.contactLastName,
			},
		}));

		return {
			sends: sendsWithContacts,
			total,
			hasMore,
		};
	},
});

// Get link click stats aggregated by URL for a campaign (for click heatmap)
// all-members: campaign report data. Every role holds campaigns:manage, and
// the campaign report pages are open to editors.
export const getLinkClickStats = authedQuery({
	args: { campaignId: v.id('campaigns') },
	handler: async (ctx, args) => {
		await getLiveOrThrow(ctx, args.campaignId, 'Campaign');
		// Rate denominator for the heatmap: the same "ever reached delivered"
		// rule as getStatsByCampaign, so the per-link click rate and the
		// campaign click rate on the report page share one denominator.
		const {
			sends,
			delivered: totalDelivered,
			sampleSize,
		} = await readBreakdownSends(ctx, args.campaignId, 'clicked');

		// Aggregate clicks by URL
		const linkStats: Record<string, { url: string; clicks: number; uniqueClickers: number }> = {};

		for (const send of sends) {
			if (send.clickedLinks && send.clickedLinks.length > 0) {
				// Track which URLs this contact clicked (for unique clicker count)
				const clickedUrlsForThisContact = new Set<string>();

				for (const link of send.clickedLinks) {
					const url = link.url;

					// Initialize stats for this URL if needed
					if (!linkStats[url]) {
						linkStats[url] = { url, clicks: 0, uniqueClickers: 0 };
					}

					// Count total clicks
					linkStats[url].clicks++;

					// Track unique clickers (only count once per contact per URL)
					if (!clickedUrlsForThisContact.has(url)) {
						clickedUrlsForThisContact.add(url);
						linkStats[url].uniqueClickers++;
					}
				}
			}
		}

		// Convert to array and sort by clicks descending
		const sortedStats = Object.values(linkStats).sort((a, b) => b.clicks - a.clicks);

		return {
			links: sortedStats,
			totalDelivered,
			sampleSize,
			totalUniqueClicks: sortedStats.reduce((sum, s) => sum + s.uniqueClickers, 0),
		};
	},
});
