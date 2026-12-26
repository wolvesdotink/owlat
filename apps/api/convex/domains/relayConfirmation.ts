/**
 * "This domain is set up at that provider", said by an admin.
 *
 * Some relays (Resend, a plain SMTP server) offer no way to ask whether they
 * accept a From domain. Without an answer the fallback would never hand them
 * anything, so a person confirms it, and can take it back. Where the provider can
 * be asked, its answer counts and a confirmation is refused.
 */

import { v } from 'convex/values';
import { adminMutation } from '../lib/authedFunctions';
import { recordAuditLog } from '../lib/auditLog';
import { isConfirmableRelayKind } from '../lib/sendProviders/relayDomainVerification';
import { throwInvalidInput, throwNotFound } from '../_utils/errors';

export const confirmRelayDomain = adminMutation({
	args: {
		domainId: v.id('domains'),
		providerType: v.string(),
		isConfirmed: v.boolean(),
	},
	handler: async (ctx, { domainId, providerType, isConfirmed }, session) => {
		const domain = await ctx.db.get(domainId);
		if (!domain) throwNotFound('Sending domain');
		const others = (domain.confirmedRelayKinds ?? []).filter((kind) => kind !== providerType);
		const wasConfirmed = others.length !== (domain.confirmedRelayKinds?.length ?? 0);
		// Taking a confirmation back works for a provider that is gone by now, too.
		if (isConfirmed && !isConfirmableRelayKind(providerType)) {
			throwInvalidInput('This provider is asked about the domain directly');
		}
		if (isConfirmed && domain.status !== 'verified') {
			throwInvalidInput('Verify the domain in Owlat before confirming it at a provider');
		}
		if (wasConfirmed === isConfirmed) return { isConfirmed };
		await ctx.db.patch(domainId, {
			confirmedRelayKinds: isConfirmed ? [...others, providerType] : others,
			updatedAt: Date.now(),
		});
		await recordAuditLog(ctx, {
			userId: session.userId,
			organizationId: session.activeOrganizationId,
			action: isConfirmed
				? 'sending_domain.relay_confirmed'
				: 'sending_domain.relay_confirmation_removed',
			resource: 'sending_domain',
			resourceId: domainId,
			details: { domain: domain.domain, providerType },
		});
		return { isConfirmed };
	},
});
