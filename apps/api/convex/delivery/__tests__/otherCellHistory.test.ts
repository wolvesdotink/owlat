/**
 * `other` after GMX, WEB.DE and T-Online got their own cells: the mail that left
 * was the cleaner part, so the rest bounces more often than the mixed history.
 * That is a change of audience, and the cell keeps its position.
 */

import { convexTest } from 'convex-test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as SessionOrganization from '../../lib/sessionOrganization';
import schema from '../../schema';
import { internal } from '../../_generated/api';
import { modules } from '../../__tests__/testModules';
import { utcDayStart } from '../../lib/clock';
import { DAY_MS } from '../../lib/constants';
import { MIGRATION } from '../../migrations/0078_seed_german_provider_cells';
import { loadOtherHistoryStart, trailingBaselineSince } from '../otherCellHistory';
import { seedArmOutcomes, seedRampCell, type Harness } from './rampCronFixtures';

const ORG = 'org_other_history';
const START = Date.UTC(2026, 6, 1, 12, 0, 0);
/** The slice of the cell grid that holds campaign mail to `other`. */
const OTHER_SLICE = 5;

vi.mock('../../lib/sessionOrganization', async (importOriginal) => ({
	...(await importOriginal<typeof SessionOrganization>()),
	getSingletonOrganizationId: vi.fn().mockResolvedValue('org_other_history'),
}));

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(START);
});

afterEach(() => {
	vi.useRealTimers();
});

/** The ledger row 0078 leaves behind when it completes. */
async function completeSplit(t: Harness, completedAt: number) {
	await t.run((ctx) =>
		ctx.db.insert('migrationRuns', {
			migration: MIGRATION,
			introducedIn: '0.6.30',
			status: 'completed',
			generation: 1,
			pageCount: 1,
			scannedCount: 0,
			changedCount: 0,
			startedAt: completedAt,
			updatedAt: completedAt,
			completedAt,
		})
	);
}

/** A graduated `other` cell: a clean month, then a day at 0.5 % hard bounces. */
async function graduatedOtherCell(t: Harness) {
	await seedRampCell(t, { organizationId: ORG, omitManagedCell: true });
	await t.run((ctx) =>
		ctx.db.insert('deliverabilityRouteStates', {
			organizationId: ORG,
			destinationProvider: 'other',
			stream: 'campaign',
			isFallbackActive: false,
			signals: [],
			snapshotGeneratedAt: START,
			expiresAt: START + DAY_MS,
			updatedAt: START,
			ownShare: 1,
			phaseCeiling: 1,
			cleanStreak: 3,
			mixVersion: 4,
			graduatedAt: START - 20 * DAY_MS,
		})
	);
	const other = { organizationId: ORG, arm: 'own', destinationProvider: 'other' } as const;
	for (let dayOffset = 8; dayOffset < 28; dayOffset++) {
		await seedArmOutcomes(t, {
			...other,
			dayOffset,
			sent: 3_000,
			counters: { delivered: 2_991, hardBounced: 9 },
		});
	}
	await seedArmOutcomes(t, {
		...other,
		sent: 1_200,
		counters: { delivered: 1_194, hardBounced: 6 },
	});
}

async function tickOther(t: Harness) {
	await t.mutation(internal.delivery.rampControllerCron.runRampController, {
		cursor: OTHER_SLICE,
	});
	return await t.run(async (ctx) => {
		const rows = await ctx.db.query('deliverabilityRouteStates').collect();
		const row = rows.find((candidate) => candidate.destinationProvider === 'other');
		return { ownShare: row?.ownShare, isGraduated: row?.graduatedAt !== undefined };
	});
}

describe('the `other` cell after the split', () => {
	it('keeps its graduation when only its mix of receivers changed', async () => {
		const t = convexTest(schema, modules);
		await graduatedOtherCell(t);
		await completeSplit(t, START - DAY_MS);
		expect(await tickOther(t)).toEqual({ ownShare: 1, isGraduated: true });
	});

	it('does not take a campaign counted under the old answer for its own history', async () => {
		const t = convexTest(schema, modules);
		await graduatedOtherCell(t);
		// The newest mixed campaign went out 8 days ago, five days after the split.
		await completeSplit(t, START - 13 * DAY_MS);
		expect(await tickOther(t)).toEqual({ ownShare: 1, isGraduated: true });
	});

	it('still retreats on the same numbers when nothing was split', async () => {
		const t = convexTest(schema, modules);
		await graduatedOtherCell(t);
		expect((await tickOther(t)).isGraduated).toBe(false);
	});

	it('counts once no learned row can say `other` any more, and only for `other`', async () => {
		const t = convexTest(schema, modules);
		await seedArmOutcomes(t, {
			organizationId: ORG,
			arm: 'reference',
			destinationProvider: 'other',
			dayOffset: 1,
			sent: 1,
		});
		expect(await t.run((ctx) => loadOtherHistoryStart(ctx, ORG))).toBe(-Infinity);
		await completeSplit(t, START);
		const start = await t.run((ctx) => loadOtherHistoryStart(ctx, ORG));
		expect(start).toBe(utcDayStart(START) + (7 + 1) * DAY_MS);

		const since = START - 30 * DAY_MS;
		expect(trailingBaselineSince('other', since, start)).toBe(start);
		expect(trailingBaselineSince('gmail', since, start)).toBe(since);
		// A month later the window has moved past the split and the bound is idle.
		expect(trailingBaselineSince('other', START + 12 * DAY_MS, start)).toBe(START + 12 * DAY_MS);
	});

	it('has nothing to wait for on an install that starts with the cells', async () => {
		const t = convexTest(schema, modules);
		await completeSplit(t, START);
		// Mail of the first day, and mail of another provider before it.
		await seedArmOutcomes(t, {
			organizationId: ORG,
			arm: 'own',
			destinationProvider: 'other',
			sent: 500,
		});
		await seedArmOutcomes(t, { organizationId: ORG, arm: 'own', dayOffset: 1, sent: 500 });
		expect(await t.run((ctx) => loadOtherHistoryStart(ctx, ORG))).toBe(-Infinity);
	});
});
