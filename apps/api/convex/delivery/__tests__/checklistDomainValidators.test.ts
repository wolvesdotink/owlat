import dns from 'node:dns/promises';
import { generateKeyPairSync } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DELIVERABILITY_NOT_MEASURED } from '@owlat/shared';

vi.mock('../checklistProviderDetection', () => ({
	detectDomainDnsProvider: vi.fn(async () => null),
	dnsProviderObservation: vi.fn(() => []),
}));
vi.mock('../../domains/dnsVerification', () => ({
	runDnsLookups: vi.fn(),
}));

import { runDnsLookups } from '../../domains/dnsVerification';
import { observeDomainCheck } from '../checklistDomainValidators';
import type { ChecklistVerificationContext } from '../checklistValidatorTypes';

function context(
	domain: Record<string, unknown>,
	dnsRecords: Record<string, unknown>
): ChecklistVerificationContext {
	return {
		domain: {
			domain: 'example.test',
			providerType: 'mta',
			dnsRecords,
			...domain,
		},
		settings: null,
		warming: null,
		routes: [],
		relayIdentities: [],
		verifiedDomains: [],
		tracking: [],
		postmaster: null,
	} as unknown as ChecklistVerificationContext;
}

function rsaDkimRecord(modulusLength: number): string {
	const { publicKey } = generateKeyPairSync('rsa', { modulusLength });
	const encoded = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
	return `v=DKIM1; k=rsa; p=${encoded}`;
}

describe('domain checklist validation', () => {
	beforeEach(() => vi.mocked(runDnsLookups).mockReset());
	afterEach(() => vi.unstubAllEnvs());

	it.each(['~all', '-all', '~all exp=explain.example.com'])(
		'passes a live SPF record ending in %s, the record the Domains page shows',
		async (ending) => {
			const policy = `v=spf1 include:sender.example ${ending}`;
			vi.mocked(runDnsLookups).mockResolvedValue({
				spf: { verified: true, foundValue: policy },
			} as never);
			await expect(
				observeDomainCheck(
					{} as never,
					'domain.spf',
					context({}, { spf: { type: 'TXT', host: '@', value: policy } }),
					true
				)
			).resolves.toMatchObject({
				status: 'pass',
				diagnostic: 'SPF is live and authorizes your sending hosts.',
			});
		}
	);

	it.each(['?all', '+all', 'all', 'redirect=_spf.example.com', ''])(
		'retries a live SPF policy ending in "%s" before failing',
		async (qualifier) => {
			const policy = `v=spf1 include:sender.example ${qualifier}`.trim();
			vi.mocked(runDnsLookups).mockResolvedValue({
				spf: { verified: true, foundValue: policy },
			} as never);
			await expect(
				observeDomainCheck(
					{} as never,
					'domain.spf',
					context({}, { spf: { type: 'TXT', host: '@', value: policy } }),
					false
				)
			).resolves.toMatchObject({
				status: 'pending-dns',
				diagnostic: expect.stringContaining('must end in ~all or -all'),
			});
			await expect(
				observeDomainCheck(
					{} as never,
					'domain.spf',
					context({}, { spf: { type: 'TXT', host: '@', value: policy } }),
					true
				)
			).resolves.toMatchObject({ status: 'fail' });
		}
	);

	it('passes a published -all record when the generated one ends in ~all', async () => {
		vi.mocked(runDnsLookups).mockResolvedValue({
			spf: {
				verified: true,
				foundValue: 'v=spf1 include:sender.example -all',
			},
		} as never);
		await expect(
			observeDomainCheck(
				{} as never,
				'domain.spf',
				context(
					{},
					{ spf: { type: 'TXT', host: '@', value: 'v=spf1 include:sender.example ~all' } }
				),
				false
			)
		).resolves.toMatchObject({ status: 'pass' });
	});

	it('looks SPF up against the stored record, the same input the Domains verifier uses', async () => {
		vi.mocked(runDnsLookups).mockResolvedValue({
			spf: { verified: true, foundValue: 'v=spf1 include:sender.example -all' },
		} as never);
		const records = {
			spf: { type: 'TXT', host: '@', value: 'v=spf1 include:sender.example ~all' },
		};
		await observeDomainCheck({} as never, 'domain.spf', context({}, records), false);
		expect(runDnsLookups).toHaveBeenCalledWith('example.test', records);
	});

	describe('a domain whose provider generated no apex SPF record', () => {
		const bounceSpf = 'v=spf1 ip4:203.0.113.10 ~all';
		const records = {
			dkim: [{ type: 'TXT', host: 's1._domainkey', value: 'v=DKIM1; p=key' }],
			dmarc: { type: 'TXT', host: '_dmarc', value: 'v=DMARC1; p=none' },
			mailFrom: [
				{ type: 'MX', hostname: 'bounce.example.test', value: 'mail.example.test', priority: 10 },
				{ type: 'TXT', hostname: 'bounce.example.test', value: bounceSpf },
			],
		};
		const bounceContext = () => context({ returnPathHost: 'bounce.example.test' }, records);
		const lookups = (bounceSpfFound: string, bounceSpfVerified = true) => ({
			dkim: [{ verified: true, foundValue: 'v=DKIM1; p=key' }],
			dmarc: { verified: true, foundValue: 'v=DMARC1; p=none' },
			mailFrom: [
				{ verified: true, foundValue: '10 mail.example.test' },
				bounceSpfVerified
					? { verified: true, foundValue: bounceSpfFound }
					: { verified: false, foundValue: bounceSpfFound, error: 'No matching TXT record found' },
			],
		});

		it('passes SPF on the return-path host that receivers check', async () => {
			vi.mocked(runDnsLookups).mockResolvedValue(lookups('v=spf1 ip4:203.0.113.10 -all') as never);
			const observation = await observeDomainCheck(
				{} as never,
				'domain.spf',
				bounceContext(),
				false
			);
			expect(observation.status).toBe('pass');
			expect(observation.diagnostic).toContain('bounce.example.test');
			expect(observation.observedValues).toEqual(
				expect.arrayContaining([expect.stringContaining('"name":"bounce.example.test"')])
			);
		});

		it('holds the return-path SPF record to the same rule as an apex record', async () => {
			vi.mocked(runDnsLookups).mockResolvedValue(lookups(bounceSpf) as never);
			await expect(
				observeDomainCheck({} as never, 'domain.spf', bounceContext(), false)
			).resolves.toMatchObject({ status: 'pass' });

			vi.mocked(runDnsLookups).mockResolvedValue(lookups('v=spf1 ip4:203.0.113.10 ?all') as never);
			await expect(
				observeDomainCheck({} as never, 'domain.spf', bounceContext(), false)
			).resolves.toMatchObject({
				status: 'pending-dns',
				diagnostic: expect.stringContaining('must end in ~all or -all'),
			});
			await expect(
				observeDomainCheck({} as never, 'domain.spf', bounceContext(), true)
			).resolves.toMatchObject({ status: 'fail' });
		});

		it('reports the return-path SPF lookup error, not that SPF is live', async () => {
			vi.mocked(runDnsLookups).mockResolvedValue(lookups('v=spf1 -all', false) as never);
			const observation = await observeDomainCheck(
				{} as never,
				'domain.spf',
				bounceContext(),
				false
			);
			expect(observation.status).toBe('pending-dns');
			expect(observation.diagnostic).toBe('No matching TXT record found');
		});

		it('fails without claiming SPF is live when no SPF record exists to check', async () => {
			vi.mocked(runDnsLookups).mockResolvedValue({} as never);
			const observation = await observeDomainCheck(
				{} as never,
				'domain.spf',
				context({}, { dkim: records.dkim, dmarc: records.dmarc }),
				false
			);
			expect(observation.status).toBe('fail');
			expect(observation.diagnostic).not.toContain('SPF is live');
			expect(observation.diagnostic).toContain('MTA_SPF_INCLUDE');
		});

		it('passes DMARC when DKIM is verified and the return-path SPF record is live', async () => {
			vi.mocked(runDnsLookups).mockResolvedValue(lookups(bounceSpf) as never);
			const observation = await observeDomainCheck(
				{} as never,
				'domain.dmarc',
				bounceContext(),
				false
			);
			expect(observation.status).toBe('pass');
			expect(observation.diagnostic).toContain('bounce.example.test');
		});

		it('keeps DMARC pending while the return-path SPF record is not live', async () => {
			vi.mocked(runDnsLookups).mockResolvedValue(lookups('v=spf1 -all', false) as never);
			await expect(
				observeDomainCheck({} as never, 'domain.dmarc', bounceContext(), false)
			).resolves.toMatchObject({ status: 'pending-dns' });
		});
	});

	describe('the optional Ed25519 DKIM record', () => {
		const rsa = rsaDkimRecord(2048);
		const ed = 'v=DKIM1; k=ed25519; p=11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo=';
		const edRecord = { type: 'TXT', host: 'e1._domainkey', value: ed, optional: true };
		const records = {
			spf: { type: 'TXT', host: '@', value: 'v=spf1 include:sender.example -all' },
			dkim: [{ type: 'TXT', host: 's1._domainkey', value: rsa }, edRecord],
			dmarc: { type: 'TXT', host: '_dmarc', value: 'v=DMARC1; p=none' },
		};
		const lookups = (edResult: Record<string, unknown>) => ({
			spf: { verified: true, foundValue: 'v=spf1 include:sender.example -all' },
			dkim: [
				{ verified: true, foundValue: rsa },
				{ ...edResult, optional: true },
			],
			dmarc: { verified: true, foundValue: 'v=DMARC1; p=none' },
		});

		it.each([
			['missing', { verified: false, error: 'No matching TXT record found' }],
			['published', { verified: true, foundValue: ed }],
		])('passes DKIM with the Ed25519 record %s and calls no key weak', async (_state, edResult) => {
			vi.mocked(runDnsLookups).mockResolvedValue(lookups(edResult) as never);
			const observation = await observeDomainCheck(
				{} as never,
				'domain.dkim',
				context({}, records),
				true
			);
			expect(observation.status).toBe('pass');
			expect(observation.observedValues).not.toContain('key-bits=unparseable');
		});

		it('passes DMARC alignment with the Ed25519 record missing', async () => {
			vi.mocked(runDnsLookups).mockResolvedValue(
				lookups({ verified: false, error: 'No matching TXT record found' }) as never
			);
			await expect(
				observeDomainCheck({} as never, 'domain.dmarc', context({}, records), true)
			).resolves.toMatchObject({ status: 'pass' });
		});
	});

	it('retries strict SPF carrying a failure diagnostic before failing', async () => {
		vi.mocked(runDnsLookups).mockResolvedValue({
			spf: {
				verified: true,
				foundValue: 'v=spf1 include:sender.example -all',
				error: 'Resolver validation failed.',
			},
		} as never);
		await expect(
			observeDomainCheck(
				{} as never,
				'domain.spf',
				context(
					{},
					{ spf: { type: 'TXT', host: '@', value: 'v=spf1 include:sender.example -all' } }
				),
				false
			)
		).resolves.toMatchObject({ status: 'pending-dns' });
		await expect(
			observeDomainCheck(
				{} as never,
				'domain.spf',
				context(
					{},
					{ spf: { type: 'TXT', host: '@', value: 'v=spf1 include:sender.example -all' } }
				),
				true
			)
		).resolves.toMatchObject({ status: 'fail' });
	});

	it('retries an existing DKIM selector mismatch before failing', async () => {
		vi.mocked(runDnsLookups).mockResolvedValue({
			dkim: [
				{ verified: true, foundValue: 'v=DKIM1; p=first' },
				{ verified: false, error: 'The second selector value does not match.' },
			],
		} as never);
		await expect(
			observeDomainCheck(
				{} as never,
				'domain.dkim',
				context(
					{},
					{
						dkim: [
							{ type: 'TXT', host: 's1._domainkey', value: 'v=DKIM1; p=first' },
							{ type: 'TXT', host: 's2._domainkey', value: 'v=DKIM1; p=second' },
						],
					}
				),
				false
			)
		).resolves.toMatchObject({ status: 'pending-dns' });
		await expect(
			observeDomainCheck(
				{} as never,
				'domain.dkim',
				context(
					{},
					{
						dkim: [
							{ type: 'TXT', host: 's1._domainkey', value: 'v=DKIM1; p=first' },
							{ type: 'TXT', host: 's2._domainkey', value: 'v=DKIM1; p=second' },
						],
					}
				),
				true
			)
		).resolves.toMatchObject({ status: 'fail' });
	});

	it('retries a verified but unparseable DKIM key before failing', async () => {
		const resolveTxt = vi.spyOn(dns, 'resolveTxt').mockRejectedValue(new Error('not found'));
		const resolveCname = vi.spyOn(dns, 'resolveCname').mockRejectedValue(new Error('not found'));
		vi.mocked(runDnsLookups).mockResolvedValue({
			dkim: [{ verified: true, foundValue: 'v=DKIM1; p=unparseable' }],
		} as never);
		const dkimContext = context(
			{},
			{
				dkim: [{ type: 'TXT', host: 's1._domainkey', value: 'v=DKIM1; p=unparseable' }],
			}
		);

		await expect(
			observeDomainCheck({} as never, 'domain.dkim', dkimContext, false)
		).resolves.toMatchObject({ status: 'pending-dns' });
		await expect(
			observeDomainCheck({} as never, 'domain.dkim', dkimContext, true)
		).resolves.toMatchObject({ status: 'fail' });
		resolveTxt.mockRestore();
		resolveCname.mockRestore();
	});

	it('backs off a transient provider-managed DKIM target before warning for message proof', async () => {
		const resolveTxt = vi.spyOn(dns, 'resolveTxt').mockRejectedValue(new Error('not found'));
		const resolveCname = vi.spyOn(dns, 'resolveCname').mockRejectedValue(new Error('not found'));
		vi.mocked(runDnsLookups).mockResolvedValue({
			dkim: [{ verified: true, foundValue: 'selector.provider.test.' }],
		} as never);
		const dkimContext = context(
			{},
			{
				dkim: [
					{
						type: 'CNAME',
						host: 's1._domainkey',
						value: 'selector.provider.test',
					},
				],
			}
		);

		await expect(
			observeDomainCheck({} as never, 'domain.dkim', dkimContext, false)
		).resolves.toMatchObject({ status: 'pending-dns' });
		await expect(
			observeDomainCheck({} as never, 'domain.dkim', dkimContext, true)
		).resolves.toMatchObject({
			status: 'warn',
			diagnostic: expect.stringContaining('message-level proof'),
		});
		resolveTxt.mockRestore();
		resolveCname.mockRestore();
	});

	it('fails a provider CNAME whose terminal TXT answer contains no DKIM key', async () => {
		const resolveTxt = vi
			.spyOn(dns, 'resolveTxt')
			.mockRejectedValueOnce(new Error('CNAME has no TXT data'))
			.mockResolvedValueOnce([['google-site-verification=unrelated']]);
		const resolveCname = vi
			.spyOn(dns, 'resolveCname')
			.mockResolvedValueOnce(['selector.provider.test.']);
		vi.mocked(runDnsLookups).mockResolvedValue({
			dkim: [{ verified: true, foundValue: 'selector.provider.test.' }],
		} as never);
		const dkimContext = context(
			{},
			{
				dkim: [
					{
						type: 'CNAME',
						host: 's1._domainkey',
						value: 'selector.provider.test',
					},
				],
			}
		);

		await expect(
			observeDomainCheck({} as never, 'domain.dkim', dkimContext, true)
		).resolves.toMatchObject({
			status: 'fail',
			diagnostic: expect.stringContaining('could not be parsed'),
			observedValues: expect.arrayContaining(['key-bits=unparseable']),
		});
		expect(resolveCname).toHaveBeenCalledTimes(1);
		resolveTxt.mockRestore();
		resolveCname.mockRestore();
	});

	it('fails a provider CNAME that resolves to a known 1024-bit DKIM key', async () => {
		const weakRecord = rsaDkimRecord(1_024);
		const resolveTxt = vi.spyOn(dns, 'resolveTxt').mockResolvedValue([[weakRecord]]);
		const resolveCname = vi.spyOn(dns, 'resolveCname').mockRejectedValue(new Error('not found'));
		vi.mocked(runDnsLookups).mockResolvedValue({
			dkim: [{ verified: true, foundValue: 'selector.provider.test.' }],
		} as never);
		const dkimContext = context(
			{},
			{
				dkim: [
					{
						type: 'CNAME',
						host: 's1._domainkey',
						value: 'selector.provider.test',
					},
				],
			}
		);

		await expect(
			observeDomainCheck({} as never, 'domain.dkim', dkimContext, false)
		).resolves.toMatchObject({ status: 'pending-dns' });
		await expect(
			observeDomainCheck({} as never, 'domain.dkim', dkimContext, true)
		).resolves.toMatchObject({
			status: 'fail',
			diagnostic: expect.stringContaining('shorter than 2048 bits'),
			observedValues: expect.arrayContaining(['key-bits=1024']),
		});
		resolveTxt.mockRestore();
		resolveCname.mockRestore();
	});

	it('accepts a strong provider CNAME target whose DKIM TXT omits the optional v tag', async () => {
		const strongRecord = rsaDkimRecord(2_048).replace('v=DKIM1; ', '');
		const resolveTxt = vi.spyOn(dns, 'resolveTxt').mockResolvedValue([[strongRecord]]);
		const resolveCname = vi.spyOn(dns, 'resolveCname').mockRejectedValue(new Error('not found'));
		vi.mocked(runDnsLookups).mockResolvedValue({
			dkim: [{ verified: true, foundValue: 'selector.provider.test.' }],
		} as never);

		await expect(
			observeDomainCheck(
				{} as never,
				'domain.dkim',
				context(
					{},
					{
						dkim: [
							{
								type: 'CNAME',
								host: 's1._domainkey',
								value: 'selector.provider.test',
							},
						],
					}
				),
				true
			)
		).resolves.toMatchObject({
			status: 'pass',
			observedValues: expect.arrayContaining(['key-bits=2048']),
		});
		resolveTxt.mockRestore();
		resolveCname.mockRestore();
	});

	it('rejects ambiguous provider CNAME targets with multiple DKIM keys', async () => {
		const strongRecord = rsaDkimRecord(2_048);
		const resolveTxt = vi
			.spyOn(dns, 'resolveTxt')
			.mockResolvedValue([[strongRecord], [strongRecord.replace('v=DKIM1; ', '')]]);
		const resolveCname = vi.spyOn(dns, 'resolveCname').mockRejectedValue(new Error('not found'));
		vi.mocked(runDnsLookups).mockResolvedValue({
			dkim: [{ verified: true, foundValue: 'selector.provider.test.' }],
		} as never);

		await expect(
			observeDomainCheck(
				{} as never,
				'domain.dkim',
				context(
					{},
					{
						dkim: [
							{
								type: 'CNAME',
								host: 's1._domainkey',
								value: 'selector.provider.test',
							},
						],
					}
				),
				true
			)
		).resolves.toMatchObject({
			status: 'fail',
			observedValues: expect.arrayContaining(['key-bits=unparseable']),
		});
		resolveTxt.mockRestore();
		resolveCname.mockRestore();
	});

	it('rejects a provider DKIM TXT with duplicate key tags', async () => {
		const strongRecord = rsaDkimRecord(2_048);
		const resolveTxt = vi
			.spyOn(dns, 'resolveTxt')
			.mockResolvedValue([[`${strongRecord}; p=duplicate`]]);
		const resolveCname = vi.spyOn(dns, 'resolveCname').mockRejectedValue(new Error('not found'));
		vi.mocked(runDnsLookups).mockResolvedValue({
			dkim: [{ verified: true, foundValue: 'selector.provider.test.' }],
		} as never);
		const dkimContext = context(
			{},
			{
				dkim: [{ type: 'CNAME', host: 's1._domainkey', value: 'selector.provider.test' }],
			}
		);
		await expect(
			observeDomainCheck({} as never, 'domain.dkim', dkimContext, true)
		).resolves.toMatchObject({
			status: 'fail',
			observedValues: expect.arrayContaining(['key-bits=unparseable']),
		});
		resolveTxt.mockRestore();
		resolveCname.mockRestore();
	});

	it('rejects a provider selector with multiple CNAME targets', async () => {
		const resolveTxt = vi.spyOn(dns, 'resolveTxt').mockRejectedValue(new Error('not found'));
		const resolveCname = vi
			.spyOn(dns, 'resolveCname')
			.mockResolvedValue(['one.provider.test.', 'two.provider.test.']);
		vi.mocked(runDnsLookups).mockResolvedValue({
			dkim: [{ verified: true, foundValue: 'selector.provider.test.' }],
		} as never);
		const dkimContext = context(
			{},
			{
				dkim: [{ type: 'CNAME', host: 's1._domainkey', value: 'selector.provider.test' }],
			}
		);
		await expect(
			observeDomainCheck({} as never, 'domain.dkim', dkimContext, true)
		).resolves.toMatchObject({
			status: 'fail',
			observedValues: expect.arrayContaining(['key-bits=unparseable']),
		});
		resolveTxt.mockRestore();
		resolveCname.mockRestore();
	});

	it('fails mixed unresolved provider CNAME and unparseable direct DKIM evidence', async () => {
		const resolveTxt = vi.spyOn(dns, 'resolveTxt').mockRejectedValue(new Error('not found'));
		const resolveCname = vi.spyOn(dns, 'resolveCname').mockRejectedValue(new Error('not found'));
		vi.mocked(runDnsLookups).mockResolvedValue({
			dkim: [
				{ verified: true, foundValue: 'selector.provider.test.' },
				{ verified: true, foundValue: 'v=DKIM1; p=unparseable' },
			],
		} as never);
		const dkimContext = context(
			{},
			{
				dkim: [
					{
						type: 'CNAME',
						host: 'provider._domainkey',
						value: 'selector.provider.test',
					},
					{
						type: 'TXT',
						host: 'direct._domainkey',
						value: 'v=DKIM1; p=unparseable',
					},
				],
			}
		);

		await expect(
			observeDomainCheck({} as never, 'domain.dkim', dkimContext, true)
		).resolves.toMatchObject({
			status: 'fail',
			observedValues: expect.arrayContaining(['key-bits=unresolved', 'key-bits=unparseable']),
		});
		resolveTxt.mockRestore();
		resolveCname.mockRestore();
	});

	it('does not pass DMARC solely because its own record is verified', async () => {
		vi.mocked(runDnsLookups).mockResolvedValue({
			spf: { verified: false, error: 'The SPF value does not match.' },
			dkim: [{ verified: true, foundValue: 'v=DKIM1; p=key' }],
			dmarc: { verified: true, foundValue: 'v=DMARC1; p=reject' },
		} as never);
		await expect(
			observeDomainCheck(
				{} as never,
				'domain.dmarc',
				context(
					{},
					{
						spf: { type: 'TXT', host: '@', value: 'v=spf1 -all' },
						dkim: [{ type: 'TXT', host: 's1._domainkey', value: 'v=DKIM1; p=key' }],
						dmarc: { type: 'TXT', host: '_dmarc', value: 'v=DMARC1; p=reject' },
					}
				),
				false
			)
		).resolves.toMatchObject({ status: 'pending-dns' });
		await expect(
			observeDomainCheck(
				{} as never,
				'domain.dmarc',
				context(
					{},
					{
						spf: { type: 'TXT', host: '@', value: 'v=spf1 -all' },
						dkim: [{ type: 'TXT', host: 's1._domainkey', value: 'v=DKIM1; p=key' }],
						dmarc: { type: 'TXT', host: '_dmarc', value: 'v=DMARC1; p=reject' },
					}
				),
				true
			)
		).resolves.toMatchObject({ status: 'fail' });
	});

	it('does not pass DMARC without any DKIM selector evidence', async () => {
		vi.mocked(runDnsLookups).mockResolvedValue({
			spf: { verified: true, foundValue: 'v=spf1 -all' },
			dkim: [],
			dmarc: { verified: true, foundValue: 'v=DMARC1; p=reject' },
		} as never);
		await expect(
			observeDomainCheck(
				{} as never,
				'domain.dmarc',
				context(
					{},
					{
						spf: { type: 'TXT', host: '@', value: 'v=spf1 -all' },
						dkim: [],
						dmarc: { type: 'TXT', host: '_dmarc', value: 'v=DMARC1; p=reject' },
					}
				),
				false
			)
		).resolves.toMatchObject({ status: 'pending-dns' });
	});

	it('does not pass DMARC without SPF evidence', async () => {
		vi.mocked(runDnsLookups).mockResolvedValue({
			dkim: [{ verified: true, foundValue: 'v=DKIM1; p=key' }],
			dmarc: { verified: true, foundValue: 'v=DMARC1; p=reject' },
		} as never);
		await expect(
			observeDomainCheck(
				{} as never,
				'domain.dmarc',
				context(
					{},
					{
						dkim: [{ type: 'TXT', host: 's1._domainkey', value: 'v=DKIM1; p=key' }],
						dmarc: { type: 'TXT', host: '_dmarc', value: 'v=DMARC1; p=reject' },
					}
				),
				false
			)
		).resolves.toMatchObject({ status: 'pending-dns' });
	});

	it('requires successful MTA synchronization for a verified custom return path', async () => {
		vi.mocked(runDnsLookups).mockResolvedValue({
			mailFrom: [{ verified: true, foundValue: 'v=spf1 ip4:203.0.113.10 -all' }],
		} as never);
		const observation = await observeDomainCheck(
			{} as never,
			'domain.return_path',
			context(
				{
					returnPathHost: 'bounce.example.test',
					returnPathHostSyncError: 'MTA registration rejected the host',
				},
				{
					mailFrom: [
						{
							type: 'TXT',
							hostname: 'bounce.example.test',
							value: 'v=spf1 ip4:203.0.113.10 -all',
						},
					],
				}
			),
			false
		);
		expect(observation).toMatchObject({
			status: 'fail',
			diagnostic: expect.stringContaining('not active at the sending provider'),
		});
	});

	it('retries a live legacy return-path mismatch before failing', async () => {
		vi.stubEnv('MTA_RETURN_PATH_DOMAIN', 'bounce.global.test');
		vi.mocked(runDnsLookups).mockResolvedValue({
			mailFrom: [
				{
					verified: true,
					foundValue: 'v=spf1 ip4:203.0.113.10 -all',
					error: 'The live record does not authorize the active pool.',
				},
			],
		} as never);
		const observation = await observeDomainCheck(
			{} as never,
			'domain.return_path',
			context(
				{},
				{
					mailFrom: [
						{
							type: 'TXT',
							hostname: 'bounce.global.test',
							value: 'v=spf1 ip4:203.0.113.10 -all',
						},
					],
				}
			),
			false
		);
		expect(observation.status).toBe('pending-dns');
		expect(observation.diagnostic).toContain('does not authorize');
		await expect(
			observeDomainCheck(
				{} as never,
				'domain.return_path',
				context(
					{},
					{
						mailFrom: [
							{
								type: 'TXT',
								hostname: 'bounce.global.test',
								value: 'v=spf1 ip4:203.0.113.10 -all',
							},
						],
					}
				),
				true
			)
		).resolves.toMatchObject({ status: 'fail' });
	});

	it('accepts the active default SES mail-from contract', async () => {
		vi.mocked(runDnsLookups).mockResolvedValue({
			mailFrom: [
				{ verified: true, foundValue: '10 feedback-smtp.eu-west-1.amazonses.com' },
				{ verified: true, foundValue: 'v=spf1 include:amazonses.com ~all' },
			],
		} as never);
		const observation = await observeDomainCheck(
			{} as never,
			'domain.return_path',
			context(
				{ providerType: 'ses' },
				{
					mailFrom: [
						{ type: 'MX', host: 'mail', value: 'feedback-smtp.eu-west-1.amazonses.com' },
						{ type: 'TXT', host: 'mail', value: 'v=spf1 include:amazonses.com ~all' },
					],
				}
			),
			false
		);
		expect(observation.status).toBe('pass');
	});

	it('does not pass SES while custom mail-from reflection has failed', async () => {
		vi.mocked(runDnsLookups).mockResolvedValue({
			mailFrom: [
				{ verified: true, foundValue: '10 feedback-smtp.eu-west-1.amazonses.com' },
				{ verified: true, foundValue: 'v=spf1 include:amazonses.com ~all' },
			],
		} as never);
		const observation = await observeDomainCheck(
			{} as never,
			'domain.return_path',
			context(
				{
					providerType: 'ses',
					returnPathHost: 'bounce.example.test',
					returnPathHostSyncError: 'SES still uses mail.example.test',
				},
				{
					mailFrom: [
						{
							type: 'MX',
							hostname: 'bounce.example.test',
							value: 'feedback-smtp.eu-west-1.amazonses.com',
						},
						{
							type: 'TXT',
							hostname: 'bounce.example.test',
							value: 'v=spf1 include:amazonses.com ~all',
						},
					],
				}
			),
			false
		);
		expect(observation).toMatchObject({
			status: 'fail',
			diagnostic: expect.stringContaining('not active at the sending provider'),
		});
	});

	it('rejects stale legacy MTA records for a different global host', async () => {
		vi.stubEnv('MTA_RETURN_PATH_DOMAIN', 'active.global.test');
		vi.mocked(runDnsLookups).mockResolvedValue({
			mailFrom: [{ verified: true, foundValue: 'v=spf1 ip4:203.0.113.10 -all' }],
		} as never);
		const observation = await observeDomainCheck(
			{} as never,
			'domain.return_path',
			context(
				{},
				{
					mailFrom: [
						{
							type: 'TXT',
							hostname: 'stale.global.test',
							value: 'v=spf1 ip4:203.0.113.10 -all',
						},
					],
				}
			),
			false
		);
		expect(observation.status).toBe('fail');
		expect(observation.diagnostic).toContain('active provider return-path');
	});

	// The active return path is the provider's answer, so the same live records
	// pass for a kind that stamps them and fail for one that does not.
	const liveBounceRecords = {
		mailFrom: [
			{ type: 'TXT', hostname: 'bounce.example.test', value: 'v=spf1 ip4:203.0.113.10 -all' },
		],
	};
	const liveBounceLookups = {
		mailFrom: [{ verified: true, foundValue: 'v=spf1 ip4:203.0.113.10 -all' }],
	};

	it('normalizes the configured MTA host and the global fallback before comparing', async () => {
		vi.mocked(runDnsLookups).mockResolvedValue(liveBounceLookups as never);
		await expect(
			observeDomainCheck(
				{} as never,
				'domain.return_path',
				context({ returnPathHost: 'Bounce.Example.Test.' }, liveBounceRecords),
				false
			)
		).resolves.toMatchObject({ status: 'pass' });
		vi.stubEnv('MTA_RETURN_PATH_DOMAIN', ' BOUNCE.example.test. ');
		await expect(
			observeDomainCheck({} as never, 'domain.return_path', context({}, liveBounceRecords), false)
		).resolves.toMatchObject({ status: 'pass' });
	});

	it('fails an MTA domain with no configured host and no global fallback', async () => {
		vi.stubEnv('MTA_RETURN_PATH_DOMAIN', '');
		vi.mocked(runDnsLookups).mockResolvedValue(liveBounceLookups as never);
		const observation = await observeDomainCheck(
			{} as never,
			'domain.return_path',
			context({}, liveBounceRecords),
			false
		);
		expect(observation.status).toBe('fail');
		expect(observation.diagnostic).toContain('active provider return-path');
	});

	it('fails an SES domain whose configured host is outside the sending domain', async () => {
		vi.mocked(runDnsLookups).mockResolvedValue(liveBounceLookups as never);
		const observation = await observeDomainCheck(
			{} as never,
			'domain.return_path',
			context(
				{ providerType: 'ses', returnPathHost: 'bounce.elsewhere.test' },
				{
					mailFrom: [
						{
							type: 'TXT',
							hostname: 'bounce.elsewhere.test',
							value: 'v=spf1 ip4:203.0.113.10 -all',
						},
					],
				}
			),
			false
		);
		expect(observation.status).toBe('fail');
		expect(observation.diagnostic).toContain('active provider return-path');
	});

	it.each([
		['mandrill', 'mandrill'],
		['a legacy row with no recorded kind', undefined],
	])(
		'fails %s: it has no return path of ours, whatever DNS shows',
		async (_label, providerType) => {
			vi.mocked(runDnsLookups).mockResolvedValue(liveBounceLookups as never);
			const observation = await observeDomainCheck(
				{} as never,
				'domain.return_path',
				context({ providerType, returnPathHost: 'bounce.example.test' }, liveBounceRecords),
				false
			);
			expect(observation.status).toBe('fail');
			expect(observation.diagnostic).toContain('active provider return-path');
		}
	);

	it('retries when MAIL FROM MX passes but SPF has an existing mismatch', async () => {
		vi.stubEnv('MTA_RETURN_PATH_DOMAIN', 'bounce.global.test');
		vi.mocked(runDnsLookups).mockResolvedValue({
			mailFrom: [
				{ verified: true, foundValue: '10 mail.example.test' },
				{ verified: false, error: 'The SPF value does not match the active pool.' },
			],
		} as never);
		const observation = await observeDomainCheck(
			{} as never,
			'domain.return_path',
			context(
				{},
				{
					mailFrom: [
						{ type: 'MX', hostname: 'bounce.global.test', value: 'mail.example.test' },
						{
							type: 'TXT',
							hostname: 'bounce.global.test',
							value: 'v=spf1 ip4:203.0.113.10 -all',
						},
					],
				}
			),
			false
		);
		expect(observation.status).toBe('pending-dns');
		expect(observation.observedValues).toEqual(
			expect.arrayContaining([
				expect.stringContaining('"label":"return-path[0]"'),
				expect.stringContaining('"label":"return-path[1]"'),
			])
		);
		await expect(
			observeDomainCheck(
				{} as never,
				'domain.return_path',
				context(
					{},
					{
						mailFrom: [
							{
								type: 'MX',
								hostname: 'bounce.global.test',
								value: 'mail.example.test',
							},
							{
								type: 'TXT',
								hostname: 'bounce.global.test',
								value: 'v=spf1 ip4:203.0.113.10 -all',
							},
						],
					}
				),
				true
			)
		).resolves.toMatchObject({ status: 'fail' });
	});

	it('keeps an unresolved MAIL FROM SPF record pending until the final retry', async () => {
		vi.stubEnv('MTA_RETURN_PATH_DOMAIN', 'bounce.global.test');
		vi.mocked(runDnsLookups).mockResolvedValue({
			mailFrom: [
				{ verified: true, foundValue: '10 mail.example.test' },
				{ verified: false, error: 'No DNS record found yet' },
			],
		} as never);
		const returnPathContext = context(
			{},
			{
				mailFrom: [
					{ type: 'MX', hostname: 'bounce.global.test', value: 'mail.example.test' },
					{
						type: 'TXT',
						hostname: 'bounce.global.test',
						value: 'v=spf1 ip4:203.0.113.10 -all',
					},
				],
			}
		);
		await expect(
			observeDomainCheck({} as never, 'domain.return_path', returnPathContext, false)
		).resolves.toMatchObject({ status: 'pending-dns' });
		await expect(
			observeDomainCheck({} as never, 'domain.return_path', returnPathContext, true)
		).resolves.toMatchObject({ status: 'fail' });
	});

	it('reports the tracking domain verdict the tracking domain check stored', async () => {
		const resolveCname = vi.spyOn(dns, 'resolveCname');
		const trackingContext = (row: Record<string, unknown>) => {
			const ctx = context({}, {});
			ctx.tracking = [
				{ domain: 'track.example.test', cnameTarget: 'active.owlat.example', ...row },
			] as ChecklistVerificationContext['tracking'];
			return ctx;
		};
		const verified = { isVerified: true, lastCheck: { at: 1, outcome: 'verified' } };
		const certificateMissing = {
			isVerified: false,
			lastCheck: { at: 1, outcome: 'https_unreachable' },
		};

		await expect(
			observeDomainCheck({} as never, 'domain.tracking', trackingContext(verified), false)
		).resolves.toMatchObject({ status: 'pass' });
		// The CNAME is right but HTTPS fails: the tracking surface says unverified,
		// and so does the Center.
		resolveCname.mockResolvedValue(['active.owlat.example']);
		await expect(
			observeDomainCheck({} as never, 'domain.tracking', trackingContext(certificateMissing), true)
		).resolves.toMatchObject({ status: 'fail', diagnostic: expect.stringContaining('HTTPS') });
		await expect(
			observeDomainCheck(
				{} as never,
				'domain.tracking',
				trackingContext({ ...verified, regressionSuspectedAt: 2 }),
				false
			)
		).resolves.toMatchObject({ status: 'warn' });
		resolveCname.mockRestore();
	});

	it('credits a sending subdomain with the tracking domain its mail uses', async () => {
		const siblingContext = context({ domain: 'mail.example.test' }, {});
		siblingContext.tracking = [
			{ domain: 'links.unrelated.test', isVerified: true, createdAt: 1 },
			{ domain: 'links.example.test', isVerified: true, createdAt: 2 },
		] as ChecklistVerificationContext['tracking'];
		await expect(
			observeDomainCheck({} as never, 'domain.tracking', siblingContext, false)
		).resolves.toMatchObject({
			status: 'pass',
			observedValues: expect.arrayContaining(['tracking-domain=links.example.test']),
		});
	});

	it('records an absent Postmaster source as not measured', async () => {
		for (const itemId of ['domain.postmaster', 'domain.spam_rate'] as const) {
			await expect(
				observeDomainCheck({} as never, itemId, context({}, {}), false)
			).resolves.toMatchObject({
				status: 'warn',
				observedValues: expect.arrayContaining([DELIVERABILITY_NOT_MEASURED]),
			});
		}
	});

	describe('the From domain accepts mail', () => {
		const dnsError = (code: string) => Object.assign(new Error(`query ${code}`), { code });
		afterEach(() => vi.restoreAllMocks());

		it('passes on an MX record, or an address record as the implicit MX', async () => {
			vi.spyOn(dns, 'resolveMx').mockResolvedValue([{ exchange: 'mx.example.test', priority: 10 }]);
			await expect(
				observeDomainCheck({} as never, 'domain.from_mx', context({}, {}), false)
			).resolves.toMatchObject({ status: 'pass' });

			vi.spyOn(dns, 'resolveMx').mockRejectedValue(dnsError('ENODATA'));
			vi.spyOn(dns, 'resolve4').mockResolvedValue(['192.0.2.10']);
			vi.spyOn(dns, 'resolve6').mockRejectedValue(dnsError('ENODATA'));
			await expect(
				observeDomainCheck({} as never, 'domain.from_mx', context({}, {}), false)
			).resolves.toMatchObject({ status: 'pass' });
		});

		it('fails a domain with no MX and no address, after the propagation retries', async () => {
			vi.spyOn(dns, 'resolveMx').mockRejectedValue(dnsError('ENOTFOUND'));
			vi.spyOn(dns, 'resolve4').mockRejectedValue(dnsError('ENOTFOUND'));
			vi.spyOn(dns, 'resolve6').mockRejectedValue(dnsError('ENOTFOUND'));
			await expect(
				observeDomainCheck({} as never, 'domain.from_mx', context({}, {}), false)
			).resolves.toMatchObject({ status: 'pending-dns' });
			await expect(
				observeDomainCheck({} as never, 'domain.from_mx', context({}, {}), true)
			).resolves.toMatchObject({ status: 'fail' });
		});

		it('fails a Null MX, which says the domain accepts no mail', async () => {
			vi.spyOn(dns, 'resolveMx').mockResolvedValue([{ exchange: '', priority: 0 }]);
			await expect(
				observeDomainCheck({} as never, 'domain.from_mx', context({}, {}), false)
			).resolves.toMatchObject({ status: 'fail', diagnostic: expect.stringContaining('Null MX') });
		});

		it('never fails on a resolver error', async () => {
			vi.spyOn(dns, 'resolveMx').mockRejectedValue(dnsError('ESERVFAIL'));
			await expect(
				observeDomainCheck({} as never, 'domain.from_mx', context({}, {}), true)
			).resolves.toMatchObject({ status: 'warn' });

			vi.spyOn(dns, 'resolveMx').mockRejectedValue(dnsError('ENODATA'));
			vi.spyOn(dns, 'resolve4').mockRejectedValue(dnsError('ETIMEOUT'));
			vi.spyOn(dns, 'resolve6').mockRejectedValue(dnsError('ENODATA'));
			await expect(
				observeDomainCheck({} as never, 'domain.from_mx', context({}, {}), true)
			).resolves.toMatchObject({ status: 'warn' });
		});
	});

	describe('bounces reach the mail server', () => {
		afterEach(() => vi.restoreAllMocks());

		it('passes when the return-path host MX points at the mail host', async () => {
			vi.stubEnv('EHLO_HOSTNAME', 'mail.owlat.example');
			vi.stubEnv('MTA_RETURN_PATH_DOMAIN', 'bounces.owlat.example');
			const resolveMx = vi
				.spyOn(dns, 'resolveMx')
				.mockResolvedValue([{ exchange: 'Mail.Owlat.Example.', priority: 10 }]);
			await expect(
				observeDomainCheck({} as never, 'domain.bounce_mx', context({}, {}), false)
			).resolves.toMatchObject({ status: 'pass' });
			expect(resolveMx).toHaveBeenCalledWith('bounces.owlat.example');
		});

		it('fails, after the retries, when the MX points elsewhere', async () => {
			vi.stubEnv('EHLO_HOSTNAME', 'mail.owlat.example');
			vi.stubEnv('MTA_RETURN_PATH_DOMAIN', 'bounces.owlat.example');
			vi.spyOn(dns, 'resolveMx').mockResolvedValue([
				{ exchange: 'mx.elsewhere.test', priority: 10 },
			]);
			vi.spyOn(dns, 'resolve4').mockImplementation(async (host: string) =>
				host === 'mail.owlat.example' ? ['192.0.2.1'] : ['198.51.100.7']
			);
			vi.spyOn(dns, 'resolve6').mockResolvedValue([]);
			await expect(
				observeDomainCheck({} as never, 'domain.bounce_mx', context({}, {}), true)
			).resolves.toMatchObject({ status: 'fail' });
		});

		it('never fails when the addresses behind an MX alias could not be resolved', async () => {
			vi.stubEnv('EHLO_HOSTNAME', 'mail.owlat.example');
			vi.stubEnv('MTA_RETURN_PATH_DOMAIN', 'bounces.owlat.example');
			vi.spyOn(dns, 'resolveMx').mockResolvedValue([
				{ exchange: 'mx.owlat.example', priority: 10 },
			]);
			vi.spyOn(dns, 'resolve4').mockRejectedValue(
				Object.assign(new Error('query ETIMEOUT'), { code: 'ETIMEOUT' })
			);
			vi.spyOn(dns, 'resolve6').mockResolvedValue([]);
			await expect(
				observeDomainCheck({} as never, 'domain.bounce_mx', context({}, {}), true)
			).resolves.toMatchObject({ status: 'warn' });
		});

		it('never fails while one address family of an MX alias is unanswered', async () => {
			vi.stubEnv('EHLO_HOSTNAME', 'mail.owlat.example');
			vi.stubEnv('MTA_RETURN_PATH_DOMAIN', 'bounces.owlat.example');
			vi.spyOn(dns, 'resolveMx').mockResolvedValue([
				{ exchange: 'mx.owlat.example', priority: 10 },
			]);
			vi.spyOn(dns, 'resolve4').mockImplementation(async (host: string) =>
				host === 'mail.owlat.example' ? ['192.0.2.1'] : ['198.51.100.7']
			);
			vi.spyOn(dns, 'resolve6').mockRejectedValue(
				Object.assign(new Error('query ESERVFAIL'), { code: 'ESERVFAIL' })
			);
			await expect(
				observeDomainCheck({} as never, 'domain.bounce_mx', context({}, {}), true)
			).resolves.toMatchObject({ status: 'warn' });
		});

		it('uses the domain own return-path host when it has one', async () => {
			vi.stubEnv('EHLO_HOSTNAME', 'mail.owlat.example');
			vi.stubEnv('MTA_RETURN_PATH_DOMAIN', 'bounces.owlat.example');
			const resolveMx = vi
				.spyOn(dns, 'resolveMx')
				.mockResolvedValue([{ exchange: 'mail.owlat.example', priority: 10 }]);
			await observeDomainCheck(
				{} as never,
				'domain.bounce_mx',
				context({ returnPathHost: 'bounce.example.test' }, {}),
				false
			);
			expect(resolveMx).toHaveBeenCalledWith('bounce.example.test');
		});
	});

	it('passes MTA-STS without verifying anything for an external-receiving domain', async () => {
		// Nothing generates the record for this domain, so verifying it could only
		// report a pending/failed item for a record the operator has been told
		// never to publish. `pass`, not `warn`: send-only is a supported
		// configuration, not a deferred one.
		const observation = await observeDomainCheck(
			{
				runQuery: async () => {
					throw new Error('the MTA-STS policy must not be read for an external domain');
				},
			} as never,
			'domain.mta_sts',
			context({ receivingMode: 'external', externalReceivingProvider: 'google' }, {}),
			true
		);
		expect(observation.status).toBe('pass');
		expect(observation.diagnostic).toContain('external provider');
	});

	it('passes TLS-RPT for an external-receiving domain instead of warning it is missing', async () => {
		// The mode's own correct behaviour is that no `_smtp._tls` record exists
		// for this domain — the reports it solicits are about a delivery hop that
		// terminates at Google. Falling through to the generic "no TLS-RPT record
		// is configured" warn would complain at the operator forever for doing
		// exactly the right thing.
		const observation = await observeDomainCheck(
			{} as never,
			'domain.tls_rpt',
			context({ receivingMode: 'external', externalReceivingProvider: 'google' }, {}),
			true
		);
		expect(observation.status).toBe('pass');
		expect(observation.diagnostic).toContain('external provider');
	});

	it('does not short-circuit TLS-RPT for an owlat-receiving domain', async () => {
		// The pass above must be scoped to the send-only mode: a domain Owlat
		// receives for genuinely should publish `_smtp._tls`, and silencing that
		// would hide a real gap behind a mode it has nothing to do with. The proof
		// is that an owlat row walks PAST the early return into the DNS bundle —
		// which this harness does not load, so it rejects rather than returning the
		// external verdict. Asserting the rejection keeps the test deterministic
		// (no live resolver) while still pinning that the guard did not fire.
		await expect(
			observeDomainCheck({} as never, 'domain.tls_rpt', context({}, {}), true)
		).rejects.toThrow('TLS-RPT DNS observation was not loaded');
	});
});

describe('domain blocklist check', () => {
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
	});

	/** Answer the MTA's domain blocklist lookup with `results`, and record what was asked. */
	function stubMtaLookup(results: Array<Record<string, unknown>>) {
		const asked: string[][] = [];
		vi.stubGlobal(
			'fetch',
			vi.fn(async (input: string | URL, init?: RequestInit) => {
				expect(String(input)).toBe('http://mta:3100/domain-blocklists');
				asked.push(JSON.parse(String(init?.body)).domains);
				return new Response(JSON.stringify({ results }), { status: 200 });
			})
		);
		return asked;
	}

	const blocklistContext = (tracking: Array<Record<string, unknown>> = []) =>
		({
			...context({ status: 'verified', returnPathHost: 'bounce.mail-example.test' }, {}),
			tracking,
		}) as ChecklistVerificationContext;

	const observe = (ctx: ChecklistVerificationContext) =>
		observeDomainCheck({} as never, 'domain.blocklist', ctx, false);

	const clean = (domain: string) =>
		['spamhaus_dbl', 'surbl', 'uribl'].map((list) => ({ domain, list, status: 'clean' }));

	it('fails a listed domain, naming the list and its delisting page', async () => {
		stubMtaLookup([
			{ domain: 'example.test', list: 'spamhaus_dbl', status: 'listed' },
			...clean('example.test').slice(1),
		]);

		const result = await observe(blocklistContext());

		expect(result.status).toBe('fail');
		expect(result.isInconclusive).toBeUndefined();
		expect(result.diagnostic).toContain('Spamhaus DBL');
		expect(result.diagnostic).toContain('https://check.spamhaus.org/');
	});

	it('reports a "may not query" answer as unknown, with the resolver fix', async () => {
		stubMtaLookup([
			{
				domain: 'example.test',
				list: 'spamhaus_dbl',
				status: 'unknown',
				reason: 'resolver_refused',
			},
			...clean('example.test').slice(1),
		]);

		const result = await observe(blocklistContext());

		expect(result.status).toBe('warn');
		expect(result.isInconclusive).toBe(true);
		expect(result.diagnostic).toContain('DNSBL_RESOLVER');
		expect(result.diagnostic).not.toContain('is listed');
	});

	it('passes when no list names the From, return-path or tracking domain', async () => {
		const asked = stubMtaLookup([
			...clean('example.test'),
			...clean('mail-example.test'),
			...clean('brand.test'),
		]);

		const result = await observe(
			blocklistContext([
				{ domain: 'links.example.test', isVerified: true },
				{ domain: 'go.brand.test', isVerified: true },
				{ domain: 'unverified.example.test', isVerified: false },
			])
		);

		expect(result.status).toBe('pass');
		// Registered domains, each once: the lists name a domain, not its hosts.
		expect(asked).toEqual([['example.test', 'mail-example.test']]);
	});

	it('is not measured without the built-in mail server to ask', async () => {
		vi.stubEnv('MTA_API_URL', '');

		const result = await observe(blocklistContext());

		expect(result.status).toBe('warn');
		expect(result.observedValues).toContain(DELIVERABILITY_NOT_MEASURED);
	});
});
