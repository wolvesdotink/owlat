/**
 * Sending reputation (module) — the only writer of the scope-discriminated
 * `sendingReputation` table, with one summarizer behind a read-side seam that
 * every reader (the session-auth shell `reputationQueries.ts`, the
 * platform-admin shell `platformAdmin/queries.ts`, the control-plane reporter)
 * crosses.
 *
 * Shape (sharded write path):
 *   - `recordEvent` is the single writer and the send-event hot path. The Send
 *     lifecycle's `reputation_update` effect schedules it per recipient; it
 *     bumps a random SHARD of the org day-bucket always and a random shard of
 *     the domain day-bucket when a sending domain is present — nothing else, so
 *     the per-event transaction stays narrow (no inline window scan).
 *   - `summarize` / `summarizeDomains` are the only places the rolling window
 *     is summed; they sum ACROSS all shards, so the shard split is invisible to
 *     readers. Bounce/complaint rate + risk level are derived on read, never
 *     stored. Reader-typed (`DatabaseReader`), so they run in both query and
 *     mutation ctx and the writer/reader cannot disagree about the number.
 *   - the auto-enforce step, off the hot path, is `reputationCheck.ts`: it
 *     runs on the reputation cron, summarizes the org window once per tick,
 *     and escalates (or lifts its own suspension) on what
 *     `reputationEnforcement.ts` and `reputationResume.ts` decide. That keeps
 *     the wide `.collect()` of the org window out of the per-event
 *     `recordEvent`.
 *   - `recalculateAll` is the cleanup cron: it ages out >60-day buckets across
 *     both scopes. Risk no longer needs periodic recalculation — it is derived.
 *   - `autoEnforceReputation` only serves jobs an earlier release queued: it
 *     runs the check afresh.
 */

import { v } from 'convex/values';
import type { DatabaseReader, MutationCtx } from '../_generated/server';
import { internalMutation } from '../lib/writeFence';
import type { Doc } from '../_generated/dataModel';
import { internal } from '../_generated/api';
import { utcDayStart } from '../lib/clock';
import { REPUTATION_WINDOW_MS } from './reputationResume';
import {
	rateRiskLevel,
	type MailStream,
	type OrgRates,
	type RiskLevel,
	type StreamRates,
} from './reputationEnforcement';
import { DAY_MS } from '../lib/constants';

// ============ RISK LEVEL ============

const RISK_ORDER: readonly RiskLevel[] = ['critical', 'high', 'medium', 'low'];

/**
 * The worst risk either stream carries on either rate. Judged per stream, like
 * enforcement, so the level shown is the level acted on.
 */
export function calculateRiskLevel(org: OrgRates): RiskLevel {
	const levels = new Set(
		[org.marketing, org.transactional].flatMap((rates) => [
			rateRiskLevel('bounce_rate', rates),
			rateRiskLevel('complaint_rate', rates),
		])
	);
	return RISK_ORDER.find((level) => levels.has(level)) ?? 'low';
}

// ============ TYPES ============

type EventType = 'send' | 'deliver' | 'bounce' | 'hard_bounce' | 'complaint';

/** Which window a read/write targets. */
export type ReputationScope = { kind: 'org' } | { kind: 'domain'; domain: string };

/**
 * Derived rolling-window view. Rate + risk are computed, never stored.
 * `bounceRate` counts permanent refusals of the recipient's address: a soft
 * bounce or a refusal of our own IP or domain is in `totalBounced` only.
 */
export interface ReputationSummary extends OrgRates {
	totalSent: number;
	totalDelivered: number;
	totalBounced: number;
	totalHardBounced: number;
	totalComplaints: number;
	bounceRate: number;
	complaintRate: number;
	riskLevel: RiskLevel;
}

export type ReputationBucket = Doc<'sendingReputation'>;
export type DomainReputationBucketGroups = ReadonlyMap<string, readonly ReputationBucket[]>;

const eventTypeValidator = v.union(
	v.literal('bounce'),
	v.literal('complaint'),
	v.literal('hard_bounce'),
	v.literal('send'),
	v.literal('deliver')
);

const WINDOW_MS = REPUTATION_WINDOW_MS; // rolling rate window
const RETENTION_MS = 60 * DAY_MS; // cleanup horizon

/**
 * Write-shard count per (scope, domain, day) bucket. Each event picks a random
 * shard and bumps only that row, so an N-recipient campaign spreads its
 * read-modify-writes across SHARD_COUNT daily rows instead of contending on a
 * single document (Convex OCC hotspot). `summarize` sums across all shards, so
 * the count is purely a write-side knob — raising it loosens contention,
 * lowering it shrinks the per-scope read set. 8 keeps the per-scope window at
 * ~60 days × 8 = ~480 rows, still a small bounded scan.
 */
const SHARD_COUNT = 8;

// ============ READ-SIDE SEAM (the only window summarizer) ============

/**
 * Index query for one scope's day-buckets (all shards). `scope: 'org'` rows all
 * carry `domain: undefined`, so an `eq('scope', 'org')` prefix is exactly the
 * org window; a domain scope pins both `scope` and `domain`. `shardKey` trails
 * the prefix, so this returns every shard row for the scope across all days.
 */
function scopedBucketQuery(db: DatabaseReader, scope: ReputationScope) {
	return db
		.query('sendingReputation')
		.withIndex('by_scope_domain_period_shard', (q) =>
			scope.kind === 'org'
				? q.eq('scope', 'org')
				: q.eq('scope', 'domain').eq('domain', scope.domain)
		);
}

/** Sum the buckets inside the rolling window and derive rate + risk. */
function summarizeBuckets(buckets: readonly ReputationBucket[], cutoff: number): ReputationSummary {
	let totalSent = 0;
	let totalDelivered = 0;
	let totalBounced = 0;
	let totalHardBounced = 0;
	let totalComplaints = 0;
	let addressBounced = 0;
	const transactional = { sent: 0, bounced: 0, complaints: 0 };

	for (const b of buckets) {
		if (b.periodStart < cutoff) continue; // outside the rolling window
		totalSent += b.totalSent;
		totalDelivered += b.totalDelivered;
		totalBounced += b.totalBounced;
		totalHardBounced += b.totalHardBounced;
		totalComplaints += b.totalComplaints;
		addressBounced += b.totalHardBounced - (b.senderHardBounced ?? 0);
		transactional.sent += b.transactionalSent ?? 0;
		transactional.bounced += b.transactionalHardBounced ?? 0;
		transactional.complaints += b.transactionalComplaints ?? 0;
	}

	const { bounceRate, complaintRate } = ratesOf(totalSent, addressBounced, totalComplaints);
	const streams = {
		marketing: ratesOf(
			totalSent - transactional.sent,
			addressBounced - transactional.bounced,
			totalComplaints - transactional.complaints
		),
		transactional: ratesOf(transactional.sent, transactional.bounced, transactional.complaints),
	};
	return {
		totalSent,
		totalDelivered,
		totalBounced,
		totalHardBounced,
		totalComplaints,
		bounceRate,
		complaintRate,
		...streams,
		riskLevel: calculateRiskLevel(streams),
	};
}

function ratesOf(totalSent: number, bounced: number, totalComplaints: number): StreamRates {
	return {
		totalSent,
		totalComplaints,
		bounceRate: totalSent > 0 ? bounced / totalSent : 0,
		complaintRate: totalSent > 0 ? totalComplaints / totalSent : 0,
	};
}

/**
 * The ONLY summarizer of the rolling window for a single scope. Reader-typed,
 * so the session shell, the platform-admin shell, the reporter, and the writer
 * all derive the identical number.
 */
export async function summarize(
	db: DatabaseReader,
	scope: ReputationScope
): Promise<ReputationSummary> {
	const cutoff = Date.now() - WINDOW_MS;
	// bounded: the cleanup cron prunes >60-day buckets, so one scope holds at
	// most ~60 days × SHARD_COUNT shard rows. Summing across shards here is what
	// makes the write-side shard split invisible to readers.
	const buckets = await scopedBucketQuery(db, scope).collect(); // bounded: one scope's ≤60-day × shard buckets (cron-pruned)
	return summarizeBuckets(buckets, cutoff);
}

/**
 * Grouped all-domains view for the per-domain dashboard. One loop over the
 * domain-scoped buckets, grouped by domain, each group run through the shared
 * `summarizeBuckets` core. Only domains with in-window activity appear.
 */
export async function readDomainReputationBucketGroups(
	db: DatabaseReader
): Promise<Map<string, ReputationBucket[]>> {
	// bounded: per-domain × ≤60 days × SHARD_COUNT shard rows, kept bounded by
	// the cleanup cron. Every domain dashboard metric consumes this one grouping.
	const buckets = await db
		.query('sendingReputation')
		.withIndex('by_scope_domain_period_shard', (q) => q.eq('scope', 'domain'))
		.collect(); // bounded: one scope's ≤60-day × shard buckets (cron-pruned)

	const byDomain = new Map<string, ReputationBucket[]>();
	for (const bucket of buckets) {
		if (!bucket.domain) continue; // defensive: domain-scoped rows always carry it
		const group = byDomain.get(bucket.domain);
		if (group) group.push(bucket);
		else byDomain.set(bucket.domain, [bucket]);
	}
	return byDomain;
}

export function summarizeDomainReputationGroups(
	groups: DomainReputationBucketGroups,
	now = Date.now()
): Array<ReputationSummary & { domain: string }> {
	const cutoff = now - WINDOW_MS;
	return [...groups.entries()]
		.filter(([, buckets]) => buckets.some((bucket) => bucket.periodStart >= cutoff))
		.map(([domain, buckets]) => ({
			domain,
			...summarizeBuckets(buckets, cutoff),
		}));
}

export async function summarizeDomains(
	db: DatabaseReader
): Promise<Array<ReputationSummary & { domain: string }>> {
	return summarizeDomainReputationGroups(await readDomainReputationBucketGroups(db));
}

// ============ WRITER ============

/** One send event as the counters see it. */
interface ReputationEvent {
	eventType: EventType;
	stream: MailStream;
	/** A hard bounce the receiver gave our IP or domain, not the address. */
	isSenderRefusal: boolean;
}

/** Per-event counter delta for a bucket. */
function countersFor(bucket: ReputationBucket, event: ReputationEvent): Partial<ReputationBucket> {
	const isTransactional = event.stream === 'transactional';
	switch (event.eventType) {
		case 'send':
			return {
				totalSent: bucket.totalSent + 1,
				...(isTransactional ? { transactionalSent: (bucket.transactionalSent ?? 0) + 1 } : {}),
			};
		case 'deliver':
			return { totalDelivered: bucket.totalDelivered + 1 };
		case 'bounce':
			return { totalBounced: bucket.totalBounced + 1 };
		case 'hard_bounce':
			return {
				totalBounced: bucket.totalBounced + 1,
				totalHardBounced: bucket.totalHardBounced + 1,
				...(event.isSenderRefusal
					? { senderHardBounced: (bucket.senderHardBounced ?? 0) + 1 }
					: isTransactional
						? { transactionalHardBounced: (bucket.transactionalHardBounced ?? 0) + 1 }
						: {}),
			};
		case 'complaint':
			return {
				totalComplaints: bucket.totalComplaints + 1,
				...(isTransactional
					? { transactionalComplaints: (bucket.transactionalComplaints ?? 0) + 1 }
					: {}),
			};
	}
}

/**
 * Today's shard row for a scope, creating it on the first event that lands on
 * this (scope, domain, day, shard). The exact-prefix index lookup (all four
 * components pinned) makes this a point read, not a scan.
 */
async function todayShardBucket(
	ctx: MutationCtx,
	scope: ReputationScope,
	todayStart: number,
	shardKey: number,
	now: number
): Promise<ReputationBucket> {
	const existing = await ctx.db
		.query('sendingReputation')
		.withIndex('by_scope_domain_period_shard', (q) =>
			scope.kind === 'org'
				? q
						.eq('scope', 'org')
						.eq('domain', undefined)
						.eq('periodStart', todayStart)
						.eq('shardKey', shardKey)
				: q
						.eq('scope', 'domain')
						.eq('domain', scope.domain)
						.eq('periodStart', todayStart)
						.eq('shardKey', shardKey)
		)
		.unique();
	if (existing) return existing;

	const id = await ctx.db.insert('sendingReputation', {
		scope: scope.kind,
		...(scope.kind === 'domain' ? { domain: scope.domain } : {}),
		periodStart: todayStart,
		shardKey,
		totalSent: 0,
		totalDelivered: 0,
		totalBounced: 0,
		totalHardBounced: 0,
		totalComplaints: 0,
		lastCalculatedAt: now,
	});
	const created = await ctx.db.get(id);
	if (!created) throw new Error('Failed to create reputation bucket');
	return created;
}

/**
 * Increment one of today's shard rows for a scope by a single event. The shard
 * is chosen at random per call so concurrent events for the same (scope, day)
 * spread across SHARD_COUNT documents instead of contending on one — removing
 * the single-row OCC write hotspot. (Mutations may use Math.random; only the
 * workflow runtime forbids it.)
 */
async function bumpBucket(
	ctx: MutationCtx,
	scope: ReputationScope,
	event: ReputationEvent
): Promise<void> {
	const now = Date.now();
	const shardKey = Math.floor(Math.random() * SHARD_COUNT);
	const bucket = await todayShardBucket(ctx, scope, utcDayStart(now), shardKey, now);
	await ctx.db.patch(bucket._id, {
		...countersFor(bucket, event),
		lastCalculatedAt: now,
	});
}

/**
 * The only writer of `sendingReputation`. One event bumps a random shard of the
 * org window always and a random shard of the domain window when a sending
 * domain is present. Domain buckets feed the per-domain dashboard only — Abuse
 * status is a deployment-level state.
 *
 * This is the SEND-EVENT HOT PATH (scheduled per recipient by the Send
 * lifecycle's `reputation_update` effect), so it does the minimum: two point
 * read-modify-writes against sharded rows and nothing else. The risk
 * derivation + auto-enforce decision `.collect()`s the whole org window, so it
 * stays off the hot path, in the hourly step of `reputationCheck.ts` on the
 * reputation cron (the Abuse status module dedupes transitions idempotently,
 * so checking hourly instead of per event keeps the enforce behavior — the
 * deliverability gate still trips, just on the cron cadence).
 */
export const recordEvent = internalMutation({
	args: {
		eventType: eventTypeValidator,
		// Optional sending domain for domain-level reputation tracking.
		domain: v.optional(v.string()),
		// Absent on a job queued before the counters were split: marketing, as
		// the rows written before the split are read.
		stream: v.optional(v.union(v.literal('marketing'), v.literal('transactional'))),
		isSenderRefusal: v.optional(v.boolean()),
	},
	handler: async (ctx, args) => {
		const event = {
			eventType: args.eventType,
			stream: args.stream ?? 'marketing',
			isSenderRefusal: args.isSenderRefusal === true,
		};
		await bumpBucket(ctx, { kind: 'org' }, event);
		if (args.domain) {
			await bumpBucket(ctx, { kind: 'domain', domain: args.domain }, event);
		}
	},
});

// ============ JOBS AN EARLIER RELEASE QUEUED ============

/**
 * Where earlier releases queued the hourly check's verdict. The check now
 * applies its decision itself (`reputationCheck.ts`), so a job still queued
 * from before an update runs the check afresh instead of applying a verdict
 * that predates a platform admin's lift and its hold. The arguments stay
 * accepted for those jobs and are not used.
 */
export const autoEnforceReputation = internalMutation({
	args: {
		riskLevel: v.union(v.literal('high'), v.literal('critical')),
		reason: v.optional(v.string()),
	},
	handler: async (ctx) => {
		await ctx.runMutation(internal.analytics.reputationCheck.evaluateAutoEnforce, {});
	},
});

// ============ CLEANUP CRON ============

/**
 * Age out reputation buckets older than 60 days across BOTH scopes. Called
 * hourly by cron. Risk no longer needs periodic recalculation — it is derived
 * on read — so this is cleanup-only (closing the org/domain cleanup asymmetry:
 * the domain scope previously had no cron fallback and grew unbounded).
 */
export const recalculateAll = internalMutation({
	args: {},
	handler: async (ctx) => {
		const cutoff = Date.now() - RETENTION_MS;

		// bounded: hourly cleanup keeps each scope at ~60 days × SHARD_COUNT rows
		// (org) / per-domain × ~60 × SHARD_COUNT (domain), so a full per-scope
		// scan stays small.
		const orgBuckets = await ctx.db
			.query('sendingReputation')
			.withIndex('by_scope_domain_period_shard', (q) => q.eq('scope', 'org'))
			.collect(); // bounded: one scope's ≤60-day × shard buckets (cron-pruned)
		const domainBuckets = await ctx.db
			.query('sendingReputation')
			.withIndex('by_scope_domain_period_shard', (q) => q.eq('scope', 'domain'))
			.collect(); // bounded: one scope's ≤60-day × shard buckets (cron-pruned)

		for (const bucket of [...orgBuckets, ...domainBuckets]) {
			if (bucket.periodStart < cutoff) {
				await ctx.db.delete(bucket._id);
			}
		}
	},
});
