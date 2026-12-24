/**
 * Validators for the abuse-status columns of `instanceSettings`, shared by the
 * schema and the **Abuse status (module)** that writes them.
 */

import { v } from 'convex/values';

const reputationTriggerCodeValidator = v.union(
	v.literal('bounce_rate'),
	v.literal('complaint_rate'),
	v.literal('gmail_spam_rate')
);

/** The metric the reputation check suspended or warned on (`analytics/reputationEnforcement.ts`). */
export const reputationTriggerValidator = v.object({
	code: reputationTriggerCodeValidator,
	// Gmail spam rates are judged per sending domain; the internal rates have none.
	domain: v.optional(v.string()),
	// Set when the metric is about transactional mail; absent, it is about marketing.
	stream: v.optional(v.literal('transactional')),
	// The uncleared marketing trigger a transactional one took over from; the
	// suspension goes back to it if it is still uncleared by then.
	replaced: v.optional(
		v.object({ code: reputationTriggerCodeValidator, domain: v.optional(v.string()) })
	),
});

/** A platform admin's lift: these triggers do not suspend again before `until`. */
export const reputationCheckHoldValidator = v.object({
	until: v.number(),
	triggers: v.array(reputationTriggerValidator),
});
