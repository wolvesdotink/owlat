/**
 * The deliverability half of the per-message route inputs.
 *
 * Split out of `route.ts` (which owns the read/select halves of route
 * resolution and the governed last-mile plan) so the signal read — route
 * state and relay-domain verification — has one home. The caller resolves the
 * tenant + cell ONCE and hands the still-pending cell read in, so it overlaps
 * the reads here.
 *
 * The synced warm-up state is deliberately NOT read. It can be half an hour old,
 * so it would relay mail after midnight although the own server has room again.
 * The own server's answer to `/send/decision` is exact, and it arrives here as
 * `forceRelayReason`.
 */

import type { MutationCtx, QueryCtx } from '../../_generated/server';
import type { Doc } from '../../_generated/dataModel';
import { loadStreamlessRouteState } from '../deliverabilityRouteState';
import type {
	PrecomputedRouteInputs,
	ResolvedAddressCell,
	SendRouteAddressContext,
} from './routeMixContext';
import {
	isCapacityFallbackReason,
	type CapacityFallbackReason,
} from '../validators/fallbackReason';
import type { DeliverabilityRouteInput } from './routing';
import {
	freshFallbackReasons,
	isGlobalBreakerOpenState,
	relayDomainVerifiedFor,
} from './routeInputs';

export async function deliverabilityInput(
	ctx: QueryCtx | MutationCtx,
	routeConfig: Doc<'providerRoutes'> | null,
	addressContext: SendRouteAddressContext | undefined,
	resolved: ResolvedAddressCell | null
): Promise<DeliverabilityRouteInput | undefined> {
	if (!addressContext?.to) return undefined;
	// The tenant, the recipient's cell and the resolution clock all come from
	// the ONE `resolveAddressCell` the caller already ran; a null bundle (no
	// tenant) means there is no deliverability input to give, exactly as before.
	if (resolved === null) return undefined;
	const { organizationId, now } = resolved;
	// The cell read is still in flight, so it overlaps the other one.
	const [providerCell, globalState] = await Promise.all([
		resolved.cell,
		// The global slice is infrastructure-wide and never per-stream: read the
		// stream-less row directly so a per-stream `all` row could never hide the
		// breaker_open signal the snapshot writes there.
		loadStreamlessRouteState(ctx, organizationId, 'all'),
	]);
	// A null cell (no parseable recipient domain) means there is nothing to key
	// the deliverability signals off, exactly as before.
	if (providerCell === null) return undefined;
	// EVERY row of the cell is considered, not just the most specific one: the
	// per-stream row carries the controller's share and the stream-less row
	// carries the infrastructure signals, so reading only one would drop a hard
	// stop. `freshFallbackReasons` applies the share resolution and the
	// advisory-signal filter for both call sites.
	const activeReasons: DeliverabilityRouteInput['activeReasons'][number][] = freshFallbackReasons(
		[globalState, providerCell.streamless, providerCell.perStream],
		now
	);
	const forced = addressContext.forceRelayReason;
	let capacityReason: CapacityFallbackReason | undefined;
	if (forced !== undefined) {
		if (isCapacityFallbackReason(forced)) capacityReason = forced;
		else activeReasons.unshift(forced);
	}
	const isRelayDomainVerified = await relayDomainVerifiedFor(
		ctx,
		routeConfig,
		addressContext.from,
		now
	);
	const isGlobalBreakerOpen = isGlobalBreakerOpenState(globalState, now);
	return { activeReasons, capacityReason, isRelayDomainVerified, isGlobalBreakerOpen };
}

/**
 * The base resolution asks what the strategy picks without any signal, but a
 * strategy may pick the fallback's relay itself. That relay still needs its
 * domain proof, which the first resolution of the message already read.
 */
export function baseDeliverability(
	precomputed: PrecomputedRouteInputs | undefined
): DeliverabilityRouteInput | undefined {
	return precomputed
		? {
				activeReasons: [],
				isRelayDomainVerified: precomputed.isRelayDomainVerified,
				isGlobalBreakerOpen: false,
			}
		: undefined;
}
