import { describe, expect, it } from 'vitest';
import { decodeRequest } from '../decode';
import { editBlocksRequestSchema } from '../marketingTemplates';

const move = (position: unknown) =>
	decodeRequest(editBlocksRequestSchema, { operations: [{ op: 'move', blockId: 'a', position }] });

describe('edit blocks request', () => {
	it.each([
		{ before: 'b' },
		{ after: 'b' },
		{ inside: 'b' },
		{ inside: 'b', list: 1, index: 0 },
		{ index: 2 },
		{},
	])('accepts the position %j', (position) => {
		expect(move(position)).toMatchObject({ ok: true });
	});

	it.each([
		[{ before: 'b', after: 'c' }, 'position takes only one of before, after and inside'],
		[{ before: 'b', index: 1 }, 'position.index goes with inside or stands alone'],
		[{ list: 1 }, 'position.list needs inside'],
		[{ index: -1 }, 'index must be a whole number from 0'],
	])('refuses the position %j', (position, message) => {
		expect(move(position)).toMatchObject({ ok: false, message });
	});

	it('names the operation at fault', () => {
		expect(
			decodeRequest(editBlocksRequestSchema, {
				operations: [{ op: 'remove', blockId: 'a' }, { op: 'paint' }],
			})
		).toMatchObject({ ok: false, field: 'operations.1.op' });
		expect(decodeRequest(editBlocksRequestSchema, { operations: [] })).toMatchObject({
			ok: false,
			message: 'operations needs at least one entry',
		});
	});
});
