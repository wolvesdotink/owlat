import { describe, it, expect, vi } from 'vitest';
import { compose, runPipeline, type Phase } from '../pipeline.js';
import type { BasePhaseCtx, BounceAttempt, PhaseDeps } from '../types.js';

function makeBaseCtx(): BasePhaseCtx {
	return {
		parsed: {} as never,
		rawBuffer: Buffer.alloc(0),
		rcptTo: 'a@b.c',
	};
}

const deps: PhaseDeps = { redis: {} as never, config: {} as never };

const passthrough = (name: string): Phase<BasePhaseCtx, BasePhaseCtx> => ({
	name,
	async run(_deps, ctx) {
		return { kind: 'continue', ctx };
	},
});

const classifier = (name: string, attempt: BounceAttempt): Phase<BasePhaseCtx, BasePhaseCtx> => ({
	name,
	async run() {
		return { kind: 'bounceTo', attempt };
	},
});

describe('runPipeline (bounce)', () => {
	it('short-circuits on the first bounceTo with the phase name', async () => {
		const tail = vi.fn(passthrough('tail').run);
		const pipeline = compose(classifier('parse', { kind: 'dsn_unattributed' }), {
			...passthrough('tail'),
			run: tail,
		});
		const result = await runPipeline(deps, pipeline, makeBaseCtx());
		expect(result).toEqual({
			kind: 'bounceTo',
			attempt: { kind: 'dsn_unattributed' },
			phase: 'parse',
		});
		expect(tail).not.toHaveBeenCalled();
	});
});
