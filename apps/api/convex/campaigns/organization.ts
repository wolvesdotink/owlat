import type { Doc } from '../_generated/dataModel';
import { campaignsQuery } from './_helpers';
import { countFacet } from '../lib/listing';
import { campaignListing } from './listing';

// Query to count campaigns by status (API-key shell) — the descriptor's
// `byStatus` facet returns per-status counts plus their `total`.
// all-members: per-status counts behind the campaign list every member may read.
export const countByStatusByOrganization = campaignsQuery({
	args: {},
	handler: async (ctx) => {
		const counts = await countFacet(ctx.db, campaignListing, 'byStatus');
		return counts as Record<string, number>;
	},
});

// A campaign only ever "needs a human decision" while it sits in one of these
// low-cardinality, inherently transient states: scheduled (going out), sending
// (an A/B split awaiting its winner), cancelled (a stopped send), or
// pending_review. The high-volume browse states (draft / sent) are not scanned
// (the one draft that needs a person, a refused scheduled start, is read
// through its own index below), so the command center can classify attention over
// the WHOLE candidate set — not just the loaded page — without scanning every
// campaign. This keeps the "Needs attention empty ⇔ nothing needs you" promise
// honest even past the first page of a large org.
const ATTENTION_CANDIDATE_STATUSES = [
	'scheduled',
	'sending',
	'cancelled',
	'pending_review',
] as const;

// `cancelled` is terminal, so unlike the other three states it never drains:
// every stopped send would stay a candidate forever and the scan would grow
// with the org's age. A stop is only worth reviving while it is recent, so the
// cancelled bucket is the ones touched in the last 30 days, read as an index
// range on `updatedAt` (plan C10). Older ones stay under the Cancelled pill.
export const CANCELLED_ATTENTION_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

// A draft is a browse state, but one a scheduled start was refused for
// (`startRefusal`, written by the start gate when it gives up) is waiting on a
// person until it is scheduled or sent again, which clears the refusal. Read
// from its own index, so the scan never walks ordinary drafts.

// bounded: each attention state is transient/small (cancelled by the window
// above); capped well above any real count so the scan can never run unbounded.
const ATTENTION_CANDIDATE_CAP = 1000;

// Only the fields the command center's attention classifier + row actually
// read. Projecting keeps the live subscription off the heavy per-campaign
// payload (archiveHtmlContent, the frozen `audience` snapshot, abTestConfig),
// so a large cancelled backlog carrying archived HTML can't push the result
// toward Convex's function-result cap.
type AttentionCandidate = Pick<
	Doc<'campaigns'>,
	| '_id'
	| 'name'
	| 'subject'
	| 'status'
	| 'scheduledAt'
	| 'sentAt'
	| 'isABTest'
	| 'abTestStatus'
	| 'abWinner'
	| 'contentBlockReason'
	| 'startHold'
	| 'startRefusal'
	| 'sendPause'
	| 'sendCancel'
	| 'updatedAt'
	| 'statsSent'
	| 'statsDelivered'
	| 'statsOpened'
	| 'statsClicked'
	| 'abVariantBSent'
	| 'abVariantBOpened'
>;

function projectCandidate(c: Doc<'campaigns'>): AttentionCandidate {
	return {
		_id: c._id,
		name: c.name,
		subject: c.subject,
		status: c.status,
		scheduledAt: c.scheduledAt,
		sentAt: c.sentAt,
		isABTest: c.isABTest,
		abTestStatus: c.abTestStatus,
		abWinner: c.abWinner,
		contentBlockReason: c.contentBlockReason,
		startHold: c.startHold,
		startRefusal: c.startRefusal,
		sendPause: c.sendPause,
		sendCancel: c.sendCancel,
		updatedAt: c.updatedAt,
		statsSent: c.statsSent,
		statsDelivered: c.statsDelivered,
		statsOpened: c.statsOpened,
		statsClicked: c.statsClicked,
		abVariantBSent: c.abVariantBSent,
		abVariantBOpened: c.abVariantBOpened,
	};
}

// Return the projected candidate set the client's attention classifier
// (utils/campaignAttention.ts, the source of truth) then filters over.
// all-members: org-wide, same visibility as the campaign list, and behind the
// same `campaigns` floor (its builder) as the sibling `campaigns.campaigns.list`
// that serves the same surface's browse pills.
export const listAttentionCandidates = campaignsQuery({
	args: {},
	handler: async (ctx) => {
		const out: AttentionCandidate[] = [];
		const cancelledSince = Date.now() - CANCELLED_ATTENTION_WINDOW_MS;
		// Live campaigns only: one in Recently deleted needs nobody.
		for (const status of ATTENTION_CANDIDATE_STATUSES) {
			const batch = await ctx.db
				.query('campaigns')
				.withIndex('by_deleted_at_and_status_and_updated_at', (q) => {
					const live = q.eq('deletedAt', undefined).eq('status', status);
					return status === 'cancelled' ? live.gte('updatedAt', cancelledSince) : live;
				})
				.order('desc')
				.take(ATTENTION_CANDIDATE_CAP);
			out.push(...batch.map(projectCandidate));
		}
		const refusedDrafts = await ctx.db
			.query('campaigns')
			.withIndex('by_deleted_at_and_status_and_start_refused_at', (q) =>
				q.eq('deletedAt', undefined).eq('status', 'draft').gte('startRefusal.refusedAt', 0)
			)
			.order('desc')
			.take(ATTENTION_CANDIDATE_CAP);
		out.push(...refusedDrafts.map(projectCandidate));
		return out;
	},
});

// Audience recipient counts moved to the Audience resolution (module) at
// `campaigns/audienceResolution.ts:countRecipients` — it runs the
// identical eligibility predicate as the send path, so the count can no longer
// over-report. The wizard calls `countRecipients({ audience })` directly.
