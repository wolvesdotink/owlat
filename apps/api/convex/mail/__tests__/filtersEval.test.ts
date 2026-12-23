/**
 * What evaluating a mailbox's filters costs: a body can be hundreds of
 * kilobytes, and every `body:` rule reads it.
 */
import { describe, expect, it } from 'vitest';
import type { Doc } from '../../_generated/dataModel';
import { evaluateFilters, type EvalMessage } from '../filtersEval';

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
