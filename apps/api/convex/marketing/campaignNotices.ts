/**
 * The marketing notices about one campaign (finished, about to start, did not
 * start, paused itself): what each says, and whether it still holds. The
 * dispatch over every notice kind is `noticeResolvers.ts`.
 *
 * Not a Convex function module.
 */

import type { Doc } from '../_generated/dataModel';
import type { MutationCtx } from '../_generated/server';
import { activeSendPause } from '../campaigns/pauseGuard';
import { summarizeCampaignStats } from '../campaigns/statShards';
import { getLive } from '../lib/softDelete';
import type { MarketingNoticeEvent } from '../lib/validators/marketingNotifications';
import type { NoticeDraft } from './noticeResolvers';
import { campaignEditUrl, campaignReportUrl } from './noticeUrls';

/**
 * Delivered share of the messages handed off, 0–100, rounded down so a
 * campaign with one bounce never reads as 100%. Undefined when nothing was
 * handed off, or when no receiver has reported back at all (a transport that
 * sends no delivery reports would otherwise read as 0% delivered).
 */
export function deliveredPercent(stats: {
	statsSent: number;
	statsDelivered: number;
	statsBounced: number;
}): number | undefined {
	if (stats.statsSent <= 0 || stats.statsDelivered + stats.statsBounced <= 0) return undefined;
	const percent = Math.floor((stats.statsDelivered * 100) / stats.statsSent);
	return Math.max(0, Math.min(100, percent));
}

export async function draftCampaignFinished(
	ctx: MutationCtx,
	event: Extract<MarketingNoticeEvent, { kind: 'campaign_finished' }>
): Promise<NoticeDraft | null> {
	const campaign = await getLive(ctx, event.campaignId);
	if (campaign?.status !== 'sent') return null;
	const stats = await summarizeCampaignStats(ctx.db, campaign._id);
	const percent = deliveredPercent(stats);
	return {
		kind: 'campaign_finished',
		eventKey: `campaign_finished:${campaign._id}`,
		subjectKey: `campaign:${campaign._id}`,
		campaignId: campaign._id,
		name: campaign.name,
		...(percent !== undefined ? { percent } : {}),
		url: campaignReportUrl(campaign._id),
	};
}

export async function draftCampaignReminder(
	ctx: MutationCtx,
	event: Extract<MarketingNoticeEvent, { kind: 'campaign_reminder' }>,
	now: number
): Promise<NoticeDraft | null> {
	const campaign = await getLive(ctx, event.campaignId);
	if (!isReminderCurrent(campaign, event.scheduledAt, now)) return null;
	return {
		kind: 'campaign_reminder',
		eventKey: `campaign_reminder:${event.campaignId}:${event.scheduledAt}`,
		subjectKey: `campaign:${event.campaignId}`,
		campaignId: event.campaignId,
		name: campaign.name,
		scheduledAt: event.scheduledAt,
		url: campaignEditUrl(event.campaignId),
	};
}

export async function draftCampaignNotStarted(
	ctx: MutationCtx,
	event: Extract<MarketingNoticeEvent, { kind: 'campaign_not_started' }>
): Promise<NoticeDraft | null> {
	const campaign = await getLive(ctx, event.campaignId);
	if (!isNotStartedCurrent(campaign, event.refusedAt)) return null;
	return {
		kind: 'campaign_not_started',
		eventKey: `campaign_not_started:${campaign._id}:${event.refusedAt}`,
		subjectKey: `campaign:${campaign._id}`,
		campaignId: campaign._id,
		name: campaign.name,
		scheduledAt: campaign.startRefusal?.scheduledAt,
		url: campaignEditUrl(campaign._id),
	};
}

export async function draftCampaignPaused(
	ctx: MutationCtx,
	event: Extract<MarketingNoticeEvent, { kind: 'campaign_paused' }>
): Promise<NoticeDraft | null> {
	const campaign = await getLive(ctx, event.campaignId);
	const pause = activeSendPause(campaign);
	if (!campaign || pause?.pausedAt !== event.pausedAt) return null;
	return {
		kind: 'campaign_paused',
		eventKey: `campaign_paused:${campaign._id}:${event.pausedAt}`,
		subjectKey: `campaign:${campaign._id}`,
		campaignId: campaign._id,
		name: campaign.name,
		count: pause.count,
		detail: pause.reason,
		url: campaignReportUrl(campaign._id),
	};
}

/** Still a draft carrying the refusal this notice is about: nobody rescheduled it yet. */
export function isNotStartedCurrent(
	campaign: Doc<'campaigns'> | null,
	refusedAt: number | undefined
): campaign is Doc<'campaigns'> {
	return (
		campaign !== null &&
		campaign.status === 'draft' &&
		refusedAt !== undefined &&
		campaign.startRefusal?.refusedAt === refusedAt
	);
}

/** Still scheduled, for the start this reminder was queued for, and not started yet. */
export function isReminderCurrent(
	campaign: Doc<'campaigns'> | null,
	scheduledAt: number | undefined,
	now: number
): campaign is Doc<'campaigns'> {
	return (
		campaign !== null &&
		campaign.status === 'scheduled' &&
		scheduledAt !== undefined &&
		campaign.scheduledAt === scheduledAt &&
		now < scheduledAt
	);
}
