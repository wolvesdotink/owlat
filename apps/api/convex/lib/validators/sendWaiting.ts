import { type Infer, v } from 'convex/values';

/**
 * Why a deferral is a HOLD: a wait that spends no routing attempt and is
 * bounded by the delivery deadline alone, because the condition behind it is
 * expected to clear without anything about the message changing.
 *
 *   - `routing_policy` — an open org-wide safety circuit, or a relay this
 *     route needs that is unverified or unavailable.
 *   - `mta_unreachable` — our own MTA could not be reached or could not work
 *     (a refused connection, a decision request that timed out, a 503), e.g.
 *     while its container restarts. Nobody judged the message.
 *   - `mta_busy` — our own MTA declined the message because too much mail is
 *     already waiting in its queue.
 *   - `no_sending_ip` — our own MTA works, but none of its addresses may send
 *     this message right now, and no fallback can take it.
 *   - `sending_suspended` — the worker's own gate held a marketing envelope
 *     before dispatch because the deployment's sending is suspended.
 *   - `campaign_paused` — the same gate held it because its campaign is paused
 *     (`campaigns/pauseGuard.ts`).
 *   - `relay_throttled` — the relay declined the message for its rate limit.
 *   - `relay_quota_used` — the relay declined it because the account's sending
 *     quota is used up.
 *   - `relay_account_paused` — the relay paused sending for the account.
 *   - `relay_unavailable` — the relay declined it with a temporary error, or
 *     could not be reached before the message was handed over.
 *   - `relay_refused` — the fallback does not accept this deployment: the From
 *     domain is not set up there, or the login failed.
 *
 * The completion names the hold in the failure code when one outlives the
 * deadline, so the cause survives on the Send.
 */
export const deliveryHoldValidator = v.union(
	v.literal('routing_policy'),
	v.literal('mta_unreachable'),
	v.literal('mta_busy'),
	v.literal('no_sending_ip'),
	v.literal('sending_suspended'),
	v.literal('campaign_paused'),
	v.literal('relay_throttled'),
	v.literal('relay_quota_used'),
	v.literal('relay_account_paused'),
	v.literal('relay_unavailable'),
	v.literal('relay_refused')
);
export type DeliveryHold = Infer<typeof deliveryHoldValidator>;

/**
 * What a queued Send waits for, kept on the Send for the people who look for it.
 *
 *   - a hold (above);
 *   - `routing` — an ordinary deferral, which its routing attempts bound;
 *   - `confirmation` — a transport may have taken the message and has not said so.
 *     Without `nextAttemptAt` nobody can be asked again: the Send ends as failed at
 *     its delivery deadline unless the provider reports first.
 */
export const sendWaitingReasonValidator = v.union(
	...deliveryHoldValidator.members,
	v.literal('routing'),
	v.literal('confirmation')
);
export type SendWaitingReason = Infer<typeof sendWaitingReasonValidator>;

export const sendWaitingValidator = v.object({
	reason: sendWaitingReasonValidator,
	/** When the Send began to wait, across every retry since. */
	since: v.number(),
	nextAttemptAt: v.optional(v.number()),
	/** The provider a `relay_*` hold or a confirmation waits for. */
	providerType: v.optional(v.string()),
});
export type SendWaiting = Infer<typeof sendWaitingValidator>;
