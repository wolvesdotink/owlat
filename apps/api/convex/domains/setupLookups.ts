'use node';

/**
 * DNS reads behind the hints of the domain setup pages. They run here and not in
 * the browser, because the web build's content security policy allows no DNS
 * resolver, and a public one would learn which domains are being added.
 *
 * Neither is a general DNS query. One reads a domain this organization has
 * added; the other says only whether a zone exists. Both advise: a lookup that
 * gets no answer yields no hint, never an error.
 */

import { v } from 'convex/values';
import { Resolver } from 'node:dns/promises';
import { trySplitZone } from '@owlat/shared/dnsZone';
import { suggestSpfMerge, type SpfCoexistenceSuggestion } from '@owlat/shared/spf';
import { internal } from '../_generated/api';
import { authedAction } from '../lib/authedFunctions';
import { rateLimiter } from '../lib/rateLimiter';
import { throwNotFound, throwUnauthenticated } from '../_utils/errors';
import { dnsRecordLookupName } from './dnsRecordNames';

/** One query's timeout. c-ares doubles it for the second try. */
const LOOKUP_OPTIONS = { timeout: 2_000, tries: 2 };

/**
 * The one SPF record to publish at a domain that already has one of its own.
 * `null` when there is nothing to merge.
 */
// authz: any member, like `dnsVerification.verifyDomain`, which reads the same
// record. The domain comes from the row, never from the caller.
export const suggestMergedSpf = authedAction({
	args: { domainId: v.id('domains') },
	handler: async (ctx, args): Promise<SpfCoexistenceSuggestion | null> => {
		const domain = await ctx.runQuery(internal.domains.queries.getDomainForRegistration, args);
		if (!domain) throwNotFound('Domain');
		const spf = domain.dnsRecords.spf;
		if (!spf) return null;
		try {
			const records = await new Resolver(LOOKUP_OPTIONS).resolveTxt(
				dnsRecordLookupName('spf', spf, domain.domain)
			);
			return suggestSpfMerge(
				records.map((chunks) => chunks.join('')),
				spf.value
			);
		} catch {
			return null;
		}
	},
});

/**
 * Whether the zone of a domain about to be added exists: `false` only when DNS
 * says there is no such name, which is nearly always a typo. `null` is "could
 * not tell", which includes a caller over the rate limit.
 */
// authz: the admin floor of `domains.create`, enforced via
// internal.auth.membership.assertOrgAdmin before any lookup.
export const checkZoneExists = authedAction({
	args: { domain: v.string() },
	handler: async (ctx, args): Promise<boolean | null> => {
		await ctx.runQuery(internal.auth.membership.assertOrgAdmin, {});
		const zone = trySplitZone(args.domain)?.registrable;
		if (!zone) return null;
		const identity = await ctx.auth.getUserIdentity();
		if (!identity) throwUnauthenticated();
		const limit = await rateLimiter.limit(ctx, 'domainZoneCheck', { key: identity.subject });
		if (!limit.ok) return null;
		try {
			return (await new Resolver(LOOKUP_OPTIONS).resolveNs(zone)).length > 0 ? true : null;
		} catch (error) {
			return (error as { code?: unknown } | null)?.code === 'ENOTFOUND' ? false : null;
		}
	},
});
