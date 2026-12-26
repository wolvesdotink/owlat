import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActionCtx } from '../../_generated/server';

const resolveMtaRoutingDecision = vi.fn();
vi.mock('../../lib/sendProviders/mta', () => ({ resolveMtaRoutingDecision }));

const { resolveLastMileRouting } = await import('../lastMileRouting');

function context(...results: unknown[]): ActionCtx {
	return {
		runQuery: vi.fn(async () => results.shift()),
	} as unknown as ActionCtx;
}

const input = {
	messageType: 'campaign' as const,
	to: 'person@gmail.com',
	from: 'sender@example.org',
	organizationId: 'org-1',
	idempotencyKey: 'send-1',
	workAttemptId: 'work-1',
	routingReentryToken: 'reentry-1',
	startedAt: Date.now(),
	deliveryDomain: 'production' as const,
	correlationId: 'dsp_test',
};

afterEach(() => {
	vi.clearAllMocks();
	vi.unstubAllEnvs();
});

describe('last-mile governance boundary', () => {
	it.each(['ses', 'resend', 'smtp'] as const)(
		'preserves an external-only %s deployment without MTA credentials',
		async (providerType) => {
			const route = { providerType, source: 'org_config' as const };
			const result = await resolveLastMileRouting(
				context({ route, baseRoute: route, isMtaGoverned: false }, 'org-1'),
				input
			);
			expect(result).toMatchObject({ kind: 'ready', providerKind: providerType, route });
			expect(resolveMtaRoutingDecision).not.toHaveBeenCalled();
		}
	);

	it.each(['ip_quarantined', 'dnsbl_listed', 'persistent_defers'] as const)(
		'keeps Convex %s fallback authoritative without suppressing it via a base-only route',
		async (deliverabilityReason) => {
			const route = {
				providerType: 'ses' as const,
				source: 'deliverability_fallback' as const,
				deliverabilityReason,
			};
			const baseRoute = { providerType: 'mta' as const, source: 'org_config' as const };
			const result = await resolveLastMileRouting(
				context({ route, baseRoute, isMtaGoverned: true }, 'org-1'),
				input
			);
			expect(result).toMatchObject({ kind: 'ready', providerKind: 'ses', route });
			expect(resolveMtaRoutingDecision).not.toHaveBeenCalled();
		}
	);

	it('still lets an MTA half-open recovery probe override a breaker snapshot', async () => {
		vi.stubEnv('MTA_API_URL', 'https://mta.test');
		vi.stubEnv('MTA_API_KEY', 'key');
		resolveMtaRoutingDecision.mockResolvedValue({
			kind: 'mta',
			leaseToken: 'lease-1',
			isProviderProbe: true,
			isGlobalProbe: false,
		});
		const route = {
			providerType: 'ses' as const,
			source: 'deliverability_fallback' as const,
			deliverabilityReason: 'breaker_open' as const,
		};
		const baseRoute = {
			providerType: 'mta' as const,
			ipPool: 'campaign' as const,
			source: 'org_config' as const,
		};
		const result = await resolveLastMileRouting(
			context({ route, baseRoute, isMtaGoverned: true }, 'org-1'),
			input
		);
		expect(result).toMatchObject({
			kind: 'ready',
			providerKind: 'mta',
			route: baseRoute,
			routingLease: 'lease-1',
		});
		expect(resolveMtaRoutingDecision).toHaveBeenCalledOnce();
		expect(resolveMtaRoutingDecision).toHaveBeenCalledWith(
			// The lease is taken from the transport the send will go through.
			expect.objectContaining({ id: 'mta', kind: 'mta', instanceKey: null }),
			expect.objectContaining({ requireProviderProbe: true }),
			// The attempt's log-only correlation id, as a header beside the body.
			'dsp_test',
			// No fallback the message could use, so no answer that needs one.
			[]
		);
	});

	it.each([
		{ isProviderProbe: false, isGlobalProbe: false, label: 'normal MTA route' },
		{ isProviderProbe: false, isGlobalProbe: true, label: 'unrelated global probe' },
	])('preserves relay hysteresis for a $label', async (decision) => {
		vi.stubEnv('MTA_API_URL', 'https://mta.test');
		vi.stubEnv('MTA_API_KEY', 'key');
		resolveMtaRoutingDecision.mockResolvedValue({
			kind: 'mta',
			leaseToken: 'lease-unused',
			isProviderProbe: decision.isProviderProbe,
			isGlobalProbe: decision.isGlobalProbe,
		});
		const route = {
			providerType: 'ses' as const,
			source: 'deliverability_fallback' as const,
			deliverabilityReason: 'breaker_open' as const,
		};
		const baseRoute = { providerType: 'mta' as const, source: 'org_config' as const };
		expect(
			await resolveLastMileRouting(
				context({ route, baseRoute, isMtaGoverned: true }, 'org-1'),
				input
			)
		).toMatchObject({ kind: 'ready', providerKind: 'ses', route });
	});

	it('carries the DKIM signature requirement the routing query answered onto the MTA route', async () => {
		vi.stubEnv('MTA_API_URL', 'https://mta.test');
		vi.stubEnv('MTA_API_KEY', 'key');
		resolveMtaRoutingDecision.mockResolvedValue({
			kind: 'mta',
			leaseToken: 'lease-1',
			isProviderProbe: false,
			isGlobalProbe: false,
		});
		const route = { providerType: 'mta' as const, source: 'org_config' as const };
		const plan = { route, baseRoute: route, isMtaGoverned: true };

		expect(
			await resolveLastMileRouting(context({ ...plan, requireDkimSignature: true }, 'org-1'), input)
		).toMatchObject({ kind: 'ready', providerKind: 'mta', requireDkimSignature: true });
		expect(
			await resolveLastMileRouting(
				context({ ...plan, requireDkimSignature: false }, 'org-1'),
				input
			)
		).not.toHaveProperty('requireDkimSignature');
	});

	it.each([
		{ usedUpRelays: ['ses'], isUsedUp: true },
		{ usedUpRelays: ['resend'], isUsedUp: undefined },
	])('says whether the quota of the relay is used: $usedUpRelays', async (row) => {
		const route = { providerType: 'ses' as const, source: 'org_config' as const };
		const plan = { route, baseRoute: route, isMtaGoverned: false, usedUpRelays: row.usedUpRelays };
		const result = await resolveLastMileRouting(context(plan), input);
		expect(result).toMatchObject({ kind: 'ready', providerKind: 'ses' });
		expect(result.kind === 'ready' && result.isRelayQuotaUsed).toBe(row.isUsedUp);
	});

	it('says so too for a relay chosen only after the MTA declined', async () => {
		vi.stubEnv('MTA_API_URL', 'https://mta.test');
		vi.stubEnv('MTA_API_KEY', 'key');
		resolveMtaRoutingDecision.mockResolvedValue({ kind: 'relay', reason: 'warmup_overflow' });
		const own = { providerType: 'mta' as const, source: 'org_config' as const };
		const relay = { providerType: 'ses' as const, source: 'deliverability_fallback' as const };
		const plan = { route: own, baseRoute: own, isMtaGoverned: true, usedUpRelays: ['ses'] };
		expect(await resolveLastMileRouting(context(plan, { route: relay }), input)).toMatchObject({
			kind: 'ready',
			providerKind: 'ses',
			isRelayQuotaUsed: true,
		});
	});

	it('marks a safety refusal as a hold rather than ordinary routing churn', async () => {
		expect(
			await resolveLastMileRouting(
				context(
					{
						route: null,
						baseRoute: null,
						isMtaGoverned: true,
						deferralCode: 'GLOBAL_DELIVERY_CIRCUIT_OPEN',
					},
					'org-1'
				),
				input
			)
		).toMatchObject({ kind: 'defer', hold: 'routing_policy', origin: 'local' });
	});

	it('routes a send queued during a hold, with no provider named, once the circuit closes', async () => {
		// Intake queues a send without a route while the circuit is open, so the
		// envelope carries no `providerType`; the worker's own resolution is the
		// only source of the transport.
		const heldInput = { ...input, messageType: 'transactional' as const, providerType: undefined };
		const held = {
			route: null,
			baseRoute: null,
			isMtaGoverned: false,
			deferralCode: 'GLOBAL_DELIVERY_CIRCUIT_OPEN',
		};
		expect(await resolveLastMileRouting(context(held, 'org-1'), heldInput)).toMatchObject({
			kind: 'defer',
			hold: 'routing_policy',
		});

		const route = { providerType: 'ses' as const, source: 'org_config' as const };
		expect(
			await resolveLastMileRouting(
				context({ route, baseRoute: route, isMtaGoverned: false }, 'org-1'),
				heldInput
			)
		).toMatchObject({ kind: 'ready', providerKind: 'ses', route });
	});

	/**
	 * AN MTA THAT CANNOT BE REACHED IS WAITED FOR, NOT COUNTED DOWN.
	 *
	 * A container restart takes minutes; eight one-minute routing attempts would
	 * fail every send accepted in that window. The hold is bounded by the
	 * delivery deadline instead, and it re-asks on a widening interval so a long
	 * outage does not turn every queued send into a once-a-minute poll.
	 */
	describe('an unreachable MTA decision endpoint', () => {
		const governedRoute = { providerType: 'mta' as const, source: 'org_config' as const };
		const NOW = Date.UTC(2026, 10, 1);
		const MINUTE = 60_000;

		afterEach(() => vi.useRealTimers());

		async function unreachableAt(ageMs: number) {
			vi.useFakeTimers();
			vi.setSystemTime(NOW);
			vi.stubEnv('MTA_API_URL', 'https://mta.test');
			vi.stubEnv('MTA_API_KEY', 'key');
			resolveMtaRoutingDecision.mockResolvedValue({
				kind: 'defer',
				retryAfterMs: MINUTE,
				origin: 'local',
				isUnreachable: true,
			});
			return await resolveLastMileRouting(
				context({ route: governedRoute, baseRoute: governedRoute, isMtaGoverned: true }, 'org-1'),
				{ ...input, startedAt: NOW - ageMs }
			);
		}

		it('holds the send as our own outage rather than spending an attempt', async () => {
			expect(await unreachableAt(0)).toEqual({
				kind: 'defer',
				retryAfterMs: MINUTE,
				hold: 'mta_unreachable',
				origin: 'local',
			});
		});

		it.each([
			{ ageMs: 0, retryAfterMs: MINUTE },
			{ ageMs: 3 * MINUTE, retryAfterMs: 3 * MINUTE },
			{ ageMs: 30 * MINUTE, retryAfterMs: 10 * MINUTE },
			{ ageMs: 3 * 24 * 60 * MINUTE, retryAfterMs: 10 * MINUTE },
		])('waits $retryAfterMs ms once the send is $ageMs ms old', async ({ ageMs, retryAfterMs }) => {
			expect(await unreachableAt(ageMs)).toMatchObject({ retryAfterMs });
		});

		it('keeps an MTA that answered “defer” on the attempt budget', async () => {
			vi.stubEnv('MTA_API_URL', 'https://mta.test');
			vi.stubEnv('MTA_API_KEY', 'key');
			resolveMtaRoutingDecision.mockResolvedValue({
				kind: 'defer',
				retryAfterMs: 30_000,
				origin: 'governed',
			});
			const result = await resolveLastMileRouting(
				context({ route: governedRoute, baseRoute: governedRoute, isMtaGoverned: true }, 'org-1'),
				input
			);
			expect(result).toMatchObject({ kind: 'defer', retryAfterMs: 30_000 });
			expect(result).not.toHaveProperty('hold');
		});
	});

	/**
	 * WHOSE FACT THE DEFERRAL IS (`LastMileRoutingDeferred.origin`).
	 *
	 * Gate 2 halts a cell at 25%: share to the floor, cooldown, graduation pin
	 * revoked. A decision endpoint we cannot reach defers every message in the
	 * window on OUR side, and a fortnight of penalty for that is not a
	 * measurement — `delivery/deferralOutcome.ts` counts only `governed`.
	 */
	describe('a deferral says whose fact it is', () => {
		const governedRoute = { providerType: 'mta' as const, source: 'org_config' as const };

		it('marks an unconfigured MTA decision endpoint as this deployment’s own fault', async () => {
			vi.stubEnv('MTA_API_URL', '');
			expect(
				await resolveLastMileRouting(
					context({ route: governedRoute, baseRoute: governedRoute, isMtaGoverned: true }, 'org-1'),
					input
				)
			).toMatchObject({ kind: 'defer', origin: 'local' });
			expect(resolveMtaRoutingDecision).not.toHaveBeenCalled();
		});

		it.each(['governed', 'local'] as const)(
			'carries the adapter’s %s verdict rather than re-deriving it',
			async (origin) => {
				vi.stubEnv('MTA_API_URL', 'https://mta.test');
				vi.stubEnv('MTA_API_KEY', 'key');
				resolveMtaRoutingDecision.mockResolvedValue({
					kind: 'defer',
					retryAfterMs: 30_000,
					origin,
				});
				expect(
					await resolveLastMileRouting(
						context(
							{ route: governedRoute, baseRoute: governedRoute, isMtaGoverned: true },
							'org-1'
						),
						input
					)
				).toMatchObject({ kind: 'defer', retryAfterMs: 30_000, origin });
			}
		);

		it('calls an open breaker with nowhere to overflow to governance', async () => {
			vi.stubEnv('MTA_API_URL', 'https://mta.test');
			vi.stubEnv('MTA_API_KEY', 'key');
			resolveMtaRoutingDecision.mockResolvedValue({ kind: 'relay', reason: 'provider_breaker' });
			// The relay route resolves to nothing usable, so the own arm was refused
			// on evidence about this identity and there is no second arm to catch it —
			// pressure on THIS identity, which is what gate 2 exists to see.
			expect(
				await resolveLastMileRouting(
					context(
						{ route: governedRoute, baseRoute: governedRoute, isMtaGoverned: true },
						{ route: null }
					),
					input
				)
			).toMatchObject({ kind: 'defer', hold: 'routing_policy', origin: 'governed' });
		});

		/**
		 * THE STANDALONE TWIN'S OWN CAP IS NOT A RECEIVER'S 4xx. A deployment with
		 * no relay has nowhere to put warm-up overflow, so every over-cap message in
		 * the window would defer; counted, one such window past the 200-send floor
		 * crosses gate 2's 25% halt line and takes the cell's share to the floor
		 * with its graduation pin revoked — for a schedule WE set. The warming cap
		 * has its own actuator.
		 */
		it('calls warm-up overflow with no relay this deployment’s own schedule', async () => {
			vi.stubEnv('MTA_API_URL', 'https://mta.test');
			vi.stubEnv('MTA_API_KEY', 'key');
			resolveMtaRoutingDecision.mockResolvedValue({ kind: 'relay', reason: 'warmup_overflow' });
			expect(
				await resolveLastMileRouting(
					context(
						{ route: governedRoute, baseRoute: governedRoute, isMtaGoverned: true },
						{ route: null }
					),
					input
				)
			).toMatchObject({ kind: 'defer', hold: 'routing_policy', origin: 'local' });
		});

		it('calls an unverified relay identity our own configuration', async () => {
			vi.stubEnv('MTA_API_URL', 'https://mta.test');
			vi.stubEnv('MTA_API_KEY', 'key');
			resolveMtaRoutingDecision.mockResolvedValue({ kind: 'relay', reason: 'warmup_overflow' });
			expect(
				await resolveLastMileRouting(
					context(
						{ route: governedRoute, baseRoute: governedRoute, isMtaGoverned: true },
						{ route: null, deferralCode: 'RELAY_IDENTITY_UNVERIFIED' }
					),
					input
				)
			).toMatchObject({ kind: 'defer', hold: 'routing_policy', origin: 'local' });
		});
	});

	// Every `kind: 'ready'` return has to carry the relay return-path verdict:
	// `governedDispatch` reads it straight off the routing result, so a branch
	// that forgets it silently sends without our VERP envelope sender and the
	// relay arm's bounces become invisible (plan G-08).
	describe('the relay return-path verdict survives every ready route', () => {
		it('carries it on an external-only relay route', async () => {
			const route = { providerType: 'smtp' as const, source: 'org_config' as const };
			expect(
				await resolveLastMileRouting(
					context(
						{
							route,
							baseRoute: route,
							isMtaGoverned: false,
							relayReturnPathHost: 'bounces.example.com',
						},
						'org-1'
					),
					input
				)
			).toMatchObject({
				kind: 'ready',
				providerKind: 'smtp',
				relayReturnPathHost: 'bounces.example.com',
			});
		});

		it('carries it on a Convex deliverability-fallback route', async () => {
			const route = {
				providerType: 'smtp' as const,
				source: 'deliverability_fallback' as const,
				deliverabilityReason: 'dnsbl_listed' as const,
			};
			const baseRoute = { providerType: 'mta' as const, source: 'org_config' as const };
			expect(
				await resolveLastMileRouting(
					context(
						{ route, baseRoute, isMtaGoverned: true, relayReturnPathHost: 'bounces.example.com' },
						'org-1'
					),
					input
				)
			).toMatchObject({
				kind: 'ready',
				providerKind: 'smtp',
				relayReturnPathHost: 'bounces.example.com',
			});
		});

		// THE route that carries most relay traffic during a ramp: the MTA
		// declines the message for warm-up overflow (or an open breaker) and the
		// relay absorbs it. It is resolved AFTER the routing plan, which is
		// exactly why it was the branch that lost the flag.
		it.each(['warmup_overflow', 'provider_breaker'] as const)(
			'carries it on the %s relay fallback the MTA hands off to',
			async (reason) => {
				vi.stubEnv('MTA_API_URL', 'https://mta.test');
				vi.stubEnv('MTA_API_KEY', 'key');
				resolveMtaRoutingDecision.mockResolvedValue({ kind: 'relay', reason });
				const baseRoute = {
					providerType: 'mta' as const,
					source: 'org_config' as const,
				};
				const relayRoute = { providerType: 'smtp' as const, source: 'org_config' as const };
				const result = await resolveLastMileRouting(
					context(
						{
							route: baseRoute,
							baseRoute,
							isMtaGoverned: true,
							relayReturnPathHost: 'bounces.example.com',
						},
						{ route: relayRoute }
					),
					input
				);
				expect(result).toMatchObject({
					kind: 'ready',
					providerKind: 'smtp',
					route: relayRoute,
					relayReturnPathHost: 'bounces.example.com',
				});
			}
		);

		// An unproven / unprobed / absent relay is a SUPPORTED configuration.
		// The overflow route still sends — it just does not stamp.
		it('carries an unproven verdict through the overflow fallback without blocking', async () => {
			vi.stubEnv('MTA_API_URL', 'https://mta.test');
			vi.stubEnv('MTA_API_KEY', 'key');
			resolveMtaRoutingDecision.mockResolvedValue({ kind: 'relay', reason: 'warmup_overflow' });
			const baseRoute = {
				providerType: 'mta' as const,
				source: 'org_config' as const,
			};
			const relayRoute = { providerType: 'smtp' as const, source: 'org_config' as const };
			expect(
				await resolveLastMileRouting(
					context(
						{
							route: baseRoute,
							baseRoute,
							isMtaGoverned: true,
							relayReturnPathHost: undefined,
						},
						{ route: relayRoute }
					),
					input
				)
			).toMatchObject({
				kind: 'ready',
				providerKind: 'smtp',
				relayReturnPathHost: undefined,
			});
		});
	});

	// An acceptance-unknown retry may be racing an MTA job that was actually
	// committed. Only the owned-MTA path deduplicates it (on the reused
	// workAttemptId); a relay carries no idempotency key at all, so relaying
	// here delivers a second copy to the recipient.
	describe('acceptance reconciliation never leaves the owned MTA path', () => {
		const reconciling = { ...input, mtaReconciliation: true };

		it.each(['ses', 'resend', 'smtp'] as const)(
			'defers an external-only %s deployment',
			async (providerType) => {
				const route = { providerType, source: 'org_config' as const };
				expect(
					await resolveLastMileRouting(
						context({ route, baseRoute: route, isMtaGoverned: false }, 'org-1'),
						reconciling
					)
				).toMatchObject({ kind: 'defer' });
			}
		);

		it.each(['ip_quarantined', 'dnsbl_listed', 'persistent_defers'] as const)(
			'defers a Convex %s snapshot fallback instead of relaying',
			async (deliverabilityReason) => {
				const route = {
					providerType: 'ses' as const,
					source: 'deliverability_fallback' as const,
					deliverabilityReason,
				};
				const baseRoute = { providerType: 'mta' as const, source: 'org_config' as const };
				expect(
					await resolveLastMileRouting(
						context({ route, baseRoute, isMtaGoverned: true }, 'org-1'),
						reconciling
					)
				).toMatchObject({ kind: 'defer' });
				expect(resolveMtaRoutingDecision).not.toHaveBeenCalled();
			}
		);

		it('defers relay hysteresis on an open breaker instead of relaying', async () => {
			vi.stubEnv('MTA_API_URL', 'https://mta.test');
			vi.stubEnv('MTA_API_KEY', 'key');
			resolveMtaRoutingDecision.mockResolvedValue({
				kind: 'mta',
				leaseToken: 'lease-unused',
				isProviderProbe: false,
				isGlobalProbe: false,
			});
			const route = {
				providerType: 'ses' as const,
				source: 'deliverability_fallback' as const,
				deliverabilityReason: 'breaker_open' as const,
			};
			const baseRoute = { providerType: 'mta' as const, source: 'org_config' as const };
			expect(
				await resolveLastMileRouting(
					context({ route, baseRoute, isMtaGoverned: true }, 'org-1'),
					reconciling
				)
			).toMatchObject({ kind: 'defer' });
		});

		it('still allows the owned MTA route that can deduplicate the attempt', async () => {
			vi.stubEnv('MTA_API_URL', 'https://mta.test');
			vi.stubEnv('MTA_API_KEY', 'key');
			resolveMtaRoutingDecision.mockResolvedValue({
				kind: 'mta',
				leaseToken: 'lease-1',
				isProviderProbe: false,
				isGlobalProbe: false,
			});
			const baseRoute = { providerType: 'mta' as const, source: 'org_config' as const };
			expect(
				await resolveLastMileRouting(
					context({ route: baseRoute, baseRoute, isMtaGoverned: true }, 'org-1'),
					reconciling
				)
			).toMatchObject({ kind: 'ready', providerKind: 'mta', routingLease: 'lease-1' });
		});
	});
});
