/**
 * Send provider health against a relay that limits us. A rate limit or a
 * used-up quota says how much an account may send, not that the provider is
 * broken: it must not turn the provider `down`, but a priority failover still
 * moves on to the next provider while nothing but limits comes back.
 *
 * And health of our own server, which has to be asked again after an outage.
 */
import { convexTest } from 'convex-test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { internal } from '../../../_generated/api';
import schema from '../../../schema';
import { modules } from '../../../__tests__/testModules';
import { loadSendRouteFacts, selectRouteFromFacts } from '../route';

const NOW = Date.UTC(2026, 10, 12, 9, 0);
const HOUR = 3_600_000;

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(NOW);
	for (const [key, value] of Object.entries({
		RESEND_API_KEY: 'resend-test',
		MTA_API_URL: 'http://mta:3100',
		MTA_API_KEY: 'test-key',
		AWS_SES_REGION: 'eu-west-1',
		AWS_SES_ACCESS_KEY_ID: 'id',
		AWS_SES_SECRET_ACCESS_KEY: 'secret',
	})) {
		vi.stubEnv(key, value);
	}
});
afterEach(() => {
	vi.unstubAllEnvs();
	vi.useRealTimers();
});

async function setup(first: 'ses' | 'mta' = 'ses') {
	const t = convexTest(schema, modules);
	await t.run((ctx) =>
		ctx.db.insert('providerRoutes', {
			messageType: 'campaign',
			strategy: 'priority_failover',
			providers: [
				{ providerType: first, isEnabled: true },
				{ providerType: 'resend', isEnabled: true },
			],
			createdAt: NOW,
			updatedAt: NOW,
		})
	);
	const record = async (outcome: 'accepted' | 'limited' | 'failed', times = 1) => {
		for (let i = 0; i < times; i++) {
			await t.mutation(internal.lib.sendProviders.health.recordSendResult, {
				providerType: first,
				success: outcome === 'accepted',
				isLimited: outcome === 'limited',
				latencyMs: 10,
			});
		}
	};
	const health = () => t.run((ctx) => ctx.db.query('providerHealth').first());
	const route = () =>
		t.run(async (ctx) => selectRouteFromFacts(await loadSendRouteFacts(ctx, 'campaign')));
	return { record, health, route };
}

describe('recordSendResult for a relay that limits us', () => {
	it('keeps the provider healthy however often it answers with a limit', async () => {
		const { record, health } = await setup();
		await record('accepted');
		await record('limited', 20);
		expect(await health()).toMatchObject({
			status: 'healthy',
			consecutiveFailures: 0,
			recentFailures: 0,
			recentSuccesses: 1,
		});
	});

	it('starts healthy when the first answer is a limit', async () => {
		const { record, health } = await setup();
		await record('limited');
		expect(await health()).toMatchObject({ status: 'healthy', successRate: 1, recentFailures: 0 });
	});

	it('still counts a real failure', async () => {
		const { record, health } = await setup();
		await record('failed', 5);
		expect(await health()).toMatchObject({ status: 'down', consecutiveFailures: 5 });
	});
});

describe('priority failover past a relay that limits us', () => {
	it('stays on the provider while only some answers are limits', async () => {
		const { record, route } = await setup();
		await record('limited', 4);
		await record('accepted');
		await record('limited', 4);
		expect(await route()).toMatchObject({ providerType: 'ses' });
	});

	it('moves on after five limits in a row, and comes back once the last one is an hour old', async () => {
		const { record, route } = await setup();
		await record('limited', 5);
		expect(await route()).toMatchObject({ providerType: 'resend' });
		vi.setSystemTime(NOW + HOUR);
		expect(await route()).toMatchObject({ providerType: 'ses' });
	});
});

describe('priority failover past a provider that failed', () => {
	it('asks our own server again five minutes after its last failure', async () => {
		const { record, route } = await setup('mta');
		await record('failed', 5);
		expect(await route()).toMatchObject({ providerType: 'resend' });
		vi.setSystemTime(NOW + 4 * 60_000);
		await record('failed');
		vi.setSystemTime(NOW + 8 * 60_000);
		expect(await route()).toMatchObject({ providerType: 'resend' });
		vi.setSystemTime(NOW + 9 * 60_000);
		expect(await route()).toMatchObject({ providerType: 'mta' });
	});

	it('does not send mail back to another provider that never recovered', async () => {
		const { record, route } = await setup();
		await record('failed', 5);
		vi.setSystemTime(NOW + 24 * HOUR);
		expect(await route()).toMatchObject({ providerType: 'resend' });
	});
});
