import { v, type Infer } from 'convex/values';

/**
 * What mail waits for at a relay: its quota is used up, it takes mail more
 * slowly than we send it, it paused sending for the account, or it answers with
 * a temporary error or not at all, or it refuses our login or sender domain.
 */
export const relayWaitReasonValidator = v.union(
	v.literal('quota'),
	v.literal('rate'),
	v.literal('paused'),
	v.literal('unavailable'),
	v.literal('refused')
);
export type RelayWaitReason = Infer<typeof relayWaitReasonValidator>;

/** Whose mail waits: campaigns, or everything else (transactional and automation mail). */
export const messageStreamValidator = v.union(v.literal('campaign'), v.literal('transactional'));
export type MessageStream = Infer<typeof messageStreamValidator>;
