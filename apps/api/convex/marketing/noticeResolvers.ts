/**
 * From a producer's occurrence to the notice people get, and back: does a
 * stored notice still hold?
 *
 * `draftNotice` re-reads the source rows when the fan-out runs, so an
 * occurrence that no longer holds (a campaign deleted, a reminder whose
 * campaign was rescheduled or cancelled, an alert already resolved) produces
 * nothing, and the copy carries current names. `noticeLiveness` asks the same
 * question of a stored notice before it is pushed or shown in the app.
 *
 * Not a Convex function module.
 */

import { DELIVERABILITY_CHECKLIST } from '@owlat/shared';
import { DESTINATION_PROVIDER_KEYS } from '@owlat/shared/deliverabilityRouting';
import type { Doc } from '../_generated/dataModel';
import type { MutationCtx, QueryCtx } from '../_generated/server';
import { DELIVERABILITY_SIGNAL_MAX_AGE_MS } from '../delivery/deliverabilityRouting';
import { loadStreamlessRouteState } from '../lib/deliverabilityRouteState';
import { getSingletonOrganizationId } from '../lib/sessionOrganization';
import { getLive } from '../lib/softDelete';
import type {
	MarketingNoticeEvent,
	MarketingNoticeKind,
} from '../lib/validators/marketingNotifications';
import { activeSendPause } from '../campaigns/pauseGuard';
import { summarizeCampaignStats } from '../campaigns/statShards';
import {
	DELIVERABILITY_URL,
	DELIVERY_HUB_URL,
	automationUrl,
	campaignEditUrl,
	campaignReportUrl,
	sendingDomainUrl,
	teamThreadUrl,
} from './noticeUrls';
import { extractEmail } from '../lib/emailAddress';

/** Everything a notice row carries except who it is for and when it was written. */
export interface NoticeDraft {
	kind: MarketingNoticeKind;
	eventKey: string;
	subjectKey: string;
	campaignId?: Doc<'marketingNotices'>['campaignId'];
	automationId?: Doc<'marketingNotices'>['automationId'];
	domainId?: Doc<'marketingNotices'>['domainId'];
	alertId?: Doc<'marketingNotices'>['alertId'];
	sendingHoldAlertId?: Doc<'marketingNotices'>['sendingHoldAlertId'];
	holdStatus?: Doc<'marketingNotices'>['holdStatus'];
	holdScope?: Doc<'marketingNotices'>['holdScope'];
	threadId?: Doc<'marketingNotices'>['threadId'];
	name?: string;
	percent?: number;
	count?: number;
	detail?: string;
	scheduledAt?: number;
	url: string;
	/**
	 * No second notice about the same subject within this window, whatever the
	 * occurrence: a breaker that opens, recovers and opens again within the
	 * hour is one problem to the person, not three.
	 */
	cooldownMs?: number;
}

const HOUR_MS = 60 * 60 * 1000;
const DELIVERY_HOLD_COOLDOWN_MS = 6 * HOUR_MS;
/** One notice per postmaster conversation an hour, however fast its replies come. */
const POSTMASTER_MAIL_COOLDOWN_MS = HOUR_MS;

type Reader = QueryCtx | MutationCtx;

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

async function draftCampaignFinished(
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

async function draftCampaignReminder(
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

async function draftCampaignNotStarted(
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

async function draftCampaignPaused(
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
function isNotStartedCurrent(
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
function isReminderCurrent(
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

/**
 * The provider slice still carries the breaker signal the hold notice is
 * about, on a snapshot the router still trusts: routing ignores a row older
 * than the signal freshness limit, so a breaker the MTA stopped reporting is
 * no longer protecting anything and no longer news. Returns the last instant
 * the snapshot is trusted, or null when the breaker is not open now.
 */
async function breakerOpenUntil(
	ctx: Reader,
	provider: string,
	now: number
): Promise<number | null> {
	const key = DESTINATION_PROVIDER_KEYS.find((candidate) => candidate === provider);
	if (!key) return null;
	const organizationId = await getSingletonOrganizationId(ctx);
	const state = await loadStreamlessRouteState(ctx, organizationId, key);
	if (state === null || !state.signals.some((signal) => signal.source === 'breaker_open')) {
		return null;
	}
	const trustedUntil = state.updatedAt + DELIVERABILITY_SIGNAL_MAX_AGE_MS;
	return now <= trustedUntil ? trustedUntil : null;
}

async function draftDeliveryHold(
	ctx: MutationCtx,
	event: Extract<MarketingNoticeEvent, { kind: 'delivery_hold' }>,
	now: number
): Promise<NoticeDraft | null> {
	if ((await breakerOpenUntil(ctx, event.provider, now)) === null) return null;
	return {
		kind: 'delivery_hold',
		eventKey: `delivery_hold:${event.provider}:${event.openedAt}`,
		subjectKey: `delivery_hold:${event.provider}`,
		name: event.provider,
		url: DELIVERABILITY_URL,
		cooldownMs: DELIVERY_HOLD_COOLDOWN_MS,
	};
}

async function draftAutomationStalled(
	ctx: MutationCtx,
	event: Extract<MarketingNoticeEvent, { kind: 'automation_stalled' }>
): Promise<NoticeDraft | null> {
	const automation = await getLive(ctx, event.automationId);
	if (!automation || event.count <= 0) return null;
	return {
		kind: 'automation_stalled',
		eventKey: `automation_stalled:${automation._id}:${event.sweepStartedAt}`,
		subjectKey: `automation_stalled:${automation._id}`,
		automationId: automation._id,
		name: automation.name,
		count: Math.floor(event.count),
		url: automationUrl(automation._id),
	};
}

async function draftAutomationPaused(
	ctx: MutationCtx,
	event: Extract<MarketingNoticeEvent, { kind: 'automation_paused' }>
): Promise<NoticeDraft | null> {
	const automation = await getLive(ctx, event.automationId);
	if (automation?.status !== 'paused') return null;
	return {
		kind: 'automation_paused',
		eventKey: `automation_paused:${automation._id}:${event.pausedAt}`,
		subjectKey: `automation_paused:${automation._id}`,
		automationId: automation._id,
		name: automation.name,
		url: automationUrl(automation._id),
	};
}

async function draftDomainDns(
	ctx: MutationCtx,
	event: Extract<MarketingNoticeEvent, { kind: 'domain_dns' }>
): Promise<NoticeDraft | null> {
	const alert = await ctx.db.get(event.alertId);
	if (!alert || alert.resolvedAt !== undefined || !alert.domainId) return null;
	const domain = await ctx.db.get(alert.domainId);
	if (!domain) return null;
	const check = DELIVERABILITY_CHECKLIST.find((item) => item.id === alert.itemId);
	return {
		kind: 'domain_dns',
		eventKey: `domain_dns:${alert.identity}`,
		subjectKey: `domain_dns:${alert.targetKey}|${alert.itemId}`,
		domainId: domain._id,
		alertId: alert._id,
		name: domain.domain,
		...(check ? { detail: check.protocol } : {}),
		url: sendingDomainUrl(domain.domain),
	};
}

/** A thread that still holds postmaster/abuse mail. */
async function loadPostmasterThread(
	ctx: Reader,
	threadId: Doc<'marketingNotices'>['threadId']
): Promise<Doc<'conversationThreads'> | null> {
	if (threadId === undefined) return null;
	const thread = await ctx.db.get(threadId);
	return thread?.systemMailbox !== undefined ? thread : null;
}

async function draftPostmasterMail(
	ctx: MutationCtx,
	event: Extract<MarketingNoticeEvent, { kind: 'postmaster_mail' }>
): Promise<NoticeDraft | null> {
	const message = await ctx.db.get(event.inboundMessageId);
	if (!message || message.systemMailbox === undefined) return null;
	const thread = await loadPostmasterThread(ctx, message.threadId);
	if (!thread) return null;
	return {
		kind: 'postmaster_mail',
		eventKey: `postmaster_mail:${message._id}`,
		subjectKey: `postmaster_mail:${thread._id}`,
		threadId: thread._id,
		name: extractEmail(message.to),
		detail: extractEmail(message.from),
		url: teamThreadUrl(thread._id),
		cooldownMs: POSTMASTER_MAIL_COOLDOWN_MS,
	};
}

/**
 * An open alert, and the sending domain it is about when it has one: a notice
 * about a domain that was removed since would link nowhere.
 */
async function openAlertTarget(
	ctx: Reader,
	alertId: Doc<'deliverabilityRegressionAlerts'>['_id']
): Promise<{
	alert: Doc<'deliverabilityRegressionAlerts'>;
	domain: Doc<'domains'> | null;
} | null> {
	const alert = await ctx.db.get(alertId);
	if (!alert || alert.resolvedAt !== undefined) return null;
	if (!alert.domainId) return { alert, domain: null };
	const domain = await ctx.db.get(alert.domainId);
	return domain ? { alert, domain } : null;
}

async function draftDeliverabilityAlert(
	ctx: MutationCtx,
	event: Extract<MarketingNoticeEvent, { kind: 'deliverability_alert' }>
): Promise<NoticeDraft | null> {
	const target = await openAlertTarget(ctx, event.alertId);
	if (!target) return null;
	const { alert, domain } = target;
	const check = DELIVERABILITY_CHECKLIST.find((item) => item.id === alert.itemId);
	return {
		kind: 'deliverability_alert',
		eventKey: `deliverability_alert:${alert.identity}`,
		subjectKey: `deliverability_alert:${alert.targetKey}|${alert.itemId}`,
		alertId: alert._id,
		...(domain ? { domainId: domain._id, name: domain.domain } : {}),
		...(check ? { detail: check.protocol } : {}),
		url: DELIVERABILITY_URL,
	};
}

/** Sending is stopped on the instance (`workspaces/abuseStatus.ts`). */
function isSendingBlocked(settings: Doc<'instanceSettings'> | null): boolean {
	return settings?.abuseStatus === 'suspended' || settings?.abuseStatus === 'banned';
}

/** For a stop notice without its raise: whether its status is still the instance's (older rows: always). */
function isHoldStatusCurrent(
	settings: Doc<'instanceSettings'> | null,
	holdStatus: Doc<'marketingNotices'>['holdStatus']
): boolean {
	return holdStatus === undefined || settings?.abuseStatus === holdStatus;
}

/**
 * A suspension or a resume, while sending is still in that state. A later
 * change that keeps it (a resume followed by a warning) does not silence it; a
 * suspension already lifted again is old news, its resume notice follows. The
 * stored reason rides along as the detail.
 */
async function draftSendingStatus(
	ctx: MutationCtx,
	event: Extract<MarketingNoticeEvent, { kind: 'sending_suspended' | 'sending_resumed' }>
): Promise<NoticeDraft | null> {
	const settings = await ctx.db.query('instanceSettings').first();
	if (isSendingBlocked(settings) !== (event.kind === 'sending_suspended')) return null;
	// A stop whose status or scope has changed since is announced by its own notice.
	if (
		event.kind === 'sending_suspended' &&
		event.holdStatus !== undefined &&
		settings?.abuseStatusChangedAt !== event.changedAt
	) {
		return null;
	}
	return {
		kind: event.kind,
		eventKey: `${event.kind}:${event.changedAt}`,
		subjectKey: 'sending_status',
		...(settings?.abuseStatusReason ? { detail: settings.abuseStatusReason } : {}),
		...(event.kind === 'sending_suspended' && {
			...(event.holdStatus && { holdStatus: event.holdStatus }),
			...(event.holdScope && { holdScope: event.holdScope }),
			...(event.sendingHoldAlertId && { sendingHoldAlertId: event.sendingHoldAlertId }),
		}),
		url: DELIVERY_HUB_URL,
	};
}

/** The notice an occurrence becomes, or null when it no longer holds. */
export async function draftNotice(
	ctx: MutationCtx,
	event: MarketingNoticeEvent,
	now: number
): Promise<NoticeDraft | null> {
	switch (event.kind) {
		case 'campaign_finished':
			return draftCampaignFinished(ctx, event);
		case 'campaign_reminder':
			return draftCampaignReminder(ctx, event, now);
		case 'campaign_not_started':
			return draftCampaignNotStarted(ctx, event);
		case 'campaign_paused':
			return draftCampaignPaused(ctx, event);
		case 'delivery_hold':
			return draftDeliveryHold(ctx, event, now);
		case 'automation_stalled':
			return draftAutomationStalled(ctx, event);
		case 'automation_paused':
			return draftAutomationPaused(ctx, event);
		case 'domain_dns':
			return draftDomainDns(ctx, event);
		case 'postmaster_mail':
			return draftPostmasterMail(ctx, event);
		case 'deliverability_alert':
			return draftDeliverabilityAlert(ctx, event);
		case 'sending_suspended':
		case 'sending_resumed':
			return draftSendingStatus(ctx, event);
	}
}

/**
 * A stored notice that still holds. `liveUntil` is the last instant it holds
 * by the clock alone, for notices that expire without any write: a reminder at
 * its campaign's start, a hold when its breaker snapshot goes stale. A client
 * that keeps an answer around (quiet hours hold an OS notification back) has
 * to enforce it itself, because a query is not re-run as time passes.
 */
export type NoticeLiveness = { liveUntil?: number };

const LIVE: NoticeLiveness = {};

/**
 * Whether a stored notice is still true enough to interrupt someone with, and
 * until when (see {@link NoticeLiveness}); null when it no longer holds. A
 * finished campaign stays finished, but one deleted since is gone; a reminder
 * is stale the moment its campaign is rescheduled, cancelled, deleted or
 * started; a start that did not happen holds until the campaign is scheduled
 * or sent again; a hold, a pause, a DNS failure or a deliverability alert that
 * has already cleared (or whose domain was removed) is no longer news;
 * postmaster mail holds while its conversation exists.
 */
export async function noticeLiveness(
	ctx: Reader,
	notice: Doc<'marketingNotices'>,
	now: number
): Promise<NoticeLiveness | null> {
	switch (notice.kind) {
		case 'campaign_finished':
			return notice.campaignId !== undefined && (await getLive(ctx, notice.campaignId)) !== null
				? LIVE
				: null;
		case 'campaign_reminder': {
			const { campaignId, scheduledAt } = notice;
			if (campaignId === undefined || scheduledAt === undefined) return null;
			const campaign = await getLive(ctx, campaignId);
			// It holds while now < scheduledAt.
			return isReminderCurrent(campaign, scheduledAt, now) ? { liveUntil: scheduledAt - 1 } : null;
		}
		case 'campaign_not_started': {
			if (notice.campaignId === undefined) return null;
			const campaign = await getLive(ctx, notice.campaignId);
			// The notice carries no refusal instant of its own; the draft still
			// holding a refusal is what keeps it true.
			return isNotStartedCurrent(campaign, campaign?.startRefusal?.refusedAt) ? LIVE : null;
		}
		case 'campaign_paused': {
			if (notice.campaignId === undefined) return null;
			// Holds until someone resumes the campaign or it ends; a later pause has
			// a notice of its own.
			const pause = activeSendPause(await getLive(ctx, notice.campaignId));
			return pause && notice.createdAt >= pause.pausedAt ? LIVE : null;
		}
		case 'delivery_hold': {
			if (notice.name === undefined) return null;
			const liveUntil = await breakerOpenUntil(ctx, notice.name, now);
			return liveUntil === null ? null : { liveUntil };
		}
		case 'automation_stalled':
			return notice.automationId !== undefined && (await getLive(ctx, notice.automationId)) !== null
				? LIVE
				: null;
		case 'automation_paused': {
			if (notice.automationId === undefined) return null;
			const automation = await getLive(ctx, notice.automationId);
			return automation?.status === 'paused' ? LIVE : null;
		}
		case 'domain_dns': {
			// The domain is checked as well as the alert: removing a sending
			// domain leaves its regression alert behind, and a notice about a
			// domain that no longer exists links nowhere.
			if (notice.alertId === undefined || notice.domainId === undefined) return null;
			const alert = await ctx.db.get(notice.alertId);
			if (alert === null || alert.resolvedAt !== undefined) return null;
			return (await ctx.db.get(notice.domainId)) !== null ? LIVE : null;
		}
		case 'postmaster_mail':
			return (await loadPostmasterThread(ctx, notice.threadId)) !== null ? LIVE : null;
		case 'deliverability_alert':
			// Resolving the alert (by hand, by a passing re-check, or by turning
			// IPv6 off) is what takes the notice down everywhere.
			return notice.alertId !== undefined && (await openAlertTarget(ctx, notice.alertId)) !== null
				? LIVE
				: null;
		case 'sending_suspended':
		case 'sending_resumed': {
			// Holds until sending changes state again.
			const settings = await ctx.db.query('instanceSettings').first();
			if (isSendingBlocked(settings) !== (notice.kind === 'sending_suspended')) return null;
			if (notice.kind === 'sending_resumed') return LIVE;
			if (notice.sendingHoldAlertId !== undefined) {
				const raise = await ctx.db.get(notice.sendingHoldAlertId);
				return raise !== null && raise.announcedAt === settings?.abuseStatusChangedAt ? LIVE : null;
			}
			return isHoldStatusCurrent(settings, notice.holdStatus) ? LIVE : null;
		}
	}
}
