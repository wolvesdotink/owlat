/**
 * Campaign relays (read seam): which send providers carry a campaign when the
 * own MTA carries none of it. Their accounts then limit how much of it goes out
 * per day (`campaigns/dayCapacity.ts`).
 */

import type { MutationCtx, QueryCtx } from '../../_generated/server';
import { loadSendRouteFacts, routingDeferralCode, selectRouteFromFacts } from './route';
import type { SendRouteFacts } from './route';
import { OWN_ARM_TRANSPORT_KIND } from './strategies/adaptive_mix';
import { isSendProviderKind, type SendProviderKind } from './types';
import { campaignWarmingCapBinds } from './warmingCapGate';

/**
 * The relays that share a campaign, or `null` when the own MTA takes part in it
 * or nothing is known about where it goes.
 *
 * More than one for a failover or a split: once the account of one is used up,
 * its mail goes to the others, so together they carry what each of them allows.
 */
export async function loadCampaignRelays(
	ctx: QueryCtx | MutationCtx,
	now: number
): Promise<SendProviderKind[] | null> {
	const verdict = await campaignWarmingCapBinds(ctx, { now });
	if (verdict.binds || verdict.why !== 'not_own_mta') return null;

	const facts = await loadSendRouteFacts(ctx, 'campaign');
	const entries = (facts.routeConfig?.providers ?? [])
		.filter((entry) => entry.isEnabled)
		.map((entry) => entry.providerType)
		.filter(isSendProviderKind)
		.filter((kind) => facts.readyKinds.has(kind));
	const relays = entries.filter((kind) => kind !== OWN_ARM_TRANSPORT_KIND);

	switch (relays.length === 0 ? undefined : facts.routeConfig?.strategy) {
		case 'priority_failover':
			return inService(facts, relays);
		case 'workload_split':
			// A share of the audience goes through the own MTA and is limited by its warm-up.
			return relays.length < entries.length ? null : inService(facts, relays);
		case 'adaptive_mix':
			// The mix has one reference relay; a second entry never gets campaign mail.
			return relays.slice(0, 1);
		default:
			return selectedRelay(facts);
	}
}

/**
 * The relay that takes what is over the own MTA's warm-up, or `null` when nothing
 * does. It depends on the sender, whose domain has to be verified for the relay.
 */
export async function loadOverflowRelay(
	ctx: QueryCtx | MutationCtx,
	campaign: { readonly fromEmail: string | undefined; readonly now: number }
): Promise<SendProviderKind | null> {
	const verdict = await campaignWarmingCapBinds(ctx, campaign);
	return !verdict.binds && verdict.why === 'warmup_overflow_absorbs' ? verdict.relay : null;
}

/** Without the relays that are failing. One that is only used up is back within a day. */
function inService(facts: SendRouteFacts, relays: SendProviderKind[]): SendProviderKind[] {
	const failing = new Set(
		facts.healthStatuses
			.filter((health) => health.status === 'down')
			.map((health) => health.providerType)
			.filter((kind) => !facts.usedUpRelays.includes(kind))
	);
	const working = relays.filter((kind) => !failing.has(kind));
	return working.length > 0 ? working : relays;
}

function selectedRelay(facts: SendRouteFacts): SendProviderKind[] | null {
	try {
		const kind = selectRouteFromFacts(facts, 'campaign')?.providerType;
		return kind !== undefined && isSendProviderKind(kind) && kind !== OWN_ARM_TRANSPORT_KIND
			? [kind]
			: null;
	} catch (error) {
		if (routingDeferralCode(error)) return null;
		throw error;
	}
}
