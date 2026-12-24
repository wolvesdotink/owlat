/** What the MTA remembers about its own sending. Import these from `./types.js`. */

// ============ Circuit Breaker Types ============

export type CircuitState = 'closed' | 'open' | 'half-open';

export interface CircuitBreakerState {
	status: CircuitState;
	openedAt?: number;
	cooldownUntil?: number;
	tripReason?: string;
	halfOpenSent?: number;
	/** Bounces + complaints during half-open test */
	halfOpenBounced?: number;
}

// ============ Warming Types ============

export type WarmingPhase = 'ramp' | 'plateau' | 'graduated';

export interface WarmingState {
	startedAt: number;
	currentDay: number;
	dailyCap: number;
	sentToday: number;
	sentTodayReset: string; // YYYY-MM-DD
	/** UTC date (YYYY-MM-DD) `evaluateDay` last ran to a verdict: its guard. It judged the day before. */
	lastEvaluatedDate: string;
	bounceRate: number;
	deferralRate: number;
	phase: WarmingPhase;
	/** Clean days since the last bad one, counted only while halted (`plateau`). */
	haltCleanDays: number;
}
