import type { DeliverabilityCheckId } from '@owlat/shared';

type ChecklistProviderGuidance = 'vps_reverse_dns' | 'vps_port_25' | 'vps_ipv6' | 'dns' | null;

/**
 * `outbound_identity` marks a check that reads the MTA's per-IP identity
 * verdicts (PTR, FCrDNS, source address, IPv6 SPF). It rides on `warming`, the
 * payload those verdicts arrive in, and asks the MTA to re-observe them first.
 * `tracking_check` likewise rides on `tracking`: the item reports the verdict a
 * tracking domain check stored, and asks for a new check first.
 */
type ChecklistContextDependency =
	| 'warming'
	| 'outbound_identity'
	| 'mta_health'
	| 'relay'
	| 'tracking'
	| 'tracking_check'
	| 'postmaster';

type ChecklistItemTraits = {
	scope: 'deployment' | 'domain';
	addressFamily: 'ipv4' | 'ipv6' | null;
	providerGuidance: ChecklistProviderGuidance;
	needsDomainDnsBundle: boolean;
	needsDnsProvider: boolean;
	contextDependencies: readonly ChecklistContextDependency[];
};

const deployment = (
	addressFamily: ChecklistItemTraits['addressFamily'],
	providerGuidance: ChecklistProviderGuidance = null,
	contextDependencies: readonly ChecklistContextDependency[] = []
): ChecklistItemTraits => ({
	scope: 'deployment',
	addressFamily,
	providerGuidance,
	needsDomainDnsBundle: false,
	needsDnsProvider: false,
	contextDependencies,
});

const domain = (
	providerGuidance: ChecklistProviderGuidance = null,
	needsDomainDnsBundle = false,
	needsDnsProvider = false,
	contextDependencies: readonly ChecklistContextDependency[] = []
): ChecklistItemTraits => ({
	scope: 'domain',
	addressFamily: null,
	providerGuidance,
	needsDomainDnsBundle,
	needsDnsProvider,
	contextDependencies,
});

/**
 * Exhaustive operational traits for the canonical checklist taxonomy.
 * Validators, guidance, and record rendering consume this registry instead of
 * maintaining independent item-id lists and switches that can drift.
 */
export const CHECKLIST_ITEM_TRAITS = {
	'deployment.ptr': deployment('ipv4', 'vps_reverse_dns', ['warming', 'outbound_identity']),
	'deployment.fcrdns': deployment('ipv4', 'vps_reverse_dns', ['warming', 'outbound_identity']),
	'deployment.ptr_nongeneric': deployment('ipv4', 'vps_reverse_dns', [
		'warming',
		'outbound_identity',
	]),
	'deployment.ehlo_ptr': deployment('ipv4', null, ['warming', 'outbound_identity']),
	'deployment.port25': deployment('ipv4', 'vps_port_25', ['warming', 'mta_health']),
	'deployment.source_ip': deployment(null, null, ['mta_health']),
	'deployment.tls': deployment(null, null, ['mta_health']),
	'deployment.dnsbl': deployment('ipv4', null, ['warming']),
	'deployment.warmup': deployment(null, null, ['warming']),
	'deployment.relay': deployment(null, null, ['relay']),
	'deployment.ipv6_address': deployment('ipv6', 'vps_ipv6', ['warming']),
	'deployment.ipv6_source': deployment('ipv6', null, ['warming', 'outbound_identity']),
	'deployment.ipv6_ptr': deployment('ipv6', 'vps_reverse_dns', ['warming', 'outbound_identity']),
	'deployment.ipv6_aaaa': deployment('ipv6', 'dns', ['warming', 'outbound_identity']),
	'deployment.ipv6_spf': deployment('ipv6', 'dns', ['warming', 'outbound_identity']),
	'deployment.ipv6_pool': deployment('ipv6', null, ['warming']),
	'domain.spf': domain('dns', true, true),
	'domain.dkim': domain('dns', true, true),
	'domain.dmarc': domain('dns', true, true),
	'domain.return_path': domain('dns', true, true),
	'domain.from_mx': domain('dns', false, true),
	'domain.bounce_mx': domain('dns', false, true),
	'domain.blocklist': domain(null, false, false, ['tracking']),
	'domain.mta_sts': domain('dns', false, true),
	'domain.tls_rpt': domain('dns', true, true),
	'domain.tlsa': domain('dns', true, true),
	'domain.tracking': domain('dns', false, true, ['tracking', 'tracking_check']),
	'domain.unsubscribe': domain(),
	'domain.postmaster': domain(null, false, false, ['postmaster']),
	'domain.spam_rate': domain(null, false, false, ['postmaster']),
} as const satisfies Record<DeliverabilityCheckId, ChecklistItemTraits>;

const CHECKLIST_ITEM_IDS = Object.keys(CHECKLIST_ITEM_TRAITS) as DeliverabilityCheckId[];

export const DEPLOYMENT_CHECK_IDS = CHECKLIST_ITEM_IDS.filter(
	(itemId) => CHECKLIST_ITEM_TRAITS[itemId].scope === 'deployment'
);

export const DOMAIN_CHECK_IDS = CHECKLIST_ITEM_IDS.filter(
	(itemId) => CHECKLIST_ITEM_TRAITS[itemId].scope === 'domain'
);

export function checklistTraits(itemId: DeliverabilityCheckId): ChecklistItemTraits {
	return CHECKLIST_ITEM_TRAITS[itemId];
}
