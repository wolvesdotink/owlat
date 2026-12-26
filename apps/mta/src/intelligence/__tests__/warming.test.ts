import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Redis from 'ioredis-mock';
import type RealRedis from 'ioredis';
import {
	getDailyCap,
	checkCap,
	recordSend,
	recordBounce,
	recordDeferral,
	initializeWarming,
	evaluateDay,
	getWarmingState,
	reserveWarmingSlot,
} from '../warming.js';
import { notifyConvex } from '../../webhooks/convexNotifier.js';
import { createTestConfig } from '../../__tests__/helpers/fixtures.js';
import {
	ADAPTIVE_WARMING_POLICY,
	getWarmingCapForDay,
	LAST_FINITE_WARMING_CAP,
} from '@owlat/shared/warming';

vi.mock('../../monitoring/logger.js', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../../webhooks/convexNotifier.js', () => ({
	notifyConvex: vi.fn().mockResolvedValue(true),
}));

describe('warming', () => {
	let redis: RealRedis;
	const ip = '10.0.0.1';
	const config = createTestConfig();
	const stateKey = `mta:warming:{warming:${ip}}:state`;
	const dailyStatsKey = `mta:warming:{warming:${ip}}:daily:2026-03-21`;
	const invalidIntegerTextRepresentations: ReadonlyArray<{
		name: string;
		value: string;
	}> = [
		{ name: 'garbage', value: 'garbage' },
		{ name: 'NaN', value: 'NaN' },
		{ name: 'positive Infinity', value: 'Infinity' },
		{ name: 'negative Infinity', value: '-Infinity' },
		{ name: 'a negative integer', value: '-1' },
		{ name: 'zero', value: '0' },
		{ name: 'a fraction', value: '1.5' },
		{ name: 'scientific notation for 100', value: '1e2' },
		{ name: 'scientific notation for 30', value: '3e1' },
		{ name: 'scientific notation for 30,000', value: '3e4' },
		{ name: 'a hexadecimal prefix for 100', value: '0x64' },
		{ name: 'a hexadecimal prefix for 30', value: '0x1e' },
		{ name: 'an explicit plus sign', value: '+1' },
		{ name: 'a leading zero', value: '01' },
		{ name: 'surrounding whitespace', value: ' 100 ' },
		{ name: 'an unsafe integer', value: String(Number.MAX_SAFE_INTEGER + 1) },
	];
	const invalidPersistedCaps: ReadonlyArray<{
		name: string;
		value: string | null;
	}> = [
		{ name: 'a missing cap', value: null },
		...invalidIntegerTextRepresentations,
		{ name: 'an above-ceiling cap', value: String(LAST_FINITE_WARMING_CAP + 1) },
	];
	const invalidPersistedDays: ReadonlyArray<{
		name: string;
		value: string | null;
	}> = [{ name: 'a missing day', value: null }, ...invalidIntegerTextRepresentations];

	async function seedInvalidPersistedCap(value: string | null, currentDay = 5): Promise<void> {
		await redis.del(stateKey);
		await initializeWarming(redis, ip);
		await redis.hset(
			stateKey,
			'currentDay',
			String(currentDay),
			'sentToday',
			'0',
			'lastEvaluatedDate',
			'',
			'phase',
			'ramp'
		);
		if (value === null) await redis.hdel(stateKey, 'dailyCap');
		else await redis.hset(stateKey, 'dailyCap', value);
	}

	async function seedInvalidPersistedDay(value: string | null): Promise<void> {
		await redis.del(stateKey);
		await initializeWarming(redis, ip);
		await redis.hset(
			stateKey,
			'dailyCap',
			'garbage',
			'sentToday',
			'0',
			'lastEvaluatedDate',
			'',
			'phase',
			'ramp'
		);
		if (value === null) await redis.hdel(stateKey, 'currentDay');
		else await redis.hset(stateKey, 'currentDay', value);
	}

	async function seedLegacyUncappedRamp(options: {
		sent: number;
		bounced: number;
		deferred?: number;
	}): Promise<void> {
		await initializeWarming(redis, ip);
		await redis.hset(
			stateKey,
			'currentDay',
			String(ADAPTIVE_WARMING_POLICY.graduation.minimumScheduleDay),
			'dailyCap',
			String(Infinity),
			'phase',
			'ramp'
		);
		await redis.hset(
			dailyStatsKey,
			'sent',
			String(options.sent),
			'bounced',
			String(options.bounced),
			'deferred',
			String(options.deferred ?? 0)
		);
	}

	beforeEach(() => {
		redis = new Redis() as unknown as RealRedis;
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-03-22T12:00:00Z'));
	});

	afterEach(async () => {
		vi.useRealTimers();
		await redis.flushall();
	});

	describe('initializeWarming', () => {
		it('sets day 1, cap 50, phase ramp', async () => {
			await initializeWarming(redis, ip);

			const state = await getWarmingState(redis, ip);
			expect(state).not.toBeNull();
			expect(state!.currentDay).toBe(1);
			expect(state!.dailyCap).toBe(50);
			expect(state!.phase).toBe('ramp');
			expect(state!.sentToday).toBe(0);
		});

		it('is idempotent (calling twice does not overwrite)', async () => {
			await initializeWarming(redis, ip);
			const firstState = await getWarmingState(redis, ip);

			// Modify state to verify it won't be overwritten
			await redis.hset(`mta:warming:{warming:${ip}}:state`, 'currentDay', '5');

			await initializeWarming(redis, ip);
			const secondState = await getWarmingState(redis, ip);
			expect(secondState!.currentDay).toBe(5);
			expect(secondState!.startedAt).toBe(firstState!.startedAt);
		});
	});

	describe('checkCap', () => {
		it('returns allowed:true and dailyCap:Infinity when no state', async () => {
			const result = await checkCap(redis, ip);
			expect(result.allowed).toBe(true);
			expect(result.dailyCap).toBe(Infinity);
		});

		it('returns allowed:true when sentToday < dailyCap', async () => {
			await initializeWarming(redis, ip);
			// sentToday = 0, dailyCap = 50
			const result = await checkCap(redis, ip);
			expect(result.allowed).toBe(true);
			expect(result.sentToday).toBe(0);
			expect(result.dailyCap).toBe(50);
		});

		it('returns allowed:false when sentToday >= dailyCap', async () => {
			await initializeWarming(redis, ip);
			// Set sentToday to cap
			await redis.hset(`mta:warming:{warming:${ip}}:state`, 'sentToday', '50');

			const result = await checkCap(redis, ip);
			expect(result.allowed).toBe(false);
			expect(result.sentToday).toBe(50);
			expect(result.dailyCap).toBe(50);
		});
	});

	describe('getDailyCap', () => {
		it('returns Infinity for graduated IP', async () => {
			await initializeWarming(redis, ip);
			await redis.hset(
				`mta:warming:{warming:${ip}}:state`,
				'phase',
				'graduated',
				'dailyCap',
				String(Infinity)
			);

			const cap = await getDailyCap(redis, ip);
			expect(cap).toBe(Infinity);
		});

		it('atomically repairs a non-graduated legacy Infinity cap', async () => {
			await seedLegacyUncappedRamp({ sent: 980, bounced: 20 });

			expect(await getDailyCap(redis, ip)).toBe(LAST_FINITE_WARMING_CAP);
			expect(await redis.hget(stateKey, 'dailyCap')).toBe(String(LAST_FINITE_WARMING_CAP));
		});
	});

	describe('persisted daily-cap normalization', () => {
		it.each(invalidPersistedCaps)(
			'repairs $name through every public state and enforcement path',
			async ({ value }) => {
				const repairedDay = 5;
				const expectedEarlyDayCap = getWarmingCapForDay(repairedDay);

				await seedInvalidPersistedCap(value);
				expect(await getDailyCap(redis, ip)).toBe(expectedEarlyDayCap);
				expect(await redis.hget(stateKey, 'dailyCap')).toBe(String(expectedEarlyDayCap));

				await seedInvalidPersistedCap(value);
				expect(await getWarmingState(redis, ip)).toMatchObject({
					currentDay: repairedDay,
					dailyCap: expectedEarlyDayCap,
					phase: 'ramp',
				});
				expect(await redis.hget(stateKey, 'dailyCap')).toBe(String(expectedEarlyDayCap));

				await seedInvalidPersistedCap(value);
				expect(await checkCap(redis, ip)).toEqual({
					allowed: true,
					sentToday: 0,
					dailyCap: expectedEarlyDayCap,
				});
				expect(await redis.hget(stateKey, 'dailyCap')).toBe(String(expectedEarlyDayCap));

				await seedInvalidPersistedCap(value);
				expect(
					await reserveWarmingSlot(redis, ip, `invalid-cap-${value ?? 'missing'}`)
				).toMatchObject({
					allowed: true,
					sentToday: 0,
					dailyCap: expectedEarlyDayCap,
					reserved: 1,
				});
				expect(await redis.hget(stateKey, 'dailyCap')).toBe(String(expectedEarlyDayCap));

				await seedInvalidPersistedCap(value);
				await redis.hset(dailyStatsKey, 'sent', '100', 'bounced', '4', 'deferred', '0');
				await evaluateDay(redis, ip, config);
				expect(await getWarmingState(redis, ip)).toMatchObject({
					currentDay: Math.floor(
						repairedDay * ADAPTIVE_WARMING_POLICY.deceleration.scheduleDayMultiplier
					),
					dailyCap: Math.floor(
						expectedEarlyDayCap * ADAPTIVE_WARMING_POLICY.deceleration.capMultiplier
					),
					phase: 'ramp',
				});
			}
		);

		it.each(invalidPersistedDays)(
			'canonicalizes $name before concurrent enforcement and advances after repair',
			async ({ value }) => {
				await seedInvalidPersistedDay(value);

				const [dailyCap, state, checked, reserved] = await Promise.all([
					getDailyCap(redis, ip),
					getWarmingState(redis, ip),
					checkCap(redis, ip),
					reserveWarmingSlot(redis, ip, `invalid-day-${value ?? 'missing'}`),
				]);

				expect(dailyCap).toBe(50);
				expect(state).toMatchObject({ currentDay: 1, dailyCap: 50, phase: 'ramp' });
				expect(checked.dailyCap).toBe(50);
				expect(reserved.dailyCap).toBe(50);
				expect(await redis.hmget(stateKey, 'currentDay', 'dailyCap')).toEqual(['1', '50']);

				await redis.hset(dailyStatsKey, 'sent', '40', 'bounced', '1', 'deferred', '0');
				await evaluateDay(redis, ip, config);

				expect(await getWarmingState(redis, ip)).toMatchObject({
					currentDay: 2,
					dailyCap: 100,
					phase: 'ramp',
				});
				expect(await redis.hmget(stateKey, 'currentDay', 'dailyCap')).toEqual(['2', '100']);
			}
		);

		it('accepts the exact positive-safe-integer upper boundary for currentDay', async () => {
			await initializeWarming(redis, ip);
			await redis.hset(
				stateKey,
				'currentDay',
				String(Number.MAX_SAFE_INTEGER),
				'dailyCap',
				'garbage'
			);

			expect(await getWarmingState(redis, ip)).toMatchObject({
				currentDay: Number.MAX_SAFE_INTEGER,
				dailyCap: LAST_FINITE_WARMING_CAP,
			});
			expect(await redis.hmget(stateKey, 'currentDay', 'dailyCap')).toEqual([
				String(Number.MAX_SAFE_INTEGER),
				String(LAST_FINITE_WARMING_CAP),
			]);
		});

		it('keeps concurrent public readers and enforcement on one repaired cap', async () => {
			await seedInvalidPersistedCap('garbage');

			const [dailyCap, state, checked, reserved] = await Promise.all([
				getDailyCap(redis, ip),
				getWarmingState(redis, ip),
				checkCap(redis, ip),
				reserveWarmingSlot(redis, ip, 'concurrent-repair'),
			]);

			expect(dailyCap).toBe(700);
			expect(state!.dailyCap).toBe(700);
			expect(checked.dailyCap).toBe(700);
			expect(reserved.dailyCap).toBe(700);
			expect(await redis.hget(stateKey, 'dailyCap')).toBe('700');
		});

		it('canonicalizes a graduated row before every public state and enforcement return', async () => {
			await initializeWarming(redis, ip);
			await redis.hset(stateKey, 'phase', 'graduated', 'currentDay', '3e1', 'dailyCap', '3e4');

			expect(await getDailyCap(redis, ip)).toBe(Infinity);
			expect(await getWarmingState(redis, ip)).toMatchObject({
				currentDay: 1,
				dailyCap: Infinity,
				phase: 'graduated',
			});
			expect((await checkCap(redis, ip)).dailyCap).toBe(Infinity);
			expect((await reserveWarmingSlot(redis, ip, 'graduated')).dailyCap).toBe(Infinity);
			expect(await redis.hmget(stateKey, 'currentDay', 'dailyCap')).toEqual(['1', 'Infinity']);
		});
	});

	describe('recordSend', () => {
		it('increments sentToday and daily stats', async () => {
			await initializeWarming(redis, ip);

			await recordSend(redis, ip);
			await recordSend(redis, ip);

			const state = await getWarmingState(redis, ip);
			expect(state!.sentToday).toBe(2);

			const dailySent = await redis.hget('mta:warming:{warming:10.0.0.1}:daily:2026-03-22', 'sent');
			expect(dailySent).toBe('2');
		});
	});

	describe('authoritative warming reservations', () => {
		it('at cap-1 grants exactly one distinct message and idempotently reuses it', async () => {
			await initializeWarming(redis, ip);
			await redis.hset(`mta:warming:{warming:${ip}}:state`, 'sentToday', '49');

			const decisions = await Promise.all(
				Array.from({ length: 10 }, (_, index) => reserveWarmingSlot(redis, ip, `message-${index}`))
			);
			expect(decisions.filter((decision) => decision.allowed)).toHaveLength(1);
			const winner = decisions.find((decision) => decision.allowed)!;
			expect((await reserveWarmingSlot(redis, ip, winner.reservation!.messageId)).allowed).toBe(
				true
			);
			expect((await reserveWarmingSlot(redis, ip, 'overflow')).allowed).toBe(false);
		});

		it('converts a delivered reservation into exactly one warming send', async () => {
			await initializeWarming(redis, ip);
			const reservation = await reserveWarmingSlot(redis, ip, 'reserved-message');
			expect(reservation.allowed).toBe(true);

			await recordSend(redis, ip, reservation.reservation);
			await recordSend(redis, ip, reservation.reservation);
			expect((await getWarmingState(redis, ip))!.sentToday).toBe(1);
			// The provider outcome is idempotent at the reservation boundary.
			expect(
				await redis.zscore(
					'mta:warming:{warming:10.0.0.1}:reservations:2026-03-22',
					'reserved-message'
				)
			).toBeNull();
		});

		it('reclaims an expired reservation without changing sent counters', async () => {
			await initializeWarming(redis, ip);
			await redis.hset(`mta:warming:{warming:${ip}}:state`, 'sentToday', '49');
			expect((await reserveWarmingSlot(redis, ip, 'expired')).allowed).toBe(true);
			vi.advanceTimersByTime(7 * 24 * 60 * 60 * 1000 + 1);
			expect((await reserveWarmingSlot(redis, ip, 'replacement')).allowed).toBe(true);
			expect((await getWarmingState(redis, ip))!.sentToday).toBe(0);
		});

		it('does not release owned capacity after a failed or ambiguous network outcome', async () => {
			await initializeWarming(redis, ip);
			await reserveWarmingSlot(redis, ip, 'uncertain');
			await recordDeferral(redis, ip);
			await recordBounce(redis, ip);
			expect(
				await redis.zscore('mta:warming:{warming:10.0.0.1}:reservations:2026-03-22', 'uncertain')
			).not.toBeNull();
			expect((await getWarmingState(redis, ip))!.sentToday).toBe(0);
		});
	});

	describe('evaluateDay', () => {
		it('skips when no sends', async () => {
			await initializeWarming(redis, ip);

			await evaluateDay(redis, ip, config);

			const state = await getWarmingState(redis, ip);
			// Should remain unchanged
			expect(state!.currentDay).toBe(1);
			expect(state!.dailyCap).toBe(50);
		});

		it('skips when graduated', async () => {
			await initializeWarming(redis, ip);
			await redis.hset(
				`mta:warming:{warming:${ip}}:state`,
				'phase',
				'graduated',
				'dailyCap',
				String(Infinity)
			);

			// Record some sends in daily stats
			await redis.hset(
				'mta:warming:{warming:10.0.0.1}:daily:2026-03-21',
				'sent',
				'100',
				'bounced',
				'50'
			);

			await evaluateDay(redis, ip, config);

			const state = await getWarmingState(redis, ip);
			expect(state!.phase).toBe('graduated');
		});

		it('HALT: bounce>8% sets phase to plateau', async () => {
			await initializeWarming(redis, ip);
			await redis.hset(`mta:warming:{warming:${ip}}:state`, 'dailyCap', '100');

			// 100 sent, 20 bounced: 20 of 120 attempts = 17% > 8%
			await redis.hset(
				'mta:warming:{warming:10.0.0.1}:daily:2026-03-21',
				'sent',
				'100',
				'bounced',
				'20'
			);

			await evaluateDay(redis, ip, config);

			const state = await getWarmingState(redis, ip);
			expect(state!.phase).toBe('plateau');
		});

		it('DECELERATE: bounce 4% reduces cap by 0.7x', async () => {
			await initializeWarming(redis, ip);
			await redis.hset(`mta:warming:{warming:${ip}}:state`, 'dailyCap', '200', 'currentDay', '5');

			// 100 sent, 4 bounced: 4 of 104 attempts = 3.8% > 3%
			await redis.hset(
				'mta:warming:{warming:10.0.0.1}:daily:2026-03-21',
				'sent',
				'100',
				'bounced',
				'4'
			);

			await evaluateDay(redis, ip, config);

			const state = await getWarmingState(redis, ip);
			expect(state!.dailyCap).toBe(Math.max(50, Math.floor(200 * 0.7)));
			expect(state!.phase).toBe('ramp');
		});

		it('ACCELERATE: bounce<1%, defer<5%, usage>80% increases day by 1.5x', async () => {
			await initializeWarming(redis, ip);
			await redis.hset(`mta:warming:{warming:${ip}}:state`, 'dailyCap', '200', 'currentDay', '5');

			// 180 sent out of 200 cap = 90% usage, 0 bounces, 0 defers
			await redis.hset(
				'mta:warming:{warming:10.0.0.1}:daily:2026-03-21',
				'sent',
				'180',
				'bounced',
				'0',
				'deferred',
				'0'
			);

			await evaluateDay(redis, ip, config);

			const state = await getWarmingState(redis, ip);
			// day 5 * 1.5 = 7.5 → floor(7.5) = 7
			expect(state!.currentDay).toBe(7);
		});

		it('ACCELERATE: a clean, fully used first day advances instead of stalling at day 1', async () => {
			await initializeWarming(redis, ip);
			await redis.hset(
				'mta:warming:{warming:10.0.0.1}:daily:2026-03-21',
				'sent',
				'50',
				'bounced',
				'0',
				'deferred',
				'0'
			);

			await evaluateDay(redis, ip, config);

			const state = await getWarmingState(redis, ip);
			expect(state!.currentDay).toBe(2);
			expect(state!.dailyCap).toBe(getWarmingCapForDay(2));
		});

		it('NORMAL: advances day by 1', async () => {
			await initializeWarming(redis, ip);
			await redis.hset(`mta:warming:{warming:${ip}}:state`, 'dailyCap', '200', 'currentDay', '5');

			// 100 sent, 2 bounced = 2% (between 1% and 3%), 0 deferred
			// This doesn't hit accelerate (bounce >=1%) or decelerate (bounce <=3%)
			await redis.hset(
				'mta:warming:{warming:10.0.0.1}:daily:2026-03-21',
				'sent',
				'100',
				'bounced',
				'2',
				'deferred',
				'0'
			);

			await evaluateDay(redis, ip, config);

			const state = await getWarmingState(redis, ip);
			expect(state!.currentDay).toBe(6);
		});

		it('GRADUATION: day>=30, bounce<2% sets phase graduated and cap Infinity', async () => {
			await initializeWarming(redis, ip);
			await redis.hset(
				`mta:warming:{warming:${ip}}:state`,
				'dailyCap',
				'30000',
				'currentDay',
				'30'
			);

			// 1000 sent, 5 bounced = 0.5% < 2%
			await redis.hset(
				'mta:warming:{warming:10.0.0.1}:daily:2026-03-21',
				'sent',
				'1000',
				'bounced',
				'5',
				'deferred',
				'0'
			);

			await evaluateDay(redis, ip, config);

			const state = await getWarmingState(redis, ip);
			expect(state!.phase).toBe('graduated');
			expect(state!.dailyCap).toBe(Infinity);
		});

		it('keeps the last finite cap at the exclusive 2% graduation boundary', async () => {
			await initializeWarming(redis, ip);
			const lastFiniteCap = getWarmingCapForDay(
				ADAPTIVE_WARMING_POLICY.graduation.minimumScheduleDay - 1
			);
			await redis.hset(
				`mta:warming:{warming:${ip}}:state`,
				'dailyCap',
				String(lastFiniteCap),
				'currentDay',
				String(ADAPTIVE_WARMING_POLICY.graduation.minimumScheduleDay - 1)
			);
			await redis.hset(
				'mta:warming:{warming:10.0.0.1}:daily:2026-03-21',
				'sent',
				'980',
				'bounced',
				'20',
				'deferred',
				'0'
			);

			await evaluateDay(redis, ip, config);

			const state = await getWarmingState(redis, ip);
			expect(state!.currentDay).toBe(ADAPTIVE_WARMING_POLICY.graduation.minimumScheduleDay);
			expect(state!.phase).toBe('ramp');
			expect(state!.dailyCap).toBe(lastFiniteCap);
			expect(Number.isFinite(state!.dailyCap)).toBe(true);
		});

		it('repairs a legacy day-30 Infinity row at the exclusive 2% boundary', async () => {
			await seedLegacyUncappedRamp({ sent: 980, bounced: 20 });

			await evaluateDay(redis, ip, config);

			const state = await getWarmingState(redis, ip);
			expect(state).toMatchObject({
				currentDay: ADAPTIVE_WARMING_POLICY.graduation.minimumScheduleDay + 1,
				phase: 'ramp',
				dailyCap: LAST_FINITE_WARMING_CAP,
			});
			expect(await redis.hget(stateKey, 'dailyCap')).toBe(String(LAST_FINITE_WARMING_CAP));

			await redis.hset(stateKey, 'sentToday', String(LAST_FINITE_WARMING_CAP));
			expect(await checkCap(redis, ip)).toEqual({
				allowed: false,
				sentToday: LAST_FINITE_WARMING_CAP,
				dailyCap: LAST_FINITE_WARMING_CAP,
			});
		});

		it('repairs a legacy day-30 Infinity row before a critical halt', async () => {
			await seedLegacyUncappedRamp({ sent: 1000, bounced: 100 });

			await evaluateDay(redis, ip, config);

			expect(await getWarmingState(redis, ip)).toMatchObject({
				currentDay: 15,
				phase: 'plateau',
				dailyCap: getWarmingCapForDay(15),
			});
		});

		it('keeps a repaired legacy row finite on the following evaluation', async () => {
			await seedLegacyUncappedRamp({ sent: 980, bounced: 20 });
			await evaluateDay(redis, ip, config);

			vi.setSystemTime(new Date('2026-03-23T12:00:00Z'));
			await redis.hset(
				'mta:warming:{warming:10.0.0.1}:daily:2026-03-22',
				'sent',
				'1000',
				'bounced',
				'40',
				'deferred',
				'0'
			);
			await evaluateDay(redis, ip, config);

			const state = await getWarmingState(redis, ip);
			expect(state!.phase).toBe('ramp');
			expect(state!.dailyCap).toBe(
				Math.floor(LAST_FINITE_WARMING_CAP * ADAPTIVE_WARMING_POLICY.deceleration.capMultiplier)
			);
			expect(Number.isFinite(state!.dailyCap)).toBe(true);
			await redis.hset(
				stateKey,
				'sentToday',
				String(state!.dailyCap),
				'sentTodayReset',
				'2026-03-23'
			);
			expect(await checkCap(redis, ip)).toMatchObject({
				allowed: false,
				dailyCap: state!.dailyCap,
			});
		});

		it('still graduates a healthy legacy day-30 Infinity row', async () => {
			await seedLegacyUncappedRamp({ sent: 1000, bounced: 5 });

			await evaluateDay(redis, ip, config);

			expect(await getWarmingState(redis, ip)).toMatchObject({
				phase: 'graduated',
				dailyCap: Infinity,
			});
			expect(await checkCap(redis, ip)).toEqual({
				allowed: true,
				sentToday: 0,
				dailyCap: Infinity,
			});
		});
	});

	describe('evaluateDay per-UTC-day idempotency', () => {
		it('advances currentDay by AT MOST 1 across 24 hourly calls in the same UTC date', async () => {
			// This is the regression for the audited bug: before the guard, a
			// clean IP graduated the whole 30-day schedule in ~30 hourly cron
			// ticks. Use a NORMAL-branch scenario (bounce between accelerate and
			// decelerate thresholds) so a single step is a clean +1.
			await initializeWarming(redis, ip);
			await redis.hset(`mta:warming:{warming:${ip}}:state`, 'currentDay', '1', 'dailyCap', '50');

			// 40 sent, 1 bounced = 2.5% (>1% so NOT accelerate, <3% so NOT
			// decelerate) → NORMAL branch advances exactly one schedule day.
			await redis.hset(
				'mta:warming:{warming:10.0.0.1}:daily:2026-03-21',
				'sent',
				'40',
				'bounced',
				'1',
				'deferred',
				'0'
			);

			const dayTwoCap = getWarmingCapForDay(2);

			// Hourly cron: 24 invocations within the SAME simulated UTC date.
			for (let h = 0; h < 24; h++) {
				await evaluateDay(redis, ip, config);
			}

			const after = await getWarmingState(redis, ip);
			// Started at day 1; 24 evaluations advance the schedule by exactly one
			// UTC day — NOT 24. (Pre-fix this raced to graduation.)
			expect(after!.currentDay).toBe(2);
			expect(after!.dailyCap).toBe(dayTwoCap);
			expect(after!.lastEvaluatedDate).toBe('2026-03-22');
		});

		it('24 calls produce the same state as a single call (pure idempotency, even on the accelerate branch)', async () => {
			await initializeWarming(redis, ip);
			await redis.hset(`mta:warming:{warming:${ip}}:state`, 'currentDay', '5', 'dailyCap', '200');
			// 180/200 = 90% usage, clean → accelerate branch.
			await redis.hset(
				'mta:warming:{warming:10.0.0.1}:daily:2026-03-21',
				'sent',
				'180',
				'bounced',
				'0',
				'deferred',
				'0'
			);

			for (let h = 0; h < 24; h++) {
				await evaluateDay(redis, ip, config);
			}
			const after24 = await getWarmingState(redis, ip);

			// Reset to the same starting point and call exactly once.
			await redis.flushall();
			await initializeWarming(redis, ip);
			await redis.hset(`mta:warming:{warming:${ip}}:state`, 'currentDay', '5', 'dailyCap', '200');
			await redis.hset(
				'mta:warming:{warming:10.0.0.1}:daily:2026-03-21',
				'sent',
				'180',
				'bounced',
				'0',
				'deferred',
				'0'
			);
			await evaluateDay(redis, ip, config);
			const after1 = await getWarmingState(redis, ip);

			expect(after24!.currentDay).toBe(after1!.currentDay);
			expect(after24!.dailyCap).toBe(after1!.dailyCap);
		});

		it('advances again once the UTC date rolls over', async () => {
			await initializeWarming(redis, ip);
			await redis.hset(`mta:warming:{warming:${ip}}:state`, 'currentDay', '1', 'dailyCap', '50');
			await redis.hset(
				'mta:warming:{warming:10.0.0.1}:daily:2026-03-21',
				'sent',
				'40',
				'bounced',
				'1',
				'deferred',
				'0'
			);

			// First day: evaluate (hourly, but idempotent) → day advances once.
			for (let h = 0; h < 24; h++) {
				await evaluateDay(redis, ip, config);
			}
			const afterDay1 = await getWarmingState(redis, ip);
			const day1Value = afterDay1!.currentDay;
			expect(day1Value).toBe(2); // NORMAL +1 from day 1

			// Roll the clock forward one UTC day and record clean sends for it.
			vi.setSystemTime(new Date('2026-03-23T12:00:00Z'));
			await redis.hset(
				'mta:warming:{warming:10.0.0.1}:daily:2026-03-22',
				'sent',
				'40',
				'bounced',
				'1',
				'deferred',
				'0'
			);

			await evaluateDay(redis, ip, config);
			const afterDay2 = await getWarmingState(redis, ip);
			expect(afterDay2!.currentDay).toBe(day1Value + 1);
			expect(afterDay2!.lastEvaluatedDate).toBe('2026-03-23');
		});

		it('does not arm the guard on a no-send day, so a later call the same day still evaluates', async () => {
			await initializeWarming(redis, ip);
			await redis.hset(`mta:warming:{warming:${ip}}:state`, 'currentDay', '5', 'dailyCap', '200');

			// First call: no sends recorded yet → no-op, guard stays unset.
			await evaluateDay(redis, ip, config);
			const mid = await getWarmingState(redis, ip);
			expect(mid!.currentDay).toBe(5);
			expect(mid!.lastEvaluatedDate).toBe('');

			// Sends arrive later the same UTC day; the next call must evaluate.
			await redis.hset(
				'mta:warming:{warming:10.0.0.1}:daily:2026-03-21',
				'sent',
				'100',
				'bounced',
				'2',
				'deferred',
				'0'
			);
			await evaluateDay(redis, ip, config);
			const after = await getWarmingState(redis, ip);
			expect(after!.currentDay).toBe(6);
			expect(after!.lastEvaluatedDate).toBe('2026-03-22');
		});
	});

	/**
	 * The hourly cron as production drives it: outcomes are booked on the day of
	 * the attempt, and every tick of every UTC day runs `evaluateDay`.
	 */
	describe('evaluateDay judges the completed UTC day', () => {
		const { minimumSampleAttempts, halt, deceleration } = ADAPTIVE_WARMING_POLICY;

		interface Outcomes {
			sent?: number;
			bounced?: number;
			deferred?: number;
		}

		/** Midnight UTC of the n-th simulated day (1-based). */
		const dayStart = (day: number) => Date.UTC(2026, 2, day);

		async function book(outcomes: Outcomes): Promise<void> {
			for (let i = 0; i < (outcomes.sent ?? 0); i += 1) await recordSend(redis, ip);
			for (let i = 0; i < (outcomes.bounced ?? 0); i += 1) await recordBounce(redis, ip);
			for (let i = 0; i < (outcomes.deferred ?? 0); i += 1) await recordDeferral(redis, ip);
		}

		/** One UTC day: outcomes before the first tick, the rest at noon, 24 ticks. */
		async function runDay(day: number, atNoon: Outcomes, firstHour: Outcomes = {}): Promise<void> {
			vi.setSystemTime(dayStart(day) + 5 * 60_000);
			await book(firstHour);
			for (let hour = 0; hour < 24; hour += 1) {
				vi.setSystemTime(dayStart(day) + hour * 3_600_000 + 30 * 60_000);
				await evaluateDay(redis, ip, config);
				if (hour === 12) await book(atNoon);
			}
		}

		async function startWarming(fields: Record<string, string> = {}): Promise<void> {
			vi.setSystemTime(dayStart(1));
			await initializeWarming(redis, ip);
			if (Object.keys(fields).length > 0) await redis.hset(stateKey, fields);
		}

		beforeEach(() => {
			vi.mocked(notifyConvex).mockClear();
		});

		it('never raises the cap on a clean first hour when the day itself goes bad', async () => {
			await startWarming();
			for (let day = 1; day <= 8; day += 1) {
				await runDay(day, { sent: 20, bounced: 20 }, { sent: 5 });
			}
			await runDay(9, {});
			expect(await getWarmingState(redis, ip)).toMatchObject({ currentDay: 1, dailyCap: 50 });
		});

		it('does not halt or slow on one deferral in the first hour of a clean day', async () => {
			await startWarming({ currentDay: '5', dailyCap: '700' });
			await runDay(1, { sent: 300 }, { sent: 3, deferred: 1 });
			await runDay(2, {});
			expect(await getWarmingState(redis, ip)).toMatchObject({ phase: 'ramp', currentDay: 6 });
			expect(notifyConvex).not.toHaveBeenCalled();
		});

		it('halts on a day where every message was refused', async () => {
			await startWarming({ currentDay: '10', dailyCap: '3000' });
			await runDay(1, { bounced: 200 });
			await runDay(2, {});
			expect(await getWarmingState(redis, ip)).toMatchObject({
				phase: 'plateau',
				currentDay: 5,
				dailyCap: getWarmingCapForDay(5),
				bounceRate: 1,
			});
			expect(notifyConvex).toHaveBeenCalledTimes(1);
		});

		it('holds the schedule when a bad day is below the minimum sample', async () => {
			await startWarming({ currentDay: '5', dailyCap: '700' });
			await runDay(1, { sent: minimumSampleAttempts - 2, bounced: 1 });
			await runDay(2, {});
			// One bounce in 49 is under the slow-down threshold: a normal advance.
			expect(await getWarmingState(redis, ip)).toMatchObject({ phase: 'ramp', currentDay: 6 });

			await runDay(3, { bounced: minimumSampleAttempts - 1 });
			await runDay(4, {});
			expect(await getWarmingState(redis, ip)).toMatchObject({
				phase: 'ramp',
				currentDay: 6,
				dailyCap: 700,
				bounceRate: 1,
			});

			await runDay(5, { bounced: minimumSampleAttempts });
			await runDay(6, {});
			expect((await getWarmingState(redis, ip))?.phase).toBe('plateau');
		});

		it('reaches the minimum sample inside the first day at the first cap', () => {
			expect(minimumSampleAttempts).toBeLessThanOrEqual(getWarmingCapForDay(1));
			// One refusal in the smallest judged sample must not slow the ramp.
			expect(1 / minimumSampleAttempts).toBeLessThan(deceleration.bounceRateExclusiveMin);
		});

		it('freezes the schedule while halted and resumes after enough clean days', async () => {
			await startWarming({ currentDay: '10', dailyCap: '3000' });
			await runDay(1, { sent: 80, bounced: 20 });
			for (let clean = 1; clean < halt.cleanDaysToResume; clean += 1) {
				await runDay(1 + clean, { sent: 60 });
				expect(await getWarmingState(redis, ip)).toMatchObject({
					phase: 'plateau',
					currentDay: 5,
					dailyCap: getWarmingCapForDay(5),
				});
			}
			await runDay(1 + halt.cleanDaysToResume, { sent: 60 });
			expect((await getWarmingState(redis, ip))?.phase).toBe('plateau');
			await runDay(2 + halt.cleanDaysToResume, {});
			// The clean day that ends the halt never lowers the cap.
			expect(await getWarmingState(redis, ip)).toMatchObject({
				phase: 'ramp',
				currentDay: 6,
				dailyCap: getWarmingCapForDay(6),
			});
		});

		it('restarts the clean-day count and stays halted when a day is bad again', async () => {
			await startWarming({ currentDay: '20', dailyCap: '15000' });
			await runDay(1, { sent: 80, bounced: 20 });
			await runDay(2, { sent: 60 });
			await runDay(3, { sent: 60 });
			// Past the slow-down threshold but not the halt one.
			await runDay(4, { sent: 95, bounced: 5 });
			await runDay(5, { sent: 60 });
			await runDay(6, { sent: 60 });
			await runDay(7, {});
			expect(await getWarmingState(redis, ip)).toMatchObject({
				phase: 'plateau',
				currentDay: 5,
				dailyCap: getWarmingCapForDay(5),
				haltCleanDays: 2,
			});
		});

		it('leaves a halt and its clean-day count alone on idle days', async () => {
			await startWarming({ currentDay: '10', dailyCap: '3000' });
			await runDay(1, { sent: 80, bounced: 20 });
			await runDay(2, { sent: 60 });
			for (let day = 3; day <= 8; day += 1) await runDay(day, {});
			expect(await getWarmingState(redis, ip)).toMatchObject({
				phase: 'plateau',
				haltCleanDays: 1,
			});
		});

		it('graduates an IP an earlier version left halted, once its days are clean', async () => {
			// A row without `haltCleanDays`, whose schedule day ran on past graduation.
			await startWarming({ phase: 'plateau', currentDay: '78', dailyCap: '30000' });
			for (let day = 1; day <= halt.cleanDaysToResume; day += 1) {
				await runDay(day, { sent: 100 });
				expect((await getWarmingState(redis, ip))?.dailyCap).toBe(LAST_FINITE_WARMING_CAP);
			}
			await runDay(1 + halt.cleanDaysToResume, {});
			expect(await getWarmingState(redis, ip)).toMatchObject({
				phase: 'graduated',
				dailyCap: Infinity,
			});
		});

		it('lowers the cap once for one slow-down, then holds it until the schedule catches up', async () => {
			await startWarming({ currentDay: '14', dailyCap: '7500' });
			await runDay(1, { sent: 95, bounced: 5 });
			const capByDay: number[] = [];
			for (let day = 2; day <= 10; day += 1) {
				await runDay(day, { sent: 100 });
				capByDay.push((await getWarmingState(redis, ip))!.dailyCap);
			}
			// 30% off 7,500 on schedule day 7; the schedule publishes 7,500 again on day 14.
			expect(capByDay).toEqual([5250, 5250, 5250, 5250, 5250, 5250, 5250, 7500, 7500]);
		});

		it('never lowers the cap on the fully used clean day after a slow-down', async () => {
			await startWarming({ currentDay: '14', dailyCap: '7500' });
			await runDay(1, { sent: 95, bounced: 5 });
			await runDay(2, { sent: 4200 });
			await runDay(3, { sent: 4200 });
			expect(await getWarmingState(redis, ip)).toMatchObject({ currentDay: 10, dailyCap: 5250 });
			await runDay(4, {});
			expect(await getWarmingState(redis, ip)).toMatchObject({ currentDay: 15, dailyCap: 7500 });
		});

		it('lowers the cap again when the day after a slow-down is bad too', async () => {
			await startWarming({ currentDay: '14', dailyCap: '7500' });
			await runDay(1, { sent: 95, bounced: 5 });
			await runDay(2, { sent: 95, bounced: 5 });
			await runDay(3, { sent: 100 });
			await runDay(4, {});
			expect(await getWarmingState(redis, ip)).toMatchObject({ currentDay: 4, dailyCap: 3674 });
		});

		it('steps an overrun schedule day back from the graduation day, not from the overrun', async () => {
			await startWarming({ phase: 'plateau', currentDay: '78', dailyCap: '30000' });
			await runDay(1, { sent: 50, bounced: 50 });
			await runDay(2, {});
			expect((await getWarmingState(redis, ip))?.currentDay).toBe(15);
		});

		it('leaves a day an earlier version already evaluated alone, then judges it in full', async () => {
			// The earlier version stamped the running day after its first hour.
			await startWarming({
				currentDay: '10',
				dailyCap: '3000',
				lastEvaluatedDate: '2026-03-01',
			});
			await runDay(1, { sent: 80, bounced: 20 });
			expect((await getWarmingState(redis, ip))?.currentDay).toBe(10);
			await runDay(2, {});
			expect(await getWarmingState(redis, ip)).toMatchObject({ phase: 'plateau', currentDay: 5 });
		});

		it('measures usage against the cap that was in force on the judged day', async () => {
			await startWarming({ currentDay: '5', dailyCap: '700' });
			// Each day fills over 80% of its own cap, and under 80% of the next one.
			await runDay(1, { sent: 600 });
			await runDay(2, { sent: 1300 });
			expect(await getWarmingState(redis, ip)).toMatchObject({ currentDay: 7, dailyCap: 1500 });
			await runDay(3, {});
			expect(await getWarmingState(redis, ip)).toMatchObject({ currentDay: 10, dailyCap: 3000 });
		});

		it('still has the day to judge at the last tick of the following day', async () => {
			await startWarming({ currentDay: '10', dailyCap: '3000' });
			vi.setSystemTime(dayStart(1) + 60_000);
			await book({ bounced: 200 });
			vi.setSystemTime(dayStart(2) + 23.5 * 3_600_000);
			await evaluateDay(redis, ip, config);
			expect((await getWarmingState(redis, ip))?.phase).toBe('plateau');
		});
	});

	describe('checkCap atomic day-rollover reset', () => {
		it('atomically repairs legacy Infinity before checking or reserving capacity', async () => {
			await seedLegacyUncappedRamp({ sent: 980, bounced: 20 });
			await redis.hset(stateKey, 'sentToday', String(LAST_FINITE_WARMING_CAP));

			expect(await checkCap(redis, ip)).toEqual({
				allowed: false,
				sentToday: LAST_FINITE_WARMING_CAP,
				dailyCap: LAST_FINITE_WARMING_CAP,
			});
			expect(await redis.hget(stateKey, 'dailyCap')).toBe(String(LAST_FINITE_WARMING_CAP));

			await redis.hset(stateKey, 'dailyCap', String(Infinity));
			const reservation = await reserveWarmingSlot(redis, ip, 'legacy-over-cap');
			expect(reservation).toMatchObject({
				allowed: false,
				sentToday: LAST_FINITE_WARMING_CAP,
				dailyCap: LAST_FINITE_WARMING_CAP,
			});
			expect(await redis.hget(stateKey, 'dailyCap')).toBe(String(LAST_FINITE_WARMING_CAP));
		});

		it('resets sentToday exactly once when two checkCap calls race at a rolled-over date', async () => {
			await initializeWarming(redis, ip);
			// Simulate yesterday's leftover counter.
			await redis.hset(
				`mta:warming:{warming:${ip}}:state`,
				'sentToday',
				'37',
				'sentTodayReset',
				'2026-03-21'
			);

			// Two concurrent checkCap calls at today's date. Both observe the stale
			// reset date, but the Lua script must reset sentToday exactly once — the
			// stored counter must be 0 (not negative / not re-incremented), and both
			// callers must see sentToday 0.
			const [a, b] = await Promise.all([checkCap(redis, ip), checkCap(redis, ip)]);

			expect(a.sentToday).toBe(0);
			expect(b.sentToday).toBe(0);

			const state = await getWarmingState(redis, ip);
			expect(state!.sentToday).toBe(0);
			expect(state!.sentTodayReset).toBe('2026-03-22');
		});

		it('preserves sentToday when the date has not rolled over', async () => {
			await initializeWarming(redis, ip);
			await redis.hset(
				`mta:warming:{warming:${ip}}:state`,
				'sentToday',
				'12',
				'sentTodayReset',
				'2026-03-22',
				'dailyCap',
				'50'
			);

			const result = await checkCap(redis, ip);
			expect(result.sentToday).toBe(12);
			expect(result.dailyCap).toBe(50);
			expect(result.allowed).toBe(true);

			const state = await getWarmingState(redis, ip);
			expect(state!.sentToday).toBe(12);
		});
	});
});
