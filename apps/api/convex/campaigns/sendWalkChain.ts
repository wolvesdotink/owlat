/**
 * Campaign send walk chain (module): the one place that schedules a hop of the
 * campaign send walk.
 *
 * ONE CAMPAIGN, ONE CHAIN. A walk has several drivers: the page commit, a hold,
 * a park until the next cap window, a retry without a provider, a resume by a
 * person and the watchdog. Each hop gets a number and the job row stores the
 * newest one, so scheduling a hop takes the walk away from every hop scheduled
 * before it: one that is still pending stops when it starts, and one that is
 * running finds its write refused. Without the number, two hops that overlap
 * once can both schedule a successor, and each chain goes on reading pages.
 *
 * A LOST CHAIN IS PICKED UP AGAIN. The row is stamped with the instant the hop
 * is due, so the watchdog (`sendJob.ts:redriveStuckSendJobs`) leaves a waiting
 * walk alone and finds one whose hop died. It runs that hop again under the same
 * number (`rerunNewestHop`): when the hop was only slow, whichever of the two
 * writes first takes the walk on and the other is refused. A new number would
 * stop a slow hop each time, and a backlog longer than the watchdog's patience
 * would never let one through.
 *
 * The number decides who walks, never who is mailed. That stays with the send
 * rows and the cursor, written together in the page commit.
 */

import { v, type Infer } from 'convex/values';
import { internal } from '../_generated/api';
import type { Doc } from '../_generated/dataModel';
import type { MutationCtx } from '../_generated/server';
import { engagementPassValidator } from '../lib/validators/campaigns';

type Job = Doc<'campaignSendJobs'>;

/**
 * Where the walk stood when the hop read it. An ordered walk can commit a page
 * and keep its cursor, so the pass and the count belong to it as well.
 *
 * `hopNumber` is absent on a walk no hop has been numbered for yet, and from a
 * hop of the previous release still running during the deploy. A hold of that
 * release sends neither the pass nor the count.
 */
export const walkPositionValidator = v.object({
	startedAt: v.number(),
	cursor: v.string(),
	engagementPass: v.optional(engagementPassValidator),
	enqueuedCount: v.optional(v.number()),
	hopNumber: v.optional(v.number()),
});

export type WalkPosition = Infer<typeof walkPositionValidator>;

export function walkPosition(job: Job): WalkPosition {
	const { startedAt, cursor, engagementPass, enqueuedCount, hopNumber } = job;
	return { startedAt, cursor, engagementPass, enqueuedCount, hopNumber };
}

/** Does the walk still stand where the hop read it, and is the hop still its newest? */
export function isWalkAt(job: Job, read: WalkPosition): boolean {
	return (
		job.startedAt === read.startedAt &&
		job.cursor === read.cursor &&
		job.hopNumber === read.hopNumber &&
		(read.enqueuedCount === undefined ||
			(job.enqueuedCount === read.enqueuedCount && job.engagementPass === read.engagementPass))
	);
}

/**
 * Schedule the walk's next hop in place of every earlier one: now, at the end of
 * a park or hold (`resumeAt`), or for a retry (`retryAt`). Only a park or hold
 * leaves `resumeAt` on the row, because the watchdog passes over a row that has
 * one in the future. The caller has checked that the walk is still `resolving`.
 */
export async function scheduleNextHop(
	ctx: MutationCtx,
	job: Pick<Job, '_id' | 'campaignId' | 'hopNumber'>,
	{ resumeAt, retryAt }: { resumeAt?: number; retryAt?: number } = {}
): Promise<void> {
	const now = Date.now();
	const dueAt = Math.max(now, resumeAt ?? retryAt ?? now);
	const hopNumber = (job.hopNumber ?? 0) + 1;
	await ctx.db.patch(job._id, { hopNumber, resumeAt, updatedAt: dueAt });
	await ctx.scheduler.runAt(dueAt, internal.campaigns.send.resolveCampaignPage, {
		campaignId: job.campaignId,
		hopNumber,
	});
}

/** Run the newest hop again, for the watchdog: it may be lost or only slow. */
export async function rerunNewestHop(
	ctx: MutationCtx,
	job: Pick<Job, '_id' | 'campaignId' | 'hopNumber'>
): Promise<void> {
	const hopNumber = job.hopNumber ?? 1;
	await ctx.db.patch(job._id, { hopNumber, updatedAt: Date.now() });
	await ctx.scheduler.runAfter(0, internal.campaigns.send.resolveCampaignPage, {
		campaignId: job.campaignId,
		hopNumber,
	});
}
