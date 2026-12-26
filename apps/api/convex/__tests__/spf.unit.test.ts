/**
 * Unit tests for the pure SPF helpers in `domains/spf.ts`.
 * No Convex setup — these are pure functions.
 *
 * Covers PR-68:
 *  - SPF_QUALIFIER option (default `~all`, `-all` once the IP set is stable).
 *  - Duplicate / existing-record detection (a 2nd v=spf1 at an apex = PermError).
 *  - DMARC SPF alignment (return-path domain vs From-domain).
 *  - The return-path SPF record an operator must publish on RETURN_PATH_DOMAIN.
 */

import { describe, it, expect, vi } from 'vitest';
import {
	DEFAULT_SPF_QUALIFIER,
	MAX_RELAY_SPF_TERMS,
	RETURN_PATH_MX_PRIORITY,
	buildReturnPathMailFromRecords,
	buildReturnPathSpfRecord,
	buildSpfRecordValue,
	parseReturnPathRelaySpfTerms,
	countSpfRecords,
	detectMultipleSpf,
	emailDomain,
	insertIncludeIntoExisting,
	isSpfAligned,
	isSpfQualifier,
	isSpfRecord,
	mergeSpfIncludeGuidance,
	mergeSpfRecords,
	resolveSpfQualifier,
} from '../domains/spf';

describe('buildSpfRecordValue', () => {
	it('defaults the trailing mechanism to the soft-fail ~all', () => {
		expect(buildSpfRecordValue({ include: '_spf.owlat.example' })).toBe(
			'v=spf1 include:_spf.owlat.example ~all'
		);
		expect(DEFAULT_SPF_QUALIFIER).toBe('~all');
	});

	it('emits -all when the operator sets the hard-fail qualifier', () => {
		const value = buildSpfRecordValue({ include: '_spf.owlat.example', qualifier: '-all' });
		expect(value).toBe('v=spf1 include:_spf.owlat.example -all');
		expect(value.endsWith(' -all')).toBe(true);
	});

	it('emits ip4 mechanisms before include, then the all mechanism', () => {
		expect(
			buildSpfRecordValue({
				ip4: ['203.0.113.10', '203.0.113.11'],
				include: '_spf.owlat.example',
				qualifier: '-all',
			})
		).toBe('v=spf1 ip4:203.0.113.10 ip4:203.0.113.11 include:_spf.owlat.example -all');
	});

	it('skips blank ip4 entries and an empty include', () => {
		expect(buildSpfRecordValue({ ip4: ['203.0.113.10', '', '  '], include: '   ' })).toBe(
			'v=spf1 ip4:203.0.113.10 ~all'
		);
	});

	it('emits mixed ip4 and ip6 mechanisms in deterministic order', () => {
		expect(
			buildSpfRecordValue({
				ip4: ['203.0.113.10'],
				ip6: ['2001:db8::10'],
				include: '_spf.owlat.example',
				qualifier: '-all',
			})
		).toBe('v=spf1 ip4:203.0.113.10 ip6:2001:db8::10 include:_spf.owlat.example -all');
	});
});

describe('resolveSpfQualifier / isSpfQualifier', () => {
	it('accepts only the qualifiers domain verification accepts', () => {
		expect(isSpfQualifier('~all')).toBe(true);
		expect(isSpfQualifier('-all')).toBe(true);
		expect(isSpfQualifier('?all')).toBe(false);
		expect(isSpfQualifier('+all')).toBe(false);
	});

	it('rejects anything else', () => {
		expect(isSpfQualifier('all')).toBe(false);
		expect(isSpfQualifier('-none')).toBe(false);
		expect(isSpfQualifier(undefined)).toBe(false);
		expect(isSpfQualifier(null)).toBe(false);
	});

	it('falls back to the soft-fail default for unset/invalid input', () => {
		expect(resolveSpfQualifier(undefined)).toBe('~all');
		expect(resolveSpfQualifier('')).toBe('~all');
		expect(resolveSpfQualifier('garbage')).toBe('~all');
		expect(resolveSpfQualifier('  -all  ')).toBe('-all');
	});

	it('generates the default for ?all and +all, which can never verify, and warns', () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			expect(resolveSpfQualifier('+all')).toBe('~all');
			expect(resolveSpfQualifier('?all')).toBe('~all');
			expect(warn).toHaveBeenCalledTimes(2);
			expect(String(warn.mock.calls[0]?.[0])).toContain('SPF_QUALIFIER');
			warn.mockClear();
			resolveSpfQualifier(undefined);
			resolveSpfQualifier('-all');
			expect(warn).not.toHaveBeenCalled();
		} finally {
			warn.mockRestore();
		}
	});
});

describe('buildReturnPathSpfRecord', () => {
	it('authorizes each pool IP and soft-fails by default', () => {
		expect(buildReturnPathSpfRecord(['203.0.113.10', '203.0.113.11'])).toBe(
			'v=spf1 ip4:203.0.113.10 ip4:203.0.113.11 ~all'
		);
	});

	it('hard-fails when the qualifier is -all', () => {
		expect(buildReturnPathSpfRecord(['203.0.113.10'], '-all')).toBe('v=spf1 ip4:203.0.113.10 -all');
	});

	it('authorizes mixed IPv4 and canonicalized IPv6 pool addresses', () => {
		expect(buildReturnPathSpfRecord(['203.0.113.10', '2001:0DB8:0:0:0:0:0:10'], '-all')).toBe(
			'v=spf1 ip4:203.0.113.10 ip6:2001:db8::10 -all'
		);
	});

	it('rejects invalid or mechanism-injection pool tokens', () => {
		expect(() => buildReturnPathSpfRecord(['203.0.113.10 -all'])).toThrow('Invalid MTA pool IP');
	});
});

describe('detectMultipleSpf / countSpfRecords', () => {
	it('counts only v=spf1 records (case-insensitive, leading whitespace ok)', () => {
		expect(
			countSpfRecords([
				'v=spf1 ip4:203.0.113.10 -all',
				'  V=SPF1 include:other -all',
				'google-site-verification=abc',
			])
		).toBe(2);
	});

	it('flags a host that already publishes more than one SPF record', () => {
		expect(
			detectMultipleSpf(['v=spf1 ip4:203.0.113.10 -all', 'v=spf1 include:_spf.google.com ~all'])
		).toBe(true);
	});

	it('does not flag a single SPF record (with unrelated TXT records present)', () => {
		expect(
			detectMultipleSpf(['v=spf1 ip4:203.0.113.10 -all', 'google-site-verification=abc'])
		).toBe(false);
		expect(detectMultipleSpf([])).toBe(false);
	});
});

describe('mergeSpfIncludeGuidance / insertIncludeIntoExisting', () => {
	it('returns merge guidance when an SPF record already exists', () => {
		const guidance = mergeSpfIncludeGuidance(
			['v=spf1 ip4:198.51.100.5 -all'],
			'_spf.owlat.example'
		);
		expect(guidance).toMatch(/merge include into existing record/i);
		expect(guidance).toContain('include:_spf.owlat.example');
		expect(guidance).toContain('v=spf1 ip4:198.51.100.5 include:_spf.owlat.example -all');
	});

	it('returns null when there is no existing SPF record (safe to publish)', () => {
		expect(mergeSpfIncludeGuidance(['google-site-verification=abc'], '_spf.owlat.example')).toBe(
			null
		);
		expect(mergeSpfIncludeGuidance([], '_spf.owlat.example')).toBe(null);
	});

	it('splices include before the trailing all mechanism', () => {
		expect(insertIncludeIntoExisting('v=spf1 ip4:198.51.100.5 -all', '_spf.x')).toBe(
			'v=spf1 ip4:198.51.100.5 include:_spf.x -all'
		);
	});

	it('ends the record in ~all when there is no all mechanism', () => {
		expect(insertIncludeIntoExisting('v=spf1 ip4:198.51.100.5', '_spf.x')).toBe(
			'v=spf1 ip4:198.51.100.5 include:_spf.x ~all'
		);
	});
});

describe('isSpfRecord / mergeSpfRecords (shared, re-exported)', () => {
	it('detects SPF records case-insensitively with leading whitespace', () => {
		expect(isSpfRecord('  V=SPF1 include:_spf.google.com ~all')).toBe(true);
		expect(isSpfRecord('v=DMARC1; p=none')).toBe(false);
	});

	it('folds our include into an existing Google SPF record, before its all', () => {
		expect(
			mergeSpfRecords('v=spf1 include:_spf.google.com ~all', 'v=spf1 include:amazonses.com ~all')
		).toBe('v=spf1 include:_spf.google.com include:amazonses.com ~all');
	});

	it('preserves the existing hard-fail qualifier and is idempotent when already merged', () => {
		const existing = 'v=spf1 include:_spf.google.com include:amazonses.com -all';
		expect(mergeSpfRecords(existing, 'v=spf1 include:amazonses.com -all')).toBe(existing);
	});
});

describe('isSpfAligned', () => {
	it('is false when the return-path domain differs from the From-domain (today)', () => {
		// The MTA's shared bounce domain does NOT align with a customer From-domain.
		expect(isSpfAligned('bounces.owlat.com', 'acme.com', 'relaxed')).toBe(false);
		expect(isSpfAligned('bounces.owlat.com', 'acme.com', 'strict')).toBe(false);
	});

	it('is true under relaxed mode for a return-path subdomain of the From-domain', () => {
		// Per-customer return-path subdomain shares the organizational domain.
		expect(isSpfAligned('bounce.acme.com', 'acme.com', 'relaxed')).toBe(true);
		expect(isSpfAligned('bounce.acme.com', 'mail.acme.com', 'relaxed')).toBe(true);
	});

	it('requires identical domains under strict mode', () => {
		expect(isSpfAligned('acme.com', 'acme.com', 'strict')).toBe(true);
		expect(isSpfAligned('bounce.acme.com', 'acme.com', 'strict')).toBe(false);
	});

	it('normalizes case and trailing dots, and rejects empty domains', () => {
		expect(isSpfAligned('ACME.COM.', 'acme.com', 'strict')).toBe(true);
		expect(isSpfAligned('', 'acme.com')).toBe(false);
		expect(isSpfAligned('acme.com', '')).toBe(false);
	});
});

describe('emailDomain', () => {
	it('extracts the domain from a VERP/plus-addressed envelope address', () => {
		expect(emailDomain('bounce+abc123@bounces.owlat.com')).toBe('bounces.owlat.com');
		expect(emailDomain('sender@Acme.COM')).toBe('acme.com');
	});

	it('returns empty string for a malformed address', () => {
		expect(emailDomain('no-at-sign')).toBe('');
	});
});

/**
 * Relay authorisation on the return-path host (plan G-08).
 *
 * The generated record authorises the MTA pool IPs, so a relay send stamped
 * with `bounce+…@<host>` would be evaluated against the RELAY's address and
 * fail SPF — degrading the very arm under measurement. These terms are how the
 * operator closes that gap. The parser is read on the SEND path, so it is total:
 * garbage is dropped, never thrown, because a typo must not block mail.
 */
describe('parseReturnPathRelaySpfTerms', () => {
	it('accepts the mechanism forms a relay is actually authorised with', () => {
		expect(parseReturnPathRelaySpfTerms('include:relay.example.net ip4:198.51.100.7')).toEqual([
			'include:relay.example.net',
			'ip4:198.51.100.7',
		]);
		expect(parseReturnPathRelaySpfTerms('a:relay.example.net,mx:relay.example.net')).toEqual([
			'a:relay.example.net',
			'mx:relay.example.net',
		]);
	});

	it('is total on absent, blank and garbage input', () => {
		expect(parseReturnPathRelaySpfTerms(undefined)).toEqual([]);
		expect(parseReturnPathRelaySpfTerms('   ')).toEqual([]);
		// Dropped, not thrown: an unrecognised term simply leaves the stamp off.
		expect(parseReturnPathRelaySpfTerms('ptr redirect=evil.test -all')).toEqual([]);
		expect(parseReturnPathRelaySpfTerms('include:ok.example nonsense')).toEqual([
			'include:ok.example',
		]);
	});

	it('normalises case and de-duplicates', () => {
		expect(
			parseReturnPathRelaySpfTerms('INCLUDE:Relay.Example.Net include:relay.example.net')
		).toEqual(['include:relay.example.net']);
	});

	it('emits the terms into the published record, after the pool IPs', () => {
		const record = buildReturnPathSpfRecord(
			['203.0.113.10'],
			DEFAULT_SPF_QUALIFIER,
			parseReturnPathRelaySpfTerms('include:relay.example.net')
		);
		expect(record).toBe('v=spf1 ip4:203.0.113.10 include:relay.example.net ~all');
	});

	it('leaves the shipped record byte-identical when nothing is configured', () => {
		expect(buildReturnPathSpfRecord(['203.0.113.10'], DEFAULT_SPF_QUALIFIER, [])).toBe(
			buildReturnPathSpfRecord(['203.0.113.10'], DEFAULT_SPF_QUALIFIER)
		);
	});

	it('caps the term count so the record cannot exhaust the RFC 7208 lookup budget', () => {
		const configured = Array.from(
			{ length: MAX_RELAY_SPF_TERMS + 4 },
			(_unused, index) => `include:relay${index}.example.net`
		);
		const parsed = parseReturnPathRelaySpfTerms(configured.join(' '));
		expect(parsed).toHaveLength(MAX_RELAY_SPF_TERMS);
		// Excess is DROPPED, in order, never thrown — the send path reads this.
		expect(parsed).toEqual(configured.slice(0, MAX_RELAY_SPF_TERMS));
	});
});

describe('buildReturnPathMailFromRecords', () => {
	const HOST = 'bounces.example.com';
	const MAIL_HOST = 'mail.example.com';

	it('publishes the MX and the pool-authorized TXT for a normal pool', () => {
		expect(
			buildReturnPathMailFromRecords(HOST, ['203.0.113.10'], DEFAULT_SPF_QUALIFIER, MAIL_HOST)
		).toEqual([
			{ type: 'MX', hostname: HOST, value: MAIL_HOST, priority: RETURN_PATH_MX_PRIORITY },
			{ type: 'TXT', hostname: HOST, value: 'v=spf1 ip4:203.0.113.10 ~all' },
		]);
	});

	it('emits NO return-path TXT when the pool is empty, even with relay terms configured', () => {
		// Shipped behaviour, and load-bearing: `v=spf1 include:relay… ~all` at the
		// bounce host would take the DIRECT-MX arm's own `bounce+…@<host>` sender
		// from SPF `none` to softfail — or to FAIL under `-all` — stripping DMARC's
		// SPF leg from exactly the arm the relay stamp exists to make comparable.
		const records = buildReturnPathMailFromRecords(
			HOST,
			[],
			DEFAULT_SPF_QUALIFIER,
			MAIL_HOST,
			parseReturnPathRelaySpfTerms('include:relay.example.net')
		);
		expect(records).toEqual([
			{ type: 'MX', hostname: HOST, value: MAIL_HOST, priority: RETURN_PATH_MX_PRIORITY },
		]);
		expect(records?.some((record) => record.type === 'TXT')).toBe(false);
	});

	it('emits nothing at all with no pool and no mail host', () => {
		expect(
			buildReturnPathMailFromRecords(HOST, [], '-all', undefined, ['include:relay.example.net'])
		).toBeUndefined();
	});

	it('appends the relay terms once the pool justifies a record', () => {
		const records = buildReturnPathMailFromRecords(
			HOST,
			['203.0.113.10'],
			DEFAULT_SPF_QUALIFIER,
			MAIL_HOST,
			parseReturnPathRelaySpfTerms('include:relay.example.net')
		);
		expect(records?.find((record) => record.type === 'TXT')?.value).toBe(
			'v=spf1 ip4:203.0.113.10 include:relay.example.net ~all'
		);
	});
});
