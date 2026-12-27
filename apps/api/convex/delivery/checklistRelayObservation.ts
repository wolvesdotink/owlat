/**
 * The `deployment.relay` checklist item: would the fallback carry this
 * deployment's mail if it were needed now?
 */

import { SES_RELAY_PROOF_MAX_AGE_MS } from '@owlat/shared/deliveryProof';
import {
	isFallbackRelayEligible,
	routeCarriesEnabledRelay,
} from '../lib/sendProviders/fallbackEligibility';
import { isConfirmableRelayKind } from '../lib/sendProviders/relayDomainVerification';
import {
	checklistObservation,
	type ChecklistObservation,
	type ChecklistRelayIdentity,
	type ChecklistVerificationContext,
} from './checklistValidatorTypes';

/**
 * The relays the fallback is set up to use. Both conditions are asked of the
 * module that owns them, so this item, `setRoute` and `resolveRoute` agree on what
 * a working fallback is. That a route also carries the own server is not asked
 * again: `setRoute` refuses to save one that does not, and a row older than that
 * rule still works.
 *
 * READINESS, NOT ENV PRESENCE, and injected rather than read here. This runs in
 * the Node runtime with no `ctx`, so `delivery/checklist.ts` resolves
 * `isSendProviderReady` and projects the answer. Reading the credentials instead
 * would report a plugin relay whose grant was revoked as ready.
 */
function readyFallbackKinds(context: ChecklistVerificationContext): string[] {
	return context.routes.flatMap((route) => {
		const fallback = route.deliverabilityFallback;
		if (fallback?.isEnabled !== true) return [];
		const isReady =
			isFallbackRelayEligible(fallback.relayProviderType, (kind) =>
				context.readyRelayKinds.includes(kind)
			) && routeCarriesEnabledRelay(route.providers, fallback.relayProviderType);
		return isReady ? [fallback.relayProviderType] : [];
	});
}

function isProofCurrent(identity: ChecklistRelayIdentity, now: number): boolean {
	return (
		identity.isProviderVerified === true &&
		identity.verifiedAt !== undefined &&
		now - identity.verifiedAt <= SES_RELAY_PROOF_MAX_AGE_MS &&
		(identity.spfProofState === 'not_applicable_manual_primary' ||
			identity.verificationResults?.spf?.verified === true)
	);
}

export function observeRelay(
	context: ChecklistVerificationContext,
	now: number
): ChecklistObservation {
	const kinds = [...new Set(readyFallbackKinds(context))];
	const confirmable = kinds.filter(isConfirmableRelayKind);
	const provable = kinds.filter((kind) => !isConfirmableRelayKind(kind));

	// A PROOF COUNTS ONLY FOR THE KIND ITS ROW NAMES, and only the rows of a relay
	// in use are judged: switching the fallback keeps the former relay's rows. EVERY
	// configured relay has to be covered, because a deployment can give its message
	// types different fallbacks.
	const identities = context.relayIdentities.filter((identity) =>
		provable.includes(identity.providerKind)
	);
	const isEveryKindProven = provable.every((kind) =>
		identities.some((identity) => identity.providerKind === kind)
	);
	const isEveryKindConfirmed =
		confirmable.length === 0 ||
		(context.verifiedDomains.length > 0 &&
			confirmable.every((kind) =>
				context.verifiedDomains.every((domain) => domain.confirmedRelayKinds.includes(kind))
			));

	const isRouteReady = kinds.length > 0;
	const isPass =
		isRouteReady &&
		isEveryKindProven &&
		identities.every((identity) => isProofCurrent(identity, now)) &&
		isEveryKindConfirmed;

	return checklistObservation(
		// A stable key: it is stored in the evidence of past runs.
		'provider-route.ses-relay-readiness',
		isPass ? 'pass' : 'warn',
		diagnosticFor(isPass, isRouteReady, isEveryKindConfirmed, confirmable.length > 0),
		[
			// All stored rows, in use or not, so a proof that did not count explains itself.
			`proof-kind=${[...new Set(context.relayIdentities.map((row) => row.providerKind))].join(',') || 'none'}`,
			`configured-relay=${kinds.join(',') || 'none'}`,
			...identities.flatMap((identity) => [
				`domain-id=${identity.domainId}`,
				`provider-verified=${identity.isProviderVerified}`,
				`verified-at=${identity.verifiedAt ?? 'missing'}`,
			]),
			// Said by a person and never checked, so the evidence must not read as a proof.
			...(confirmable.length > 0
				? context.verifiedDomains.flatMap((domain) => [
						`domain-id=${domain.domainId}`,
						...confirmable.map((kind) =>
							domain.confirmedRelayKinds.includes(kind)
								? `proof=confirmed:${kind}`
								: `proof=missing:${kind}`
						),
					])
				: []),
		]
	);
}

function diagnosticFor(
	isPass: boolean,
	isRouteReady: boolean,
	isEveryKindConfirmed: boolean,
	hasConfirmable: boolean
): string {
	if (!isRouteReady) return 'No verified relay fallback is configured.';
	if (isPass) {
		return hasConfirmable
			? 'The fallback provider is enabled, and an admin confirmed every verified domain for it.'
			: 'The deliverability fallback relay is enabled and every relay identity has a current provider and SPF proof.';
	}
	return isEveryKindConfirmed
		? 'The deliverability fallback relay is enabled, but at least one domain proof is absent or stale.'
		: 'The fallback provider is enabled, but at least one domain is not confirmed for it, so mail from that domain cannot use it.';
}
