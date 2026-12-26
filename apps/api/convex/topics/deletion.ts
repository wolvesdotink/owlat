/**
 * Topic deletion: the topic goes at once, its memberships follow in pages.
 *
 *   startTopicDeletion  deletes the topic row, its sunset override and the
 *                  first page of memberships in the caller's transaction, so a
 *                  small topic is gone completely when `remove` returns.
 *                  Memberships still left get a `topicDeletionJobs` row and a
 *                  scheduled `tick`.
 *   tick           one transaction: deletes the next page and schedules itself
 *                  again, or deletes the job after the last page.
 *   resumeStalled  hourly cron: schedules a tick for every job that has not
 *                  moved for a while, because its last tick failed or was lost.
 *
 * The topic row goes first because every reader that offers, shows or mails a
 * topic looks it up, and every membership writer reads it: once it is gone no
 * send can use the topic and no membership can be added. Until the last page,
 * memberships of the missing topic remain, so a reader that starts from a
 * membership counts it only when its topic still exists.
 *
 * Deleted memberships leave the index range, so every page reads the range from
 * the start. A repeated tick, or a second chain on one job, is harmless.
 */

import { v } from 'convex/values';
import type { MutationCtx } from '../_generated/server';
import type { Id } from '../_generated/dataModel';
import { internal } from '../_generated/api';
import { internalMutation, readActiveWorkspaceDeletion } from '../lib/writeFence';

/** Memberships one transaction reads and deletes. */
export const MEMBERSHIPS_PER_TRANSACTION = 1000;
/** A job untouched this long has lost its chain of ticks. */
const STALLED_AFTER_MS = 30 * 60 * 1000;
/** Stalled jobs restarted per sweep. */
const RESTARTS_PER_SWEEP = 50;

/** Delete one page of the topic's memberships; whether any may be left. */
async function deleteMembershipPage(ctx: MutationCtx, topicId: Id<'topics'>): Promise<boolean> {
	const page = await ctx.db
		.query('contactTopics')
		.withIndex('by_topic', (q) => q.eq('topicId', topicId))
		.take(MEMBERSHIPS_PER_TRANSACTION);
	for (const membership of page) await ctx.db.delete(membership._id);
	return page.length === MEMBERSHIPS_PER_TRANSACTION;
}

async function scheduleTick(ctx: MutationCtx, jobId: Id<'topicDeletionJobs'>): Promise<void> {
	await ctx.scheduler.runAfter(0, internal.topics.deletion.tick, { jobId });
}

/** Delete the topic now, and all of its memberships now or in the background. */
export async function startTopicDeletion(ctx: MutationCtx, topicId: Id<'topics'>): Promise<void> {
	await ctx.db.delete(topicId);
	// The sunset sweep applies an override through the memberships, so one that
	// stayed would count until the last of them is gone.
	const sunsetOverride = await ctx.db
		.query('sunsetPolicies')
		.withIndex('by_topic', (q) => q.eq('topicId', topicId))
		.first();
	if (sunsetOverride) await ctx.db.delete(sunsetOverride._id);
	if (!(await deleteMembershipPage(ctx, topicId))) return;
	const now = Date.now();
	const jobId = await ctx.db.insert('topicDeletionJobs', {
		topicId,
		createdAt: now,
		updatedAt: now,
	});
	await scheduleTick(ctx, jobId);
}

export const tick = internalMutation({
	args: { jobId: v.id('topicDeletionJobs') },
	handler: async (ctx, { jobId }): Promise<void> => {
		const job = await ctx.db.get(jobId);
		if (!job) return;
		if (!(await deleteMembershipPage(ctx, job.topicId))) {
			await ctx.db.delete(jobId);
			return;
		}
		await ctx.db.patch(jobId, { updatedAt: Date.now() });
		await scheduleTick(ctx, jobId);
	},
});

/**
 * Not while a workspace deletion runs: it cancels the ticks, so every job looks
 * stalled, and it sweeps the memberships and the jobs itself.
 */
export const resumeStalled = internalMutation({
	args: {},
	handler: async (ctx): Promise<{ restarted: number }> => {
		if (await readActiveWorkspaceDeletion(ctx.db)) return { restarted: 0 };
		const now = Date.now();
		const stalled = await ctx.db
			.query('topicDeletionJobs')
			.withIndex('by_updated_at', (q) => q.lt('updatedAt', now - STALLED_AFTER_MS))
			.take(RESTARTS_PER_SWEEP);
		for (const job of stalled) {
			await ctx.db.patch(job._id, { updatedAt: now });
			await scheduleTick(ctx, job._id);
		}
		return { restarted: stalled.length };
	},
});
