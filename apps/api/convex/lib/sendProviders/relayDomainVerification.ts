/**
 * Relay-domain verification (read seam).
 *
 * "May we hand this From domain to the configured relay?" — the DNS/identity
 * proof half of the deliverability fallback, extracted from `route.ts` so
 * both the full per-message resolver and the health-free cell seam call one
 * implementation. Every read here is an indexed point read: the seam runs
 * inside enqueue transactions.
 *
 * The answer comes from the SENDING-DOMAIN PROVIDER REGISTRY, not from an
 * identity check. This module used to open with `relayProviderType !== 'ses' →
 * false` and then inline SES's proof, which made "verifiable" mean "is SES";
 * the proof now lives with the provider that owns it
 * (`domains/providers/<kind>/`) and this file only routes the question.
 */

import type { Doc } from '../../_generated/dataModel';
import type { MutationCtx, QueryCtx } from '../../_generated/server';
import { relayIdentityProviderFor } from '../../domains/providers';
import { domainVerificationFor, isSendProviderKind } from './catalog';
import { OWN_ARM_TRANSPORT_KIND } from './strategies/adaptive_mix';

/**
 * True iff `domainName` may be handed to the configured relay provider: a fresh,
 * complete proof where the provider can be asked, an admin's confirmation where
 * it cannot.
 *
 * The confirmation never stands in for a proof that could be had. A kind with a
 * registered identity provider is answered by that provider alone, and one that
 * declares an identity API without a provider here stays unverifiable, as does
 * our own MTA (never a fallback relay) and a retired kind a stored route names.
 * An unverifiable relay is not an error: it simply never gets handed the domain.
 *
 * THE REGISTRY IS THE COMPOSED ONE, so a bundled plugin transport that
 * contributed a `domainIdentity` answers here exactly as `ses` and `mandrill` do
 * — same call, same fail-closed default, no branch on tier. This file names no
 * provider.
 */
export async function relayDomainVerified(
	ctx: QueryCtx | MutationCtx,
	domainName: string,
	relayProviderType: string,
	now: number
): Promise<boolean> {
	const provider = relayIdentityProviderFor(relayProviderType);
	if (provider) return await provider.relayDomainVerified(ctx, domainName, now);
	if (!isConfirmableRelayKind(relayProviderType)) return false;
	const domain = await ctx.db
		.query('domains')
		.withIndex('by_domain', (q) => q.eq('domain', domainName))
		.first();
	return domain !== null && isRelayDomainConfirmed(domain, relayProviderType);
}

/** A relay that cannot be asked whether it knows a domain, so a person has to say it. */
export function isConfirmableRelayKind(kind: string): boolean {
	return (
		kind !== OWN_ARM_TRANSPORT_KIND &&
		isSendProviderKind(kind) &&
		domainVerificationFor(kind) === 'none' &&
		relayIdentityProviderFor(kind) === undefined
	);
}

/** The confirmation counts only while Owlat itself has the domain verified. */
export function isRelayDomainConfirmed(
	domain: Pick<Doc<'domains'>, 'status' | 'confirmedRelayKinds'>,
	relayKind: string
): boolean {
	return domain.status === 'verified' && (domain.confirmedRelayKinds?.includes(relayKind) ?? false);
}
