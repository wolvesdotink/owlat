/**
 * ONE PROJECTION, ONE POPULATION, ONE ANSWER — with the pace dial applied.
 *
 * Three consumers read the campaign warming projection and all three have to
 * agree, because they are three views of one fact: the BINDING capacity
 * pre-flight (which refuses a send it can prove will not finish inside the
 * retention horizon), the multi-day walker's day budget (which actually meters
 * the send), and the operator-facing send estimate.
 *
 * Dialing only the walker breaks that in the UNSAFE direction: a retreated dial
 * makes the walk take several times as many days as the pre-flight sized it for,
 * so a plan the gate blessed expires at its tail — precisely the failure the
 * multi-day plan exists to prevent. This suite asserts they cannot diverge.
 *
 * The dial's RETREAT half is what reaches this projection by design (see
 * `applyPaceToCapacityByDay`), so the fixtures retreat it.
 */

import { convexTest } from 'convex-test';
import { describe, expect, it, vi } from 'vitest';
import schema from '../schema';
import { internal } from '../_generated/api';
import { modules } from './testModules';
import { loadPacedWarmingCapacity } from '../delivery/pacedWarmingCapacity';
import { loadWarmingCapacity } from '../delivery/warmingCapacity';
import { buildCapacitySchedule } from '../campaigns/capacityPlan';
import { PACE_AIMD } from '../delivery/ramp/paceConfig';
import { DESTINATION_PROVIDER_KEYS } from '@owlat/shared/deliverabilityRouting';
import type { StoredAudience } from '../campaigns/audience';
import type { Doc, Id } from '../_generated/dataModel';
import type * as SessionOrganizationModule from '../lib/sessionOrganization';

vi.mock('../lib/sessionOrganization', async (importOriginal) => {
	const actual = await importOriginal<typeof SessionOrganizationModule>();
	return {
		...actual,
		getSingletonOrganizationId: vi.fn().mockResolvedValue('org_paced_capacity'),
	};
});

const ORG = 'org_paced_capacity';
const DAILY_CAP = 400;

type Harness = ReturnType<typeof convexTest>;

async function seedWarming(t: Harness): Promise<void> {
	const now = Date.now();
	await t.run(async (ctx) => {
		await ctx.db.insert('warmingState', {
			phase: 'ramp',
			totalDailyCap: DAILY_CAP,
			totalSentToday: 0,
			ipCount: 1,
			ips: [
				{
					ip: '203.0.113.10',
					phase: 'ramp',
					currentDay: 1,
					dailyCap: DAILY_CAP,
					sentToday: 0,
					bounceRate: 0,
					deferralRate: 0,
					pool: 'campaign',
					active: true,
				},
			],
			syncedAt: now,
		});
	});
}

/**
 * A retreated dial on every campaign cell — the half that reaches production.
 *
 * Iterates the WHOLE taxonomy, not a copy of it: a sixth destination
 * provider has to be seeded and asserted here too, rather than leaving its
 * paced-capacity path silently unexercised while the suite stays green.
 */
async function seedRetreatedDial(t: Harness, multiplier: number): Promise<void> {
	const now = Date.now();
	await t.run(async (ctx) => {
		for (const destinationProvider of DESTINATION_PROVIDER_KEYS) {
			await ctx.db.insert('deliverabilityRouteStates', {
				organizationId: ORG,
				destinationProvider,
				stream: 'campaign' as const,
				isFallbackActive: false,
				signals: [],
				paceMultiplier: multiplier,
				snapshotGeneratedAt: now,
				expiresAt: now + 24 * 60 * 60 * 1000,
				updatedAt: now,
			});
		}
	});
}

/** A topic audience the walker's capacity query accepts. */
async function seedAudience(t: Harness): Promise<StoredAudience> {
	const now = Date.now();
	const topicId = await t.run(async (ctx) => {
		return await ctx.db.insert('topics', {
			name: 'paced',
			requireDoubleOptIn: false,
			createdAt: now,
			updatedAt: now,
		});
	});
	return { kind: 'topic', topicId: topicId as Id<'topics'> };
}

describe('the pace dial reaches every campaign-facing consumer, or none', () => {
	it('the walker reads exactly the projection the shared loader derives', async () => {
		const t = convexTest(schema, modules);
		await seedWarming(t);
		await seedRetreatedDial(t, PACE_AIMD.multiplierFloor);
		const audience = await seedAudience(t);

		const shared = await t.run(
			async (ctx) => await loadPacedWarmingCapacity(ctx, { now: Date.now() })
		);
		const walker = await t.query(internal.campaigns.sendPlanQueries.getSendPlanCapacity, {
			audience,
			countAudienceSize: false,
		});

		expect(shared).not.toBeNull();
		expect(walker.capacityByDay).toEqual(shared?.byDay);
	});

	// THE PROJECTION-LEVEL HALF of the agreement: the dialed projection lengthens
	// the plan, and the walker's capacity produces the same length. The BINDING
	// gate's own entry point is asserted separately, in
	// `pacedCapacityPreflight.integration.test.ts`, because "two callers of
	// `buildCapacitySchedule` agree" cannot tell you whether
	// `campaigns/capacityPreflight.ts` reads the dialed projection at all.
	it('a retreated dial lengthens the projection, and the walker reads the same one', async () => {
		const t = convexTest(schema, modules);
		await seedWarming(t);
		const audience = await seedAudience(t);
		const audienceSize = 2_000;

		const undialed = await t.run(
			async (ctx) => await loadWarmingCapacity(ctx, { now: Date.now() })
		);
		const undialedDays = buildCapacitySchedule({
			audienceSize,
			remainingCapacityByDay: undialed?.byDay ?? [],
			now: Date.now(),
		}).days;

		await seedRetreatedDial(t, PACE_AIMD.multiplierFloor);
		const dialed = await t.run(
			async (ctx) => await loadPacedWarmingCapacity(ctx, { now: Date.now() })
		);
		const walker = await t.query(internal.campaigns.sendPlanQueries.getSendPlanCapacity, {
			audience,
			countAudienceSize: false,
		});

		// ONE PROJECTION, ONE LENGTH. Both sides go through
		// `loadPacedWarmingCapacity`, so the day count derived from the shared loader
		// is the day count the walker will actually take.
		const dialedDays = buildCapacitySchedule({
			audienceSize,
			remainingCapacityByDay: dialed?.byDay ?? [],
			now: Date.now(),
		}).days;
		const walkerDays = buildCapacitySchedule({
			audienceSize,
			remainingCapacityByDay: walker.capacityByDay,
			now: Date.now(),
		}).days;
		expect(walkerDays).toBe(dialedDays);
		// And the dial genuinely moved the answer, so the assertion above is not
		// two identical undialed numbers agreeing with each other.
		expect(dialedDays).toBeGreaterThan(undialedDays);
	});

	it('BOTH halves of the projection are dialed, not just the per-day array', async () => {
		const t = convexTest(schema, modules);
		await seedWarming(t);
		await seedRetreatedDial(t, PACE_AIMD.multiplierFloor);

		const undialed = await t.run(
			async (ctx) => await loadWarmingCapacity(ctx, { now: Date.now() })
		);
		const dialed = await t.run(
			async (ctx) => await loadPacedWarmingCapacity(ctx, { now: Date.now() })
		);
		// "Fits today" and "takes four days" are two questions about one
		// population; dialing one and not the other is how they describe different
		// deployments.
		expect(dialed?.remainingToday).toBeLessThan(undialed?.remainingToday ?? 0);
		expect(dialed?.remainingToday).toBe(dialed?.byDay[0]);
	});

	it('NO dial at all leaves the projection exactly as the shipped one', async () => {
		const t = convexTest(schema, modules);
		await seedWarming(t);

		const undialed = await t.run(
			async (ctx) => await loadWarmingCapacity(ctx, { now: Date.now(), isForCampaignMail: true })
		);
		const dialed = await t.run(
			async (ctx) => await loadPacedWarmingCapacity(ctx, { now: Date.now() })
		);
		expect(dialed).toEqual(undialed);
	});

	it('no warming projection stays no projection — the dial never invents one', async () => {
		const t = convexTest(schema, modules);
		await seedRetreatedDial(t, PACE_AIMD.multiplierFloor);

		const dialed = await t.run(
			async (ctx) => await loadPacedWarmingCapacity(ctx, { now: Date.now() })
		);
		expect(dialed).toBeNull();
	});
});

/**
 * The MTA lets campaign mail use only part of an address's daily cap
 * (`bulkDailyCeiling`): the rest is kept for transactional mail. A plan that
 * counts on the whole cap promises a finish the MTA does not allow.
 */
describe('campaign mail gets its part of the daily cap', () => {
	const NOW = Date.UTC(2026, 6, 27, 12);
	const DAY = 24 * 60 * 60 * 1000;

	async function projections(
		ip: Partial<Doc<'warmingState'>['ips'][number]>,
		syncedAt = NOW
	): Promise<{ campaign: number[]; ramp: number[]; shares: unknown }> {
		const t = convexTest(schema, modules);
		await seedWarming(t);
		return await t.run(async (ctx) => {
			const row = await ctx.db.query('warmingState').first();
			await ctx.db.patch(row!._id, { syncedAt, ips: [{ ...row!.ips[0]!, ...ip }] });
			const campaign = await loadPacedWarmingCapacity(ctx, { now: NOW });
			const ramp = await loadWarmingCapacity(ctx, { now: NOW });
			return {
				campaign: campaign!.byDay.slice(0, 3),
				ramp: ramp!.byDay.slice(0, 3),
				shares: campaign!.providerShares ?? null,
			};
		});
	}

	it('on every day of the plan, and all of a small cap', async () => {
		// Schedule days 5 to 7: caps of 700, 700 and 1500.
		const later = await projections({ currentDay: 5, dailyCap: 700 });
		expect(later.campaign).toEqual([560, 560, 1200]);
		// Days 1 to 3: caps of 50, 100 and 200. Up to 125 there is nothing to keep back.
		const first = await projections({ currentDay: 1, dailyCap: 50 });
		expect(first.campaign).toEqual([50, 100, 160]);
	});

	it('leaves the ramp controller the whole cap, because it keeps its own reserve', async () => {
		const { ramp } = await projections({ currentDay: 5, dailyCap: 700 });
		expect(ramp).toEqual([700, 700, 1500]);
	});

	it.each([
		['campaign mail has used its part', { sentToday: 560, bulkSentToday: 560 }, 0],
		['transactional mail has used the kept part', { sentToday: 300, bulkSentToday: 160 }, 400],
		['transactional mail has used more than that', { sentToday: 600, bulkSentToday: 100 }, 100],
		['the MTA does not report the campaign mail', { sentToday: 600 }, 100],
	])('has the right rest of today when %s', async (_when, counts, rest) => {
		const { campaign } = await projections({ currentDay: 5, dailyCap: 700, ...counts });
		expect(campaign[0]).toBe(rest);
	});

	it('starts a new day with its whole part when the last sync is from yesterday', async () => {
		const { campaign } = await projections(
			{ currentDay: 5, dailyCap: 700, sentToday: 700, bulkSentToday: 560 },
			NOW - DAY
		);
		expect(campaign[0]).toBe(560);
	});

	it('counts what a slowed provider takes against the whole cap, as the MTA does', async () => {
		const { shares } = await projections({
			currentDay: 5,
			dailyCap: 1000,
			narrowedProviders: [
				{ provider: 'gmail', capMultiplier: 0.4 },
				// More than campaign mail may send in total, so nothing is held back for it.
				{ provider: 'yahoo', capMultiplier: 0.9 },
			],
		});
		// 400 of the 800 that campaign mail may send.
		expect(shares).toEqual({ gmail: 0.5 });
	});
});
