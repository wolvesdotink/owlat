import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildMtaStsTxtValue, mtaStsPolicyId } from '@owlat/shared/mtaStsPolicy';
import type { Doc } from '../../_generated/dataModel';
import {
	deploymentSetupValuesForItem,
	domainSetupValuesForItem,
	verifiableSpfRecordValue,
} from '../checklistRecords';

describe('Deliverability Center setup values', () => {
	afterEach(() => vi.unstubAllEnvs());

	it('represents TLS-RPT and TLSA independently when both are configured', () => {
		const domain = {
			domain: 'example.test',
			dnsRecords: {
				tlsRpt: {
					type: 'TXT',
					host: '_smtp._tls',
					value: 'v=TLSRPTv1; rua=mailto:tls@example.test',
				},
				tlsa: {
					type: 'TLSA',
					host: '_25._tcp.mail',
					value: '3 1 1 abcdef',
				},
			},
		} as unknown as Doc<'domains'>;
		expect(domainSetupValuesForItem('domain.tls_rpt', domain, [], null)).toMatchObject([
			{ kind: 'dns_record', recordType: 'TXT', name: '_smtp._tls.example.test' },
		]);
		expect(domainSetupValuesForItem('domain.tlsa', domain, [], null)).toMatchObject([
			{ kind: 'dns_record', recordType: 'TLSA', name: '_25._tcp.mail.example.test' },
		]);
	});

	it('shows the bounce MX the return-path host needs on the built-in mail server', () => {
		vi.stubEnv('EHLO_HOSTNAME', 'mail.owlat.example');
		vi.stubEnv('MTA_RETURN_PATH_DOMAIN', 'bounces.owlat.example');
		const domain = (providerType: string) =>
			({ domain: 'example.test', providerType, dnsRecords: {} }) as unknown as Doc<'domains'>;
		expect(domainSetupValuesForItem('domain.bounce_mx', domain('mta'), [], null)).toMatchObject([
			{
				kind: 'dns_record',
				recordType: 'MX',
				name: 'bounces.owlat.example',
				value: '10 mail.owlat.example',
			},
		]);
		expect(domainSetupValuesForItem('domain.bounce_mx', domain('ses'), [], null)).toEqual([]);
	});

	it('shows the CNAME of the tracking domain a sending subdomain shares with its parent', () => {
		const domain = { domain: 'mail.example.test', dnsRecords: {} } as unknown as Doc<'domains'>;
		const tracking = [
			{ domain: 'links.example.test', cnameTarget: 'rest.owlat.example', createdAt: 1 },
		] as unknown as Doc<'trackingDomains'>[];
		expect(domainSetupValuesForItem('domain.tracking', domain, tracking, null)).toMatchObject([
			{ recordType: 'CNAME', name: 'links.example.test', value: 'rest.owlat.example' },
		]);
	});

	it('emits one additive SPF fragment for every IPv6 policy host', () => {
		const warming = {
			ips: [
				{ ip: '2001:db8::2', ipv6Spf: { domain: 'bounce.example.test' } },
				{ ip: '2001:db8::1', ipv6Spf: { domain: 'bounce.example.test' } },
			],
		} as unknown as Doc<'warmingState'>;
		const records = deploymentSetupValuesForItem('deployment.ipv6_spf', warming);
		expect(records).toEqual([
			expect.objectContaining({
				kind: 'spf_mechanisms',
				domain: 'bounce.example.test',
				mechanisms: ['ip6:2001:db8::1', 'ip6:2001:db8::2'],
				instruction: expect.stringContaining('existing SPF policy'),
			}),
		]);
		expect(
			records.filter(
				(record) => record.kind === 'spf_mechanisms' && record.domain === 'bounce.example.test'
			)
		).toHaveLength(1);
		expect(records[0]).not.toHaveProperty('recordType');
		expect(records[0]).not.toHaveProperty('ttl');
	});

	it.each([
		['~all', '~all'],
		['-all', '-all'],
		['all', '~all'],
	])('shows a domain SPF record ending in %s as one ending in %s', (qualifier, shown) => {
		const domain = {
			domain: 'example.test',
			dnsRecords: {
				spf: {
					type: 'TXT',
					host: '@',
					value: `v=spf1 include:sender.example ${qualifier}`,
				},
			},
		} as unknown as Doc<'domains'>;

		expect(domainSetupValuesForItem('domain.spf', domain, [], null)).toMatchObject([
			{
				kind: 'dns_record',
				name: 'example.test',
				recordType: 'TXT',
				value: `v=spf1 include:sender.example ${shown}`,
			},
		]);
	});

	it.each([
		[
			'a soft-fail record',
			'v=spf1 include:sender.example ~all',
			'v=spf1 include:sender.example ~all',
		],
		['a bare all', 'v=spf1 mx all', 'v=spf1 mx ~all'],
		['an upper-case +ALL', 'V=SPF1 MX +ALL', 'V=SPF1 MX ~all'],
		['a hard-fail record', ' v=spf1 mx -all ', 'v=spf1 mx -all'],
		['a record with no all', 'v=spf1 include:sender.example', 'v=spf1 include:sender.example ~all'],
		[
			'a redirect= record (an all would disable the redirect)',
			'v=spf1 redirect=_spf.example.com',
			'v=spf1 redirect=_spf.example.com',
		],
		['an unknown version string', 'v=spf1:broken ~all', 'v=spf1:broken ~all'],
		['a non-SPF value', 'v=DMARC1; p=none', 'v=DMARC1; p=none'],
	])('shows a value that can verify for %s', (_label, value, shown) => {
		expect(verifiableSpfRecordValue(value)).toBe(shown);
	});

	it('shows the return-path SPF record when no apex SPF record was generated', () => {
		const domain = {
			domain: 'example.test',
			providerType: 'mta',
			returnPathHost: 'bounce.example.test',
			dnsRecords: {
				mailFrom: [
					{ type: 'MX', hostname: 'bounce.example.test', value: 'mail.example.test', priority: 10 },
					{ type: 'TXT', hostname: 'bounce.example.test', value: 'v=spf1 ip4:203.0.113.10 ~all' },
				],
			},
		} as unknown as Doc<'domains'>;
		expect(domainSetupValuesForItem('domain.spf', domain, [], null)).toMatchObject([
			{
				kind: 'dns_record',
				name: 'bounce.example.test',
				recordType: 'TXT',
				value: 'v=spf1 ip4:203.0.113.10 ~all',
			},
		]);
	});

	it('derives MTA-STS guidance from the deployment EHLO policy source', () => {
		vi.stubEnv('EHLO_HOSTNAME', 'canonical.example.test');
		const domain = {
			domain: 'example.test',
			dnsRecords: {},
		} as unknown as Doc<'domains'>;
		const settings = { mtaStsMode: 'enforce' } as unknown as Doc<'instanceSettings'>;
		const warming = {
			ips: [{ ip: '203.0.113.10', fcrdns: { ehlo: 'per-ip.example.test' } }],
		} as unknown as Doc<'warmingState'>;
		expect(deploymentSetupValuesForItem('deployment.fcrdns', warming)[0]).toMatchObject({
			kind: 'dns_record',
			name: 'per-ip.example.test',
		});
		const records = domainSetupValuesForItem('domain.mta_sts', domain, [], settings);
		expect(records).toHaveLength(1);
		expect(records[0]).toMatchObject({
			kind: 'dns_record',
			value: buildMtaStsTxtValue(mtaStsPolicyId('enforce', ['canonical.example.test'])),
		});
		expect(records[0]?.kind === 'dns_record' ? records[0].value : '').not.toContain(
			'per-ip.example.test'
		);
	});

	it('generates no MTA-STS record for a domain whose mail is received elsewhere', () => {
		// An MTA-STS policy names OUR MX and tells every compatible sender to use
		// it. This domain's MX is Google's, so in `enforce` mode publishing the
		// record blackholes the customer's inbound mail. The checklist hands these
		// values out as copy-paste DNS under a "publish this" heading, so an
		// external-receiving domain must get nothing here at all.
		vi.stubEnv('EHLO_HOSTNAME', 'canonical.example.test');
		const domain = {
			domain: 'example.test',
			dnsRecords: {},
			receivingMode: 'external',
			externalReceivingProvider: 'google',
		} as unknown as Doc<'domains'>;
		const settings = { mtaStsMode: 'enforce' } as unknown as Doc<'instanceSettings'>;
		expect(domainSetupValuesForItem('domain.mta_sts', domain, [], settings)).toEqual([]);
	});
});
