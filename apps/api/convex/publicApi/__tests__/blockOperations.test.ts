import { describe, expect, it } from 'vitest';
import type { BlockOperation } from '@owlat/public-contract';
import { replaceLinkedBlocks } from '../../emailBlocks/consumers';
import { applyBlockOperations } from '../blockOperations';

const text = (id: string, html = id) => ({ id, type: 'text', content: { html } });
const container = (id: string, items: unknown[]) => ({ id, type: 'container', content: { items } });
const linked = (id: string, groupId = 'g1') => ({
	...text(id),
	savedBlockRef: { blockId: 'sb1', groupId, blockName: 'Footer' },
});

const SAVED = new Map([
	[
		'sb1',
		{ name: 'Footer', content: JSON.stringify({ blocks: [text('legal'), text('address')] }) },
	],
	['empty', { name: 'Empty', content: '[]' }],
]);

function apply(blocks: unknown[], ...operations: BlockOperation[]) {
	let n = 0;
	return applyBlockOperations(JSON.stringify(blocks), operations, SAVED, () => `new${++n}`);
}

function applied(blocks: unknown[], ...operations: BlockOperation[]) {
	const outcome = apply(blocks, ...operations);
	if (!outcome.ok) throw new Error(outcome.fault.message);
	return outcome;
}

function fault(blocks: unknown[], ...operations: BlockOperation[]) {
	const outcome = apply(blocks, ...operations);
	if (outcome.ok) throw new Error('expected a fault');
	return outcome.fault;
}

const ids = (blocks: readonly { id: string }[]) => blocks.map((block) => block.id);
const itemsOf = (block: unknown) =>
	(block as { content: { items: { id: string }[] } }).content.items;

describe('update and replace', () => {
	it('merges content, removes a field set to null and leaves the rest alone', () => {
		const button = {
			id: 'b',
			type: 'button',
			content: { text: 'Go', url: 'https://a.test', x: 1 },
		};
		const { blocks, results } = applied([text('a'), button], {
			op: 'update',
			blockId: 'b',
			content: { text: 'Buy', x: null },
		});
		expect(blocks).toEqual([
			text('a'),
			{ id: 'b', type: 'button', content: { text: 'Buy', url: 'https://a.test' } },
		]);
		expect(results).toEqual([{ op: 'update', blockIds: ['b'] }]);
	});

	it('reaches a nested block', () => {
		const { blocks } = applied([container('c', [text('a')])], {
			op: 'update',
			blockId: 'a',
			content: { html: 'changed' },
		});
		expect(itemsOf(blocks[0])).toEqual([text('a', 'changed')]);
	});

	it('keeps the id of a replaced block', () => {
		const { blocks } = applied([text('a')], {
			op: 'replace',
			blockId: 'a',
			block: { id: 'other', type: 'divider', content: {} },
		});
		expect(blocks).toEqual([{ id: 'a', type: 'divider', content: {} }]);
	});

	it('gives nested blocks in new content an id and refuses a repeated one', () => {
		const { blocks } = applied([text('a'), container('c', [])], {
			op: 'update',
			blockId: 'c',
			content: { items: [{ type: 'text', content: { html: 'x' } }] },
		});
		expect(itemsOf(blocks[1])[0]?.id).toEqual(expect.any(String));
		expect(
			fault([text('a'), container('c', [])], {
				op: 'update',
				blockId: 'c',
				content: { items: [text('a')] },
			})
		).toMatchObject({ reason: 'invalid_operation', blockId: 'a' });
	});
});

describe('insert, move and remove', () => {
	const doc = () => [text('a'), container('c', [text('n')]), text('z')];

	it.each([
		[undefined, ['a', 'c', 'z', 'new']],
		[{ before: 'c' }, ['a', 'new', 'c', 'z']],
		[{ after: 'a' }, ['a', 'new', 'c', 'z']],
		[{ index: 0 }, ['new', 'a', 'c', 'z']],
	])('inserts at %j', (position, expected) => {
		const { blocks } = applied(doc(), { op: 'insert', blocks: [text('new')], position });
		expect(ids(blocks)).toEqual(expected);
	});

	it('inserts into a container and beside a nested block', () => {
		const { blocks } = applied(
			doc(),
			{ op: 'insert', blocks: [text('i')], position: { inside: 'c', index: 0 } },
			{ op: 'insert', blocks: [{ type: 'text', content: { html: 'x' } }], position: { after: 'n' } }
		);
		expect(ids(itemsOf(blocks[1])).slice(0, 2)).toEqual(['i', 'n']);
		expect(itemsOf(blocks[1])).toHaveLength(3);
	});

	it('lets a later operation use the id an earlier one gave', () => {
		const first = applied(doc(), {
			op: 'insert',
			blocks: [{ type: 'text', content: { html: 'x' } }],
		});
		const id = first.results[0]?.blockIds[0] as string;
		expect(id).toBeTruthy();
		const { blocks } = applied(
			doc(),
			{ op: 'insert', blocks: [{ type: 'text', content: { html: 'x' } }] },
			{ op: 'move', blockId: id, position: { index: 0 } }
		);
		expect(ids(blocks)).toEqual([id, 'a', 'c', 'z']);
	});

	it('never gives a new block the id of a removed one, whose translation is still stored', () => {
		const { blocks } = applied(
			[text('block-1'), container('c', [])],
			{ op: 'remove', blockId: 'block-1' },
			{
				op: 'insert',
				blocks: [
					{ type: 'container', content: { items: [{ type: 'text', content: { html: 'x' } }] } },
				],
			}
		);
		expect([...ids(blocks), ...ids(itemsOf(blocks[1]))]).toEqual(['c', 'new1', 'new2']);
	});

	it('moves between levels and removes a block with what it holds', () => {
		const { blocks } = applied(
			doc(),
			{ op: 'move', blockId: 'n', position: { before: 'a' } },
			{ op: 'remove', blockId: 'c' }
		);
		expect(ids(blocks)).toEqual(['n', 'a', 'z']);
	});

	it.each<[string, BlockOperation, string]>([
		['an unknown block', { op: 'remove', blockId: 'nope' }, 'block_not_found'],
		['a used id', { op: 'insert', blocks: [text('n')] }, 'invalid_operation'],
		[
			'an index past the end',
			{ op: 'move', blockId: 'a', position: { index: 9 } },
			'invalid_operation',
		],
		[
			'a move into itself',
			{ op: 'move', blockId: 'c', position: { inside: 'c' } },
			'invalid_operation',
		],
		[
			'a block that holds none',
			{ op: 'insert', blocks: [text('x')], position: { inside: 'a' } },
			'invalid_operation',
		],
		[
			'a list the block lacks',
			{ op: 'insert', blocks: [text('x')], position: { inside: 'c', list: 1 } },
			'invalid_operation',
		],
		['a link in a new block', { op: 'insert', blocks: [linked('x')] }, 'invalid_operation'],
	])('refuses %s', (_name, operation, reason) => {
		expect(fault(doc(), { op: 'remove', blockId: 'z' }, operation)).toMatchObject({
			operation: 1,
			reason,
		});
	});
});

describe('saved blocks', () => {
	it('links a copy that a later edit of the saved block replaces in place', () => {
		const { blocks, results } = applied([text('a'), text('z')], {
			op: 'insert_saved_block',
			savedBlockId: 'sb1',
			position: { after: 'a' },
		});
		expect(ids(blocks)).toEqual(['a', 'new1-legal', 'new1-address', 'z']);
		expect(results[0]?.blockIds).toEqual(['new1-legal', 'new1-address']);
		const rewritten = replaceLinkedBlocks(
			blocks as never,
			'sb1',
			SAVED.get('sb1')!.content,
			JSON.stringify([text('legal', 'v2')]),
			'Footer'
		);
		expect(rewritten?.blocks.map((block) => block.id)).toEqual(['a', 'new1-legal', 'z']);
	});

	it('copies without a link and with fresh ids, also into a container', () => {
		const { blocks } = applied([container('c', [])], {
			op: 'insert_saved_block',
			savedBlockId: 'sb1',
			linked: false,
			position: { inside: 'c' },
		});
		expect(itemsOf(blocks[0])).toEqual([text('new1', 'legal'), text('new2', 'address')]);
	});

	it.each<[string, BlockOperation, string]>([
		['a missing one', { op: 'insert_saved_block', savedBlockId: 'x' }, 'saved_block_not_found'],
		['an empty one', { op: 'insert_saved_block', savedBlockId: 'empty' }, 'invalid_operation'],
		[
			'a link inside a block',
			{ op: 'insert_saved_block', savedBlockId: 'sb1', position: { inside: 'c' } },
			'invalid_operation',
		],
	])('refuses %s', (_name, operation, reason) => {
		expect(fault([container('c', [])], operation).reason).toBe(reason);
	});

	const doc = () => [text('a'), linked('l1'), linked('l2'), text('z')];

	it('does not edit one block of a linked run', () => {
		for (const operation of [
			{ op: 'update', blockId: 'l1', content: { html: 'x' } },
			{ op: 'replace', blockId: 'l2', block: text('x') },
		] as BlockOperation[]) {
			expect(fault(doc(), operation)).toMatchObject({ reason: 'linked_block' });
		}
		expect(
			fault(doc(), { op: 'insert', blocks: [text('x')], position: { index: 2 } }).message
		).toContain('middle of the linked saved block');
	});

	it('moves and removes a linked run whole, and never splits it', () => {
		expect(
			ids(applied(doc(), { op: 'move', blockId: 'l2', position: { index: 0 } }).blocks)
		).toEqual(['l1', 'l2', 'a', 'z']);
		expect(
			ids(applied(doc(), { op: 'move', blockId: 'a', position: { after: 'l1' } }).blocks)
		).toEqual(['l1', 'l2', 'a', 'z']);
		expect(ids(applied(doc(), { op: 'remove', blockId: 'l1' }).blocks)).toEqual(['a', 'z']);
	});

	it('detaches a run so its blocks can be edited', () => {
		const { blocks } = applied(
			doc(),
			{ op: 'detach', blockId: 'l1' },
			{ op: 'update', blockId: 'l2', content: { html: 'mine' } }
		);
		expect(blocks).toEqual([text('a'), text('l1'), text('l2', 'mine'), text('z')]);
		expect(fault([text('a')], { op: 'detach', blockId: 'a' }).reason).toBe('invalid_operation');
	});
});
