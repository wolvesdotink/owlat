import type { DestinationProviderKey } from '@owlat/shared/deliverabilityRouting';
import { internal } from '../_generated/api';
import type { ActionCtx } from '../_generated/server';

/** Each domain is a point read, and a query may open 4,096 of them. */
const DOMAINS_PER_QUERY = 1_000;

/** The mailbox provider behind each domain, as the MTA's own lookups have learned it. */
export async function lookUpProviders(
	ctx: ActionCtx,
	domains: Iterable<string>
): Promise<ReadonlyMap<string, DestinationProviderKey>> {
	const wanted = [...new Set(domains)];
	const found = new Map<string, DestinationProviderKey>();
	if (wanted.length === 0) return found;
	const organizationId =
		(await ctx.runQuery(internal.campaigns.sendQueries.getSingletonOrganizationId, {})) ?? '';
	const now = Date.now();
	for (let start = 0; start < wanted.length; start += DOMAINS_PER_QUERY) {
		const chunk = wanted.slice(start, start + DOMAINS_PER_QUERY);
		const providers = await ctx.runQuery(internal.campaigns.sendPlanQueries.classifyDomains, {
			organizationId,
			domains: chunk,
			now,
		});
		for (const [index, domain] of chunk.entries()) found.set(domain, providers[index] ?? 'other');
	}
	return found;
}
