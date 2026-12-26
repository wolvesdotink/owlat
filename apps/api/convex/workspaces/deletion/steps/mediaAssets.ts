import { defineStep, DEFAULT_BATCH_SIZE } from './_common';

/**
 * Storage-bearing step: each `mediaAssets` row references a blob via
 * `storageId`, and a second one when it has an email copy. Purge them before
 * the row delete so the org-wipe doesn't orphan billable bytes.
 */
export const mediaAssetsStep = defineStep({
	table: 'mediaAssets',
	async deleteBatch(ctx) {
		const rows = await ctx.db.query('mediaAssets').take(DEFAULT_BATCH_SIZE);
		for (const row of rows) {
			await ctx.storage.delete(row.storageId);
			if (row.emailCopy) await ctx.storage.delete(row.emailCopy.storageId);
			await ctx.db.delete(row._id);
		}
		return { deletedCount: rows.length, hasMore: rows.length === DEFAULT_BATCH_SIZE };
	},
});
