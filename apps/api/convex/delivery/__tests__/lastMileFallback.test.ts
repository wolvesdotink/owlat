/** What the last mile does with a message the own mail server does not take. */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActionCtx } from '../../_generated/server';

const resolveMtaRoutingDecision = vi.hoisted(() => vi.fn());
vi.mock('../../lib/sendProviders/mta', () => ({ resolveMtaRoutingDecision }));

const { resolveLastMileRouting } = await import('../lastMileRouting');

const NOW = Date.UTC(2026, 10, 1);
const MINUTE = 60_000;
const own = { providerType: 'mta' as const, source: 'org_config' as const };
const relay = { providerType: 'ses' as const, source: 'deliverability_fallback' as const };
const input = {
	messageType: 'transactional' as const,
	to: 'person@gmail.com',
	from: 'sender@example.org',
	organizationId: 'org-1',
	idempotencyKey: 'send-1',
	workAttemptId: 'work-1',
	routingReentryToken: 'reentry-1',
	startedAt: NOW,
	deliveryDomain: 'production' as const,
};
const USABLE = { isUsable: true, takesOverflow: true };

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(NOW);
	vi.stubEnv('MTA_API_URL', 'https://mta.test');
	vi.stubEnv('MTA_API_KEY', 'key');
	vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
	vi.clearAllMocks();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	vi.useRealTimers();
});

/** Route one message; `answers` are the queries after the route plan, in order. */
async function route(
	fallback: { isUsable: boolean; takesOverflow: boolean } | undefined,
	options: {
		overrides?: Partial<typeof input> & { mtaReconciliation?: boolean };
		answers?: unknown[];
	} = {}
) {
	const results = [
		{ route: own, baseRoute: own, isMtaGoverned: true, fallback },
		...(options.answers ?? []),
	];
	const runQuery = vi.fn(async () => results.shift());
	const result = await resolveLastMileRouting({ runQuery } as unknown as ActionCtx, {
		...input,
		...options.overrides,
	});
	return { result, runQuery };
}

/** The overflow answer and the opt-in reasons the mail server was offered. */
function offered() {
	const call = resolveMtaRoutingDecision.mock.calls[0]!;
	return { allowWarmupOverflow: call[1].allowWarmupOverflow, reasons: call[3] };
}

describe('what the mail server is offered', () => {
	const LEASE = { kind: 'mta', leaseToken: 'l', isProviderProbe: false, isGlobalProbe: false };

	it.each([
		{ fallback: USABLE, allowWarmupOverflow: true, reasons: ['sending_limit', 'no_owned_ip'] },
		{
			fallback: { isUsable: true, takesOverflow: false },
			allowWarmupOverflow: false,
			reasons: ['no_owned_ip'],
		},
		{
			fallback: { isUsable: false, takesOverflow: false },
			allowWarmupOverflow: false,
			reasons: [],
		},
		{ fallback: undefined, allowWarmupOverflow: false, reasons: [] },
	])('is what the fallback can take: $fallback', async ({ fallback, ...expected }) => {
		resolveMtaRoutingDecision.mockResolvedValue(LEASE);
		const { result } = await route(fallback);
		expect(offered()).toEqual(expected);
		// The lease holds the same answer, so the send has to repeat it.
		expect(result).toMatchObject({ allowWarmupOverflow: expected.allowWarmupOverflow });
	});

	it('is nothing while an earlier attempt may have arrived', async () => {
		resolveMtaRoutingDecision.mockResolvedValue(LEASE);
		await route(USABLE, { overrides: { mtaReconciliation: true } });
		expect(offered()).toEqual({ allowWarmupOverflow: false, reasons: [] });
	});
});

describe('a message the mail server hands back', () => {
	it.each([
		{ reason: 'warmup_overflow', forced: 'warmup_overflow' },
		{ reason: 'sending_limit', forced: 'sending_limit' },
		{ reason: 'no_owned_ip', forced: 'no_owned_ip' },
		{ reason: 'provider_breaker', forced: 'breaker_open' },
		{ reason: 'provider_probe_limit', forced: 'breaker_open' },
		{ reason: 'provider_hysteresis', forced: 'breaker_open' },
	])('goes to the fallback for $reason', async ({ reason, forced }) => {
		resolveMtaRoutingDecision.mockResolvedValue({ kind: 'relay', reason });
		const { result, runQuery } = await route(USABLE, { answers: [{ route: relay }] });
		expect(result).toMatchObject({ kind: 'ready', providerKind: 'ses', route: relay });
		expect(runQuery).toHaveBeenLastCalledWith(
			expect.anything(),
			expect.objectContaining({ forceRelayReason: forced })
		);
	});

	it.each([
		{ reason: 'no_owned_ip', origin: 'governed' },
		{ reason: 'provider_breaker', origin: 'governed' },
		{ reason: 'warmup_overflow', origin: 'local' },
		{ reason: 'sending_limit', origin: 'local' },
	])('waits when the fallback is gone by then ($reason)', async ({ reason, origin }) => {
		resolveMtaRoutingDecision.mockResolvedValue({ kind: 'relay', reason });
		// A capacity reason without a usable fallback resolves back to the own server.
		const { result } = await route(USABLE, { answers: [{ route: own }] });
		expect(result).toMatchObject({ kind: 'defer', hold: 'routing_policy', origin });
	});
});

describe('a message the mail server defers', () => {
	it.each([
		{ reason: 'no_owned_ip', hold: 'no_sending_ip', origin: 'governed' },
		{ reason: 'global_safety', hold: 'routing_policy', origin: 'governed' },
		{ reason: 'global_probe', hold: 'routing_policy', origin: 'governed' },
		{ reason: 'lease_persistence', hold: 'mta_unreachable', origin: 'local' },
	])('is held and never relayed for $reason', async ({ reason, hold, origin }) => {
		resolveMtaRoutingDecision.mockResolvedValue({
			kind: 'defer',
			retryAfterMs: MINUTE,
			reason,
			origin,
		});
		const { result, runQuery } = await route(USABLE, {
			overrides: { startedAt: NOW - 5 * MINUTE },
		});
		expect(result).toEqual({ kind: 'defer', retryAfterMs: 5 * MINUTE, hold, origin });
		expect(runQuery).toHaveBeenCalledTimes(1);
	});
});

describe('a mail server that does not answer', () => {
	const HOLD = { kind: 'defer', hold: 'mta_unreachable', origin: 'local' };
	beforeEach(() =>
		resolveMtaRoutingDecision.mockResolvedValue({
			kind: 'defer',
			retryAfterMs: MINUTE,
			origin: 'local',
			isUnreachable: true,
		})
	);

	it('gives way to the fallback once relaying is known to be allowed', async () => {
		const { result, runQuery } = await route(USABLE, { answers: [true, { route: relay }] });
		expect(result).toMatchObject({ kind: 'ready', providerKind: 'ses', route: relay });
		expect(runQuery).toHaveBeenLastCalledWith(
			expect.anything(),
			expect.objectContaining({ forceRelayReason: 'mta_unreachable' })
		);
	});

	it('keeps the message while relaying is not known to be allowed', async () => {
		const { result } = await route(USABLE, { answers: [false] });
		expect(result).toMatchObject(HOLD);
	});

	it('keeps the message when the fallback cannot be used after all', async () => {
		const { result } = await route(USABLE, {
			answers: [true, { route: null, deferralCode: 'DELIVERABILITY_RELAY_UNAVAILABLE' }],
		});
		expect(result).toMatchObject(HOLD);
	});

	it('never risks a second copy of a message the server may already have', async () => {
		const { result, runQuery } = await route(USABLE, { overrides: { mtaReconciliation: true } });
		expect(result).toMatchObject(HOLD);
		expect(runQuery).toHaveBeenCalledTimes(1);
	});
});
