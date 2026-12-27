/**
 * The mail server's last word on whether this organization's mail may leave
 * through the fallback.
 *
 * The mail server stops an organization whose mail bounces or draws complaints,
 * and mail that is stopped must not go out through another provider either. While
 * the server can be reached it answers that per message. This record is for the
 * time it cannot: then only a server that said "allowed" before it went away lets
 * mail through.
 *
 * Nothing that resolves a route reads this record. A stop recorded here would
 * otherwise keep the messages away from the mail server that probe whether the
 * stop can end.
 */

import { v } from 'convex/values';
import { internalQuery, type MutationCtx } from '../_generated/server';
import { internalMutation } from '../lib/writeFence';
import { readInstanceCounter, writeInstanceCounter } from '../lib/instanceCounters';
import { MTA_HEALTH_MAX_AGE_MS } from './mtaHealthFreshness';

/** How long the mail server has to be away before the fallback takes over. A restart is shorter. */
export const FALLBACK_AFTER_OUTAGE_MS = 10 * 60 * 1000;

export const relaySafetyReportFields = {
	/** Absent when the mail server is too old to say, or said it too long ago to be believed. */
	isRelayAllowed: v.optional(v.boolean()),
	/** The mail server's clock, so its report and its alarm can be put in order. */
	observedAt: v.number(),
};

/**
 * Store what a sync reported. A report that is not newer than the stored word is
 * dropped: it was made before the server raised the alarm. A report without an
 * answer takes back an "allowed" but never a stop.
 */
export async function recordRelaySafetyReport(
	ctx: MutationCtx,
	report: { isRelayAllowed?: boolean | undefined; observedAt: number }
): Promise<void> {
	const { relaySafety: stored } = await readInstanceCounter(ctx.db, 'relaySafety');
	if (stored && report.observedAt <= stored.observedAt) return;
	if (report.isRelayAllowed === undefined && stored?.isRelayAllowed !== true) return;
	await writeInstanceCounter(ctx, 'relaySafety', {
		relaySafety: {
			observedAt: report.observedAt,
			...(report.isRelayAllowed === undefined ? {} : { isRelayAllowed: report.isRelayAllowed }),
		},
	});
}

/** The mail server has just stopped the organization's mail; `at` is its clock. */
export const recordStop = internalMutation({
	args: { at: v.number() },
	handler: async (ctx, { at }): Promise<void> => {
		const { relaySafety: stored } = await readInstanceCounter(ctx.db, 'relaySafety');
		if (stored && at < stored.observedAt) return;
		await writeInstanceCounter(ctx, 'relaySafety', {
			relaySafety: { isRelayAllowed: false, observedAt: at },
		});
	},
});

/**
 * Whether a message the mail server could not be asked about may leave through the
 * fallback. `waitingSince` is when the message was first tried; the wait is also
 * over when the health check has already seen the outage last that long.
 */
export const mayRelayDuringOutage = internalQuery({
	args: { waitingSince: v.number() },
	handler: async (ctx, { waitingSince }): Promise<boolean> => {
		const { relaySafety } = await readInstanceCounter(ctx.db, 'relaySafety');
		if (relaySafety?.isRelayAllowed !== true) return false;
		const now = Date.now();
		if (now - waitingSince >= FALLBACK_AFTER_OUTAGE_MS) return true;
		const { mtaHealth } = await readInstanceCounter(ctx.db, 'mtaHealth');
		return (
			mtaHealth?.status === 'unreachable' &&
			now - mtaHealth.observedAt <= MTA_HEALTH_MAX_AGE_MS &&
			now - (mtaHealth.unreachableSince ?? mtaHealth.observedAt) >= FALLBACK_AFTER_OUTAGE_MS
		);
	},
});
