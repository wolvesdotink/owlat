import { describe, it, expect } from 'vitest';
import {
	isSpfRecord,
	parseSpfMechanisms,
	mergeSpfRecords,
	spfRecordHasExactIpMechanism,
	spfTrailingAllQualifier,
	suggestSpfMerge,
} from '../spf';

describe('isSpfRecord', () => {
	it('recognises an SPF record, case-insensitively and with leading whitespace', () => {
		expect(isSpfRecord('v=spf1 -all')).toBe(true);
		expect(isSpfRecord('  V=SPF1 include:_spf.google.com ~all')).toBe(true);
	});

	it('rejects non-SPF TXT values', () => {
		expect(isSpfRecord('v=DMARC1; p=none')).toBe(false);
		expect(isSpfRecord('google-site-verification=abc')).toBe(false);
		expect(isSpfRecord('')).toBe(false);
		expect(isSpfRecord('v=spf1:invalid')).toBe(false);
		expect(isSpfRecord('v=spf1/invalid')).toBe(false);
		expect(isSpfRecord('v=spf1;invalid')).toBe(false);
	});
});

describe('parseSpfMechanisms', () => {
	it('returns mechanisms after v=spf1, excluding the trailing all', () => {
		expect(parseSpfMechanisms('v=spf1 include:_spf.google.com ip4:203.0.113.10 ~all')).toEqual([
			'include:_spf.google.com',
			'ip4:203.0.113.10',
		]);
	});

	it('handles a:/mx mechanisms and a hard-fail qualifier', () => {
		expect(parseSpfMechanisms('v=spf1 a:mail.example.com mx -all')).toEqual([
			'a:mail.example.com',
			'mx',
		]);
	});

	it('returns [] for a record with only a version + all', () => {
		expect(parseSpfMechanisms('v=spf1 -all')).toEqual([]);
	});
});

describe('mergeSpfRecords', () => {
	it('inserts a foreign SES include before the existing Google record trailing all', () => {
		expect(
			mergeSpfRecords('v=spf1 include:_spf.google.com ~all', 'v=spf1 include:amazonses.com ~all')
		).toBe('v=spf1 include:_spf.google.com include:amazonses.com ~all');
	});

	it('is idempotent when ours mechanisms are already present', () => {
		const existing = 'v=spf1 include:_spf.google.com include:amazonses.com ~all';
		expect(mergeSpfRecords(existing, 'v=spf1 include:amazonses.com ~all')).toBe(existing);
	});

	it('merges mixed a:/ip4:/include: mechanisms', () => {
		expect(
			mergeSpfRecords(
				'v=spf1 ip4:198.51.100.5 -all',
				'v=spf1 a:mail.example.com ip4:203.0.113.10 include:amazonses.com -all'
			)
		).toBe(
			'v=spf1 ip4:198.51.100.5 a:mail.example.com ip4:203.0.113.10 include:amazonses.com -all'
		);
	});

	it("preserves the existing record's trailing qualifier (hard-fail stays -all)", () => {
		const merged = mergeSpfRecords(
			'v=spf1 include:_spf.google.com -all',
			'v=spf1 a:mail.example.com ~all'
		);
		expect(merged).toBe('v=spf1 include:_spf.google.com a:mail.example.com -all');
		expect(merged.endsWith(' -all')).toBe(true);
	});

	it.each([
		['?all', 'v=spf1 include:_spf.google.com ?all'],
		['+all', 'v=spf1 include:_spf.google.com +all'],
		['a bare all', 'v=spf1 include:_spf.google.com all'],
		['no all', 'v=spf1 include:_spf.google.com'],
		['a weak all before its ending', 'v=spf1 include:_spf.google.com +all ~all'],
	])('ends the merge in ~all when the existing record has %s', (_label, existing) => {
		expect(mergeSpfRecords(existing, 'v=spf1 include:amazonses.com -all')).toBe(
			'v=spf1 include:_spf.google.com include:amazonses.com ~all'
		);
	});

	it('fixes a weak ending even when our mechanisms are already there', () => {
		expect(
			mergeSpfRecords('v=spf1 include:amazonses.com ?all', 'v=spf1 include:amazonses.com ~all')
		).toBe('v=spf1 include:amazonses.com ~all');
	});

	// Next to an `all`, receivers ignore `redirect=`. The include keeps the senders
	// it allowed, and -all is the one ending no weaker than any policy it can name.
	it('turns a redirect= that decided the ending into an include and -all', () => {
		expect(
			mergeSpfRecords('v=spf1 redirect=_spf.example.net', 'v=spf1 include:amazonses.com ~all')
		).toBe('v=spf1 include:_spf.example.net include:amazonses.com -all');
	});

	it('names our include once when redirect= already pointed at it', () => {
		expect(
			mergeSpfRecords('v=spf1 redirect=amazonses.com', 'v=spf1 include:amazonses.com ~all')
		).toBe('v=spf1 include:amazonses.com -all');
	});

	it('keeps a redirect= that an all already overrides out of the policy', () => {
		expect(
			mergeSpfRecords('v=spf1 mx ~all redirect=_spf.example.net', 'v=spf1 include:amazonses.com')
		).toBe('v=spf1 mx include:amazonses.com ~all redirect=_spf.example.net');
	});

	it('adds our mechanism before the all when it only stands after it, where nobody reads it', () => {
		expect(
			mergeSpfRecords('v=spf1 mx -all include:amazonses.com', 'v=spf1 include:amazonses.com')
		).toBe('v=spf1 mx include:amazonses.com -all');
	});

	it('compares mechanisms case-insensitively (no duplicate for a cased match)', () => {
		expect(
			mergeSpfRecords('v=spf1 INCLUDE:amazonses.com ~all', 'v=spf1 include:amazonses.com ~all')
		).toBe('v=spf1 INCLUDE:amazonses.com ~all');
	});
});

describe('suggestSpfMerge', () => {
	const OURS = 'v=spf1 include:amazonses.com ~all';

	it('merges into the SPF record among the TXT values', () => {
		expect(
			suggestSpfMerge(['site-verification=abc', 'v=spf1  include:_spf.google.com ~all'], OURS)
		).toEqual({
			existing: 'v=spf1 include:_spf.google.com ~all',
			merged: 'v=spf1 include:_spf.google.com include:amazonses.com ~all',
		});
	});

	it('has nothing to suggest without an SPF record', () => {
		expect(suggestSpfMerge([], OURS)).toBeNull();
		expect(suggestSpfMerge(['site-verification=abc'], OURS)).toBeNull();
	});

	it('has nothing to suggest when the record already carries ours', () => {
		expect(
			suggestSpfMerge(['v=spf1 include:_spf.google.com  include:amazonses.com ~all'], OURS)
		).toBeNull();
	});
});

describe('spfRecordHasExactIpMechanism', () => {
	it('matches canonical equivalent IPv6 and refuses another address or CIDR', () => {
		const record = 'v=spf1 ip4:203.0.113.10 ip6:2001:db8::10 -all';
		expect(spfRecordHasExactIpMechanism(record, '2001:0DB8:0:0:0:0:0:10')).toBe(true);
		expect(spfRecordHasExactIpMechanism(record, '2001:db8::11')).toBe(false);
		expect(spfRecordHasExactIpMechanism('v=spf1 ip6:2001:db8::/64 -all', '2001:db8::10')).toBe(
			false
		);
	});

	it('accepts only positive exact address mechanisms and never follows indirection', () => {
		expect(spfRecordHasExactIpMechanism('v=spf1 +ip6:2001:db8::10 -all', '2001:db8::10')).toBe(
			true
		);
		for (const record of [
			'v=spf1 -ip6:2001:db8::10 -all',
			'v=spf1 ~ip6:2001:db8::10 -all',
			'v=spf1 ?ip6:2001:db8::10 -all',
			'v=spf1 include:2001:db8::10 -all',
			'v=spf1 redirect=2001:db8::10',
			'v=spf1 ip6:2001:db8::/64 -all',
		]) {
			expect(spfRecordHasExactIpMechanism(record, '2001:db8::10')).toBe(false);
		}
	});
});

describe('spfTrailingAllQualifier', () => {
	it.each([
		['v=spf1 include:_spf.google.com -all', '-all'],
		['v=spf1 include:_spf.google.com ~all', '~all'],
		['v=spf1 ip4:203.0.113.10 ?all', '?all'],
		['v=spf1 ip4:203.0.113.10 +all', '+all'],
		['v=spf1 ip4:203.0.113.10 all', '+all'],
		['  V=SPF1 MX -ALL  ', '-all'],
	])('reads the trailing qualifier of %s', (record, qualifier) => {
		expect(spfTrailingAllQualifier(record)).toBe(qualifier);
	});

	it.each([
		['a redirect= record', 'v=spf1 redirect=_spf.example.com'],
		['a record with no all', 'v=spf1 include:_spf.google.com'],
		['a bare version token', 'v=spf1'],
		['an all that is not the last term', 'v=spf1 -all exp=explain.example.com'],
		['an unknown version string', 'v=spf1:broken -all'],
		['a non-SPF record', 'v=DMARC1; p=reject'],
		['an empty string', ''],
	])('returns null for %s', (_label, record) => {
		expect(spfTrailingAllQualifier(record)).toBeNull();
	});
});
