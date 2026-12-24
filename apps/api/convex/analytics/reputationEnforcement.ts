/**
 * The reputation enforcement DECISION: which abuse status the deployment's
 * sending evidence calls for, and the reason the operator reads.
 *
 * Two kinds of evidence feed it, and nothing else decides:
 *   - the internal rolling window (`sendingReputation.ts`): bounces and the ARF
 *     complaints mailbox providers send back;
 *   - Gmail's user-reported spam rate from Google Postmaster Tools. Gmail sends
 *     no ARF reports, so without this a Gmail breach never shows in the window.
 *     Only a fresh reading counts (`isPostmasterReadingFresh`), and Google
 *     reports the rate only for a domain with enough daily volume, so a missing
 *     or old reading never enforces anything.
 *
 * Marketing mail (campaigns, automations) and transactional mail (API sends,
 * replies) are judged apart, each on its own numbers. A marketing suspension
 * stops marketing only; a transactional one stops everything
 * (`sendingStopScope`), because a sender whose receipts draw complaints is not
 * helped by leaving either stream open.
 *
 * A Gmail reading covers the whole domain. It counts as marketing, unless the
 * domain sent only transactional mail around the day it describes.
 *
 * The strongest call wins: a suspension over a warning, and a transactional
 * suspension over a marketing one because it stops more; among equals the
 * internal window first (bounces, then complaints), then the worst Gmail
 * reading. Each call names its trigger, the metric that crossed the line, so a
 * suspension can later lift when that metric clears (`reputationResume.ts`).
 *
 * PURE: `now` and every reading are parameters (scripts/purity-roots.txt).
 */

import {
	PROVIDER_SPAM_RATE_POLICY,
	REPUTATION_MIN_COMPLAINTS,
	REPUTATION_MIN_SAMPLE_SIZE,
	REPUTATION_THRESHOLDS,
} from '@owlat/shared/reputation';
import { utcDayKey } from '../lib/clock';
import { isPostmasterReadingFresh } from '../delivery/signals/postmaster';

/** One domain's latest Postmaster spam-rate reading. */
export interface GmailSpamReading {
	readonly domain: string;
	readonly userReportedSpamRatio: number;
	readonly periodStart: number;
	readonly fetchedAt: number;
	/**
	 * What the domain sent around that day, when all of it was transactional.
	 * Absent when any of it was marketing or nothing is on record.
	 */
	readonly transactionalOnlySent?: number;
}

/** The two kinds of mail reputation is judged on and sending is stopped for. */
export type MailStream = 'marketing' | 'transactional';

export type RiskLevel = 'low' | 'medium' | 'high' | 'critical';

export type ReputationTriggerCode = 'bounce_rate' | 'complaint_rate' | 'gmail_spam_rate';

/**
 * The metric a call was made on. Gmail readings are judged per domain, so a
 * `gmail_spam_rate` trigger carries the domain; the internal rates carry none.
 * `stream` names transactional mail; a trigger without it is about marketing.
 */
export interface ReputationTrigger {
	readonly code: ReputationTriggerCode;
	readonly domain?: string;
	readonly stream?: 'transactional';
	/**
	 * On a transactional trigger: the marketing one it took over from before
	 * that one had cleared (`carryReplacedTrigger`).
	 */
	readonly replaced?: { readonly code: ReputationTriggerCode; readonly domain?: string };
}

/** The stream a trigger was made on. */
export function streamOf(trigger: ReputationTrigger): MailStream {
	return trigger.stream ?? 'marketing';
}

/** One stream's rates over the internal window, as `summarize` derives them. */
export interface StreamRates {
	readonly totalSent: number;
	readonly totalComplaints: number;
	/** Permanent refusals of the recipient's address over sends (`summarize`). */
	readonly bounceRate: number;
	readonly complaintRate: number;
}

/** The internal window, one set of rates per stream. */
export type OrgRates = Readonly<Record<MailStream, StreamRates>>;

/**
 * What a platform admin's lift put on hold: the triggers over the suspension
 * line at the lift, which do not suspend again before `until`.
 */
export interface ReputationCheckHold {
	readonly until: number;
	readonly triggers: readonly ReputationTrigger[];
}

export interface EnforcementDecision {
	readonly riskLevel: 'high' | 'critical';
	readonly reason: string;
	readonly trigger: ReputationTrigger;
}

/** Whether two triggers name the same metric, whatever they took over from. */
export function isSameTrigger(a: ReputationTrigger, b: ReputationTrigger): boolean {
	return a.code === b.code && a.domain === b.domain && a.stream === b.stream;
}

/** Shipped copy for the internal window; the audit trail already carries it. */
const INTERNAL_REASON = {
	marketing: {
		critical: 'Auto-suspended: complaint rate or bounce rate exceeded critical thresholds',
		high: 'Auto-warned: complaint rate or bounce rate exceeding safe thresholds',
	},
	transactional: {
		critical:
			'Auto-suspended: complaint rate or bounce rate of transactional mail exceeded critical thresholds',
		high: 'Auto-warned: complaint rate or bounce rate of transactional mail exceeding safe thresholds',
	},
} as const;

function percent(ratio: number): string {
	return `${(ratio * 100).toFixed(2)}%`;
}

/** The risk one rate carries. Below the sample size nothing is judged. */
export function rateRiskLevel(
	code: 'bounce_rate' | 'complaint_rate',
	rates: StreamRates
): RiskLevel {
	if (rates.totalSent < REPUTATION_MIN_SAMPLE_SIZE) return 'low';
	const isBounce = code === 'bounce_rate';
	const rate = isBounce ? rates.bounceRate : rates.complaintRate;
	const limits = isBounce ? REPUTATION_THRESHOLDS.bounce : REPUTATION_THRESHOLDS.complaint;
	const canSuspend = isBounce || rates.totalComplaints >= REPUTATION_MIN_COMPLAINTS;
	if (rate >= limits.critical && canSuspend) return 'critical';
	if (rate >= limits.high) return 'high';
	return rate >= limits.medium ? 'medium' : 'low';
}

/** One internal rate's call for one stream. */
function internalDecision(
	code: 'bounce_rate' | 'complaint_rate',
	stream: MailStream,
	org: OrgRates
): EnforcementDecision | null {
	const riskLevel = rateRiskLevel(code, org[stream]);
	if (riskLevel !== 'critical' && riskLevel !== 'high') return null;
	return {
		riskLevel,
		reason: INTERNAL_REASON[stream][riskLevel],
		trigger: { code, ...(stream === 'transactional' ? { stream } : {}) },
	};
}

/**
 * Whether a reading over the hard limit is about transactional mail: nothing
 * else left the domain around that day, and enough did for the ratio to stand
 * for the minimum number of complaints.
 */
function isTransactionalReading(reading: GmailSpamReading): boolean {
	const sent = reading.transactionalOnlySent ?? 0;
	return sent * reading.userReportedSpamRatio >= REPUTATION_MIN_COMPLAINTS;
}

function gmailDecision(reading: GmailSpamReading): EnforcementDecision | null {
	const ratio = reading.userReportedSpamRatio;
	const where = `for ${reading.domain} on ${utcDayKey(reading.periodStart)}`;
	const trigger = { code: 'gmail_spam_rate', domain: reading.domain } as const;
	if (ratio >= PROVIDER_SPAM_RATE_POLICY.hardThreshold) {
		const isTransactional = isTransactionalReading(reading);
		const sentOnly = isTransactional ? ', when it sent only transactional mail' : '';
		return {
			riskLevel: 'critical',
			reason: `Auto-suspended: Gmail reports a spam rate of ${percent(ratio)} ${where}, at or above Google's ${percent(PROVIDER_SPAM_RATE_POLICY.hardThreshold)} limit${sentOnly}`,
			trigger: { ...trigger, ...(isTransactional ? { stream: 'transactional' as const } : {}) },
		};
	}
	if (ratio >= PROVIDER_SPAM_RATE_POLICY.target) {
		return {
			riskLevel: 'high',
			reason: `Auto-warned: Gmail reports a spam rate of ${percent(ratio)} ${where}, above Google's ${percent(PROVIDER_SPAM_RATE_POLICY.target)} guidance`,
			trigger,
		};
	}
	return null;
}

/** Every call the evidence supports, strongest first by the order above. */
function enforcementCandidates(input: {
	readonly org: OrgRates;
	readonly gmail: readonly GmailSpamReading[];
	readonly now: number;
}): EnforcementDecision[] {
	const fresh = input.gmail
		.filter((reading) => isPostmasterReadingFresh(reading, input.now))
		.sort((a, b) => b.userReportedSpamRatio - a.userReportedSpamRatio);
	return [
		internalDecision('bounce_rate', 'marketing', input.org),
		internalDecision('complaint_rate', 'marketing', input.org),
		internalDecision('bounce_rate', 'transactional', input.org),
		internalDecision('complaint_rate', 'transactional', input.org),
		...fresh.map(gmailDecision),
	].filter((candidate): candidate is EnforcementDecision => candidate !== null);
}

/** The triggers over the suspension line right now: what a manual lift holds. */
export function suspendingTriggers(input: {
	readonly org: OrgRates;
	readonly gmail: readonly GmailSpamReading[];
	readonly now: number;
}): ReputationTrigger[] {
	return enforcementCandidates(input)
		.filter((candidate) => candidate.riskLevel === 'critical')
		.map((candidate) => candidate.trigger);
}

/**
 * Whether a manual lift's hold covers a call. A Gmail reading is held for its
 * domain whichever stream it is put down to: mail sent after the lift can move
 * the reading the admin reviewed from one stream to the other.
 */
function isHeld(held: ReputationTrigger, trigger: ReputationTrigger): boolean {
	return trigger.code === 'gmail_spam_rate'
		? held.code === trigger.code && held.domain === trigger.domain
		: isSameTrigger(held, trigger);
}

/**
 * The call the evidence makes. A trigger a platform admin's lift put on hold
 * makes no call (neither a warning nor a suspension) until the hold ends; any
 * other trigger still does.
 */
export function decideReputationEnforcement(input: {
	readonly org: OrgRates;
	readonly gmail: readonly GmailSpamReading[];
	readonly now: number;
	readonly hold?: ReputationCheckHold | null;
}): EnforcementDecision | null {
	const hold = input.hold && input.now < input.hold.until ? input.hold.triggers : [];
	const candidates = enforcementCandidates(input).filter(
		(candidate) => !hold.some((held) => isHeld(held, candidate.trigger))
	);
	const suspending = candidates.filter((candidate) => candidate.riskLevel === 'critical');
	return (
		suspending.find((candidate) => streamOf(candidate.trigger) === 'transactional') ??
		suspending[0] ??
		candidates.find((candidate) => candidate.riskLevel === 'high') ??
		null
	);
}
