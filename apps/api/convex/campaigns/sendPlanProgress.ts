/**
 * THE OPERATOR-FACING PROGRESS STATE — "Sending over 4 days · day 1 of 4 · 5 000
 * of 20 000", present FROM THE MOMENT THE SEND STARTS.
 *
 * Its own module rather than a third concern inside `multiDaySendPlan.ts`: the
 * planner decides how much goes out today, and this shapes a sentence for a
 * different layer entirely (`sendPlanQueries` -> the Vue component). The two are
 * edited for different reasons and by different changes.
 *
 * A multi-day send is a normal, visible state for a warming deployment. It is
 * NEVER an error state and never a warning: this module has no failure shape at
 * all, and a plan it cannot describe degrades to the single-day sentence rather
 * than to a nag.
 *
 * PURE: every input is a parameter.
 */

import type { HeldBack } from './engagementPasses';
import type { SendPlanState } from './multiDaySendPlan';

export interface CampaignSendPlanProgress {
	/** Render the day-of-N line at all? False for an ordinary same-day send. */
	readonly isMultiDay: boolean;
	/** 1-based day being sent right now. Always at least 1. */
	readonly day: number;
	/** Days the plan spans. Always at least 1. */
	readonly totalDays: number;
	readonly enqueued: number;
	readonly total: number;
	/**
	 * `total` is a LOWER BOUND — the audience count stopped at a ceiling or ran
	 * out of read budget. The copy says "of at least N", never "of N".
	 */
	readonly isTotalLowerBound: boolean;
	/**
	 * The plan the walker checkpointed leaves recipients unscheduled past its
	 * last day: the copy says "more than N days" and quotes no finish.
	 */
	readonly isTruncated: boolean;
	/**
	 * A mailbox provider had no room for some contacts. How many days they need is
	 * not known: the copy says "at least N days".
	 */
	readonly isHoldingBack: boolean;
}

/** Non-negative finite integer, or 0 for anything hostile. */
function sanitizeCount(value: number | undefined): number {
	if (value === undefined || !Number.isFinite(value) || value <= 0) return 0;
	return Math.floor(value);
}

export function campaignSendPlanProgress(input: {
	readonly plan: SendPlanState;
	readonly enqueuedCount: number | undefined;
	readonly heldBack?: HeldBack | undefined;
}): CampaignSendPlanProgress {
	const { plan } = input;
	const currentDay = Math.max(1, sanitizeCount(plan.planDayIndex) + 1);
	// Whom the last pass leaves out waits for tomorrow. After an earlier pass, or on
	// the day the walk comes back for them, today may still be the last day.
	const isTomorrowNeeded = input.heldBack === 'in_pass' || input.heldBack === 'pass_over';
	const totalDays = Math.max(
		1,
		sanitizeCount(plan.planTotalDays),
		isTomorrowNeeded ? currentDay + 1 : 0
	);
	const day = Math.min(totalDays, currentDay);
	const total = sanitizeCount(plan.plannedTotal);
	return {
		isMultiDay: totalDays > 1,
		day,
		totalDays,
		enqueued: sanitizeCount(input.enqueuedCount),
		total,
		// Only a denominator we actually have can be qualified: with no total at
		// all the copy quotes no denominator, so there is nothing to hedge.
		isTotalLowerBound: total > 0 && plan.isPlannedTotalLowerBound === true,
		// READ FROM THE PLAN, never inferred from its length. A plan that covers
		// the audience on day `MAX_PLAN_DAYS` is finished on that day, and
		// `planTotalDays >= MAX_PLAN_DAYS` would have this line promise more mail
		// after the last recipient has gone out.
		isTruncated: plan.isPlanTruncated === true,
		isHoldingBack: input.heldBack !== undefined,
	};
}
