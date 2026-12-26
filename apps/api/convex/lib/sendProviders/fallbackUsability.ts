/**
 * "Can the fallback carry a message from this address right now?"
 *
 * The same links `resolveRoute` needs before it relays, asked without resolving
 * a route: the fallback is on, its provider may be a relay and is configured, the
 * route carries it and our own server, and the From domain is set up there. Any
 * missing link and the fallback must not be offered to the mail server, which
 * would otherwise decline mail that then has nowhere to go.
 */

import type { ProviderRouteConfig } from './routing';
import {
	isFallbackRelayEligible,
	routeCarriesEnabledRelay,
	routeCarriesOwnArm,
} from './fallbackEligibility';
import { isSendProviderKind, type SendProviderKind } from './types';

/** The fallback provider a route could use, leaving the From domain aside. */
export function readyFallbackKind(
	routeConfig: Pick<ProviderRouteConfig, 'providers' | 'deliverabilityFallback'> | null,
	isReady: (kind: SendProviderKind) => boolean
): SendProviderKind | null {
	const fallback = routeConfig?.deliverabilityFallback;
	if (!routeConfig || !fallback?.isEnabled) return null;
	const kind = fallback.relayProviderType;
	return isSendProviderKind(kind) &&
		isFallbackRelayEligible(kind, isReady) &&
		routeCarriesEnabledRelay(routeConfig.providers, kind) &&
		routeCarriesOwnArm(routeConfig.providers)
		? kind
		: null;
}

export interface FallbackUsability {
	/** The fallback can carry this message. */
	readonly isUsable: boolean;
	/** It may also take what the own server has no room for today. */
	readonly takesOverflow: boolean;
}

export function fallbackUsability(
	routeConfig: ProviderRouteConfig | null,
	isReady: (kind: SendProviderKind) => boolean,
	isRelayDomainVerified: boolean
): FallbackUsability {
	const isUsable = isRelayDomainVerified && readyFallbackKind(routeConfig, isReady) !== null;
	return {
		isUsable,
		takesOverflow:
			isUsable && routeConfig?.deliverabilityFallback?.isWarmupOverflowEnabled === true,
	};
}
