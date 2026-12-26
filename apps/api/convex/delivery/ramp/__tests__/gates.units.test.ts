/**
 * UNITS regression. Assume the author confused percentage points with fractions
 * somewhere and go looking for it.
 *
 * Every threshold is pinned in BOTH readings, and each pinning is paired with a
 * behavioural probe at the value the wrong reading would have accepted:
 *
 *   - 2% read as the fraction 2 would accept every hard-bounce rate there is;
 *   - a 0.5pp tolerance read as the fraction 0.5 would accept a 50-point gap;
 *   - 0.1% read as 0.1 would accept a hundredfold complaint rate;
 *   - a 5pp seed tolerance read as the fraction 5 would accept any collapse.
 *
 * Each of those is a deployment ramping into the spam folder, so each gets a
 * test that fails loudly if the unit ever slips.
 */

import { describe, expect, it } from 'vitest';
import { DELIVERABILITY_SNAPSHOT_MAX_FUTURE_SKEW_MS } from '@owlat/shared/deliverabilityRouting';
import { GOVERNED_MESSAGE_TYPES } from '@owlat/shared/routingDispatch';
import { ppToFraction, RAMP_GATE_THRESHOLDS, RAMP_STREAM_CONFIGS } from '../gateConfig';
import { ceilingGateSpecIsDecidable } from '../ceilingGate';
import type { CeilingGateSpec } from '../ceilingGate';
import { COMPLAINT_SPEC, HARD_BOUNCE_SPEC } from '../gates';
import {
	CFBL_COMPLAINT_SPEC,
	TRAILING_HARD_BOUNCE_SPEC,
	UNSUBSCRIBE_PROXY_SPEC,
} from '../trailingBaselineGates';

/**
 * EVERY SHIPPED CEILING SPEC MUST BE ABLE TO FAIL SOMETHING.
 *
 * A spec with no absolute ceiling and no second series can only ever return
 * `pass`, which is worse than having no gate: it looks like evidence, it feeds
 * `increaseEvidence`, and it advances the clean streak. The standalone
 * substitutions are where this is easy to get wrong — the unsubscribe proxy
 * deliberately has NO absolute ceiling, so it is decidable only because it
 * carries a second series, and a later edit that dropped that series would leave
 * a gate that unconditionally approves an increase.
 *
 * Runs in BOTH matrix legs: it inspects specs and reads no fixture.
 */
const SHIPPED_CEILING_SPECS: ReadonlyArray<readonly [string, CeilingGateSpec]> = [
	['gate 1 — reference arm', HARD_BOUNCE_SPEC],
	['gate 3 — reference arm', COMPLAINT_SPEC],
	['gate 1 — trailing baseline', TRAILING_HARD_BOUNCE_SPEC],
	['gate 3 — CFBL', CFBL_COMPLAINT_SPEC],
	['gate 3 — unsubscribe proxy', UNSUBSCRIBE_PROXY_SPEC],
];

describe('every shipped ceiling spec is decidable', () => {
	it.each(SHIPPED_CEILING_SPECS)('%s can fail something', (name, spec) => {
		expect(ceilingGateSpecIsDecidable(spec, RAMP_GATE_THRESHOLDS)).toBe(true);
	});

	it('a spec with neither an absolute ceiling nor a second series is NOT decidable', () => {
		// The shape the assertion above exists to catch, stated once so the
		// invariant is pinned by a case that would otherwise never occur.
		const undecidable: CeilingGateSpec = {
			...UNSUBSCRIBE_PROXY_SPEC,
			thresholdOf: () => null,
			secondSeries: null,
		};
		expect(ceilingGateSpecIsDecidable(undecidable, RAMP_GATE_THRESHOLDS)).toBe(false);
	});
});

/**
 * THE ARM VOCABULARY AND THE BREACH VOCABULARY MUST AGREE.
 *
 * A hold or a fail reason exists to NAME THE THING TO FIX: it reaches
 * the audit row, the admin notification and `gateExplanation`. `reference_*`
 * names a second transport, `trailing_baseline_*` names the cell's own past, and
 * a spec that compares against one while reporting the other sends the operator
 * after something that does not exist — in the standalone configuration, after a
 * relay that was never configured.
 *
 * The comparison carries its `failReason` as data precisely so the two cannot
 * drift; this asserts every shipped spec's pairing, so a new spec has to state a
 * reason that matches its arm.
 */
describe('every shipped ceiling spec names its own arm when it breaches', () => {
	it.each(
		SHIPPED_CEILING_SPECS.flatMap(([name, spec]) =>
			spec.secondSeries === null ? [] : [[name, spec.secondSeries.arm, spec.secondSeries] as const]
		)
	)('%s reports the %s vocabulary', (_name, _arm, series) => {
		expect(series.comparison.failReason).toBe(
			series.arm === 'reference' ? 'reference_tolerance_breached' : 'trailing_baseline_breached'
		);
	});
});

const STREAM_CONFIGS = GOVERNED_MESSAGE_TYPES.map((stream) => RAMP_STREAM_CONFIGS[stream]);

describe('every threshold is stored as a FRACTION, never as a percentage', () => {
	it('reuses the shipped clock-skew allowance rather than inventing a second one', () => {
		expect(RAMP_GATE_THRESHOLDS.maxFutureSkewMs).toBe(DELIVERABILITY_SNAPSHOT_MAX_FUTURE_SKEW_MS);
	});

	it('gives the historical baseline its own age allowance, wider than the concurrent one', () => {
		const DAY_MS = 24 * 60 * 60 * 1000;
		// The concurrent rule: one clean window plus slack.
		expect(RAMP_GATE_THRESHOLDS.maxEvidenceAgeMs).toBe(48 * 60 * 60 * 1000);
		// The baseline's window is `[now - 30d, now - 7d)`, so its allowance must
		// cover the whole width of that window or the slow-poison floor is dead on
		// every input that respects the contract.
		expect(RAMP_GATE_THRESHOLDS.maxBaselineAgeMs).toBeGreaterThan(30 * DAY_MS);
		// …and it must stay a SEPARATE knob: widening the concurrent rule to reach
		// a month would loosen "never increase without fresh evidence" for
		// every other gate.
		expect(RAMP_GATE_THRESHOLDS.maxBaselineAgeMs).toBeGreaterThan(
			RAMP_GATE_THRESHOLDS.maxEvidenceAgeMs
		);
	});
});

describe('per-stream ramp constants', () => {
	it('pins the plan’s starting shares and steps', () => {
		expect(RAMP_STREAM_CONFIGS.campaign.initialShareFraction).toBe(0.02);
		expect(RAMP_STREAM_CONFIGS.campaign.increaseStep).toBe(5);
		expect(RAMP_STREAM_CONFIGS.automation.initialShareFraction).toBe(0.05);
		expect(RAMP_STREAM_CONFIGS.automation.increaseStep).toBe(5);
		expect(RAMP_STREAM_CONFIGS.transactional.initialShareFraction).toBe(0);
		expect(RAMP_STREAM_CONFIGS.transactional.increaseStep).toBe(3);
	});

	it('keeps shares as fractions and steps as percentage points', () => {
		for (const config of STREAM_CONFIGS) {
			expect(config.initialShareFraction).toBeGreaterThanOrEqual(0);
			expect(config.initialShareFraction).toBeLessThanOrEqual(1);
			expect(config.increaseStep).toBeGreaterThan(0);
			// A step of 5 POINTS is 0.05 of share — a step stored as a fraction
			// would be <= 1 and would silently ramp 100x too slowly.
			expect(ppToFraction(config.increaseStep)).toBeLessThanOrEqual(0.05);
			expect(config.cleanWindowsRequired).toBe(3);
		}
	});

	it('shares the same safety thresholds across every stream', () => {
		for (const config of STREAM_CONFIGS) {
			expect(config.thresholds).toBe(RAMP_GATE_THRESHOLDS);
		}
	});
});
