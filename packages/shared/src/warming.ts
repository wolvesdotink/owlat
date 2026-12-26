/**
 * IP-warming schedule — the single source of truth shared by the MTA (which
 * ENFORCES the per-IP daily send cap) and the Convex backend (which projects
 * caps for the warming dashboard). Forking these previously let the two drift
 * (the copies already disagreed at the graduated stage).
 *
 * `cap: Infinity` at the graduated stage means "no warming cap" — the MTA stops
 * throttling. Where a finite number is needed (UI projections, stored aggregates
 * that can't hold Infinity), use GRADUATED_DISPLAY_CAP / getWarmingDisplayCapForDay.
 */
export const BASE_WARMING_SCHEDULE: ReadonlyArray<{ day: number; cap: number }> = [
	{ day: 1, cap: 50 },
	{ day: 2, cap: 100 },
	{ day: 3, cap: 200 },
	{ day: 5, cap: 700 },
	{ day: 7, cap: 1500 },
	{ day: 10, cap: 3000 },
	{ day: 14, cap: 7500 },
	{ day: 18, cap: 15000 },
	{ day: 21, cap: 20000 },
	{ day: 25, cap: 30000 },
	{ day: 30, cap: Infinity }, // graduated — no warming cap
];

/**
 * Finite ceiling substituted for the graduated Infinity wherever a real number
 * is required (dashboard projections, numeric DB columns).
 */
export const GRADUATED_DISPLAY_CAP = 200_000;

/** Last schedule cap that can be enforced before health-gated graduation. */
export const LAST_FINITE_WARMING_CAP = BASE_WARMING_SCHEDULE.reduce(
	(lastFiniteCap, entry) => (Number.isFinite(entry.cap) ? entry.cap : lastFiniteCap),
	BASE_WARMING_SCHEDULE[0]!.cap
);

/**
 * Adaptive warming policy enforced by the MTA.
 *
 * This lives beside the base schedule so operational documentation and other
 * consumers can use the same named policy instead of copying numeric literals.
 * All rate boundaries are fractions (for example, 0.01 means 1%).
 */
export const ADAPTIVE_WARMING_POLICY = {
	/**
	 * Attempts (accepted, refused and deferred) a day needs before its rates may
	 * slow or halt the schedule. At 50 a single refusal stays under the slow-down
	 * threshold, and the first day's cap still reaches it.
	 */
	minimumSampleAttempts: 50,
	acceleration: {
		bounceRateExclusiveMax: 0.01,
		deferralRateExclusiveMax: 0.05,
		usageRateMinimum: 0.8,
		scheduleDayMultiplier: 1.5,
	},
	deceleration: {
		bounceRateExclusiveMin: 0.03,
		deferralRateExclusiveMin: 0.1,
		scheduleDayMultiplier: 0.5,
		capMultiplier: 0.7,
		minimumCap: 50,
	},
	halt: {
		bounceRateExclusiveMin: 0.08,
		deferralRateExclusiveMin: 0.25,
		/** Days with mail and below the slow-down thresholds that end a halt. */
		cleanDaysToResume: 3,
	},
	graduation: {
		minimumScheduleDay: 30,
		bounceRateExclusiveMax: 0.02,
	},
} as const;

/**
 * Persisted caps for an IP that has not graduated must stay within this domain.
 * Keeping the invariant here gives Redis enforcement and non-Redis consumers
 * one source of truth.
 */
export const NON_GRADUATED_WARMING_CAP_RANGE = Object.freeze({
	minimum: ADAPTIVE_WARMING_POLICY.deceleration.minimumCap,
	maximum: LAST_FINITE_WARMING_CAP,
});

export const BULK_DAILY_CEILING_POLICY = Object.freeze({
	/** Share of the daily cap reserved for transactional traffic. */
	transactionalHeadroomFraction: 0.2,
	/**
	 * Floor on the bulk CEILING. A day-1 cap of 50 is left entirely to whoever
	 * asks for it: carving a transactional reserve out of a cap that small would
	 * cripple both pools.
	 */
	minimumBulkCeiling: 100,
});

/**
 * The bulk pool's ceiling for the day: the per-IP cap minus the transactional
 * safety headroom, but never below the small-volume floor. The MTA enforces it
 * and Convex plans campaigns with it.
 */
export function bulkDailyCeiling(dailyCap: number): number {
	if (!Number.isFinite(dailyCap)) return Infinity;
	// FLOOR, not ceil: the shipped acceleration gate needs
	// `sent / dailyCap >= ADAPTIVE_WARMING_POLICY.acceleration.usageRateMinimum`
	// (0.8), and rounding the headroom UP puts the bulk ceiling strictly below
	// 0.8 * cap for every cap where 0.2 * cap is not an integer — e.g. a
	// decelerated cap of 343 would top out at 274/343 = 0.799. Flooring keeps the
	// ceiling at or above 0.8 * cap for every cap, so a bulk-only IP running at
	// its ceiling can still accelerate; the headroom only ever rounds in the
	// bulk pool's favour, never the transactional pool's.
	const headroom = Math.floor(dailyCap * BULK_DAILY_CEILING_POLICY.transactionalHeadroomFraction);
	return Math.min(
		dailyCap,
		Math.max(BULK_DAILY_CEILING_POLICY.minimumBulkCeiling, dailyCap - headroom)
	);
}

/** How the MTA spreads bulk mail over the UTC day (`pacedAllowance`). */
export const BULK_DAY_PACE_POLICY = Object.freeze({
	/** Share of the bulk ceiling available immediately at the start of the day. */
	initialBurstFraction: 0.1,
	/**
	 * Floor on the bulk ALLOWANCE at any instant. This is what keeps a small
	 * campaign from being stretched: the first `immediateAllowanceFloor` bulk
	 * sends of a UTC day are never paced.
	 */
	immediateAllowanceFloor: 100,
	/** Longest a paced bulk attempt waits before it is re-evaluated. */
	maximumPacingRetryDelayMs: 900_000,
});

export function clampFraction(value: number): number {
	if (!Number.isFinite(value) || value <= 0) return 0;
	return value >= 1 ? 1 : value;
}

/**
 * Sends the bulk pool may have consumed by `elapsedFraction` of the UTC day. The
 * MTA holds bulk mail to it, and Convex reads from it why a campaign waits.
 */
export function pacedAllowance(ceiling: number, elapsedFraction: number): number {
	if (!Number.isFinite(ceiling)) return Infinity;
	const burst = BULK_DAY_PACE_POLICY.initialBurstFraction;
	const curve = burst + (1 - burst) * clampFraction(elapsedFraction);
	return Math.min(
		ceiling,
		Math.max(BULK_DAY_PACE_POLICY.immediateAllowanceFloor, Math.ceil(ceiling * curve))
	);
}

/** The enforced daily send cap for a warming day (Infinity once graduated). */
export function getWarmingCapForDay(day: number): number {
	let cap = BASE_WARMING_SCHEDULE[0]!.cap;
	for (const entry of BASE_WARMING_SCHEDULE) {
		if (entry.day <= day) cap = entry.cap;
		else break;
	}
	return cap;
}

/** Whether a persisted non-graduated cap is safe to enforce. */
export function isValidNonGraduatedWarmingCap(cap: unknown): cap is number {
	return (
		typeof cap === 'number' &&
		Number.isFinite(cap) &&
		Number.isInteger(cap) &&
		cap >= NON_GRADUATED_WARMING_CAP_RANGE.minimum &&
		cap <= NON_GRADUATED_WARMING_CAP_RANGE.maximum
	);
}

/**
 * Conservative repair for an invalid persisted cap. Invalid days fail closed
 * to day 1; valid days use their finite schedule cap, clamped at the final
 * enforceable cap rather than crossing into graduated Infinity.
 */
function getNonGraduatedWarmingCapRepairFallback(currentDay: number): number {
	const normalizedDay = Number.isFinite(currentDay) && currentDay >= 1 ? Math.floor(currentDay) : 1;
	const scheduledCap = getWarmingCapForDay(normalizedDay);
	return Number.isFinite(scheduledCap)
		? Math.min(scheduledCap, NON_GRADUATED_WARMING_CAP_RANGE.maximum)
		: NON_GRADUATED_WARMING_CAP_RANGE.maximum;
}

/** Normalize an untrusted persisted cap using the shared warming contract. */
export function normalizeNonGraduatedWarmingCap(cap: unknown, currentDay: number): number {
	return isValidNonGraduatedWarmingCap(cap)
		? cap
		: getNonGraduatedWarmingCapRepairFallback(currentDay);
}

/** Display-safe cap: the graduated Infinity is clamped to GRADUATED_DISPLAY_CAP. */
export function getWarmingDisplayCapForDay(day: number): number {
	const cap = getWarmingCapForDay(day);
	return Number.isFinite(cap) ? cap : GRADUATED_DISPLAY_CAP;
}
