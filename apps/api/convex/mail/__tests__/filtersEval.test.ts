/**
 * What evaluating a mailbox's filters costs: a body can be hundreds of
 * kilobytes, and every `body:` rule reads it.
 */
import { describe, expect, it } from 'vitest';
import type { Doc } from '../../_generated/dataModel';
import { FILTER_HEADER_BYTES, headerBlockOf } from '../filterHeaders';
import {
	evaluateFilters,
	FILTER_BODY_CHARS,
	filterConditionsMatch,
	filterVerdict,
	longBodyOf,
	withLongBody,
	type EvalMessage,
} from '../filtersEval';

const bodyFilter = (i: number, value: string) =>
	({
		_id: `f${i}`,
		isEnabled: true,
		priority: i,
		conditions: [{ field: 'body', op: 'contains', value }],
		actions: [{ type: 'markRead' }],
		stopProcessing: false,
	}) as unknown as Doc<'mailFilters'>;

describe('evaluateFilters', () => {
	it('reads the body once for all the rules, and matches it in any case', () => {
		let reads = 0;
		const message: EvalMessage = {
			from: 'ines@example.com',
			to: ['me@owlat.test'],
			cc: [],
			subject: 'Invoice',
			get bodyText() {
				reads += 1;
				return 'The INVOICE is attached';
			},
			size: 2048,
			hasAttachment: false,
		};
		const filters = [...Array(10).keys()].map((i) => bodyFilter(i, i === 7 ? 'invoice' : 'quote'));

		expect(evaluateFilters(filters, message).matchedFilterIds).toEqual(['f7']);
		expect(reads).toBe(1);
	});
});

it('ignores the space around a pasted sender address', () => {
	const message = { to: [], cc: [], subject: '', size: 1, hasAttachment: false };
	const filter = { conditions: [{ field: 'from', op: 'equals', value: ' Ines@example.com ' }] };
	expect(filterConditionsMatch(filter as never, { ...message, from: 'ines@example.com' })).toBe(
		true
	);
	expect(filterConditionsMatch(filter as never, { ...message, from: 'x.ines@example.com' })).toBe(
		false
	);
});

describe('a condition on the sender domain', () => {
	const matches = (from: string, value: string, field: 'from' | 'to' = 'from') =>
		filterConditionsMatch(
			{ conditions: [{ field, op: 'domainIs', value }] },
			{ from, to: ['me@example.com'], cc: [], subject: '', size: 1, hasAttachment: false }
		);

	it('compares the whole domain, in any spelling', () => {
		for (const value of ['example.com', '@Example.com', ' example.com. ']) {
			expect(matches('ines@example.com', value)).toBe(true);
		}
	});

	it('does not match a lookalike, a subdomain or another field', () => {
		expect(matches('ines@notexample.com', 'example.com')).toBe(false);
		expect(matches('ines@example.com.evil.example', 'example.com')).toBe(false);
		expect(matches('ines@mail.example.com', 'example.com')).toBe(false);
		expect(matches('example.com@evil.example', 'example.com')).toBe(false);
		expect(matches('ines@example.org', '')).toBe(false);
		expect(matches('ines@example.org', 'example.com', 'to')).toBe(false);
	});
});

describe('a body the evaluator sees only in part', () => {
	const message: EvalMessage = {
		from: 'ines@example.com',
		to: [],
		cc: [],
		subject: 'News',
		bodyText: 'the first lines',
		isBodyPartial: true,
		size: 1,
		hasAttachment: false,
	};
	type Condition = Doc<'mailFilters'>['conditions'][number];
	const body = (op: Condition['op'], value: string): Condition => ({ field: 'body', op, value });
	const fromInes: Condition = { field: 'from', op: 'contains', value: 'ines' };
	const fromMei: Condition = { field: 'from', op: 'contains', value: 'mei' };

	it.each<[string, Condition[], 'all' | 'any', boolean | undefined]>([
		['text it holds', [body('contains', 'first')], 'all', true],
		['text it lacks', [body('contains', 'invoice')], 'all', undefined],
		['a ban on text it holds', [body('notContains', 'first')], 'all', false],
		['a ban on text it lacks', [body('notContains', 'invoice')], 'all', undefined],
		['a pattern it holds', [body('matches', 'f.rst')], 'all', true],
		['a pattern it lacks', [body('matches', 'inv.ice')], 'all', undefined],
		['a pattern with a literal dollar', [body('matches', '\\$|[$]|first')], 'all', true],
		['a hit that asks for the end', [body('matches', 'lines$')], 'all', undefined],
		['a hit that asks for an absence', [body('matches', '^(?!.*invoice)')], 'all', undefined],
		['a broken pattern', [body('matches', '[')], 'all', false],
		['the whole body', [body('equals', 'the first lines')], 'all', undefined],
		['another miss under all', [body('contains', 'invoice'), fromMei], 'all', false],
		['another hit under any', [body('contains', 'invoice'), fromInes], 'any', true],
		['another miss under any', [body('contains', 'invoice'), fromMei], 'any', undefined],
		['no body condition', [fromInes], 'all', true],
	])('settles %s', (_case, conditions, matchType, verdict) => {
		expect(filterVerdict({ conditions, matchType }, message)).toBe(verdict);
		expect(filterConditionsMatch({ conditions, matchType }, message)).toBe(verdict === true);
	});

	it('calls a long body partial only when it was cut', () => {
		const ban = { conditions: [body('notContains', 'invoice')] };
		const whole = 'x'.repeat(FILTER_BODY_CHARS);
		expect(filterVerdict(ban, withLongBody(message, longBodyOf({ html: whole })))).toBe(true);
		const cut = longBodyOf({ html: `${whole}invoice` });
		expect(cut?.html).toHaveLength(FILTER_BODY_CHARS);
		expect(filterVerdict(ban, withLongBody(message, cut))).toBeUndefined();
	});

	it('never cuts a surrogate pair in half', () => {
		const text = `${'x'.repeat(FILTER_BODY_CHARS - 1)}😀 more`;
		expect(longBodyOf({ text })).toEqual({
			text: 'x'.repeat(FILTER_BODY_CHARS - 1),
			isCut: true,
		});
	});

	it('runs a pattern over what an inline part can hold, of each part', () => {
		const text = `${'x'.repeat(200 * 1024)}invoice`;
		const long = withLongBody(message, longBodyOf({ text }));
		expect(filterVerdict({ conditions: [body('contains', 'invoice')] }, long)).toBe(true);
		const pattern = { conditions: [body('matches', 'invoice')] };
		expect(filterVerdict(pattern, long)).toBeUndefined();
		expect(filterVerdict(pattern, { ...long, bodyHtml: '<p>Invoice</p>' })).toBe(true);
	});

	it('does not take half a word at the end of that for a whole one', () => {
		const word = { conditions: [body('matches', '\\brefund\\b')] };
		const at = (text: string) =>
			filterVerdict(word, withLongBody(message, longBodyOf({ text: text.padEnd(70 * 1024, '.') })));
		const lead = ' '.repeat(64 * 1024 - 'refund'.length);
		expect(at(`${lead}refundable`)).toBeUndefined();
		expect(at(`${lead}refund `)).toBe(true);
	});

	it('trusts a start only when it saw the text part', () => {
		const start = { conditions: [body('matches', '^\\s*<p>')] };
		const html = { ...message, bodyHtml: '<p>News</p>' };
		expect(filterVerdict(start, { ...html, bodyText: undefined })).toBeUndefined();
		expect(filterVerdict(start, { ...html, bodyText: '' })).toBe(true);
		const longHtml = longBodyOf({ html: '<p>News</p>'.padEnd(70 * 1024, '.') });
		const htmlOnly = withLongBody({ ...message, bodyText: undefined }, longHtml);
		expect(filterVerdict(start, htmlOnly)).toBe(true);
	});
});

describe('a condition on a header', () => {
	const RAW = [
		'Received: from mx1.example.com',
		'Received: from mx2.example.com',
		'X-Campaign: Spring',
		' sale',
		'X-Team: =?utf-8?Q?Caf=C3=A9_crew?=',
		'Subject: X-Hidden: no header',
		'',
		'X-Body: not a header',
	].join('\r\n');
	const message: EvalMessage = {
		from: 'ines@example.com',
		to: [],
		cc: [],
		subject: 'News',
		size: 1,
		hasAttachment: false,
	};
	type Condition = Doc<'mailFilters'>['conditions'][number];
	const verdict = (
		headerName: string | undefined,
		op: Condition['op'],
		value: string,
		raw: string | undefined = RAW
	) =>
		filterVerdict(
			{ conditions: [{ field: 'header', headerName, op, value }] },
			{ ...message, headerBlock: headerBlockOf(raw) }
		);

	it.each<[string, string | undefined, Condition['op'], string, boolean]>([
		['a folded value', 'x-campaign', 'contains', 'spring sale', true],
		['the name as typed with a colon', ' X-Campaign: ', 'equals', 'Spring sale', true],
		['an encoded value', 'X-Team', 'equals', 'café crew', true],
		['any of a repeated header', 'Received', 'equals', 'from mx2.example.com', true],
		['a ban on one of them', 'Received', 'notContains', 'mx2', false],
		['a ban on none of them', 'Received', 'notContains', 'mx3', true],
		['a pattern', 'X-Campaign', 'matches', '^spring', true],
		['a missing header', 'X-Hidden', 'contains', 'no', false],
		['a ban on a missing header', 'X-Hidden', 'notContains', 'no', true],
		['a line of the body', 'X-Body', 'contains', 'not', false],
		['a ban without a header name', undefined, 'notContains', 'no', false],
	])('settles %s', (_case, headerName, op, value, expected) => {
		expect(verdict(headerName, op, value)).toBe(expected);
	});

	it.each(['contains', 'notContains', 'equals', 'matches'] as const)(
		'cannot tell "%s" without the headers, and does not match',
		(op) => {
			const filter = {
				conditions: [{ field: 'header' as const, headerName: 'X-Campaign', op, value: 'spring' }],
			};
			expect(filterVerdict(filter, message)).toBeUndefined();
			expect(filterConditionsMatch(filter, message)).toBe(false);
		}
	);

	it('lets only a hit settle headers it saw in part', () => {
		const filler = `X-Filler: ${'x'.repeat(990)}\r\n`.repeat(70);
		const long = `X-Campaign: Spring\r\n${filler}X-Late: yes\r\n\r\nbody`;
		expect(headerBlockOf(long).text.length).toBeLessThanOrEqual(FILTER_HEADER_BYTES);
		expect(verdict('X-Campaign', 'contains', 'spring', long)).toBe(true);
		expect(verdict('X-Campaign', 'notContains', 'spring', long)).toBe(false);
		expect(verdict('X-Late', 'contains', 'yes', long)).toBeUndefined();
		expect(verdict('X-Late', 'notContains', 'yes', long)).toBeUndefined();
		expect(verdict('X-Late', 'equals', '', long)).toBeUndefined();
	});

	it('leaves out a field that goes on past the cut', () => {
		const head = `X-First: a\r\nX-Cut: ${'x'.repeat(FILTER_HEADER_BYTES)}`;
		expect(headerBlockOf(`${head}\r\n\r\n`)).toEqual({ text: 'X-First: a\r', isCut: true });
	});
});
