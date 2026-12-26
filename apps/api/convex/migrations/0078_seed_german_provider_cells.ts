/**
 * Give the `gmx` and `tonline` ramp cells the position their mail already had
 * (migration 0078).
 *
 *   npx convex run migrations/0078_seed_german_provider_cells:run
 *
 * GMX, WEB.DE and T-Online count as `other` in a release that does not name
 * them. A cell without a row resolves to full own-MTA share, so a workspace
 * whose `other` cell sends two percent from its own server would send all of
 * its GMX and T-Online mail from it on the day the new keys arrive, and one
 * whose cells have all graduated would read as leaning on its relay again. This
 * copies every ramp-managed `other` row, one per stream, onto the two new keys:
 * share, rung, freezes, graduation and the operator's own pause or pin.
 *
 * `mixVersion` is copied too, so each recipient stays on the arm they had.
 *
 * The warm-up pace stays behind. The slowest cell of a stream paces the whole
 * campaign pool, and a cell without enough mail of its own never moves its pace,
 * so a copied slowdown would outlive the recovery of the cell that caused it.
 *
 * The outcome history stays with `other`: it cannot be split by provider after
 * the fact. The new cells keep the copied position until they have measured
 * enough mail of their own.
 *
 * One transaction, at most two rows per stream. A cell that already has a row
 * is left as it is. Its cron starts it on every install, because an update does
 * not run manifest migrations and the first campaign after it must not find the
 * cells empty.
 */

import { GOVERNED_MESSAGE_TYPES } from '@owlat/shared/routingDispatch';
import {
	deliverabilityCellKey,
	type DestinationProviderKey,
} from '@owlat/shared/deliverabilityRouting';
import { extractOperationError } from '@owlat/shared/operationError';
import { internalMutation } from '../lib/writeFence';
import { logInfo } from '../lib/runtimeLog';
import { beginMigrationRun, readMigrationRun, recordMigrationPage } from '../lib/migrationLedger';
import { loadRouteStatesByCell } from '../lib/deliverabilityRouteState';
import { getSingletonOrganizationId } from '../lib/sessionOrganization';
import type { Doc } from '../_generated/dataModel';
import type { MutationCtx } from '../_generated/server';

export const MIGRATION = '0078_seed_german_provider_cells';
/** The release this migration ships in, recorded on its ledger row. */
const INTRODUCED_IN = '0.6.30';

const NEW_PROVIDERS: readonly DestinationProviderKey[] = ['gmx', 'tonline'];

/** Every column of the pace dial, cleared: the new cells start on the published schedule. */
const WITHOUT_PACE = {
	paceMultiplier: undefined,
	paceCleanStreak: undefined,
	paceFrozenUntil: undefined,
	paceFreezeStartedAt: undefined,
	paceCooldownMs: undefined,
	paceFreezeReason: undefined,
	paceLastEvaluatedUtcDay: undefined,
	paceDeferredAt: undefined,
} satisfies Partial<Doc<'deliverabilityRouteStates'>>;

interface RunResult {
	started: boolean;
	reason?: string;
}

/** Copy the managed `other` rows of one organization; returns what it read and wrote. */
async function seedCells(ctx: MutationCtx, organizationId: string) {
	const byCell = await loadRouteStatesByCell(ctx, organizationId);
	let scanned = 0;
	let changed = 0;
	for (const stream of GOVERNED_MESSAGE_TYPES) {
		const source = byCell.get(deliverabilityCellKey({ stream, destinationProvider: 'other' }));
		// Without a share the ramp does not manage the cell, and the new keys start
		// where `other` is: on the default.
		if (source === undefined || source.ownShare === undefined) continue;
		scanned++;
		const { _id, _creationTime, ...position } = source;
		for (const destinationProvider of NEW_PROVIDERS) {
			if (byCell.has(deliverabilityCellKey({ stream, destinationProvider }))) continue;
			await ctx.db.insert('deliverabilityRouteStates', {
				...position,
				...WITHOUT_PACE,
				destinationProvider,
				// A row without the anchor is given its creation instant, which for
				// the copy would restart the dwell the cell has already served.
				phaseCeilingSince: source.phaseCeilingSince ?? _creationTime,
			});
			changed++;
		}
	}
	return { scanned, changed };
}

/**
 * Null on an install without an organization. It has no ramp, and one it starts
 * later knows the new keys from the beginning.
 *
 * Every other failure is rethrown. Read as "no organization", a lookup that
 * failed once would complete the migration with nothing copied, and a completed
 * migration does not run again.
 */
async function organizationIdOrNull(ctx: MutationCtx): Promise<string | null> {
	try {
		return await getSingletonOrganizationId(ctx);
	} catch (error) {
		if (extractOperationError(error)?.category !== 'forbidden') throw error;
		return null;
	}
}

async function seed(ctx: MutationCtx): Promise<RunResult> {
	const run = await beginMigrationRun(ctx, { migration: MIGRATION, introducedIn: INTRODUCED_IN });
	if (!run) return { started: false, reason: 'Already completed' };
	const organizationId = await organizationIdOrNull(ctx);
	const result =
		organizationId === null ? { scanned: 0, changed: 0 } : await seedCells(ctx, organizationId);
	await recordMigrationPage(ctx, run, { cursor: 'done', isDone: true, ...result });
	logInfo('migration.0078_seed_german_provider_cells.completed', result);
	return { started: true };
}

/** The runner's and the CLI's entry point. */
export const run = internalMutation({
	args: {},
	handler: (ctx): Promise<RunResult> => seed(ctx),
});

/** The cron's entry point: {@link run} until it has completed once. */
export const ensure = internalMutation({
	args: {},
	handler: async (ctx): Promise<RunResult> => {
		const existing = await readMigrationRun(ctx, MIGRATION);
		if (existing?.status === 'completed') return { started: false };
		return await seed(ctx);
	},
});
