import { v, type Infer } from 'convex/values';

/**
 * The per-campaign send counters that are write-sharded: each recipient event
 * bumps a random `campaignStatShards` row, and the rollup in
 * `campaigns/statShards.ts` sums the shards into the same-named `campaigns`
 * columns. One list for the two tables and the rollup, so a counter added here
 * is a column on both and is summed; a name missing from the rollup would
 * never reach the campaign row.
 *
 * `statsUnsubscribed` is deliberately not here: it is low frequency, off the
 * hot path, and stays a direct counter on the campaign row.
 *
 * - `statsFallback`: the part of `statsSent` that the fallback provider carried
 *   instead of the provider the route chose (`emailSends.fallbackReason`).
 * - `statsCancelled`: sends that were still in the queue when a person cancelled
 *   the rest of the campaign (`campaigns/sendCancel.ts`). In no other counter.
 * - `statsAutomatedOpened`: sends whose pixel was fetched by an automated
 *   client. The fetch never counts into `statsOpened`; a later reader open of
 *   the same send still does, so the two can overlap. Shown next to the opens.
 *   See `delivery/automatedOpens.ts`.
 * - `statsAutomatedClicked`: sends whose tracked links an automated client
 *   followed. Those requests never count into `statsClicked`; a later reader
 *   click of the same send still does, so the two can overlap. See
 *   `delivery/automatedClicks.ts`.
 * - `statsAddressRefused`: the hard bounces that were about the address, without
 *   the refusals of our own IP or domain that `statsHardBounced` also holds.
 *   With `statsComplained`, what the campaign pauses itself on
 *   (`campaigns/pauseGuard.ts`).
 * - `statsSendTime{Optimized,Holdout}{Delivered,Opened,Clicked}`: the same
 *   delivered / reader-opened / reader-clicked counts split by the send-time
 *   optimization arm (`emailSends.sendTimeGroup`), for the report's
 *   comparison. Zero unless the campaign was optimized.
 * - `statsVariant{A,B}{Sent,Delivered,Opened,Clicked}`: the same counts split by
 *   the A/B variant (`emailSends.abVariant`). A campaign sent before they existed
 *   has none; `campaigns/abTest.ts` tells the two apart by whether both variants
 *   add up to `statsSent`.
 */
export const CAMPAIGN_SHARDED_STAT_FIELDS = [
	'statsSent',
	'statsFallback',
	'statsFailed',
	'statsCancelled',
	'statsDelivered',
	'statsOpened',
	'statsAutomatedOpened',
	'statsClicked',
	'statsAutomatedClicked',
	'statsBounced',
	'statsHardBounced',
	'statsSoftBounced',
	'statsAddressRefused',
	'statsComplained',
	'statsSendTimeOptimizedDelivered',
	'statsSendTimeOptimizedOpened',
	'statsSendTimeOptimizedClicked',
	'statsSendTimeHoldoutDelivered',
	'statsSendTimeHoldoutOpened',
	'statsSendTimeHoldoutClicked',
	'statsVariantASent',
	'statsVariantADelivered',
	'statsVariantAOpened',
	'statsVariantAClicked',
	'statsVariantBSent',
	'statsVariantBDelivered',
	'statsVariantBOpened',
	'statsVariantBClicked',
] as const;

export type CampaignStatField = (typeof CAMPAIGN_SHARDED_STAT_FIELDS)[number];

const optionalCount = () => v.optional(v.number());

function optionalCountFields<const K extends string>(
	names: readonly K[]
): Record<K, ReturnType<typeof optionalCount>> {
	return Object.fromEntries(names.map((name) => [name, optionalCount()])) as Record<
		K,
		ReturnType<typeof optionalCount>
	>;
}

/** One optional counter column per sharded stat, for `campaigns` and `campaignStatShards`. */
export const campaignShardedStatFields = optionalCountFields(CAMPAIGN_SHARDED_STAT_FIELDS);

/**
 * Why a scheduled campaign did not start at its time, kept on the campaign
 * after it fell back to draft so the editor can say so in place. The reason
 * and key are the pre-flight's own (`campaigns/refusalCopy.ts`), stored as
 * strings: a refusal written by one build must still load after a later build
 * renames or retires a reason, and the client falls back to `message`.
 */
export const campaignStartRefusalValidator = v.object({
	reason: v.string(),
	messageKey: v.string(),
	messageParams: v.optional(v.record(v.string(), v.union(v.string(), v.number()))),
	/** English, for API consumers and the fallback when the key is unknown. */
	message: v.string(),
	/** The start that did not happen. */
	scheduledAt: v.number(),
	/** When the start was given up. */
	refusedAt: v.number(),
});

/**
 * A scheduled start the start gate is holding (`campaigns/startGate.ts`): the
 * campaign is past its time, still `scheduled`, and waiting for delivery to
 * come back. Kept on the campaign so its pages can say why it has not started
 * and when the wait gives up. `reason` is the pre-flight reason or
 * `delivery_on_hold`, stored as a string like the refusal's, so a hold
 * written by one build still loads under another. Cleared by every lifecycle
 * transition.
 */
export const campaignStartHoldValidator = v.object({
	reason: v.string(),
	/** The start being held; a reschedule makes it stale. */
	scheduledAt: v.number(),
	/** When the gate stops waiting and returns the campaign to draft. */
	givesUpAt: v.number(),
});

/** Why a campaign is paused: what it paused itself on, or `manual` for a person's pause. */
export const campaignPauseReasonValidator = v.union(
	v.literal('complaints'),
	v.literal('address_refusals'),
	v.literal('manual')
);
export type CampaignPauseReason = Infer<typeof campaignPauseReasonValidator>;

/**
 * A sending campaign that paused itself (`campaigns/pauseGuard.ts`), with the
 * numbers it did so on, or that a person paused (`campaigns/sendPause.ts`). The
 * campaign stays `sending`; its mail waits until a person resumes it or the hold
 * runs out. It stays on a campaign whose hold ran out, so a walk that ended there can name its cause (`campaignSendHold`).
 */
export const campaignSendPauseValidator = v.object({
	reason: campaignPauseReasonValidator,
	pausedAt: v.number(),
	/**
	 * Mail sent when the line was crossed, since the start or the last resume; for
	 * a person's pause, all mail sent until then.
	 */
	sent: v.number(),
	/** Complaints or refused addresses among it; 0 for a person's pause. */
	count: v.number(),
	/** The person who paused it. Absent when it paused itself. */
	pausedBy: v.optional(v.string()),
});

/**
 * How many recipients a paused campaign has no send for yet, counted a page at
 * a time (`campaigns/unreachedCount.ts`). Until `isComplete`, `count` is a floor.
 */
export const campaignUnreachedCountValidator = v.object({
	/** Tells the steps of this count from those of an earlier pause. */
	startedAt: v.number(),
	cursor: v.string(),
	count: v.number(),
	isComplete: v.boolean(),
	/**
	 * The audience minus the A/B test's group, because the test group's own walk is
	 * over. Absent: everyone the campaign has no send for.
	 */
	isRemainderOnly: v.optional(v.literal(true)),
	/**
	 * Queued mail no transport has taken, counted after the audience. The page
	 * reads up to a limit of it by itself, which a large campaign passes.
	 */
	queued: v.optional(v.object({ cursor: v.string(), count: v.number(), isComplete: v.boolean() })),
});

/**
 * A person cancelled the rest of a sending campaign (`campaigns/sendCancel.ts`).
 * Final: the campaign ends as `sent` and keeps this, so it can say that it did
 * not go to everyone.
 */
export const campaignSendCancelValidator = v.object({
	cancelledAt: v.number(),
	cancelledBy: v.string(),
	/**
	 * Recipients that never got a send. Absent until they are counted
	 * (`campaigns/unreachedCount.ts`). Mail that was already queued is counted in
	 * `statsCancelled`.
	 */
	unreached: v.optional(v.number()),
});

/**
 * Where a resumed campaign starts to be judged again: its counters when the
 * person resumed it. Feedback that arrives later about mail sent before the
 * resume is added here too, so only mail sent since can pause it again.
 */
export const campaignSendResumeValidator = v.object({
	resumedAt: v.number(),
	sent: v.number(),
	complained: v.number(),
	refused: v.number(),
});

/** The pass an ordered send walk is on (`campaigns/engagementPasses.ts`). */
export const engagementPassValidator = v.union(
	v.literal('high'),
	v.literal('medium'),
	v.literal('low'),
	v.literal('everyone')
);

/** Contacts the walk left out (`campaigns/engagementPasses.ts:HeldBack`). */
export const heldBackValidator = v.union(
	v.literal('earlier'),
	v.literal('in_pass'),
	v.literal('pass_over')
);

/**
 * The offer a campaign shows on its preview in Gmail's Promotions tab
 * (`campaigns/gmailPromotion.ts`). The picture is kept as the library file and
 * looked up when the campaign goes out.
 */
export const gmailPromotionValidator = v.object({
	description: v.optional(v.string()),
	discountCode: v.optional(v.string()),
	startsAt: v.optional(v.number()),
	endsAt: v.optional(v.number()),
	/** IANA zone the dates were entered in: Gmail gets them with its offset. */
	timeZone: v.string(),
	image: v.optional(v.object({ mediaAssetId: v.id('mediaAssets'), link: v.string() })),
});

export type GmailPromotion = Infer<typeof gmailPromotionValidator>;
