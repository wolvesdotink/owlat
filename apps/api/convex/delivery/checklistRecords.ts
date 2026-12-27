import type { DeliverabilityCheckId, DeliverabilitySetupValue } from '@owlat/shared';
import { reverseIpAddressForDns } from '@owlat/shared/ipAddress';
import { isSpfRecord, spfTrailingAllQualifier } from '@owlat/shared/spf';
import { buildMtaStsTxtValue, mtaStsPolicyId } from '@owlat/shared/mtaStsPolicy';
import type { Doc } from '../_generated/dataModel';
import { getOptional } from '../lib/env';
import { returnPathProviderFor } from '../domains/returnPathProviders';
import { OWN_SENDING_DOMAIN_PROVIDER_KIND } from '../domains/providers';
import { DEFAULT_SPF_QUALIFIER, isSpfQualifier, RETURN_PATH_MX_PRIORITY } from '../domains/spf';
import { trackingDomainForSendingDomain } from '../domains/trackingDomainVerdict';
import { checklistTraits } from './checklistTraits';

export type ChecklistDnsRecord = {
	type?: 'TXT' | 'CNAME' | 'MX' | 'TLSA';
	host?: string;
	hostname?: string;
	value: string;
	priority?: number;
};

export function absoluteDnsRecordName(record: ChecklistDnsRecord, domain: string): string {
	const name =
		record.hostname ?? (!record.host || record.host === '@' ? domain : `${record.host}.${domain}`);
	return name.toLowerCase().replace(/\.$/, '');
}

/** An SPF `redirect=` modifier term (RFC 7208 §6.1). */
const SPF_REDIRECT_TERM_RE = /(?:^|\s)redirect=/i;

/**
 * The SPF value the checklist tells the operator to publish. A record ending in
 * `~all` or `-all` is shown as it is, the same value the Domains page shows. The
 * check does not pass on a weaker ending or on none, so such a stored record is
 * shown with the ending the generator defaults to:
 *
 *   - a trailing `?all` / `+all` / bare `all` becomes `~all`;
 *   - an SPF record with no trailing `all` gets ` ~all` appended;
 *   - a record that delegates its policy with `redirect=` is returned
 *     unchanged, because any `all` mechanism disables the redirect
 *     (RFC 7208 §6.1) — the ending has to be set on the redirect target;
 *   - a value that is not an SPF record is returned unchanged.
 */
export function verifiableSpfRecordValue(value: string): string {
	const trimmed = value.trim();
	const qualifier = spfTrailingAllQualifier(trimmed);
	if (isSpfQualifier(qualifier)) return trimmed;
	if (qualifier !== null) return trimmed.replace(/\S+$/, DEFAULT_SPF_QUALIFIER);
	if (!isSpfRecord(trimmed) || SPF_REDIRECT_TERM_RE.test(trimmed)) return trimmed;
	return `${trimmed} ${DEFAULT_SPF_QUALIFIER}`;
}

/** Where the SPF record that `domain.spf` judges lives, and its index in `mailFrom` if there. */
export type ChecklistSpfSource =
	| { kind: 'apex'; record: ChecklistDnsRecord }
	| { kind: 'return-path'; record: ChecklistDnsRecord; host: string; mailFromIndex: number };

/**
 * The SPF record receivers evaluate for this domain's mail. Receivers check
 * SPF against the envelope MAIL FROM domain (RFC 7208 §2.4). That is the apex
 * when the provider generated an apex record; otherwise it is the active
 * return-path (bounce) host, whose SPF TXT the `mailFrom` bundle carries. An
 * own-MTA install without `MTA_SPF_INCLUDE` generates no apex record at all,
 * and the checklist must not hold it to one nobody asked the operator to
 * publish. `null` when neither record exists.
 */
export function checklistSpfSource(
	domain: Pick<Doc<'domains'>, 'domain' | 'dnsRecords' | 'providerType' | 'returnPathHost'>
): ChecklistSpfSource | null {
	if (domain.dnsRecords.spf) return { kind: 'apex', record: domain.dnsRecords.spf };
	const configured = domain.returnPathHost?.toLowerCase().replace(/\.$/, '');
	const host =
		returnPathProviderFor(domain.providerType)?.activeHost(domain.domain, configured) ?? null;
	if (!host) return null;
	const mailFrom = domain.dnsRecords.mailFrom ?? [];
	const mailFromIndex = mailFrom.findIndex(
		(record) =>
			(record.type ?? 'TXT') === 'TXT' &&
			isSpfRecord(record.value) &&
			absoluteDnsRecordName(record, domain.domain) === host
	);
	const record = mailFrom[mailFromIndex];
	return record ? { kind: 'return-path', record, host, mailFromIndex } : null;
}

function dnsSetupValue(
	itemId: DeliverabilityCheckId,
	domain: string,
	record: ChecklistDnsRecord,
	index: number
): DeliverabilitySetupValue {
	const recordType = record.type ?? 'TXT';
	return {
		kind: 'dns_record',
		id: `${itemId}:${index}`,
		label: `${recordType} record`,
		name: absoluteDnsRecordName(record, domain),
		recordType,
		value: record.priority === undefined ? record.value : `${record.priority} ${record.value}`,
		ttl: 3_600,
	};
}

export function domainSetupValuesForItem(
	itemId: DeliverabilityCheckId,
	domain: Doc<'domains'>,
	trackingDomains: readonly Doc<'trackingDomains'>[],
	settings: Doc<'instanceSettings'> | null
): DeliverabilitySetupValue[] {
	let records: ChecklistDnsRecord[] = [];
	switch (itemId) {
		case 'domain.spf': {
			const source = checklistSpfSource(domain);
			records = source
				? [{ ...source.record, value: verifiableSpfRecordValue(source.record.value) }]
				: [];
			break;
		}
		case 'domain.dkim':
			// The optional Ed25519 record is not part of the DKIM check.
			records = (domain.dnsRecords.dkim ?? []).filter((record) => record.optional !== true);
			break;
		case 'domain.dmarc':
			records = domain.dnsRecords.dmarc ? [domain.dnsRecords.dmarc] : [];
			break;
		case 'domain.return_path':
			records = domain.dnsRecords.mailFrom ?? [];
			break;
		case 'domain.mta_sts': {
			const mode = settings?.mtaStsMode ?? 'none';
			const mailHost = getOptional('EHLO_HOSTNAME')?.trim();
			// Never for a send-only domain. An MTA-STS policy tells every compatible
			// sender that mail for this domain must go to OUR MX over validated TLS —
			// but this domain's MX is Google's or Microsoft's, so in `enforce` mode
			// publishing it blackholes the customer's inbound mail, and in `testing`
			// mode it generates failure reports about a hop we do not run. The domain
			// panel already suppresses the MTA guidance for these domains; the
			// checklist is the second surface that hands out the same record, and it
			// hands it out as a copy-paste value under a "publish this" heading.
			if (mode !== 'none' && mailHost && domain.receivingMode !== 'external') {
				records = [
					{
						type: 'TXT',
						hostname: `_mta-sts.${domain.domain}`,
						value: buildMtaStsTxtValue(mtaStsPolicyId(mode, [mailHost])),
					},
				];
			}
			break;
		}
		case 'domain.tls_rpt':
			records =
				domain.dnsRecords.tlsRpt?.type !== 'TLSA' && domain.dnsRecords.tlsRpt
					? [domain.dnsRecords.tlsRpt]
					: [];
			break;
		case 'domain.tlsa':
			records = domain.dnsRecords.tlsa
				? [domain.dnsRecords.tlsa]
				: domain.dnsRecords.tlsRpt?.type === 'TLSA'
					? [domain.dnsRecords.tlsRpt]
					: [];
			break;
		case 'domain.bounce_mx': {
			const host = returnPathProviderFor(domain.providerType)?.activeHost(
				domain.domain,
				domain.returnPathHost?.toLowerCase().replace(/\.$/, '')
			);
			const mailHost = getOptional('EHLO_HOSTNAME')?.trim().toLowerCase().replace(/\.$/, '');
			if (domain.providerType === OWN_SENDING_DOMAIN_PROVIDER_KIND && host && mailHost) {
				records = [
					{ type: 'MX', hostname: host, value: mailHost, priority: RETURN_PATH_MX_PRIORITY },
				];
			}
			break;
		}
		case 'domain.tracking': {
			const tracking = trackingDomainForSendingDomain(trackingDomains, domain.domain);
			if (tracking) {
				records = [
					{
						type: 'CNAME',
						hostname: tracking.domain,
						value: tracking.cnameTarget,
					},
				];
			}
			break;
		}
		default:
			break;
	}
	return records.map((record, index) => dnsSetupValue(itemId, domain.domain, record, index));
}

function ptrRecordName(ip: string): string | null {
	const reversed = reverseIpAddressForDns(ip);
	if (!reversed) return null;
	return `${reversed}.${ip.includes(':') ? 'ip6.arpa' : 'in-addr.arpa'}`;
}

/** Exact deployment-side values derived from the live MTA identity snapshot. */
export function deploymentSetupValuesForItem(
	itemId: DeliverabilityCheckId,
	warming: Doc<'warmingState'> | null
): DeliverabilitySetupValue[] {
	if (!warming) return [];
	const ipv6Item = checklistTraits(itemId).addressFamily === 'ipv6';
	const ips = warming.ips.filter((entry) => entry.ip.includes(':') === ipv6Item);
	if (itemId === 'deployment.ipv6_spf') {
		const addressesByDomain = new Map<string, Set<string>>();
		for (const entry of ips) {
			const domain = entry.ipv6Spf?.domain;
			if (!domain) continue;
			const addresses = addressesByDomain.get(domain) ?? new Set<string>();
			addresses.add(entry.ip);
			addressesByDomain.set(domain, addresses);
		}
		return [...addressesByDomain.entries()].map(([domain, addresses], index) => ({
			kind: 'spf_mechanisms',
			id: `${itemId}:${index}`,
			label: 'SPF mechanisms to add',
			domain,
			mechanisms: [...addresses].sort().map((address) => `ip6:${address}`),
			instruction:
				'Add these mechanisms to the existing SPF policy immediately before its terminal all mechanism. Do not publish a second SPF record.',
		}));
	}
	return ips.flatMap((entry, index): DeliverabilitySetupValue[] => {
		const ehlo = entry.fcrdns?.ehlo;
		const id = `${itemId}:${index}`;
		switch (itemId) {
			case 'deployment.ptr':
			case 'deployment.ipv6_ptr': {
				const name = ptrRecordName(entry.ip);
				return name && ehlo
					? [
							{
								kind: 'dns_record',
								id,
								label: 'PTR record',
								name,
								recordType: 'PTR',
								value: ehlo,
								ttl: 3_600,
							},
						]
					: [];
			}
			case 'deployment.fcrdns':
			case 'deployment.ipv6_aaaa':
				return ehlo
					? [
							{
								kind: 'dns_record',
								id,
								label: ipv6Item ? 'AAAA record' : 'A record',
								name: ehlo,
								recordType: ipv6Item ? 'AAAA' : 'A',
								value: entry.ip,
								ttl: 3_600,
							},
						]
					: [];
			case 'deployment.ehlo_ptr':
				return ehlo
					? [
							{
								kind: 'smtp_setting',
								id,
								label: 'SMTP EHLO hostname',
								setting: 'ehlo_hostname',
								value: ehlo,
							},
						]
					: [];
			default:
				return [];
		}
	});
}
