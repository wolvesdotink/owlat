import { type Infer, v } from 'convex/values';

/** What a relay account allows. An absent field is no known limit. */
export const relayLimitFields = {
	maxPerSecond: v.optional(v.number()),
	maxPer24Hours: v.optional(v.number()),
};

const relayLimitsValidator = v.object(relayLimitFields);

export type RelayLimits = Infer<typeof relayLimitsValidator>;
