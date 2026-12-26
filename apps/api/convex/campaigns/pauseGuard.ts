/**
 * Campaign pause guard (module): what a pause is, and how a campaign that is
 * still sending pauses itself once its own complaints or refused addresses pass
 * a line. A bad campaign disappears in the organization's 30-day numbers when
 * enough other mail goes out, so it is judged on its own mail.
 *
 * What counts is what counts for a suspension: complaints, and permanent
 * refusals of the address, not of our IP or domain. The lines are in
 * `@owlat/shared/deliverabilityPolicy`, the complaint rate shared with the
 * MTA's per-campaign alert.
 *
 * The pause is a hold on a campaign that stays `sending`, the same hold a
 * suspension puts on it (`sendHold.ts`, `delivery/marketingDispatchGate.ts`).
 * It holds what is still in Owlat's queue. Mail the MTA or a relay has already
 * taken still goes out.
 *
 * Not a Convex function module; a person pauses and resumes in `sendPause.ts`.
 */

import {
	CAMPAIGN_COMPLAINT_POLICY,
	CAMPAIGN_REFUSAL_POLICY,
} from '@owlat/shared/deliverabilityPolicy';
import { internal } from '../_generated/api';
import type { MutationCtx, QueryCtx } from '../_generated/server';
import type { Doc, Id } from '../_generated/dataModel';
import { recordAuditLog } from '../lib/auditLog';
import type { CampaignPauseReason } from '../lib/validators/campaigns';
import { scheduleMarketingNotice } from '../marketing/noticeEvents';
import { readSendJob } from './sendJob';
import { isSendPrepared } from './sendPlanning';
import { testFractionForSplit } from './sendVariantSplit';
import { bumpCampaignStats } from './statShards';

const PAUSE_GUARD_USER = 'system:campaign_pause_guard';

type SendPause = NonNullable<Doc<'campaigns'>['sendPause']>;
type SendResume = NonNullable<Doc<'campaigns'>['sendResume']>;

/** The pause in force: a stored one counts only while the campaign is `sending`. */
export function activeSendPause(
	campaign: Pick<Doc<'campaigns'>, 'status' | 'sendPause'> | null
): SendPause | null {
	return campaign?.status === 'sending' ? (campaign.sendPause ?? null) : null;
}

export interface CampaignPauseStats {
	readonly statsSent: number;
	readonly statsComplained: number;
	readonly statsAddressRefused: number;
}

/**
 * The line a campaign has crossed, or `null`. After a resume only the mail sent
 * since is judged, from the minimum sample up again: the person has seen the
 * earlier numbers and decided to go on.
 */
export function decideCampaignPause(
	stats: CampaignPauseStats,
	resume: SendResume | undefined
): { reason: Exclude<CampaignPauseReason, 'manual'>; sent: number; count: number } | null {
	const sent = stats.statsSent - (resume?.sent ?? 0);
	const complained = stats.statsComplained - (resume?.complained ?? 0);
	const refused = stats.statsAddressRefused - (resume?.refused ?? 0);
	if (
		sent >= CAMPAIGN_COMPLAINT_POLICY.minimumDeliveries &&
		complained >= CAMPAIGN_COMPLAINT_POLICY.minimumComplaints &&
		complained > sent * CAMPAIGN_COMPLAINT_POLICY.rateExclusiveMax
	) {
		return { reason: 'complaints', sent, count: complained };
	}
	if (
		sent >= CAMPAIGN_REFUSAL_POLICY.minimumDeliveries &&
		refused >= CAMPAIGN_REFUSAL_POLICY.minimumRefusals &&
		refused > sent * CAMPAIGN_REFUSAL_POLICY.rateExclusiveMax
	) {
		return { reason: 'address_refusals', sent, count: refused };
	}
	return null;
}

/** Whether a queued send of the campaign has been taken by no transport yet. */
export async function hasQueuedMail(ctx: QueryCtx, campaignId: Id<'campaigns'>): Promise<boolean> {
	const waiting = await ctx.db
		.query('emailSends')
		.withIndex('by_campaign_and_status_and_provider', (q) =>
			q.eq('campaignId', campaignId).eq('status', 'queued').eq('providerMessageId', undefined)
		)
		.first();
	return waiting !== null;
}

/**
 * Whether a pause would hold anything: a send that is still being prepared,
 * recipients the walk has not reached, the rest of an A/B test's audience, or
 * queued mail no transport has taken. Without any of them the campaign is only
 * waiting for answers, and calling it paused would be untrue. The same goes for
 * a send that a hold ended for good: nothing could resume it.
 */
export async function hasMailToHold(
	ctx: MutationCtx,
	campaign: Doc<'campaigns'>
): Promise<boolean> {
	if (campaign.sendCancel) return false;
	const job = await readSendJob(ctx, campaign._id);
	if (job?.holdExpiredAt !== undefined) return false;
	// Picking the winner only schedules its walk: until that opens, the job is
	// still the test's.
	const isRemainderWaiting =
		campaign.isABTest &&
		(campaign.abTestStatus !== 'winner_selected' || job?.variantMode === 'ab_test') &&
		testFractionForSplit(campaign.abTestConfig?.splitPercentage ?? 0) < 1;
	if (isRemainderWaiting) return true;
	if (!isSendPrepared(campaign, job) || job?.phase === 'resolving') return true;
	return await hasQueuedMail(ctx, campaign._id);
}

/**
 * Pause a sending campaign whose summed counters crossed a line, and say so. It
 * takes over a person's pause: complaints arrive for hours after the mail, and
 * whoever resumes has to see that the line was crossed meanwhile.
 */
export async function pauseCampaignOverLine(
	ctx: MutationCtx,
	campaign: Doc<'campaigns'>,
	stats: CampaignPauseStats
): Promise<void> {
	if (campaign.status !== 'sending') return;
	if (campaign.sendPause && campaign.sendPause.reason !== 'manual') return;
	const crossed = decideCampaignPause(stats, campaign.sendResume);
	if (!crossed || !(await hasMailToHold(ctx, campaign))) return;

	const pausedAt = Date.now();
	await ctx.db.patch(campaign._id, {
		sendPause: { ...crossed, pausedAt },
		updatedAt: pausedAt,
	});
	await startUnreachedCount(ctx, campaign._id);
	await recordAuditLog(ctx, {
		userId: PAUSE_GUARD_USER,
		action: 'campaign.send_paused',
		resource: 'campaign',
		resourceId: campaign._id,
		details: { ...crossed },
	});
	await scheduleMarketingNotice(ctx, {
		kind: 'campaign_paused',
		campaignId: campaign._id,
		pausedAt,
	});
}

const FEEDBACK_STAT = {
	complained: 'statsComplained',
	refused: 'statsAddressRefused',
} as const;

/**
 * Count one complaint or refused address. Complaints arrive hours after the
 * mail: one about mail sent before a resume also moves the resume's own mark,
 * so it never counts against the mail sent since.
 */
export async function recordPauseFeedback(
	ctx: MutationCtx,
	campaignId: Id<'campaigns'>,
	kind: keyof typeof FEEDBACK_STAT,
	sentAt: number | undefined
): Promise<void> {
	await bumpCampaignStats(ctx, campaignId, { [FEEDBACK_STAT[kind]]: 1 });
	const campaign = await ctx.db.get(campaignId);
	const resume = campaign?.status === 'sending' ? campaign.sendResume : undefined;
	if (!resume || sentAt === undefined || sentAt > resume.resumedAt) return;
	await ctx.db.patch(campaignId, { sendResume: { ...resume, [kind]: resume[kind] + 1 } });
}

/**
 * Start counting whom a pause keeps waiting (`unreachedCount.ts`), unless this
 * pause already does. A walk that is over has a row for every recipient; an A/B
 * test's walk leaves the rest of the audience to the winner's, so once it is over
 * the count is of that rest alone. Which of these it is has to be read now: a
 * cancel ends the walk while the count runs.
 */
export async function startUnreachedCount(
	ctx: MutationCtx,
	campaignId: Id<'campaigns'>
): Promise<void> {
	const job = await readSendJob(ctx, campaignId);
	if (!job || job.unreached) return;
	const isWalkOver = job.phase === 'done';
	const isRemainderOnly =
		job.variantMode === 'ab_winner' || (job.variantMode === 'ab_test' && isWalkOver);
	const startedAt = Date.now();
	await ctx.db.patch(job._id, {
		unreached: {
			startedAt,
			cursor: '',
			count: 0,
			isComplete: isWalkOver && job.variantMode !== 'ab_test',
			...(isRemainderOnly ? { isRemainderOnly } : {}),
		},
	});
	await ctx.scheduler.runAfter(0, internal.campaigns.unreachedCount.countPage, {
		campaignId,
		startedAt,
	});
}
