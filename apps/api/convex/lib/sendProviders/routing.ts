/**
 * Send route resolution — thin dispatcher.
 *
 * Looks up the strategy module by `routeConfig.strategy` and
 * calls its `select()`. Owns the fallback semantics for null configs, empty
 * enabled-provider sets, and the env-var fallback — which resolves to `null`,
 * meaning UNCONFIGURED, when neither a route nor `EMAIL_PROVIDER` names a
 * provider. There is no implicit `'mta'` default; see `resolveRoute`'s own
 * docblock for what callers must do with the null.
 *
 * The strategy switch lives behind `strategyFor()` — adding a new strategy
 * is a one-folder change in `./strategies/`.
 */

import { getOptional } from '../env';
import { isFallbackRelayEligible, routeCarriesOwnArm } from './fallbackEligibility';
import type { CapacityFallbackReason, FallbackReason } from '../validators/fallbackReason';
import { isSendProviderKind } from './types';
import type { SendProviderKind } from './types';
import { strategyFor, isSendRouteStrategyKind } from './strategies';
import type { MixContext } from './strategies';
import type {
	ProviderEntry,
	ProviderHealthStatus,
	ResolvedRoute,
	SendRouteStrategyKind,
} from './strategies/types';

export type { ProviderHealthStatus, ResolvedRoute } from './strategies/types';

/**
 * Provider route configuration as stored in the `providerRoutes` table.
 * Kept structurally identical to the pre-deepening shape in
 * `lib/emailProviders/routing.ts` so callers don't need to retype.
 */
export interface ProviderRouteConfig {
	strategy: SendRouteStrategyKind;
	providers: Array<{
		providerType: string;
		weight?: number;
		isEnabled: boolean;
	}>;
	ipPool?: string;
	deliverabilityFallback?: {
		isEnabled: boolean;
		relayProviderType: string;
		isWarmupOverflowEnabled: boolean;
	};
}

export interface DeliverabilityRouteInput {
	activeReasons: readonly Exclude<FallbackReason, CapacityFallbackReason>[];
	/** The own server declined the message because it has no room for it now. */
	capacityReason?: CapacityFallbackReason | undefined;
	isRelayDomainVerified: boolean;
	isGlobalBreakerOpen?: boolean;
}

/**
 * The two ways a configured deliverability fallback refuses to relay.
 *
 * NEITHER MESSAGE NAMES A PROVIDER. Copy such as "enable the verified Amazon
 * SES transport" would be accurate only behind an SES-only gate: it tells an
 * operator whose route names Resend, an SMTP relay or Mandrill to go configure
 * a transport their deployment has nothing to do with. The instruction that
 * survives every kind is the one the gate actually checks — configure and
 * enable the relay THIS route falls back to — and it stays true for provider
 * N+1 without an edit. The error CODES are the stable contract for callers and
 * are unchanged.
 */
export class DeliverabilityRouteError extends Error {
	readonly code: 'DELIVERABILITY_RELAY_DOMAIN_UNVERIFIED' | 'DELIVERABILITY_RELAY_UNAVAILABLE';

	constructor(reason: 'unverified' | 'unavailable' = 'unverified') {
		super(
			reason === 'unverified'
				? 'Deliverability relay refused: verify this sending domain for the configured relay provider before enabling automatic fallback.'
				: 'Deliverability relay unavailable: configure and enable the relay transport this route falls back to, or disable automatic fallback.'
		);
		this.code =
			reason === 'unverified'
				? 'DELIVERABILITY_RELAY_DOMAIN_UNVERIFIED'
				: 'DELIVERABILITY_RELAY_UNAVAILABLE';
		this.name = 'DeliverabilityRouteError';
	}
}

export class GlobalDeliveryCircuitOpenError extends Error {
	readonly code = 'GLOBAL_DELIVERY_CIRCUIT_OPEN';

	constructor() {
		super('Delivery is temporarily deferred by the organization-wide safety circuit.');
		this.name = 'GlobalDeliveryCircuitOpenError';
	}
}

/**
 * Resolve a route from an org's `providerRoutes` config. Falls through to the
 * `EMAIL_PROVIDER` env var when no config is present, no providers are enabled,
 * or the chosen strategy returns null — and returns `null` (unconfigured) when
 * not even the env names a provider. Fail-closed: there is no implicit MTA
 * default, so an unconfigured instance never silently dispatches to a phantom
 * MTA. The send entry points gate on `isDeliveryConfigured()` before a send
 * ever reaches here; the `null` return is defence-in-depth.
 */
export function resolveRoute(
	routeConfig: ProviderRouteConfig | null,
	healthStatuses?: readonly ProviderHealthStatus[],
	isReady: (kind: SendProviderKind) => boolean = () => true,
	deliverability?: DeliverabilityRouteInput,
	/**
	 * Per-recipient mix context — a recipient to decide for, or a recorded arm
	 * to replay. Only `adaptive_mix` reads it; every other strategy ignores it,
	 * so threading it through is inert for shipped routes.
	 */
	mix?: MixContext
): ResolvedRoute | null {
	if (deliverability?.isGlobalBreakerOpen) throw new GlobalDeliveryCircuitOpenError();
	if (!routeConfig) return fallback(isReady);

	if (!isSendRouteStrategyKind(routeConfig.strategy)) return fallback(isReady);

	const enabledEntries: ProviderEntry[] = routeConfig.providers
		.filter((p) => p.isEnabled && isSendProviderKind(p.providerType) && isReady(p.providerType))
		.map((p) => ({
			providerType: p.providerType as SendProviderKind,
			weight: p.weight,
			isEnabled: p.isEnabled,
		}));

	if (enabledEntries.length === 0) return fallback(isReady);

	const strategy = strategyFor(routeConfig.strategy);
	const selected = strategy.select(enabledEntries, routeConfig.ipPool, healthStatuses, mix);
	const resolved = selected ?? fallback(isReady);
	if (!resolved) return resolved;

	const fallbackConfig = routeConfig.deliverabilityFallback;
	const isHybridRelaySelection = Boolean(
		fallbackConfig?.isEnabled &&
		resolved.providerType === fallbackConfig.relayProviderType &&
		routeCarriesOwnArm(routeConfig.providers)
	);
	if (isHybridRelaySelection && !deliverability?.isRelayDomainVerified) {
		throw new DeliverabilityRouteError();
	}
	if (!deliverability) return resolved;

	const [safetyReason] = deliverability.activeReasons;
	const reason =
		safetyReason ??
		(fallbackConfig?.isWarmupOverflowEnabled ? deliverability.capacityReason : undefined);
	if (!reason || !fallbackConfig?.isEnabled) return resolved;
	// Mail the own server merely has no room for today waits there. Only a reason
	// against the own server may stop it when the fallback cannot help.
	const refuse = (why: 'unverified' | 'unavailable'): ResolvedRoute => {
		if (safetyReason !== undefined) throw new DeliverabilityRouteError(why);
		return resolved;
	};
	// A CAPABILITY question, not an identity check. Judged against this
	// resolution's own readiness predicate — the same one `enabledEntries` was
	// filtered by — so the gate and the relay lookup below can never disagree
	// about whether a transport is configured.
	if (!isFallbackRelayEligible(fallbackConfig.relayProviderType, isReady)) {
		return refuse('unavailable');
	}
	const relay = enabledEntries.find(
		(entry) => entry.providerType === fallbackConfig.relayProviderType
	);
	if (!relay) return refuse('unavailable');
	if (!deliverability.isRelayDomainVerified) return refuse('unverified');
	return {
		providerType: relay.providerType,
		source: 'deliverability_fallback',
		deliverabilityReason: reason,
	};
}

function fallback(isReady: (kind: SendProviderKind) => boolean): ResolvedRoute | null {
	const envProvider = getOptional('EMAIL_PROVIDER');
	if (envProvider && isSendProviderKind(envProvider) && isReady(envProvider)) {
		return { providerType: envProvider, source: 'env_fallback' };
	}
	return null;
}
