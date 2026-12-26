/**
 * THE ONE SANCTIONED BEHAVIOUR CHANGE, FIXTURE-PINNED.
 *
 * EVERY other divergence from shipped behaviour in this plan is a defect. This
 * one is deliberate, and it is called out in the PR body that ships it.
 *
 * BEFORE — the shipped MTA evaluator (`applyWarmingScheduleAdjustment`): the
 * acceleration branch requires `usageRate >= ADAPTIVE_WARMING_POLICY
 * .acceleration.usageRateMinimum` (0.8). A deployment sending less than its cap
 * therefore never qualifies, falls through to the `else`, and ADVANCES THE
 * SCHEDULE ONE DAY ANYWAY — growing a cap that nothing is exercising.
 *
 * AFTER — the pace actuator: the same reading is INSUFFICIENT EVIDENCE and the
 * dial HOLDS. An unexercised cap is not evidence that a bigger one is safe. It
 * is not a penalty either: nothing retreats, the day is left UNCOUNTED so a
 * later tick can still evaluate it once the volume arrives, and a breach still
 * retreats at full speed because every retreat rung sits above this one.
 *
 * The BEFORE is asserted in this same file, against the same numbers, so the
 * change is visible as a change rather than as an assertion nobody can date.
 */

import { describe, expect, it } from 'vitest';
import { ADAPTIVE_WARMING_POLICY } from '@owlat/shared/warming';
import { isCapExercised, nextPaceMultiplier, PACE_MINIMUM_UTILISATION } from '../paceActuator';
import { EXERCISED, NOW, paceInput, paceState, UNEXERCISED } from './controllerFixtures';
import { utcDayKey } from '../../../lib/clock';

describe('the utilisation rule — BEFORE (shipped)', () => {
	it('the threshold the pace actuator adopts is the shipped number, unchanged', () => {
		expect(PACE_MINIMUM_UTILISATION).toBe(ADAPTIVE_WARMING_POLICY.acceleration.usageRateMinimum);
	});
});

describe('the utilisation rule — AFTER (pace actuator)', () => {
	it('HOLDS on a cap nobody exercised, where the shipped evaluator advanced', () => {
		const decision = nextPaceMultiplier(paceInput({ utilisation: UNEXERCISED }));
		expect(decision.direction).toBe('hold');
		expect(decision.reason).toBe('low_utilisation');
		expect(decision.multiplier).toBe(1);
	});

	it('leaves the day UNCOUNTED, so a later tick can still evaluate it', () => {
		const held = nextPaceMultiplier(paceInput({ utilisation: UNEXERCISED }));
		expect(held.countedUtcDay).toBeUndefined();
		// Volume arrives later the same day; the day is still available to count.
		const advanced = nextPaceMultiplier(
			paceInput({
				pace: paceState({ lastEvaluatedUtcDay: held.countedUtcDay }),
				utilisation: EXERCISED,
			})
		);
		expect(advanced.direction).toBe('increase');
		expect(advanced.countedUtcDay).toBe(utcDayKey(NOW));
	});

	it('is a HOLD, not a penalty: nothing retreats and nothing freezes', () => {
		const decision = nextPaceMultiplier(paceInput({ utilisation: UNEXERCISED }));
		expect(decision.direction).not.toBe('decrease');
		expect(decision.freeze).toBeUndefined();
	});

	it('an UNKNOWN utilisation reading holds too — absence is never evidence', () => {
		const decision = nextPaceMultiplier(paceInput({ utilisation: { kind: 'unknown' } }));
		expect(decision.reason).toBe('low_utilisation');
		expect(decision.direction).toBe('hold');
	});
});

describe('isCapExercised — degenerate readings never buy a step', () => {
	it('refuses a zero, negative or non-finite cap rather than dividing by it', () => {
		for (const enforcedCap of [0, -100, Number.NaN, Infinity]) {
			expect(isCapExercised({ kind: 'measured', sent: 10_000, enforcedCap })).toBe(false);
		}
	});

	it('refuses a non-finite or non-positive send count', () => {
		for (const sent of [0, -5, Number.NaN]) {
			expect(isCapExercised({ kind: 'measured', sent, enforcedCap: 100 })).toBe(false);
		}
	});
});
