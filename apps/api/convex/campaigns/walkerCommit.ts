/**
 * Campaign send walker commits (module) — the ONE write of a page hop of
 * `resolveCampaignPage` (`campaigns/send.ts`), and of the A/B winner phase
 * that restarts the walk (`sendCampaignWinnerToRemainder`).
 *
 * The hop reads the job, the audience page, the route and each bucket's
 * content, and decides who goes out when; this mutation then writes all of it
 * in a single transaction: the page's `emailSends` rows, the enqueue chunks
 * for exactly the rows it inserted, the browser copy of each version they get,
 * the failure of the rows that cannot be sent, the daily send count, the
 * cursor advance, the day's plan line, and either the next hop or, on an empty
 * audience, the campaign's completion. A hop that dies before its commit leaves
 * the page unwritten and the cursor where it was, so the re-driven hop sends it
 * whole; one that dies after it left nothing half done.
 *
 * The commit re-checks the job the hop read: the same walk (`startedAt`, reset
 * by a re-fired send or the winner phase) at the same cursor, still
 * `resolving`, for a campaign still `sending`. A hop that lost that race (a
 * watchdog re-drive overlapping a slow hop, a cancelled send, a walk reset
 * under it) writes nothing and schedules nothing; the hop that won owns the
 * walk. A pause that landed meanwhile writes nothing either, and the next hop
 * holds the walk.
 */

import { v, type Infer } from 'convex/values';
import { internal } from '../_generated/api';
import type { MutationCtx } from '../_generated/server';
import type { Id } from '../_generated/dataModel';
import { internalMutation } from '../lib/writeFence';
import { sendTimeGroupValidator } from '../lib/validators/sendTime';
import { campaignEnqueueEnvelopeFields, type CampaignEnqueueEmail } from '../delivery/enqueue';
import { insertCampaignSends } from '../delivery/sends';
import { applySendTransition } from '../delivery/sendLifecycle';
import { abVariantValidator } from '../lib/literalValidators';
import { engagementPassValidator } from '../lib/validators/campaigns';
import { keepArchiveCopy } from './archiveQueries';
import { transitionCampaign } from './lifecycle';
import { decideHopStart, decidePageEnd } from './pageDecision';
import { activeSendPause } from './pauseGuard';
import { bumpDailySendCount, freezeAudience } from './sendQueries';
import {
	advanceJob,
	openSendJob,
	readSendJob,
	sendPlanStateValidator,
	writeSendPlanDay,
} from './sendJob';
import { isEmptyAudienceComplete } from './sendPlanning';
import { testFractionForSplit } from './sendVariantSplit';

const LIFECYCLE_USER_ORCHESTRATOR = 'system:orchestrator';

/**
 * Recipients handed to ONE `enqueueCampaignEmails` mutation.
 *
 * That mutation writes at least one workpool document AND one
 * `sendAssignments` row per recipient in a single transaction, so an
 * unchunked batch walks toward Convex's per-transaction write ceiling. Every
 * group (immediate, per timezone, per planned instant) is chunked to this
 * size; an unchunked timezone group is the whole campaign in one mutation for
 * a single-zone audience.
 */
const CAMPAIGN_ENQUEUE_CHUNK_SIZE = 50;

/**
 * Sends failed in ONE `failUnsendableSends` mutation. Each failure re-reads the
 * whole campaign row, archived HTML included, for its completion check, so a
 * larger batch can pass Convex's per-transaction read limit.
 */
const FAIL_UNSENDABLE_BATCH_SIZE = 10;

const pageRecipientValidator = v.object({
	contactId: v.id('contacts'),
	email: v.string(),
	firstName: v.optional(v.string()),
	lastName: v.optional(v.string()),
	engagementScore: v.optional(v.number()),
	personalizedSubject: v.string(),
	// Send-time optimization's arm, set only for an optimized campaign.
	sendTimeGroup: v.optional(sendTimeGroupValidator),
});

/**
 * One (language, variant) bucket of a page: the enqueue fields its chunks
 * share and its recipients, grouped by when they go out (`sendAt` absent:
 * now). The groups are the timezone or send-time instants the hop resolved.
 */
const pageBucketValidator = v.object({
	envelope: v.object(campaignEnqueueEnvelopeFields),
	groups: v.array(
		v.object({ sendAt: v.optional(v.number()), recipients: v.array(pageRecipientValidator) })
	),
});

export type PageBucket = Infer<typeof pageBucketValidator>;

/** Why recipients of a page are recorded as failed instead of enqueued. */
const UNSENDABLE_FAILURE = {
	template: {
		errorCode: 'TEMPLATE_UNAVAILABLE',
		errorMessage: 'The email template was deleted or had no content when this send was due.',
	},
	sender_domain: {
		errorCode: 'SENDER_DOMAIN_UNAVAILABLE',
		errorMessage: 'The sending domain had been removed when this send was due.',
	},
} as const;

const unsendableReasonValidator = v.union(v.literal('template'), v.literal('sender_domain'));

export type UnsendableReason = Infer<typeof unsendableReasonValidator>;

/** A recipient of the page that cannot be sent to (see `UNSENDABLE_FAILURE`). */
const unsendableRecipientValidator = v.object({
	contactId: v.id('contacts'),
	contactEmail: v.string(),
	contactFirstName: v.optional(v.string()),
	contactLastName: v.optional(v.string()),
	abVariant: v.optional(abVariantValidator),
});

export type UnsendableRecipient = Infer<typeof unsendableRecipientValidator>;

/** Outcome of one page commit, mapped onto the hop's result by the action. */
export type CampaignPageCommit =
	| { kind: 'committed'; done: boolean; pageEnqueued: number }
	| { kind: 'stale'; reason: string };

export const commitCampaignPage = internalMutation({
	args: {
		campaignId: v.id('campaigns'),
		/**
		 * The job the hop read its page at. An ordered walk can commit a page and
		 * keep its cursor, so the pass and the count are compared as well.
		 * `enqueuedCount` is optional: a hop of the previous release still running
		 * during the deploy does not send it. Required after release N+1.
		 */
		read: v.object({
			startedAt: v.number(),
			cursor: v.string(),
			engagementPass: v.optional(engagementPassValidator),
			enqueuedCount: v.optional(v.number()),
		}),
		buckets: v.array(pageBucketValidator),
		// Optional: a hop of the previous release still running during the deploy
		// does not send it. Required after release N+1.
		unsendable: v.optional(v.array(unsendableRecipientValidator)),
		/** Why `unsendable` cannot be sent; absent reads as `template`. */
		unsendableReason: v.optional(unsendableReasonValidator),
		page: v.object({
			nextCursor: v.union(v.string(), v.null()),
			pageCandidates: v.number(),
			engagementPass: v.optional(engagementPassValidator),
			isAudienceLost: v.optional(v.literal(true)),
		}),
		/** Today's plan line as it stood before this page. */
		planDay: sendPlanStateValidator,
	},
	handler: async (ctx, args): Promise<CampaignPageCommit> => {
		const { campaignId, read } = args;
		const start = decideHopStart(await readSendJob(ctx, campaignId), await ctx.db.get(campaignId));
		if (start.kind === 'stop') {
			return { kind: 'stale', reason: 'The walk stopped during the hop' };
		}
		if (
			start.job.startedAt !== read.startedAt ||
			start.job.cursor !== read.cursor ||
			start.job.engagementPass !== read.engagementPass ||
			(read.enqueuedCount !== undefined && start.job.enqueuedCount !== read.enqueuedCount)
		) {
			return { kind: 'stale', reason: 'Another hop moved the walk during this one' };
		}

		// A pause that landed during the hop keeps this page back too. The next hop
		// puts the walk on hold at the cursor it stands at.
		if (activeSendPause(start.campaign)) {
			await ctx.scheduler.runAfter(0, internal.campaigns.send.resolveCampaignPage, { campaignId });
			return { kind: 'stale', reason: 'The campaign was paused during the hop' };
		}

		let pageEnqueued = 0;
		for (const bucket of args.buckets) {
			pageEnqueued += await enqueueBucket(ctx, campaignId, bucket);
		}
		const pageFailed = await failUnsendable(
			ctx,
			campaignId,
			args.unsendable ?? [],
			args.unsendableReason ?? 'template'
		);

		const { isAudienceLost, ...page } = args.page;
		const end = decidePageEnd({
			page,
			pageEnqueued,
			slice: { enqueuedToday: args.planDay.enqueuedToday },
			planCheckpoint: args.planDay,
		});
		if (end.dailySendCount !== undefined) await bumpDailySendCount(ctx, end.dailySendCount);
		// A failed row is walked, so the walk's own count includes it. It uses none
		// of the day's capacity, so the daily count and the day's budget do not.
		const advanced = await advanceJob(ctx, campaignId, {
			...end.advance,
			pageEnqueued: pageEnqueued + pageFailed,
		});
		await writeSendPlanDay(ctx, campaignId, end.planDay, undefined);
		if (isAudienceLost) {
			await ctx.db.patch(start.job._id, { audienceLostAt: Date.now() });
		}

		if (!end.isLastPage) {
			await ctx.scheduler.runAfter(0, internal.campaigns.send.resolveCampaignPage, { campaignId });
			return { kind: 'committed', done: false, pageEnqueued };
		}

		// Last page: complete NOW only on the empty-audience fast path; otherwise
		// the per-send completion callback / reconcile cron completes it once the
		// last queued send clears (the guard no longer blocks once phase is done).
		if (isEmptyAudienceComplete(start.job.variantMode ?? 'plain', advanced)) {
			await transitionCampaign(
				ctx,
				campaignId,
				{ to: 'sent', at: Date.now() },
				LIFECYCLE_USER_ORCHESTRATOR
			);
		}
		return { kind: 'committed', done: true, pageEnqueued };
	},
});

/**
 * Insert one bucket's send rows and schedule the enqueue of exactly the rows
 * inserted now. `insertCampaignSends` skips a contact that already has a row
 * for the campaign: that row was enqueued in the transaction that inserted it,
 * so enqueueing it again would send twice. Returns the rows inserted.
 */
async function enqueueBucket(
	ctx: MutationCtx,
	campaignId: Id<'campaigns'>,
	{ envelope, groups }: PageBucket
): Promise<number> {
	const created = await insertCampaignSends(
		ctx,
		groups.flatMap((group) =>
			group.recipients.map((recipient) => ({
				campaignId,
				contactId: recipient.contactId,
				contactEmail: recipient.email,
				contactFirstName: recipient.firstName,
				contactLastName: recipient.lastName,
				personalizedSubject: recipient.personalizedSubject,
				...(envelope.abVariant !== undefined ? { abVariant: envelope.abVariant } : {}),
				...(recipient.sendTimeGroup !== undefined
					? { sendTimeGroup: recipient.sendTimeGroup }
					: {}),
			}))
		)
	);
	if (created.length === 0) return 0;
	const viewInBrowserUrl = await keepArchiveCopy(ctx, campaignId, envelope);
	const sendIdByContact = new Map(created.map((row) => [row.contactId, row.emailSendId]));

	const now = Date.now();
	for (const group of groups) {
		const emails: CampaignEnqueueEmail[] = [];
		for (const recipient of group.recipients) {
			const emailSendId = sendIdByContact.get(recipient.contactId);
			if (!emailSendId) continue;
			emails.push({
				emailSendId,
				contactId: recipient.contactId,
				email: recipient.email,
				firstName: recipient.firstName,
				lastName: recipient.lastName,
				engagementScore: recipient.engagementScore,
			});
		}
		const delayMs = group.sendAt === undefined ? 0 : Math.max(0, group.sendAt - now);
		for (let i = 0; i < emails.length; i += CAMPAIGN_ENQUEUE_CHUNK_SIZE) {
			await ctx.scheduler.runAfter(delayMs, internal.delivery.enqueue.enqueueCampaignEmails, {
				...envelope,
				viewInBrowserUrl,
				campaignId,
				emails: emails.slice(i, i + CAMPAIGN_ENQUEUE_CHUNK_SIZE),
			});
		}
	}
	return created.length;
}

/**
 * Insert the rows of recipients that cannot be sent to and schedule their
 * failure: failing a send also writes stats, webhooks and the completion check,
 * too much for a whole page beside its inserts. Returns the rows inserted.
 */
async function failUnsendable(
	ctx: MutationCtx,
	campaignId: Id<'campaigns'>,
	recipients: readonly UnsendableRecipient[],
	reason: UnsendableReason
): Promise<number> {
	const created = await insertCampaignSends(
		ctx,
		recipients.map((recipient) => ({ campaignId, ...recipient }))
	);
	if (created.length > 0) {
		await ctx.scheduler.runAfter(0, internal.campaigns.walkerCommit.failUnsendableSends, {
			emailSendIds: created.map((row) => row.emailSendId),
			reason,
		});
	}
	return created.length;
}

/**
 * Fail sends that could not go out when their page was walked. One
 * batch schedules the next, because parallel batches would conflict on the
 * campaign's stat shards.
 */
export const failUnsendableSends = internalMutation({
	args: {
		emailSendIds: v.array(v.id('emailSends')),
		reason: v.optional(unsendableReasonValidator),
	},
	handler: async (ctx, { emailSendIds, reason }): Promise<null> => {
		for (const id of emailSendIds.slice(0, FAIL_UNSENDABLE_BATCH_SIZE)) {
			await applySendTransition(
				ctx,
				{ kind: 'campaign', id },
				{
					to: 'failed',
					at: Date.now(),
					...UNSENDABLE_FAILURE[reason ?? 'template'],
				}
			);
		}
		const rest = emailSendIds.slice(FAIL_UNSENDABLE_BATCH_SIZE);
		if (rest.length > 0) {
			await ctx.scheduler.runAfter(0, internal.campaigns.walkerCommit.failUnsendableSends, {
				emailSendIds: rest,
				reason,
			});
		}
		return null;
	},
});

/** Outcome of the winner phase's commit, mapped onto its result by the action. */
export type WinnerRemainderCommit = { kind: 'scheduled' } | { kind: 'skipped'; reason: string };

/**
 * The A/B winner phase: freeze the audience (idempotent; phase 1 already
 * snapshotted any segment), RESET the campaign's send job to a fresh
 * `ab_winner` walk and schedule its first hop, in one transaction, so a job
 * reset without its hop (a walk nothing drives until the watchdog finds it)
 * cannot happen. The `testFraction` is re-derived from the immutable
 * `splitPercentage`, so the `h >= testFraction` remainder is exactly what the
 * `h < testFraction` cohort of phase 1 left out.
 *
 * A re-invocation resets the walk again; the hop of the walk it replaced finds
 * a different `startedAt` at its commit and stops, and the new walk skips
 * every contact that already has a row.
 */
export const commitWinnerRemainder = internalMutation({
	args: { campaignId: v.id('campaigns') },
	handler: async (ctx, { campaignId }): Promise<WinnerRemainderCommit> => {
		const campaign = await ctx.db.get(campaignId);
		if (!campaign) return { kind: 'skipped', reason: 'Campaign not found' };
		if (campaign.sendCancel) return { kind: 'skipped', reason: 'The rest was cancelled' };
		if (!campaign.isABTest || !campaign.abWinner) {
			return { kind: 'skipped', reason: 'Campaign is not an A/B test or winner not declared' };
		}
		if (!campaign.emailTemplateId || !campaign.fromEmail || !campaign.audience) {
			return { kind: 'skipped', reason: 'Campaign is missing required fields' };
		}
		if (!campaign.abTestConfig) return { kind: 'skipped', reason: 'Campaign has no A/B config' };

		const audience = await freezeAudience(ctx, campaignId);
		if (!audience) return { kind: 'skipped', reason: 'Campaign has no audience' };

		const { splitPercentage } = campaign.abTestConfig;
		await openSendJob(ctx, {
			campaignId,
			audience,
			variantMode: 'ab_winner',
			testFraction: testFractionForSplit(splitPercentage),
			splitPercentage,
			winningVariant: campaign.abWinner,
			now: Date.now(),
		});
		await ctx.scheduler.runAfter(0, internal.campaigns.send.resolveCampaignPage, { campaignId });
		return { kind: 'scheduled' };
	},
});
