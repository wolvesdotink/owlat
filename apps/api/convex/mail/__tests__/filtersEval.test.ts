/**
 * What evaluating a mailbox's filters costs: a body can be hundreds of
 * kilobytes, and every `body:` rule reads it.
 */
import { describe, expect, it } from 'vitest';
import type { Doc } from '../../_generated/dataModel';
import { evaluateFilters, filterConditionsMatch, type EvalMessage } from '../filtersEval';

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
