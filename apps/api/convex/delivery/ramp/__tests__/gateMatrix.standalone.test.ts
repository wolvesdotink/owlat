/**
 * THE MATRIX PROOF.
 *
 * THE STANDALONE LEG IS REALLY STANDALONE. A leg that is silently handed a
 * reference arm reports green while proving nothing — the exact failure mode
 * the matrix exists to prevent. So the leg asserts on its own inputs.
 *
 * That the CI workflow really runs both legs, passes the mode through and feeds
 * the required status check is `scripts/check-ramp-matrix-workflow.sh` (part of
 * `bun run lint`). Everything below runs in BOTH legs; the assertions branch on
 * the mode rather than the suite being skipped, so neither leg is a no-op.
 */

import { describe, expect, it } from 'vitest';
import {
	RAMP_GATE_MATRIX_ENV,
	RAMP_GATE_MATRIX_SENTINEL_ENV,
	matrixEvaluator,
	rampGateMatrixMode,
} from './gateMatrixMode';
import {
	EXTERNAL_DATA_ALLOWED,
	arm,
	healthyInput,
	input,
	matrixInput,
	seeds,
	standaloneInput,
} from './gateFixtures';
const MODE = rampGateMatrixMode();
const EVALUATOR = matrixEvaluator(MODE);

describe(`the ${MODE} leg`, () => {
	it('evaluates a healthy cell to a clean window with NO external account required', () => {
		const evaluation = EVALUATOR.evaluate(matrixInput(MODE, { previousCleanStreak: 1 }));
		expect(evaluation.verdict).toBe('pass');
		expect(evaluation.increaseEvidence).toBe(true);
		expect(evaluation.cleanStreak).toBe(2);
	});

	it('still retreats on a real failure', () => {
		const evaluation = EVALUATOR.evaluate(
			matrixInput(MODE, { own: arm({ sent: 10_000, hardBounced: 500 }) })
		);
		expect(evaluation.verdict).toBe('fail');
		expect(evaluation.failedGate).toBe('hard_bounce');
	});

	it('makes the mode load-bearing for EVERY fixture, not just this suite', () => {
		// The whole point of the second leg. The builders every suite in
		// this directory uses consult the mode themselves, so a case anywhere that
		// reaches for a reference arm to make something pass fails the standalone
		// leg — rather than rebuilding the same two-armed cell in both legs and
		// proving nothing.
		expect(EXTERNAL_DATA_ALLOWED).toBe(MODE === 'reference_arm');
		const withReference = () => input({ own: arm({ sent: 10_000 }), reference: arm({ sent: 10 }) });
		const withReferenceSeeds = () =>
			input({ own: arm({ sent: 10_000 }), referenceSeeds: seeds(20, 0) });
		if (EXTERNAL_DATA_ALLOWED) {
			expect(withReference().reference).not.toBeNull();
			expect(withReferenceSeeds().referenceSeeds).not.toBeNull();
			expect(healthyInput().reference).not.toBeNull();
		} else {
			expect(withReference).toThrow(/reference arm/);
			expect(withReferenceSeeds).toThrow(/reference seed sweep/);
			expect(healthyInput).toThrow(/REFERENCE-ARM cell/);
			// …and the standalone builder keeps working with none of it.
			expect(standaloneInput().reference).toBeNull();
		}
	});

	it('rejects an unrecognised mode rather than falling back to the equipped one', () => {
		withEnv({ [RAMP_GATE_MATRIX_ENV]: 'not_a_mode' }, () => {
			expect(() => rampGateMatrixMode()).toThrow(RAMP_GATE_MATRIX_ENV);
		});
	});

	it('rejects a MISSING mode inside the matrix, where broken plumbing looks like a default', () => {
		// The unrecognised-value case above only catches a typo. An env var that
		// never arrived — a renamed matrix key, a lost `env:` block — arrives as
		// undefined, and defaulting it would run the equipped leg twice and report
		// two green checks for a degraded path nobody exercised.
		withEnv({ [RAMP_GATE_MATRIX_ENV]: undefined, [RAMP_GATE_MATRIX_SENTINEL_ENV]: '1' }, () => {
			expect(() => rampGateMatrixMode()).toThrow(/is set but/);
		});
		// An empty value is the same broken plumbing, not a request for the default.
		withEnv({ [RAMP_GATE_MATRIX_ENV]: '', [RAMP_GATE_MATRIX_SENTINEL_ENV]: '1' }, () => {
			expect(() => rampGateMatrixMode()).toThrow(/is set but/);
		});
	});
});

/** Run `body` with `vars` applied to the environment, restoring it afterwards. */
function withEnv(vars: Record<string, string | undefined>, body: () => void): void {
	const previous = new Map(Object.keys(vars).map((key) => [key, process.env[key]]));
	try {
		for (const [key, value] of Object.entries(vars)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		body();
	} finally {
		for (const [key, value] of previous) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}
