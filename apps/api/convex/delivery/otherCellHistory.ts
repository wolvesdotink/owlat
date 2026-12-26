/**
 * From when the `other` cells' outcome history is their own.
 *
 * The outcomes of GMX, WEB.DE and T-Online counted in `other` until migration
 * 0078 gave them cells. What is left in `other` afterwards can have a higher
 * bounce rate or less engagement without any receiver treating it worse, only
 * because the mail that left was the better part. Judged against a baseline
 * that still holds that mail, the cell would lose its share and its graduation.
 *
 * So the days that hold such mail do not count as a baseline. The gates that need
 * one hold until enough new days exist, as they do for a young cell.
 */

import type { DestinationProviderKey } from '@owlat/shared/deliverabilityRouting';
import type { QueryCtx } from '../_generated/server';
import { utcDayStart } from '../lib/clock';
import { DAY_MS } from '../lib/constants';
import { readMigrationRun } from '../lib/migrationLedger';
import { DOMAIN_CLASSIFICATION_RETENTION_MS } from './deliverabilityRouting';
import { MIGRATION } from '../migrations/0078_seed_german_provider_cells';

/**
 * The first UTC day whose `other` outcomes hold no mail of the split providers,
 * or `-Infinity` while the split has not happened.
 *
 * That is later than the split. A domain learned as `other` before it keeps that
 * answer until its next delivery or until the learned row expires, so a weekly
 * newsletter still counts one whole campaign in `other`. The day the last row
 * can expire counts as mixed too: outcomes are kept per day.
 */
export async function loadOtherHistoryStart(ctx: { db: QueryCtx['db'] }): Promise<number> {
	const run = await readMigrationRun(ctx, MIGRATION);
	if (run?.completedAt === undefined) return -Infinity;
	return utcDayStart(run.completedAt + DOMAIN_CLASSIFICATION_RETENTION_MS) + DAY_MS;
}

/** Where a cell's trailing baseline may begin, given where its window would. */
export function trailingBaselineSince(
	provider: DestinationProviderKey,
	since: number,
	otherHistoryStart: number
): number {
	return provider === 'other' ? Math.max(since, otherHistoryStart) : since;
}
