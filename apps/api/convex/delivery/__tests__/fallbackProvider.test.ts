import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, internal } from '../../_generated/api';
import type { Doc } from '../../_generated/dataModel';
import { createTestDomain } from '../../__tests__/factories';
import { ADMIN, EDITOR, as, authzHarness } from '../../__tests__/queryAuthzFixtures';
import { configureSesEnv, MIDNIGHT, seedWarmingState } from '../../__tests__/preflightFixtures';
import { loadSendRouteFacts, selectRouteFromFacts } from '../../lib/sendProviders/route';
import { withFallback, withoutFallback } from '../fallbackProvider';

type Route = Pick<
	Doc<'providerRoutes'>,
	'strategy' | 'providers' | 'ipPool' | 'deliverabilityFallback'
>;

const on = (providerType: string, weight?: number) => ({
	providerType,
	isEnabled: true,
	...(weight === undefined ? {} : { weight }),
});
const off = (providerType: string) => ({ providerType, isEnabled: false });
const fallbackTo = (relayProviderType: string, isWarmupOverflowEnabled = true) => ({
	isEnabled: true,
	relayProviderType,
	isWarmupOverflowEnabled,
});
const route = (
	strategy: Route['strategy'],
	providers: Route['providers'],
	fallback?: string
): Route => ({
	strategy,
	providers,
	...(fallback ? { deliverabilityFallback: fallbackTo(fallback) } : {}),
});
const READY = { isOwnServerReady: true, defaultProvider: 'mta' };

describe('choosing a fallback, route by route', () => {
	const applied = (stored: Route | null, facts = READY) => {
		const change = withFallback(stored, 'ses', facts);
		return 'route' in change ? change.route : change.skip;
	};

	it('starts at our own server where there is no route yet', () => {
		// Not a failover route: that one stays away from our server after a few failures.
		expect(applied(null)).toEqual(route('single', [on('mta'), on('ses')], 'ses'));
	});

	it('does not move mail that goes to another provider by default', () => {
		expect(applied(null, { ...READY, defaultProvider: 'resend' })).toBe('relay_is_primary');
	});

	it.each(['single', 'priority_failover'] as const)(
		'puts the provider right behind our server on a %s route',
		(strategy) => {
			expect(applied(route(strategy, [on('mta'), on('smtp'), off('ses')]))).toEqual(
				route(strategy, [on('mta'), on('ses'), on('smtp')], 'ses')
			);
		}
	);

	it('switches the former fallback off, and keeps a provider added for failover', () => {
		const stored = route('priority_failover', [on('mta'), on('resend'), on('smtp')], 'resend');
		expect(applied(stored)).toEqual(
			route('priority_failover', [on('mta'), on('ses'), off('resend'), on('smtp')], 'ses')
		);
	});

	it('judges the first enabled provider, not the first one listed', () => {
		expect(applied(route('priority_failover', [off('smtp'), on('mta')]))).toEqual(
			route('priority_failover', [off('smtp'), on('mta'), on('ses')], 'ses')
		);
	});

	it.each(['single', 'priority_failover'] as const)(
		'leaves a %s route alone that starts at another provider',
		(strategy) => {
			expect(applied(route(strategy, [on('smtp'), on('mta')]))).toBe('relay_is_primary');
		}
	);

	it('adds nobody to a route that divides mail by weight', () => {
		expect(applied(route('workload_split', [on('mta', 80), on('smtp', 20)]))).toBe('needs_weight');
		expect(applied(route('workload_split', [on('mta', 80), on('ses')]))).toBe('needs_weight');
		const shared = [on('mta', 80), on('ses', 20)];
		expect(applied(route('workload_split', shared))).toEqual(
			route('workload_split', shared, 'ses')
		);
	});

	it('uses only the provider that a ramp already shares mail with', () => {
		expect(applied(route('adaptive_mix', [on('mta'), on('smtp'), on('ses')]))).toBe(
			'reference_differs'
		);
		const mix = [on('mta'), on('ses')];
		expect(applied(route('adaptive_mix', mix))).toEqual(route('adaptive_mix', mix, 'ses'));
	});

	it.each(['single', 'priority_failover', 'workload_split', 'adaptive_mix'] as const)(
		'needs our own server on a %s route',
		(strategy) => {
			expect(applied(route(strategy, [off('mta'), on('ses', 50)]))).toMatch(
				/no_own_server|relay_is_primary/
			);
		}
	);

	it('needs our own server to be set up', () => {
		expect(applied(null, { ...READY, isOwnServerReady: false })).toBe('no_own_server');
	});

	it('keeps the rest of the route', () => {
		const stored = { ...route('single', [on('mta')]), ipPool: 'campaign' };
		expect(applied(stored)).toMatchObject({ strategy: 'single', ipPool: 'campaign' });
	});
});

describe('removing the fallback', () => {
	it('switches off the provider that only served as the fallback', () => {
		expect(
			withoutFallback(route('priority_failover', [on('mta'), on('ses'), on('smtp')], 'ses'))
		).toEqual(route('priority_failover', [on('mta'), off('ses'), on('smtp')]));
	});

	it.each([
		route('priority_failover', [on('ses'), on('mta')], 'ses'),
		route('workload_split', [on('mta', 80), on('ses', 20)], 'ses'),
		route('adaptive_mix', [on('mta'), on('ses')], 'ses'),
	])('keeps a provider that has a part of its own ($strategy)', (stored) => {
		const { deliverabilityFallback: _removed, ...rest } = stored;
		expect(withoutFallback(stored)).toEqual(rest);
	});

	it('changes nothing where there is none', () => {
		expect(withoutFallback(route('single', [on('mta'), on('ses')]))).toBeNull();
	});
});

describe('setFallbackProvider and getSendingFlow', () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ['Date', 'setTimeout'] });
		vi.setSystemTime(MIDNIGHT + 60_000);
		vi.stubEnv('EMAIL_PROVIDER', 'mta');
		vi.stubEnv('MTA_API_URL', 'http://mta:3100');
		vi.stubEnv('MTA_API_KEY', 'test-key');
		vi.stubEnv('RESEND_API_KEY', 're_test');
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllEnvs();
		for (const key of ['AWS_SES_REGION', 'AWS_SES_ACCESS_KEY_ID', 'AWS_SES_SECRET_ACCESS_KEY']) {
			delete process.env[key];
		}
	});

	/** The harness, and the two functions called as an owner. */
	async function setUp() {
		const { t, seed } = await authzHarness();
		const admin = as(t, seed, ADMIN);
		return {
			t,
			seed,
			admin,
			setFallback: (providerType: string | null) =>
				admin.mutation(api.delivery.fallbackProvider.setFallbackProvider, { providerType }),
			flow: () => admin.query(api.delivery.sendingFlow.getSendingFlow, {}),
		};
	}

	it('sets one fallback for every message type, and takes it back', async () => {
		const { t, admin, setFallback, flow } = await setUp();
		await t.run(async (ctx) => {
			await ctx.db.insert(
				'domains',
				createTestDomain({ domain: 'example.com', status: 'verified' })
			);
		});
		expect((await flow()).streams.map((stream) => [stream.path, stream.fallback])).toEqual([
			['own', null],
			['own', null],
			['own', null],
		]);

		expect(await setFallback('resend')).toEqual({
			applied: ['transactional', 'campaign', 'automation'],
			skipped: [],
		});
		const set = await flow();
		expect(set.streams.map((stream) => stream.fallback)).toEqual(
			Array.from({ length: 3 }, () => ({
				kind: 'resend',
				label: 'Resend',
				state: 'domain_unconfirmed',
				takesOverflow: true,
			}))
		);
		expect(set.relays).toMatchObject([
			{ kind: 'resend', isConfirmable: true, domains: [{ domain: 'example.com', isReady: false }] },
		]);

		await admin.mutation(api.domains.relayConfirmation.confirmRelayDomain, {
			domainId: set.relays[0]!.domains[0]!.domainId,
			providerType: 'resend',
			isConfirmed: true,
		});
		expect((await flow()).streams[0]?.fallback?.state).toBe('limits_unknown');
		await t.run((ctx) =>
			ctx.db.insert('relayLimits', {
				providerType: 'resend',
				operator: { maxPer24Hours: 100, updatedAt: MIDNIGHT, updatedBy: 'admin-1' },
			})
		);
		expect((await flow()).streams[0]?.fallback?.state).toBe('ready');

		await setFallback(null);
		const cleared = await flow();
		expect(cleared.streams.every((stream) => stream.fallback === null)).toBe(true);
		expect(cleared.relays).toEqual([]);
		const actions = await t.run(async (ctx) =>
			(await ctx.db.query('auditLogs').collect()).map((entry) => entry.action)
		);
		expect(
			actions.filter((action) => action === 'settings.fallback_provider_updated')
		).toHaveLength(2);
	});

	it('keeps sending through our own server after it failed for a moment', async () => {
		const { t, setFallback } = await setUp();
		await setFallback('resend');
		for (let i = 0; i < 5; i += 1) {
			await t.mutation(internal.lib.sendProviders.health.recordSendResult, {
				providerType: 'mta',
				success: false,
				latencyMs: 10,
			});
		}
		const route = await t.run(async (ctx) =>
			selectRouteFromFacts(await loadSendRouteFacts(ctx, 'transactional'))
		);
		expect(route).toMatchObject({ providerType: 'mta' });
	});

	it('says that there is no domain to send from yet', async () => {
		const { setFallback, flow } = await setUp();
		await setFallback('resend');
		expect((await flow()).streams[0]?.fallback?.state).toBe('no_domain');
	});

	it('finds the verified domain behind many that are not', async () => {
		const { t, setFallback, flow } = await setUp();
		await t.run(async (ctx) => {
			for (let i = 0; i < 100; i += 1) {
				await ctx.db.insert(
					'domains',
					createTestDomain({ domain: `open-${i}.example.com`, status: 'pending' })
				);
			}
			await ctx.db.insert(
				'domains',
				createTestDomain({ domain: 'example.com', status: 'verified' })
			);
		});
		await setFallback('resend');
		expect((await flow()).relays[0]?.domains.map(({ domain }) => domain)).toEqual(['example.com']);
	});

	it('repeats whether our server allowed mail to leave elsewhere while it is away', async () => {
		const { t, flow } = await setUp();
		expect((await flow()).ownServer.isRelayAllowed).toBe(false);
		await t.run((ctx) =>
			ctx.db.insert('instanceCounters', {
				key: 'relaySafety',
				relaySafety: { isRelayAllowed: true, observedAt: MIDNIGHT },
				updatedAt: MIDNIGHT,
			})
		);
		expect((await flow()).ownServer.isRelayAllowed).toBe(true);
	});

	it('says that campaigns used up the provider, although a second domain is not set up', async () => {
		const { t, setFallback, flow } = await setUp();
		await t.run(async (ctx) => {
			for (const [domain, confirmedRelayKinds] of [
				['example.com', ['resend']],
				['second.example.com', []],
			] as const) {
				await ctx.db.insert('domains', {
					...createTestDomain({ domain, status: 'verified' }),
					confirmedRelayKinds: [...confirmedRelayKinds],
				});
			}
			await ctx.db.insert('relayLimits', {
				providerType: 'resend',
				operator: { maxPer24Hours: 1, updatedAt: MIDNIGHT, updatedBy: 'admin-1' },
			});
		});
		await t.mutation(internal.lib.sendProviders.health.recordSendResult, {
			providerType: 'resend',
			success: true,
			latencyMs: 10,
		});
		await setFallback('resend');
		expect((await flow()).streams.map(({ fallback }) => fallback?.state)).toEqual([
			'domain_unconfirmed',
			'quota_used',
			'domain_unconfirmed',
		]);
	});

	it('names the message types it leaves alone', async () => {
		const { t, setFallback, flow } = await setUp();
		await t.run((ctx) =>
			ctx.db.insert('providerRoutes', {
				messageType: 'transactional',
				...route('single', [on('resend'), on('mta')]),
				createdAt: MIDNIGHT,
				updatedAt: MIDNIGHT,
			})
		);
		expect(await setFallback('resend')).toEqual({
			applied: ['campaign', 'automation'],
			skipped: [{ messageType: 'transactional', reason: 'relay_is_primary' }],
		});
		expect((await flow()).streams[0]).toMatchObject({ path: 'relay', providers: ['Resend'] });
	});

	it('writes nothing when it fits nowhere, or when the provider is not connected', async () => {
		const { t, setFallback } = await setUp();
		vi.stubEnv('EMAIL_PROVIDER', 'resend');
		await expect(setFallback('resend')).rejects.toThrow(/already goes to another provider/);
		vi.stubEnv('EMAIL_PROVIDER', 'mta');
		await expect(setFallback('ses')).rejects.toThrow(/Connect this delivery provider/);
		await expect(setFallback('mta')).rejects.toThrow(/Connect this delivery provider/);
		expect(await t.run((ctx) => ctx.db.query('providerRoutes').collect())).toEqual([]);
	});

	it('does not touch a provider on the route that is not usable right now', async () => {
		const { t, setFallback } = await setUp();
		await t.run((ctx) =>
			ctx.db.insert('providerRoutes', {
				messageType: 'campaign',
				...route('priority_failover', [on('mta'), on('ses')]),
				createdAt: MIDNIGHT,
				updatedAt: MIDNIGHT,
			})
		);
		await setFallback('resend');
		const stored = await t.run((ctx) =>
			ctx.db
				.query('providerRoutes')
				.withIndex('by_message_type', (q) => q.eq('messageType', 'campaign'))
				.first()
		);
		expect(stored?.providers).toEqual([on('mta'), on('resend'), on('ses')]);
	});

	it('shows how far the warm-up of our own server is', async () => {
		const { t, flow } = await setUp();
		await seedWarmingState(t, { totalSentToday: 20, syncedAt: MIDNIGHT });
		configureSesEnv();
		const { ownServer, candidates } = await flow();
		expect(ownServer).toMatchObject({
			state: 'warming',
			warmup: { day: 1, days: 30, sentToday: 20, capToday: 50, isHalted: false },
		});
		expect(candidates.map(({ kind }) => kind)).toEqual(expect.arrayContaining(['resend', 'ses']));
		expect(candidates.map(({ kind }) => kind)).not.toContain('mta');
	});

	it('is for owners and admins only', async () => {
		const { t, seed } = await setUp();
		const editor = as(t, seed, EDITOR);
		await expect(
			editor.mutation(api.delivery.fallbackProvider.setFallbackProvider, { providerType: null })
		).rejects.toThrow();
		await expect(editor.query(api.delivery.sendingFlow.getSendingFlow, {})).rejects.toThrow();
	});
});
