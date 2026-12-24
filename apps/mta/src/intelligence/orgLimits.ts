/**
 * Per-Organization Send Rate Limits
 *
 * Enforces daily and hourly send caps per organization to prevent
 * any single org from monopolizing sending capacity.
 */

import type Redis from 'ioredis';
import { logger } from '../monitoring/logger.js';

const DAILY_PREFIX = 'mta:org-limit:daily:';
const HOURLY_PREFIX = 'mta:org-limit:hourly:';
const COUNTED_PREFIX = 'mta:org-limit:counted:';
const CONFIG_PREFIX = 'mta:org-config:';

interface OrgLimitConfig {
	dailyLimit: number;
	hourlyLimit: number;
}

interface LimitCheckResult {
	allowed: boolean;
	retryAfter?: number;
	dailySent?: number;
	hourlySent?: number;
	dailyLimit?: number;
	hourlyLimit?: number;
}

// Default limits from config
let defaultDailyLimit = 50_000;
let defaultHourlyLimit = 5_000;

export function setDefaults(daily: number, hourly: number): void {
	defaultDailyLimit = daily;
	defaultHourlyLimit = hourly;
}

/**
 * Compare the org's counters with its limits and, when ARGV[6] is '1', count
 * the message. One script, so concurrent workers cannot pass the limit between
 * the read and the increment.
 *
 * KEYS: daily counter, hourly counter, the message's counted marker.
 * ARGV: daily limit, hourly limit, day key, hour key, marker TTL (ms), count.
 *
 * The marker holds the hour key the message was last counted in, and an hour
 * key starts with its day key, so one key answers for both windows.
 */
const EVALUATE_LUA = `
local daily = tonumber(redis.call('GET', KEYS[1]) or '0')
local hourly = tonumber(redis.call('GET', KEYS[2]) or '0')
local countedIn = redis.call('GET', KEYS[3])
local isNewHour = countedIn ~= ARGV[4]
local isNewDay = not countedIn or string.sub(countedIn, 1, #ARGV[3]) ~= ARGV[3]
if isNewDay and daily >= tonumber(ARGV[1]) then return {'daily', daily, hourly} end
if isNewHour and hourly >= tonumber(ARGV[2]) then return {'hourly', daily, hourly} end
if ARGV[6] == '1' and isNewHour then
  if isNewDay then
    daily = redis.call('INCR', KEYS[1])
    redis.call('EXPIRE', KEYS[1], 172800)
  end
  hourly = redis.call('INCR', KEYS[2])
  redis.call('EXPIRE', KEYS[2], 7200)
  redis.call('SET', KEYS[3], ARGV[4], 'PX', ARGV[5])
end
return {'allowed', daily, hourly}
`;

/**
 * Check whether the org may send this message now, without counting it.
 */
export function check(redis: Redis, orgId: string, messageId: string): Promise<LimitCheckResult> {
	return evaluate(redis, orgId, messageId, false);
}

/**
 * Check whether the org may send this message now and count it.
 *
 * A message counts at most once per UTC hour and once per UTC day, however many
 * attempts it makes in them. A retry in a later hour counts in that hour, which
 * keeps the hourly limit a limit on what leaves in the hour, and does not count
 * again for the day.
 */
export function checkAndIncrement(
	redis: Redis,
	orgId: string,
	messageId: string
): Promise<LimitCheckResult> {
	return evaluate(redis, orgId, messageId, true);
}

async function evaluate(
	redis: Redis,
	orgId: string,
	messageId: string,
	shouldCount: boolean
): Promise<LimitCheckResult> {
	const limits = await getOrgLimits(redis, orgId);

	const now = new Date();
	const dateKey = now.toISOString().split('T')[0]!; // YYYY-MM-DD
	const hourKey = `${dateKey}:${now.getUTCHours()}`; // YYYY-MM-DD:HH

	const tomorrow = new Date(now);
	tomorrow.setUTCHours(24, 0, 0, 0);
	const msUntilTomorrow = tomorrow.getTime() - now.getTime();

	const [verdict, dailySent, hourlySent] = (await redis.eval(
		EVALUATE_LUA,
		3,
		`${DAILY_PREFIX}${orgId}:${dateKey}`,
		`${HOURLY_PREFIX}${orgId}:${hourKey}`,
		`${COUNTED_PREFIX}${orgId}:${messageId}`,
		String(limits.dailyLimit),
		String(limits.hourlyLimit),
		dateKey,
		hourKey,
		// Redis never evicts, so the marker goes as soon as it answers for no window.
		String(msUntilTomorrow),
		shouldCount ? '1' : '0'
	)) as ['allowed' | 'daily' | 'hourly', number, number];
	const usage = { dailySent, hourlySent, ...limits };

	if (verdict === 'daily') {
		logger.warn({ orgId, dailySent, dailyLimit: limits.dailyLimit }, 'Org daily limit reached');
		return { allowed: false, retryAfter: msUntilTomorrow, ...usage };
	}
	if (verdict === 'hourly') {
		const nextHour = new Date(now);
		nextHour.setUTCHours(nextHour.getUTCHours() + 1, 0, 0, 0);
		const retryAfter = nextHour.getTime() - now.getTime();
		logger.warn({ orgId, hourlySent, hourlyLimit: limits.hourlyLimit }, 'Org hourly limit reached');
		return { allowed: false, retryAfter, ...usage };
	}
	return { allowed: true, ...usage };
}

/**
 * Get org-specific limits or defaults
 */
async function getOrgLimits(redis: Redis, orgId: string): Promise<OrgLimitConfig> {
	const config = await redis.hgetall(`${CONFIG_PREFIX}${orgId}`);
	return {
		dailyLimit: config['dailyLimit'] ? parseInt(config['dailyLimit'], 10) : defaultDailyLimit,
		hourlyLimit: config['hourlyLimit'] ? parseInt(config['hourlyLimit'], 10) : defaultHourlyLimit,
	};
}

/**
 * Set org-specific rate limits (0 = use default)
 */
export async function setOrgLimits(
	redis: Redis,
	orgId: string,
	dailyLimit?: number,
	hourlyLimit?: number
): Promise<void> {
	const key = `${CONFIG_PREFIX}${orgId}`;
	if (dailyLimit !== undefined) await redis.hset(key, 'dailyLimit', String(dailyLimit));
	if (hourlyLimit !== undefined) await redis.hset(key, 'hourlyLimit', String(hourlyLimit));
	logger.info({ orgId, dailyLimit, hourlyLimit }, 'Org rate limits updated');
}

/**
 * Get current usage for an org: the messages counted in this UTC day and hour.
 */
export async function getOrgUsage(
	redis: Redis,
	orgId: string
): Promise<{
	dailySent: number;
	hourlySent: number;
	limits: OrgLimitConfig;
}> {
	const now = new Date();
	const dateKey = now.toISOString().split('T')[0];
	const hourKey = `${dateKey}:${now.getUTCHours()}`;

	const [dailyCount, hourlyCount] = await Promise.all([
		redis.get(`${DAILY_PREFIX}${orgId}:${dateKey}`),
		redis.get(`${HOURLY_PREFIX}${orgId}:${hourKey}`),
	]);

	return {
		dailySent: parseInt(dailyCount ?? '0', 10),
		hourlySent: parseInt(hourlyCount ?? '0', 10),
		limits: await getOrgLimits(redis, orgId),
	};
}
