/**
 * Migration 0078 gives the `gmx` and `tonline` ramp cells the position of the
 * `other` cell their mail counted in, so an update neither moves that mail onto
 * the own server at once nor takes back a finished ramp.
 */

import { convexTest } from 'convex-test';
import { describe, expect, it, vi } from 'vitest';
import type { WithoutSystemFields } from 'convex/server';
import type { Doc } from '../../_generated/dataModel';
import type * as SessionOrganization from '../../lib/sessionOrganization';
import { getSingletonOrganizationId } from '../../lib/sessionOrganization';
import { throwForbidden } from '../../_utils/errors';
import { internal } from '../../_generated/api';
import { modules } from '../../__tests__/testModules';
import { loadRouteStateCell, mixCellStateFor } from '../../lib/deliverabilityRouteState';
import { loadCampaignPaceMultiplier } from '../../delivery/rampPaceInputs';
import schema from '../../schema';

const ORG = 'org-german-cells';
const NOW = 1_800_000_000_000;
const MIGRATION = '0078_seed_german_provider_cells';
const migration = internal.migrations[MIGRATION];

vi.mock('../../lib/sessionOrganization', async (importOriginal) => ({
	...(await importOriginal<typeof SessionOrganization>()),
	getSingletonOrganizationId: vi.fn().mockResolvedValue('org-german-cells'),
}));

type RouteState = WithoutSystemFields<Doc<'deliverabilityRouteStates'>>;

function routeState(overrides: Partial<RouteState>): RouteState {
	return {
		organizationId: ORG,
		destinationProvider: 'other',
		isFallbackActive: false,
		signals: [],
		snapshotGeneratedAt: NOW,
		expiresAt: NOW + 86_400_000,
		updatedAt: NOW,
		...overrides,
	};
}

async function setup(rows: RouteState[]) {
	const t = convexTest(schema, modules);
	await t.run(async (ctx) => {
		for (const row of rows) await ctx.db.insert('deliverabilityRouteStates', row);
	});
	const cell = (stream: 'campaign' | 'transactional', destinationProvider: 'gmx' | 'tonline') =>
		t.run((ctx) => loadRouteStateCell(ctx, ORG, { stream, destinationProvider }));
	const count = () =>
		t.run(async (ctx) => (await ctx.db.query('deliverabilityRouteStates').collect()).length);
	return { t, cell, count };
}

describe('0078_seed_german_provider_cells', () => {
	it('keeps a cell in mid-ramp at its share, with its freeze and the operator pause', async () => {
		const position = {
			isFallbackActive: true,
			ownShare: 0.02,
			phaseCeiling: 0.25,
			phaseCeilingSince: NOW - 5_000,
			cleanStreak: 2,
			mixVersion: 3,
			frozenUntil: NOW + 5_000,
			freezeReason: 'gate_breach' as const,
			cooldownMs: 21_600_000,
			operatorPausedAt: NOW - 1_000,
		};
		const { t, cell } = await setup([routeState({ stream: 'campaign', ...position })]);
		expect(await t.mutation(migration.run, {})).toEqual({ started: true });
		for (const provider of ['gmx', 'tonline'] as const) {
			const rows = await cell('campaign', provider);
			expect(rows.perStream).toMatchObject({ ...position, destinationProvider: provider });
			expect(mixCellStateFor(rows)).toEqual({ ownShare: 0.02, mixVersion: 3 });
		}
	});

	it('keeps a finished ramp finished', async () => {
		const { t, cell } = await setup([
			routeState({ stream: 'transactional', ownShare: 1, phaseCeiling: 1, graduatedAt: NOW - 9 }),
		]);
		await t.mutation(migration.run, {});
		expect((await cell('transactional', 'gmx')).perStream?.graduatedAt).toBe(NOW - 9);
		expect((await cell('transactional', 'tonline')).perStream?.graduatedAt).toBe(NOW - 9);
	});

	it('leaves the warm-up pace with the cell that earned it', async () => {
		const { t } = await setup([
			routeState({
				stream: 'campaign',
				ownShare: 0.02,
				paceMultiplier: 0.5,
				paceCleanStreak: 1,
				paceFrozenUntil: NOW + 5_000,
				paceFreezeStartedAt: NOW - 5_000,
				paceCooldownMs: 21_600_000,
				paceFreezeReason: 'gate_breach',
				paceLastEvaluatedUtcDay: '2027-01-15',
				paceDeferredAt: NOW - 5_000,
			}),
		]);
		const poolPace = () =>
			t.run((ctx) =>
				loadCampaignPaceMultiplier(ctx, { organizationId: ORG, stream: 'campaign', now: NOW })
			);
		await t.mutation(migration.run, {});
		// The slowest cell paces the whole campaign pool, and `other` still is that.
		expect(await poolPace()).toBe(0.5);

		await t.run(async (ctx) => {
			const rows = await ctx.db.query('deliverabilityRouteStates').collect();
			for (const row of rows) {
				if (row.destinationProvider === 'other') {
					await ctx.db.patch(row._id, { paceMultiplier: 1 });
					continue;
				}
				expect(Object.keys(row).filter((column) => column.startsWith('pace'))).toEqual([]);
			}
		});
		expect(await poolPace()).toBe(1);
	});

	it('carries the time served at a rung that never recorded its start', async () => {
		const { t, cell } = await setup([
			routeState({ stream: 'campaign', ownShare: 0.1, phaseCeiling: 0.25 }),
		]);
		const source = await t.run((ctx) => ctx.db.query('deliverabilityRouteStates').first());
		await t.mutation(migration.run, {});
		expect((await cell('campaign', 'gmx')).perStream?.phaseCeilingSince).toBe(
			source?._creationTime
		);
	});

	it('leaves cells the ramp does not manage, and cells that already have a row, alone', async () => {
		const { t, cell, count } = await setup([
			// The MTA snapshot's own row, and a per-stream row without a share.
			routeState({}),
			routeState({ stream: 'transactional' }),
			routeState({ stream: 'campaign', ownShare: 0.1 }),
			routeState({ stream: 'campaign', ownShare: 0.4, destinationProvider: 'gmx' }),
		]);
		await t.mutation(migration.run, {});
		expect((await cell('campaign', 'gmx')).perStream?.ownShare).toBe(0.4);
		expect((await cell('campaign', 'tonline')).perStream?.ownShare).toBe(0.1);
		expect((await cell('transactional', 'gmx')).perStream).toBeNull();
		expect(await count()).toBe(5);
	});

	it('is not completed by an organization lookup that failed, so the next cron tick seeds', async () => {
		const { t, cell } = await setup([routeState({ stream: 'campaign', ownShare: 0.02 })]);
		vi.mocked(getSingletonOrganizationId).mockRejectedValueOnce(new Error('component read failed'));
		await expect(t.mutation(migration.ensure, {})).rejects.toThrow('component read failed');
		expect((await cell('campaign', 'gmx')).perStream).toBeNull();

		expect(await t.mutation(migration.ensure, {})).toEqual({ started: true });
		expect((await cell('campaign', 'gmx')).perStream?.ownShare).toBe(0.02);
	});

	it('completes on an install that has no organization yet', async () => {
		const { t, count } = await setup([]);
		vi.mocked(getSingletonOrganizationId).mockImplementationOnce(() =>
			throwForbidden('No organization configured on this Owlat instance')
		);
		expect(await t.mutation(migration.ensure, {})).toEqual({ started: true });
		expect(await t.mutation(migration.ensure, {})).toEqual({ started: false });
		expect(await count()).toBe(0);
	});

	it('runs once: the cron does not touch a cell enrolled after it completed', async () => {
		const { t, count } = await setup([]);
		expect(await t.mutation(migration.ensure, {})).toEqual({ started: true });
		await t.run((ctx) =>
			ctx.db.insert('deliverabilityRouteStates', routeState({ stream: 'campaign', ownShare: 0.02 }))
		);
		expect(await t.mutation(migration.ensure, {})).toEqual({ started: false });
		expect(await count()).toBe(1);
	});
});
