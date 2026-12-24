/**
 * The reads behind the reputation check: the evidence `reputationEnforcement`
 * decides on, the evidence `reputationResume` clears a status on, and how a
 * blocked instance gets sending back, as the banner and the operator console
 * show it. One home so the hourly check, a platform admin's lift and the two
 * screens read the same numbers.
 *
 * Not a Convex function module.
 */

import { PROVIDER_SPAM_RATE_POLICY } from '@owlat/shared/reputation';
import type { Doc } from '../_generated/dataModel';
import type { DatabaseReader } from '../_generated/server';
import { readRecentGmailSpamReadings } from '../delivery/postmaster';
import { DAY_MS } from '../lib/constants';
import {
	decideReputationEnforcement,
	streamOf,
	type EnforcementDecision,
	type GmailSpamReading,
	type ReputationTrigger,
} from './reputationEnforcement';
import {
	REPUTATION_WINDOW_MS,
	describeSuspensionLift,
	replacedReason,
	resumeCondition,
	type CheckedStatus,
	type ResumeCondition,
	type SuspensionLift,
} from './reputationResume';
import { summarize, type ReputationSummary } from './sendingReputation';

/** One reading per UTC day survives, so a domain's window holds about 30. */
const GMAIL_WINDOW_READINGS_LIMIT = 64;

/**
 * The days whose mail a reading may describe: reports come in for some days
 * after the send, and Gmail draws its day in Pacific time, so mail of the
 * following UTC day can still count toward it.
 */
const READING_DAYS_BEFORE = 3;
const READING_DAYS_AFTER = 1;

/**
 * What a domain sent around a reading's day, when all of it was transactional;
 * `undefined` when any of it was marketing or nothing is on record.
 */
async function readTransactionalOnlySent(
	db: DatabaseReader,
	reading: GmailSpamReading
): Promise<number | undefined> {
	const buckets = await db
		.query('sendingReputation')
		.withIndex('by_scope_domain_period_shard', (q) =>
			q
				.eq('scope', 'domain')
				.eq('domain', reading.domain)
				.gte('periodStart', reading.periodStart - READING_DAYS_BEFORE * DAY_MS)
				.lte('periodStart', reading.periodStart + READING_DAYS_AFTER * DAY_MS)
		)
		.collect(); // bounded: one domain's five days × shards
	const sent = buckets.reduce((sum, bucket) => sum + bucket.totalSent, 0);
	const transactional = buckets.reduce((sum, bucket) => sum + (bucket.transactionalSent ?? 0), 0);
	return sent > 0 && sent === transactional ? sent : undefined;
}

export async function readEnforcementEvidence(
	db: DatabaseReader,
	now: number
): Promise<{ org: ReputationSummary; gmail: GmailSpamReading[]; now: number }> {
	const readings = await readRecentGmailSpamReadings(db, now);
	const gmail = await Promise.all(
		readings.map(async (reading) => {
			// Only a reading over the hard limit can suspend, so only it needs the split.
			if (reading.userReportedSpamRatio < PROVIDER_SPAM_RATE_POLICY.hardThreshold) return reading;
			const transactionalOnlySent = await readTransactionalOnlySent(db, reading);
			return transactionalOnlySent === undefined ? reading : { ...reading, transactionalOnlySent };
		})
	);
	return { org: await summarize(db, { kind: 'org' }), gmail, now };
}

export async function readResumeCondition(
	db: DatabaseReader,
	trigger: ReputationTrigger,
	org: ReputationSummary,
	now: number,
	status: CheckedStatus
): Promise<ResumeCondition> {
	const domain = trigger.domain;
	const gmail =
		trigger.code === 'gmail_spam_rate' && domain !== undefined
			? await db
					.query('googlePostmasterStats')
					.withIndex('by_domain_period', (q) =>
						q.eq('domain', domain).gte('periodStart', now - REPUTATION_WINDOW_MS)
					)
					.take(GMAIL_WINDOW_READINGS_LIMIT)
			: [];
	return resumeCondition(trigger, { org, gmail }, status);
}

/**
 * The call once the stored trigger has cleared: the marketing trigger it
 * replaced is judged on its own clear line and calls again while it is over
 * it. Only a transactional suspension outranks that one.
 */
export async function callOfReplacedTrigger(
	db: DatabaseReader,
	input: {
		trigger: ReputationTrigger | undefined;
		condition: ResumeCondition | null;
		decision: EnforcementDecision | null;
		org: ReputationSummary;
		now: number;
	}
): Promise<EnforcementDecision | null> {
	const { decision } = input;
	const replaced = input.trigger?.replaced;
	if (!replaced || !input.condition?.isClear) return decision;
	if (decision?.riskLevel === 'critical' && streamOf(decision.trigger) === 'transactional') {
		return decision;
	}
	const condition = await readResumeCondition(db, replaced, input.org, input.now, 'suspended');
	return condition.isClear
		? decision
		: { riskLevel: 'critical', reason: replacedReason(condition), trigger: replaced };
}

/** How sending comes back while it is suspended or banned; `null` while it is allowed. */
export async function readSuspensionLift(
	db: DatabaseReader,
	settings: Doc<'instanceSettings'> | null,
	now: number
): Promise<SuspensionLift | null> {
	const status = settings?.abuseStatus;
	if (status !== 'suspended' && status !== 'banned') return null;
	const trigger = settings?.abuseStatusTrigger;
	const evidence = await readEnforcementEvidence(db, now);
	let condition =
		trigger && status === 'suspended'
			? await readResumeCondition(db, trigger, evidence.org, now, 'suspended')
			: null;
	// Once the stored trigger clears, the check hands the suspension to any
	// other metric still over its suspension line; describe that one instead.
	if (condition?.isClear) {
		const next = await callOfReplacedTrigger(db, {
			trigger,
			condition,
			decision: decideReputationEnforcement({
				...evidence,
				hold: settings?.reputationCheckHold ?? null,
			}),
			org: evidence.org,
			now,
		});
		if (next?.riskLevel === 'critical') {
			condition = await readResumeCondition(db, next.trigger, evidence.org, now, 'suspended');
		}
	}
	return describeSuspensionLift({
		status,
		trigger,
		isManualResumeRequired: settings?.isSendingResumeManual === true,
		condition,
	});
}
