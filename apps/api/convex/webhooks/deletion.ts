/**
 * Webhook deletion: the webhook goes at once, its delivery logs follow in
 * pages, the way `topics/deletion.ts` deletes a topic and its memberships.
 *
 * The webhook row goes first because every writer of a new log and every
 * attempt about to send looks it up: once it is gone nothing is enqueued, and a
 * waiting attempt ends unsent. Until the last page, logs of the missing webhook
 * remain, so a reader that starts from a log checks that its webhook exists.
 *
 * Deleted logs leave the index range, so every page reads the range from the
 * start. A repeated tick, or a second chain on one job, is harmless.
 */

import { v } from 'convex/values';
import type { MutationCtx } from '../_generated/server';
import type { Id } from '../_generated/dataModel';
import { internal } from '../_generated/api';
import { internalMutation, readActiveWorkspaceDeletion } from '../lib/writeFence';

/**
 * Logs one transaction deletes. A log holds a payload, so bytes count too, and
 * twice: a delete reads the row again. This stays well under the 16 MiB limit.
 */
const LOG_PAGE = { numItems: 500, maximumBytesRead: 4 * 1024 * 1024 } as const;
/** A job untouched this long has lost its chain of ticks. */
const STALLED_AFTER_MS = 30 * 60 * 1000;
/** Stalled jobs restarted per sweep. */
const RESTARTS_PER_SWEEP = 50;

/** Delete one page of the webhook's logs; whether any may be left. */
async function deleteLogPage(ctx: MutationCtx, webhookId: Id<'webhooks'>): Promise<boolean> {
	const { page, isDone } = await ctx.db
		.query('webhookDeliveryLogs')
		.withIndex('by_webhook', (q) => q.eq('webhookId', webhookId))
		.paginate({ ...LOG_PAGE, cursor: null });
	for (const log of page) await ctx.db.delete(log._id);
	return !isDone;
}

async function scheduleTick(ctx: MutationCtx, jobId: Id<'webhookDeletionJobs'>): Promise<void> {
	await ctx.scheduler.runAfter(0, internal.webhooks.deletion.tick, { jobId });
}

/** Delete the webhook now, and all of its logs now or in the background. */
export async function startWebhookDeletion(
	ctx: MutationCtx,
	webhookId: Id<'webhooks'>
): Promise<void> {
	await ctx.db.delete(webhookId);
	if (!(await deleteLogPage(ctx, webhookId))) return;
	const now = Date.now();
	const jobId = await ctx.db.insert('webhookDeletionJobs', {
		webhookId,
		createdAt: now,
		updatedAt: now,
	});
	await scheduleTick(ctx, jobId);
}

/** One transaction: the next page, then the next tick or the end of the job. */
export const tick = internalMutation({
	args: { jobId: v.id('webhookDeletionJobs') },
	handler: async (ctx, { jobId }): Promise<void> => {
		const job = await ctx.db.get(jobId);
		if (!job) return;
		if (!(await deleteLogPage(ctx, job.webhookId))) {
			await ctx.db.delete(jobId);
			return;
		}
		await ctx.db.patch(jobId, { updatedAt: Date.now() });
		await scheduleTick(ctx, jobId);
	},
});

/**
 * Hourly cron: a tick for every job whose last tick failed or was lost. Not
 * while a workspace deletion runs: it cancels the ticks, so every job looks
 * stalled, and it sweeps the logs and the jobs itself.
 */
export const resumeStalled = internalMutation({
	args: {},
	handler: async (ctx): Promise<{ restarted: number }> => {
		if (await readActiveWorkspaceDeletion(ctx.db)) return { restarted: 0 };
		const now = Date.now();
		const stalled = await ctx.db
			.query('webhookDeletionJobs')
			.withIndex('by_updated_at', (q) => q.lt('updatedAt', now - STALLED_AFTER_MS))
			.take(RESTARTS_PER_SWEEP);
		for (const job of stalled) {
			await ctx.db.patch(job._id, { updatedAt: now });
			await scheduleTick(ctx, job._id);
		}
		return { restarted: stalled.length };
	},
});
