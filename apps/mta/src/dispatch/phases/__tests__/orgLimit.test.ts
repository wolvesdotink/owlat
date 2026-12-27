import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../intelligence/orgLimits.js', () => ({
	check: vi.fn(),
	checkAndIncrement: vi.fn(),
}));

const releaseWarmingSlot = vi.hoisted(() => vi.fn());
vi.mock('../../../intelligence/warming.js', () => ({ releaseWarmingSlot }));

import { orgLimitPhase } from '../orgLimit.js';
import { orgCountPhase } from '../orgCount.js';
import { mainPipeline } from '../index.js';
import * as orgLimits from '../../../intelligence/orgLimits.js';
import type { PhaseDeps } from '../../types.js';
import type { MtaConfig } from '../../../config.js';
import { makeCtxWithIp, makeDispatchCtx } from '../../../__tests__/helpers/dispatchCtx.js';
import { createOwlatJob } from '../../../__tests__/helpers/fixtures.js';

const makeCtx = () => makeDispatchCtx({ job: createOwlatJob({ organizationId: 'org-7' }) });

const deps: PhaseDeps = { redis: {} as never, config: {} as MtaConfig };

beforeEach(() => vi.resetAllMocks());

describe('orgLimitPhase', () => {
	it('continues when the limit check allows', async () => {
		vi.mocked(orgLimits.check).mockResolvedValueOnce({ allowed: true });
		const out = await orgLimitPhase.run(deps, makeCtx());
		expect(out.kind).toBe('continue');
	});

	it('defers using helper-supplied retryAfter when limit is hit', async () => {
		vi.mocked(orgLimits.check).mockResolvedValueOnce({
			allowed: false,
			retryAfter: 4_500_000,
		});
		const out = await orgLimitPhase.run(deps, makeCtx());
		expect(out).toEqual({
			kind: 'defer',
			delayMs: 4_500_000,
			reason: expect.stringContaining('org-7'),
		});
	});

	it('falls back to 60s when helper omits retryAfter', async () => {
		vi.mocked(orgLimits.check).mockResolvedValueOnce({ allowed: false });
		const out = await orgLimitPhase.run(deps, makeCtx());
		expect(out.kind).toBe('defer');
		if (out.kind === 'defer') expect(out.delayMs).toBe(60_000);
	});
});

describe('a message over the limit whose sender has a relay for it', () => {
	const reservation = {
		ip: '192.0.2.10',
		messageId: 'msg-7',
		utcDate: '2026-03-22',
		expiresAt: 1,
	};

	function makeSwitchingCtx(successorAttempt: number) {
		return {
			...makeCtxWithIp({
				job: createOwlatJob({
					organizationId: 'org-7',
					messageId: 'msg-7',
					routingLease: {
						token: 'lease-1',
						destinationProvider: 'gmail',
						probe: false,
						warmingReservation: reservation,
						switchesAtSendingLimit: true,
					},
					routingReentryToken: 'reentry-token',
					routingReentry: {
						envelopeInput: { kind: 'transactional' },
						retryState: {
							attempt: successorAttempt,
							startedAt: Date.now(),
							idempotencyKey: 'msg-7',
						},
					},
				}),
			}),
			providerVolumePressure: 0,
			utcDate: '2026-03-22',
		};
	}

	beforeEach(() => {
		vi.mocked(orgLimits.check).mockResolvedValueOnce({ allowed: false, retryAfter: 1_800_000 });
		vi.mocked(orgLimits.checkAndIncrement).mockResolvedValueOnce({
			allowed: false,
			retryAfter: 1_800_000,
		});
	});

	it.each([
		['the early check', (ctx: ReturnType<typeof makeSwitchingCtx>) => orgLimitPhase.run(deps, ctx)],
		['the count', (ctx: ReturnType<typeof makeSwitchingCtx>) => orgCountPhase.run(deps, ctx)],
	])('goes back to routing at %s and gives its warming slot up', async (_label, run) => {
		expect(await run(makeSwitchingCtx(2))).toMatchObject({
			kind: 'routing_reentry',
			reentryReason: 'warming_capacity_changed',
		});
		expect(releaseWarmingSlot).toHaveBeenCalledWith(deps.redis, reservation);
	});

	it('waits here after its last routing try, because one more would fail the mail', async () => {
		expect(await orgLimitPhase.run(deps, makeSwitchingCtx(9))).toMatchObject({
			kind: 'defer',
			delayMs: 1_800_000,
		});
	});
});

describe('orgCountPhase', () => {
	const makeFinalCtx = () => ({
		...makeCtxWithIp({ job: createOwlatJob({ organizationId: 'org-7', messageId: 'msg-7' }) }),
		providerVolumePressure: 0,
		utcDate: '2026-03-22',
	});

	it('counts the message for its org and continues', async () => {
		vi.mocked(orgLimits.checkAndIncrement).mockResolvedValueOnce({ allowed: true });
		const out = await orgCountPhase.run(deps, makeFinalCtx());
		expect(out.kind).toBe('continue');
		expect(orgLimits.checkAndIncrement).toHaveBeenCalledWith(deps.redis, 'org-7', 'msg-7');
	});

	it('defers when another worker took the last place since the early check', async () => {
		vi.mocked(orgLimits.checkAndIncrement).mockResolvedValueOnce({
			allowed: false,
			retryAfter: 1_800_000,
		});
		const out = await orgCountPhase.run(deps, makeFinalCtx());
		expect(out).toMatchObject({ kind: 'defer', delayMs: 1_800_000 });
	});

	it('is the last phase, so nothing defers a message after it was counted', () => {
		expect(mainPipeline.phases.at(-1)?.name).toBe('org_count');
	});
});
