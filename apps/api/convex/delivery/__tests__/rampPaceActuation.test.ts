/**
 * THE SECOND ACTUATOR, END TO END THROUGH THE CRON.
 *
 * The pure suites prove the pace ladder is correct. This file proves it is
 * REACHABLE and APPLIED: that the controller loads the stored dial off the
 * route-state row, feeds it the utilisation reading the shipped `/ip-reputation`
 * sync produced, runs it through the composition interlock, and writes BOTH the
 * dial and its audit row to disk. A decision function with no caller ramps
 * nothing, and no fixture over the pure core can tell you that.
 *
 * AND WHICH DIAL THE CRON DRIVES AT ALL. The substitution table (P3-8's
 * `ramp/degradation.ts`) answers that, and the cron consults it through the read
 * half's resolution — so the ACTUATOR SELECTION is pinned here, at the boundary
 * the cron actually reads it from. Without it the composition interlock is
 * handed a live share decision on a deployment that has no share to move, and
 * the pace dial — the only dial such a deployment owns — is held back for a
 * whole evaluation window every time the share steps.
 *
 * THE INCREASE IS HERE TOO, and only because the operator's hand needs it: a
 * control that suppresses an increase cannot be pinned end to end without a tick
 * that would otherwise take one. The ladder ITSELF stays exhaustively pinned in
 * `ramp/__tests__/paceActuator.test.ts`; what these fixtures add is that the
 * suppression happens on the real row, through the real shell.
 */

import { convexTest } from 'convex-test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as SessionOrganization from '../../lib/sessionOrganization';
import schema from '../../schema';
import { internal } from '../../_generated/api';
import type { Doc } from '../../_generated/dataModel';
import { utcDayStart } from '../../lib/clock';
import { DAY_MS } from '../../lib/constants';
import { RAMP_AIMD } from '../ramp/controllerConfig';
import { PACE_AIMD } from '../ramp/paceConfig';
import {
	readManagedCell,
	seedArmOutcomes,
	seedGreenWindows,
	seedRampCell,
	type Harness,
	type SeedRampCellOptions,
} from './rampCronFixtures';
import { loadCellInput } from '../rampControllerInputs';
import { loadCampaignPaceMultiplier } from '../rampPaceInputs';
import { loadRampDeploymentPresence } from '../rampIntegrationPresence';
import { loadRampPresets } from '../rampPresets';
import { loadRampCapacityContext } from '../rampCapacityInputs';
import { summarizeSeedPlacementSweeps } from '../../analytics/seedPlacement';
import { loadStreamlessRouteState } from '../../lib/deliverabilityRouteState';
import { modules } from '../../__tests__/testModules';

vi.mock('../../lib/sessionOrganization', async (importOriginal) => {
	const actual = await importOriginal<typeof SessionOrganization>();
	return {
		...actual,
		getSingletonOrganizationId: vi.fn().mockResolvedValue('org_ramp_pace'),
	};
});

const ORG = 'org_ramp_pace';

async function seed(
	t: Harness,
	options: Omit<SeedRampCellOptions, 'organizationId'> = {}
): Promise<void> {
	await seedRampCell(t, { organizationId: ORG, ...options });
}

async function decision(t: Harness) {
	const rows = await t.run(async (ctx) => await ctx.db.query('mixDecisions').collect());
	return rows[0];
}

/**
 * WHICH ACTUATOR THE CRON SELECTS for the campaign/gmail cell, read the way the
 * cron reads it: off the resolution `loadCellInput` returns, not off a second
 * fold that could disagree with the constants the tick was built from.
 */
async function selectedActuator(t: Harness): Promise<'share' | 'pace'> {
	return await t.run(async (ctx) => {
		const now = Date.now();
		const pool = await loadStreamlessRouteState(ctx, ORG, 'all');
		const presence = await loadRampDeploymentPresence(ctx, { organizationId: ORG, now });
		const loaded = await loadCellInput(ctx, {
			organizationId: ORG,
			cell: { stream: 'campaign', destinationProvider: 'gmail' },
			pool,
			capacity: async () => await loadRampCapacityContext(ctx, { organizationId: ORG, now }),
			seeds: async () => await summarizeSeedPlacementSweeps(ctx.db, ORG, now),
			presence,
			otherHistoryStart: -Infinity,
			isKillSwitchEngaged: false,
			isSendingPermitted: true,
			// READ THE WAY THE CRON READS THEM (P3-6). The operator's per-stream
			// aggressiveness tunes the same constants the actuator selection is
			// built from, so a harness that skipped them would be asking a
			// different question than the tick does.
			...(await loadRampPresets(ctx, ORG).then((p) => ({
				presets: p.presets,
				presetFallback: p.fallback,
			}))),
			now,
		});
		if (loaded === null) throw new Error('the seeded cell is not ramp-managed');
		return loaded.degradation.actuator;
	});
}

describe('the cron selects the actuator from the substitution table', () => {
	it('a deployment with NO reference transport drives the PACE dial', async () => {
		const t = convexTest(schema, modules);
		await seed(t, { paceMultiplier: 1, warming: { dailyCap: 1_000, sentToday: 900 } });
		// Own traffic only — a zero-third-party deployment, which is a SUPPORTED
		// configuration and not a degraded one. This is the exact
		// configuration the standalone twin exists for.
		await seedArmOutcomes(t, { organizationId: ORG, arm: 'own', sent: 800 });

		expect(await selectedActuator(t)).toBe('pace');
	});

	it('a live reference arm hands the cell back to the SHARE dial', async () => {
		const t = convexTest(schema, modules);
		await seed(t, { paceMultiplier: 1, warming: { dailyCap: 1_000, sentToday: 900 } });
		await seedArmOutcomes(t, { organizationId: ORG, arm: 'own', sent: 800 });
		await seedArmOutcomes(t, { organizationId: ORG, arm: 'reference', sent: 800 });

		expect(await selectedActuator(t)).toBe('share');
	});

	// THE CONSEQUENCE OF THE SELECTION, on the row the cron writes: a standalone
	// cell hands `composeActuators` no share, so the interlock has nothing to
	// interlock and can never stamp the deferral anchor that would hold the pace
	// ladder for a whole share evaluation window.
	it('a standalone cell is never deferred by a share it does not control', async () => {
		const t = convexTest(schema, modules);
		await seed(t, {
			paceMultiplier: 1,
			paceCleanStreak: 3,
			warming: { dailyCap: 1_000, sentToday: 900 },
		});
		await seedArmOutcomes(t, { organizationId: ORG, arm: 'own', sent: 800 });

		await t.mutation(internal.delivery.rampControllerCron.runRampController, {});

		const row = await readManagedCell(t);
		expect(row?.paceDeferredAt).toBeUndefined();
		const audited = await decision(t);
		expect(audited?.isPaceDeferred).toBe(false);
		expect(audited?.paceReason).not.toBe('share_moved_first');
	});
});

describe('the pace dial is loaded, decided and WRITTEN by the cron', () => {
	it('writes the dial on an ordinary hold, and counts no UTC day', async () => {
		const t = convexTest(schema, modules);
		await seed(t, { paceMultiplier: 1, warming: { dailyCap: 1_000, sentToday: 900 } });

		await t.mutation(internal.delivery.rampControllerCron.runRampController, {});

		const row = await readManagedCell(t);
		expect(row?.paceMultiplier).toBe(1);
		// A hold is not an advance: the per-UTC-day anchor stays unset, so a later
		// tick the same day can still evaluate the day once.
		expect(row?.paceLastEvaluatedUtcDay).toBeUndefined();
		expect(row?.paceFrozenUntil).toBeUndefined();
	});

	it('records BOTH actuators on the one audit row, interlock included', async () => {
		const t = convexTest(schema, modules);
		await seed(t, { paceMultiplier: 1, warming: { dailyCap: 1_000, sentToday: 900 } });

		await t.mutation(internal.delivery.rampControllerCron.runRampController, {});

		const row = await decision(t);
		expect(row?.fromPaceMultiplier).toBe(1);
		expect(row?.toPaceMultiplier).toBe(1);
		expect(row?.paceDirection).toBe('hold');
		expect(row?.paceReason).toBeDefined();
		// Written by `composeActuators`, so its presence is proof the interlock ran
		// on the real decision rather than only in the pure suite.
		expect(row?.isPaceDeferred).toBe(false);
		// The gate inputs blob replays BOTH halves of the same tick.
		expect(JSON.parse(row?.snapshot ?? '{}')).toMatchObject({
			pace: { utilisation: { kind: 'measured', sent: 900, enforcedCap: 1_000 } },
		});
	});

	it('a HARD STOP retreats the pace dial too, and freezes it', async () => {
		const t = convexTest(schema, modules);
		const at = Date.now();
		await seed(t, {
			paceMultiplier: 1,
			warming: { dailyCap: 1_000, sentToday: 900 },
			poolSignals: [{ source: 'dnsbl_listed', severity: 'critical', observedAt: at }],
		});

		await t.mutation(internal.delivery.rampControllerCron.runRampController, {});

		const row = await readManagedCell(t);
		// The share goes to zero; the dial goes to its FLOOR rather than to nothing,
		// because a cap of nothing can never be re-measured.
		expect(row?.ownShare).toBe(0);
		expect(row?.paceMultiplier).toBe(PACE_AIMD.multiplierFloor);
		expect(row?.paceCleanStreak).toBe(0);
		expect(row?.paceFrozenUntil ?? 0).toBeGreaterThanOrEqual(at + RAMP_AIMD.blocklistFreezeMs);
		expect(row?.paceFreezeReason).toBe('dnsbl');

		const audited = await decision(t);
		expect(audited?.paceReason).toBe('dnsbl');
		expect(audited?.paceDirection).toBe('decrease');
	});

	it('the pace freeze is the dial’s OWN column, not the share’s', async () => {
		const t = convexTest(schema, modules);
		await seed(t, {
			paceMultiplier: 1,
			// A share cooldown already running, from a gate breach hours ago.
			frozenUntil: Date.now() + 6 * 60 * 60 * 1000,
			freezeReason: 'gate_breach',
			warming: { dailyCap: 1_000, sentToday: 900 },
		});

		await t.mutation(internal.delivery.rampControllerCron.runRampController, {});

		const row = await readManagedCell(t);
		// The share is frozen; the pace dial is not, because nothing froze it.
		expect(row?.frozenUntil).toBeDefined();
		expect(row?.paceFrozenUntil).toBeUndefined();
	});

	it('a DEGENERATE stored dial is clamped and never stepped', async () => {
		const t = convexTest(schema, modules);
		await seed(t, { paceMultiplier: 99, warming: { dailyCap: 1_000, sentToday: 900 } });

		await t.mutation(internal.delivery.rampControllerCron.runRampController, {});

		const row = await readManagedCell(t);
		expect(row?.paceMultiplier).toBe(PACE_AIMD.multiplierCeiling);
		expect((await decision(t))?.paceReason).toBe('multiplier_unreadable');
	});

	it('a PAUSED controller writes no dial at all — pinned means pinned', async () => {
		const t = convexTest(schema, modules);
		await seed(t, {
			isPaused: true,
			paceMultiplier: 0.5,
			warming: { dailyCap: 1_000, sentToday: 0 },
		});

		await t.mutation(internal.delivery.rampControllerCron.runRampController, {});

		const row = await readManagedCell(t);
		expect(row?.paceMultiplier).toBe(0.5);
		// It still EVALUATES and still audits, so an operator can watch what it
		// would have done.
		expect((await decision(t))?.paceReason).toBe('kill_switch');
	});

	// THE STALE-BUT-EXERCISED READING. `sentToday` / `dailyCap` reset at the UTC
	// boundary, so a warming row from hours ago describes a day that is over — and
	// a 900/1000 reading from it would otherwise satisfy `isCapExercised` and buy
	// today's +STEP. The rule `isCapExercised` exists to enforce is
	// that an unexercised cap is not evidence, so a broken measurement pipe must
	// read `unknown` and HOLD.
	it('a STALE warming reading is unknown even when it looks exercised, and holds', async () => {
		const t = convexTest(schema, modules);
		await seed(t, {
			paceMultiplier: 1,
			paceCleanStreak: 3,
			warming: { dailyCap: 1_000, sentToday: 900 },
			warmingAgeMs: 2 * 60 * 60 * 1000,
		});

		await t.mutation(internal.delivery.rampControllerCron.runRampController, {});

		const row = await readManagedCell(t);
		expect(row?.paceMultiplier).toBe(1);
		// And the day stays UNCOUNTED, so the tick after the pipe recovers can
		// still evaluate this day once.
		expect(row?.paceLastEvaluatedUtcDay).toBeUndefined();
		expect(JSON.parse((await decision(t))?.snapshot ?? '{}')).toMatchObject({
			pace: { utilisation: { kind: 'unknown' } },
		});
	});

	// A FRESH reading of the same shape is the control for the fixture above: the
	// only thing that changed is the age of the snapshot.
	it('the same reading, fresh, is measured evidence', async () => {
		const t = convexTest(schema, modules);
		await seed(t, {
			paceMultiplier: 1,
			paceCleanStreak: 3,
			warming: { dailyCap: 1_000, sentToday: 900 },
		});

		await t.mutation(internal.delivery.rampControllerCron.runRampController, {});

		expect(JSON.parse((await decision(t))?.snapshot ?? '{}')).toMatchObject({
			pace: { utilisation: { kind: 'measured', sent: 900, enforcedCap: 1_000 } },
		});
	});

	// THE INTERLOCK OUTLIVES THE TICK THAT FIRED IT. The cron ticks
	// hourly against a day-long share window, so the withheld step has to stay
	// withheld across ticks — the pure suite pins the rule, this pins the column.
	it('the deferral anchor survives a tick that did not fire the interlock', async () => {
		const t = convexTest(schema, modules);
		const deferredAt = Date.now() - 60 * 60 * 1000;
		await seed(t, {
			paceMultiplier: 1,
			paceCleanStreak: 3,
			paceDeferredAt: deferredAt,
			warming: { dailyCap: 1_000, sentToday: 900 },
		});

		await t.mutation(internal.delivery.rampControllerCron.runRampController, {});

		const row = await readManagedCell(t);
		// STAMPED ONLY BY THE INTERLOCK, and never cleared by an ordinary tick: the
		// rung that reads it is written against elapsed time, so a tick that did not
		// defer anything must leave the anchor exactly where it found it. Losing it
		// here is how the withheld step would be taken an hour later instead of a
		// window later. (The rung's own behaviour is pinned in the pure suite,
		// `ramp/__tests__/actuatorComposition.test.ts`, where a gate verdict can be
		// made green.)
		expect(row?.paceDeferredAt).toBe(deferredAt);
		expect(row?.paceMultiplier).toBe(1);
		expect(row?.paceLastEvaluatedUtcDay).toBeUndefined();
	});

	// EVERY DECREASE emits an admin notification naming the gate that broke.
	// A pace-only retreat is reachable because the two dials keep separate freeze
	// columns: the share sits inside an earlier cooldown and holds, while the pace
	// dial — whose own freeze has expired — halves on the same breach.
	it('a PACE-ONLY retreat still produces an admin notice', async () => {
		const t = convexTest(schema, modules);
		const at = Date.now();
		await seed(t, {
			paceMultiplier: 1,
			// The SHARE is frozen by an earlier cooldown, so it can only hold.
			frozenUntil: at + 6 * 60 * 60 * 1000,
			freezeReason: 'gate_breach',
			warming: { dailyCap: 1_000, sentToday: 900 },
			poolSignals: [{ source: 'dnsbl_listed', severity: 'critical', observedAt: at }],
		});

		await t.mutation(internal.delivery.rampControllerCron.runRampController, {});

		const audited = await decision(t);
		expect(audited?.direction).toBe('decrease');
		expect(audited?.paceDirection).toBe('decrease');
		const notice = audited?.adminNotice ?? '';
		// The notice names the pace dial and the cause, not only the share's.
		expect(notice).toContain('warm-up pace');
		expect(notice).toContain('blocklist');
	});

	it('NO warming state at all is a supported configuration, not an error', async () => {
		const t = convexTest(schema, modules);
		await seed(t, { paceMultiplier: 1 });

		await t.mutation(internal.delivery.rampControllerCron.runRampController, {});

		const row = await readManagedCell(t);
		expect(row?.paceMultiplier).toBe(1);
		expect(row?.paceLastEvaluatedUtcDay).toBeUndefined();
		const audited = await decision(t);
		expect(audited?.paceDirection).toBe('hold');
		expect(JSON.parse(audited?.snapshot ?? '{}')).toMatchObject({
			pace: { utilisation: { kind: 'unknown' } },
		});
	});
});

/**
 * THE OPERATOR'S HAND ON THE SECOND DIAL.
 *
 * `setCellPause` succeeds on any managed cell and its row promises that "only the
 * increase is held". Until the override reached this dial that sentence was false
 * for exactly the deployment the standalone twin exists for: the share was held,
 * the warming multiplier went on stepping, and nothing in the timeline said so.
 *
 * The cell here sits AT ITS PHASE RUNG while the gates pass, so the pace dial is
 * the only one with a step to take — the tick the control has to govern, and the
 * tick no pure fixture can prove is wired. The composed path, where the share has
 * room to climb as well and the interlock has something to interlock, gets its
 * own fixtures at the end of this file.
 */
describe('the operator pause reaches the pace dial (P3-6)', () => {
	async function seedGreenPacedCell(
		t: Harness,
		options: Omit<SeedRampCellOptions, 'organizationId'>
	) {
		await seed(t, {
			ownShare: 0.25,
			// At its rung already, so the SHARE holds however green the gates are and
			// the pace dial is the only dial with a step to take.
			phaseCeiling: 0.25,
			cleanStreak: 9,
			paceMultiplier: 1,
			paceCleanStreak: 9,
			warming: { dailyCap: 1_000, sentToday: 950 },
			...options,
		});
		await seedGreenWindows(t, { organizationId: ORG });
	}

	// THE CONTROL FOR EVERY FIXTURE BELOW: without an operator's hand this exact
	// deployment takes the step. Without it, a pause that "held" a dial nothing was
	// moving would look identical to a pause that works.
	it('takes the step on this deployment when nobody has paused it', async () => {
		const t = convexTest(schema, modules);
		await seedGreenPacedCell(t, {});

		await t.mutation(internal.delivery.rampControllerCron.runRampController, {});

		const row = await readManagedCell(t);
		expect(row?.paceMultiplier).toBeGreaterThan(1);
		const audited = await decision(t);
		expect(audited?.paceDirection).toBe('increase');
		expect(audited?.paceReason).toBe('healthy');
	});

	it('holds the multiplier and names the operator on the audit row', async () => {
		const t = convexTest(schema, modules);
		await seedGreenPacedCell(t, { operatorPausedAt: Date.now() - 60 * 60 * 1000 });

		await t.mutation(internal.delivery.rampControllerCron.runRampController, {});

		const row = await readManagedCell(t);
		expect(row?.paceMultiplier).toBe(1);
		const audited = await decision(t);
		expect(audited?.paceDirection).toBe('hold');
		expect(audited?.paceReason).toBe('operator_pause');
	});

	// THE MEASUREMENT STATE IS NOT REWRITTEN. The window was evaluated on real
	// evidence and the operator's hand did not make it unmeasured, so the day stays
	// counted — which is also what keeps the day's remaining ticks reporting the
	// constraint that is really binding instead of relabelling all of them.
	it('leaves the counted day and the clean streak exactly as measured', async () => {
		const t = convexTest(schema, modules);
		await seedGreenPacedCell(t, { operatorPausedAt: Date.now() - 60 * 60 * 1000 });

		await t.mutation(internal.delivery.rampControllerCron.runRampController, {});

		const row = await readManagedCell(t);
		expect(row?.paceLastEvaluatedUtcDay).toBeDefined();
		expect(row?.paceCleanStreak).toBeGreaterThan(0);
	});

	// A PIN IS EXPRESSED IN SHARE and there is no honest conversion into a
	// multiplier on a daily cap, so it governs nothing here. The mutation's audit
	// row says exactly that rather than promising a cap it cannot apply.
	it('is not what a PIN does — a pin leaves this dial alone', async () => {
		const t = convexTest(schema, modules);
		await seedGreenPacedCell(t, { operatorPinnedShare: 0.1 });

		await t.mutation(internal.delivery.rampControllerCron.runRampController, {});

		expect((await readManagedCell(t))?.paceMultiplier).toBeGreaterThan(1);
	});

	// THE SAFETY ARGUMENT, on the dial that cannot be taken back: a warming cap
	// that grew too fast is not undone by lowering it again.
	it('never holds a RETREAT — a blocklist takes the paused dial to the floor', async () => {
		const t = convexTest(schema, modules);
		const at = Date.now();
		await seedGreenPacedCell(t, {
			operatorPausedAt: at - 60 * 60 * 1000,
			poolSignals: [{ source: 'dnsbl_listed', severity: 'critical', observedAt: at }],
		});

		await t.mutation(internal.delivery.rampControllerCron.runRampController, {});

		const row = await readManagedCell(t);
		expect(row?.paceMultiplier).toBe(PACE_AIMD.multiplierFloor);
		const audited = await decision(t);
		expect(audited?.paceDirection).toBe('decrease');
		expect(audited?.paceReason).toBe('dnsbl');
	});
});

/**
 * THE SAME HAND, ON A FULLY EQUIPPED CELL.
 *
 * `applyPaceCellControl` is applied to EVERY cell and not only the pace-actuated
 * ones, so a pause on a deployment with a live reference arm holds the warming
 * multiplier as well as the share. That is the COMPOSED path, and the interaction
 * is why it needs its own fixture: a SUPPRESSED increase is not an increase to
 * defer, so the interlock does not fire and `paceDeferredAt` is not stamped. Were
 * it stamped, lifting the pause would leave this dial held for the rest of the
 * share's evaluation window on the strength of a step that never happened.
 */
describe('the operator pause reaches both dials on the composed path (P3-6)', () => {
	// THE CLOCK IS FIXED TO THE MIDDLE OF A UTC DAY, and only the clock — convex-test
	// drives real promises. The capacity projection refuses to compute a ceiling
	// with too little of the day left (`day_almost_over`), and a share that holds on
	// that refusal is a share the interlock never sees: the fixture would pass or
	// fail depending on the hour the suite happened to run.
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(Date.UTC(2026, 6, 27, 8, 0, 0));
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	async function seedClimbingEquippedCell(
		t: Harness,
		options: Omit<SeedRampCellOptions, 'organizationId'>
	) {
		await seed(t, {
			ownShare: 0.25,
			// ROOM TO CLIMB ON BOTH DIALS, unlike the fixture above: the share is below
			// its rung, so an unpaused tick takes a share step and the interlock has
			// something to interlock.
			phaseCeiling: 1,
			cleanStreak: 9,
			paceMultiplier: 1,
			paceCleanStreak: 9,
			// THE CAP IS GENUINELY BEING USED (95%), which the pace increase requires,
			// and 2,000 sends of it are still left today — enough headroom for the share
			// ceiling too. Utilisation is a RATIO and the capacity ceiling is an ABSOLUTE
			// number, so a tight cap would have starved the share step and a loose one the
			// pace step; both dials have somewhere to go only in between.
			warming: { dailyCap: 80_000, sentToday: 76_000 },
			...options,
		});
		await seedGreenWindows(t, { organizationId: ORG });
	}

	it('drives this cell by SHARE — the composed path, not the standalone one', async () => {
		const t = convexTest(schema, modules);
		await seedClimbingEquippedCell(t, {});

		expect(await selectedActuator(t)).toBe('share');
	});

	// THE CONTROL FOR THE FIXTURE BELOW: unpaused, this deployment moves the share
	// and the interlock withholds the pace step for the window, stamping the anchor
	// that keeps it withheld across the hourly ticks in between.
	it('defers the pace step behind a share that moved when nobody paused it', async () => {
		const t = convexTest(schema, modules);
		await seedClimbingEquippedCell(t, {});

		await t.mutation(internal.delivery.rampControllerCron.runRampController, {});

		const row = await readManagedCell(t);
		expect(row?.ownShare).toBeGreaterThan(0.25);
		expect(row?.paceMultiplier).toBe(1);
		expect(row?.paceDeferredAt).toBeGreaterThan(0);
		expect((await decision(t))?.paceReason).toBe('share_moved_first');
	});

	it('holds both dials, names the operator, and defers nothing', async () => {
		const t = convexTest(schema, modules);
		await seedClimbingEquippedCell(t, { operatorPausedAt: Date.now() - 60 * 60 * 1000 });

		await t.mutation(internal.delivery.rampControllerCron.runRampController, {});

		const row = await readManagedCell(t);
		expect(row?.ownShare).toBe(0.25);
		expect(row?.paceMultiplier).toBe(1);
		// A SUPPRESSED INCREASE IS NOT AN INCREASE TO DEFER. The interlock never
		// fired, so the anchor is absent and this dial is free the moment the pause
		// is lifted rather than a further window later.
		expect(row?.paceDeferredAt).toBeUndefined();
		const audited = await decision(t);
		expect(audited?.paceDirection).toBe('hold');
		expect(audited?.paceReason).toBe('operator_pause');
	});
});

describe('the slowest cell paces the campaign pool', () => {
	/** Gmail on the published schedule, T-Online still slowed by an old listing. */
	async function poolPace(
		t: Harness,
		sent: { gmail: number; tonline: number },
		slowed: Partial<Doc<'deliverabilityRouteStates'>> = {}
	) {
		await seed(t, { paceMultiplier: 1 });
		await t.run(async (ctx) => {
			const gmail = await ctx.db
				.query('deliverabilityRouteStates')
				.withIndex('by_org_provider_stream', (q) =>
					q.eq('organizationId', ORG).eq('destinationProvider', 'gmail').eq('stream', 'campaign')
				)
				.first();
			if (gmail === null) throw new Error('the fixture seeds the gmail cell');
			const { _id, _creationTime, ...row } = gmail;
			await ctx.db.insert('deliverabilityRouteStates', {
				...row,
				destinationProvider: 'tonline',
				paceMultiplier: 0.25,
				...slowed,
			});
		});
		for (const destinationProvider of ['gmail', 'tonline'] as const) {
			if (sent[destinationProvider] === 0) continue;
			await seedArmOutcomes(t, {
				organizationId: ORG,
				arm: 'own',
				destinationProvider,
				sent: sent[destinationProvider],
				dayOffset: 3,
			});
		}
		return await t.run((ctx) =>
			loadCampaignPaceMultiplier(ctx, { organizationId: ORG, stream: 'campaign', now: Date.now() })
		);
	}

	it.each([
		{ name: 'a cell that sent nothing does not', sent: { gmail: 5_000, tonline: 0 }, pace: 1 },
		{ name: 'nor one below every sample floor', sent: { gmail: 5_000, tonline: 199 }, pace: 1 },
		{ name: 'one that can be judged does', sent: { gmail: 5_000, tonline: 200 }, pace: 0.25 },
		{ name: 'and it does when no cell can be', sent: { gmail: 10, tonline: 0 }, pace: 0.25 },
	])('$name', async ({ sent, pace }) => {
		expect(await poolPace(convexTest(schema, modules), sent)).toBe(pace);
	});

	it.each([
		{ name: 'a recent breach of its own', daysAgo: 29, reason: undefined, pace: 0.25 },
		{ name: 'an open breaker', daysAgo: undefined, reason: 'breaker', pace: 0.25 },
		{ name: 'not an old breach', daysAgo: 31, reason: undefined, pace: 1 },
		{ name: 'not a listing', daysAgo: undefined, reason: 'dnsbl', pace: 1 },
	] as const)('a small cell does for $name', async ({ daysAgo, reason, pace }) => {
		const slowed = {
			paceFreezeReason: reason,
			paceFreezeStartedAt: daysAgo === undefined ? undefined : Date.now() - daysAgo * DAY_MS,
		};
		const t = convexTest(schema, modules);
		expect(await poolPace(t, { gmail: 5_000, tonline: 50 }, slowed)).toBe(pace);
	});

	it('a receiver that refuses nearly everything slows the pool on the tick that sees it', async () => {
		const t = convexTest(schema, modules);
		await seed(t, { paceMultiplier: 1 });
		await seedArmOutcomes(t, { organizationId: ORG, arm: 'own', sent: 50 });
		await seedArmOutcomes(t, {
			organizationId: ORG,
			arm: 'own',
			destinationProvider: 'yahoo',
			sent: 5_000,
		});
		await t.run((ctx) =>
			ctx.db.insert('smtpResponseCategories', {
				organizationId: ORG,
				cell: 'campaign:gmail',
				arm: 'own',
				periodStart: utcDayStart(Date.now()),
				shardKey: 0,
				observed: 60,
				byCategory: { policy_rejected: 60 },
				lastRecordedAt: Date.now(),
			})
		);
		await t.mutation(internal.delivery.rampControllerCron.runRampController, {});
		expect((await readManagedCell(t))?.paceMultiplier).toBe(0.25);
		expect(
			await t.run((ctx) =>
				loadCampaignPaceMultiplier(ctx, {
					organizationId: ORG,
					stream: 'campaign',
					now: Date.now(),
				})
			)
		).toBe(0.25);
	});
});
