/**
 * Applies the block edits of `POST …/{id}/blocks` to an email's stored blocks.
 *
 * Pure: no database, no clock. The caller loads the email and the saved blocks
 * the operations name, passes an id generator, and checks and stores the
 * result. The operations run in order on a copy, so a fault anywhere leaves
 * the email as it was.
 *
 * A saved block linked into an email is a run of top-level blocks sharing one
 * `savedBlockRef.groupId`, which the next edit of the saved block replaces
 * whole (`emailBlocks/consumers.ts` `replaceLinkedBlocks`). An edit to one
 * block of such a run would be lost without a word, so it is refused; the run
 * is moved, removed and detached as one.
 */

import type { BlockOperation, BlockOperationResult, BlockPosition } from '@owlat/public-contract';
import {
	childBlockLists,
	normalizeBlockTreeIds,
	ownedEntries,
	renewBlockTreeIds,
	type BlockTreeNode,
} from '@owlat/shared/blockTree';
import type { SavedBlockRef } from '@owlat/shared/types';
import { linkedCopyOf, parseContentBlocks } from '../emailBlocks/consumers';

/** A saved block an `insert_saved_block` names. */
export interface SavedBlockSource {
	name: string;
	/** The stored content JSON. */
	content: string;
}

export interface BlockOperationFault {
	/** The operation at fault, counted from 0. */
	operation: number;
	reason: 'invalid_operation' | 'block_not_found' | 'linked_block' | 'saved_block_not_found';
	message: string;
	blockId?: string;
}

export type BlockEditOutcome =
	| { ok: true; blocks: BlockTreeNode[]; results: BlockOperationResult[] }
	| { ok: false; fault: BlockOperationFault };

type Node = BlockTreeNode & { savedBlockRef?: SavedBlockRef };

class Fault extends Error {
	constructor(
		readonly reason: BlockOperationFault['reason'],
		message: string,
		readonly blockId?: string
	) {
		super(message);
	}
}

interface Located {
	node: Node;
	/** The list that holds the block: a stored array, so editing it edits the tree. */
	list: Node[];
	index: number;
	/** The top-level block it is, or is in. */
	root: Node;
}

function locate(roots: Node[], blockId: string): Located {
	const search = (list: Node[], root: Node | null): Located | null => {
		for (const [index, node] of list.entries()) {
			const top = root ?? node;
			if (node.id === blockId) return { node, list, index, root: top };
			for (const child of childBlockLists(node)) {
				const found = search(child, top);
				if (found) return found;
			}
		}
		return null;
	};
	const found = search(roots, null);
	if (!found) {
		throw new Fault('block_not_found', `The email has no block "${blockId}"`, blockId);
	}
	return found;
}

function linkedFault(blockId: string, ref: SavedBlockRef): Fault {
	return new Fault(
		'linked_block',
		`Block "${blockId}" belongs to the linked saved block "${ref.blockName}" (${ref.blockId}). ` +
			'Edit the saved block to change it everywhere, or detach it here first.',
		blockId
	);
}

function assertNotLinked(located: Located): void {
	if (located.root.savedBlockRef) throw linkedFault(located.node.id, located.root.savedBlockRef);
}

const groupMembers = (roots: Node[], ref: SavedBlockRef): Node[] =>
	roots.filter((block) => block.savedBlockRef?.groupId === ref.groupId);

/** What a move or remove of `blockId` takes: the block, or the whole linked run it starts. */
function unitOf(roots: Node[], blockId: string): { list: Node[]; nodes: Node[] } {
	const located = locate(roots, blockId);
	const ref = located.root.savedBlockRef;
	if (!ref) return { list: located.list, nodes: [located.node] };
	if (located.root !== located.node) throw linkedFault(blockId, ref);
	return { list: roots, nodes: groupMembers(roots, ref) };
}

/** The list a position names inside a block that holds blocks. */
function listInside(roots: Node[], position: BlockPosition & { inside: string }): Node[] {
	const located = locate(roots, position.inside);
	assertNotLinked(located);
	const { node } = located;
	const content = node.content as Record<string, unknown>;
	if ((node.type === 'container' || node.type === 'hero') && !Array.isArray(content['items'])) {
		content['items'] = [];
	}
	const lists = childBlockLists(node);
	const which = position.list ?? 0;
	const list = lists[which];
	if (!list) {
		throw new Fault(
			'invalid_operation',
			lists.length === 0
				? `Block "${node.id}" of type ${node.type} holds no blocks`
				: `Block "${node.id}" has ${lists.length} lists, so position.list goes up to ${lists.length - 1}`,
			node.id
		);
	}
	return list;
}

function resolvePosition(
	roots: Node[],
	position: BlockPosition | undefined
): { list: Node[]; index: number } {
	const neighbour = position?.before ?? position?.after;
	if (neighbour !== undefined) {
		const located = locate(roots, neighbour);
		const ref = located.root.savedBlockRef;
		const offset = position?.before === undefined ? 1 : 0;
		if (!ref) return { list: located.list, index: located.index + offset };
		if (located.root !== located.node) throw linkedFault(neighbour, ref);
		// Beside the whole run, never between two of its blocks.
		const members = groupMembers(roots, ref);
		const edge = offset === 0 ? members[0] : members[members.length - 1];
		return { list: roots, index: roots.indexOf(edge as Node) + offset };
	}
	const list =
		position?.inside === undefined
			? roots
			: listInside(roots, { ...position, inside: position.inside });
	const index = position?.index ?? list.length;
	if (index > list.length) {
		throw new Fault(
			'invalid_operation',
			`position.index is ${index}, but the list holds ${list.length} blocks`
		);
	}
	const before = list[index - 1]?.savedBlockRef;
	const after = list[index]?.savedBlockRef;
	if (list === roots && before && after && before.groupId === after.groupId) {
		throw new Fault(
			'invalid_operation',
			`position.index ${index} is in the middle of the linked saved block "${after.blockName}"`
		);
	}
	return { list, index };
}

function idsOf(nodes: readonly Node[], ids: string[] = []): string[] {
	for (const node of nodes) {
		ids.push(node.id);
		for (const entry of ownedEntries(node)) {
			if (typeof entry['id'] === 'string') ids.push(entry['id']);
		}
		for (const list of childBlockLists(node)) idsOf(list, ids);
	}
	return ids;
}

/** Refuse blocks from a request that carry a saved-block link: only `insert_saved_block` makes one. */
function assertNoLinks(value: unknown): void {
	if (Array.isArray(value)) {
		for (const entry of value) assertNoLinks(entry);
		return;
	}
	if (typeof value !== 'object' || value === null) return;
	if (Object.prototype.hasOwnProperty.call(value, 'savedBlockRef')) {
		throw new Fault(
			'invalid_operation',
			'A block in an operation cannot carry savedBlockRef; use insert_saved_block to link one'
		);
	}
	for (const entry of Object.values(value)) assertNoLinks(entry);
}

/**
 * New blocks with an id on every block and section that came without one: one
 * the email never used, because the translations of removed blocks stay stored.
 */
function withIds(nodes: Node[], newId: () => string): Node[] {
	return normalizeBlockTreeIds(nodes, { newId });
}

/** Refuse new blocks with an id used twice: overlays, links and operations find a block by its id. */
function assertUniqueIds(roots: Node[], nodes: readonly Node[]): void {
	const counts = new Map<string, number>();
	for (const id of idsOf(roots)) counts.set(id, (counts.get(id) ?? 0) + 1);
	const repeated = idsOf(nodes).find((id) => (counts.get(id) ?? 0) > 1);
	if (repeated !== undefined) {
		throw new Fault(
			'invalid_operation',
			`The id "${repeated}" is used twice in the email`,
			repeated
		);
	}
}

function takeOut(list: Node[], nodes: readonly Node[]): void {
	for (const node of nodes) list.splice(list.indexOf(node), 1);
}

function insertAt(roots: Node[], position: BlockPosition | undefined, nodes: Node[]): Node[] {
	const target = resolvePosition(roots, position);
	target.list.splice(target.index, 0, ...nodes);
	return target.list;
}

/** A deep copy of JSON data. */
function copyJson<T>(value: T): T;
function copyJson(value: unknown): unknown {
	if (Array.isArray(value)) return value.map((entry) => copyJson(entry));
	if (typeof value !== 'object' || value === null) return value;
	return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, copyJson(entry)]));
}

/** The blocks of a request's `insert` or `replace`, as a copy the tree can own. */
function ownBlocks(blocks: readonly unknown[]): Node[] {
	assertNoLinks(blocks);
	return copyJson(blocks) as Node[];
}

/** `node` with some fields of its content changed; `null` removes one. */
function withChanges(node: Node, changes: Record<string, unknown>): Node {
	assertNoLinks(changes);
	const content = new Map<string, unknown>(Object.entries(node.content));
	for (const [key, value] of Object.entries(changes)) {
		if (value === null) content.delete(key);
		else content.set(key, value);
	}
	return copyJson({ ...node, content: Object.fromEntries(content) });
}

/** Put `node` in the place of the block `located` found. */
function putInPlace(roots: Node[], located: Located, node: Node, newId: () => string): string[] {
	const settled = withIds([node], newId);
	located.list[located.index] = settled[0] as Node;
	assertUniqueIds(roots, settled);
	return [node.id];
}

function insertSavedBlock(
	roots: Node[],
	operation: Extract<BlockOperation, { op: 'insert_saved_block' }>,
	source: SavedBlockSource | undefined,
	newId: () => string
): string[] {
	if (!source) {
		throw new Fault(
			'saved_block_not_found',
			`The saved block "${operation.savedBlockId}" does not exist`
		);
	}
	const linked = operation.linked ?? true;
	let nodes: Node[];
	if (linked) {
		nodes = linkedCopyOf(source.content, {
			blockId: operation.savedBlockId,
			groupId: newId(),
			blockName: source.name,
		}) as unknown as Node[];
	} else {
		nodes = parseContentBlocks(source.content) as unknown as Node[];
		for (const node of nodes) {
			renewBlockTreeIds(node, newId);
			delete node.savedBlockRef;
		}
	}
	if (nodes.length === 0) {
		throw new Fault('invalid_operation', `The saved block "${source.name}" is empty`);
	}
	const list = insertAt(roots, operation.position, nodes);
	if (linked && list !== roots) {
		throw new Fault(
			'invalid_operation',
			'A linked saved block sits at the top level; pass linked: false to put a copy inside a block'
		);
	}
	return nodes.map((node) => node.id);
}

function applyOne(
	roots: Node[],
	operation: BlockOperation,
	savedBlocks: ReadonlyMap<string, SavedBlockSource>,
	newId: () => string
): string[] {
	switch (operation.op) {
		case 'update': {
			const located = locate(roots, operation.blockId);
			assertNotLinked(located);
			return putInPlace(roots, located, withChanges(located.node, operation.content), newId);
		}
		case 'replace': {
			const located = locate(roots, operation.blockId);
			assertNotLinked(located);
			const [block] = ownBlocks([operation.block]) as [Node];
			return putInPlace(roots, located, { ...block, id: operation.blockId }, newId);
		}
		case 'insert': {
			const nodes = withIds(ownBlocks(operation.blocks), newId);
			insertAt(roots, operation.position, nodes);
			assertUniqueIds(roots, nodes);
			return nodes.map((node) => node.id);
		}
		case 'insert_saved_block':
			return insertSavedBlock(roots, operation, savedBlocks.get(operation.savedBlockId), newId);
		case 'move': {
			const { list, nodes } = unitOf(roots, operation.blockId);
			const named =
				operation.position.before ?? operation.position.after ?? operation.position.inside;
			if (named !== undefined && idsOf(nodes).includes(named)) {
				throw new Fault(
					'invalid_operation',
					'A block cannot be moved next to or into itself',
					operation.blockId
				);
			}
			takeOut(list, nodes);
			const target = insertAt(roots, operation.position, nodes);
			if (nodes[0]?.savedBlockRef && target !== roots) {
				throw new Fault(
					'invalid_operation',
					'A linked saved block stays at the top level; detach it before moving it into a block',
					operation.blockId
				);
			}
			return nodes.map((node) => node.id);
		}
		case 'remove': {
			const { list, nodes } = unitOf(roots, operation.blockId);
			takeOut(list, nodes);
			return nodes.map((node) => node.id);
		}
		case 'detach': {
			const { root } = locate(roots, operation.blockId);
			if (!root.savedBlockRef) {
				throw new Fault(
					'invalid_operation',
					`Block "${operation.blockId}" is not part of a linked saved block`,
					operation.blockId
				);
			}
			const members = groupMembers(roots, root.savedBlockRef);
			for (const member of members) delete member.savedBlockRef;
			return members.map((node) => node.id);
		}
	}
}

/** Apply `operations` in order to the email's stored blocks. */
export function applyBlockOperations(
	contentJson: string,
	operations: readonly BlockOperation[],
	savedBlocks: ReadonlyMap<string, SavedBlockSource>,
	newId: () => string
): BlockEditOutcome {
	const roots = parseContentBlocks(contentJson) as unknown as Node[];
	const results: BlockOperationResult[] = [];
	for (const [index, operation] of operations.entries()) {
		try {
			results.push({ op: operation.op, blockIds: applyOne(roots, operation, savedBlocks, newId) });
		} catch (error) {
			if (!(error instanceof Fault)) throw error;
			return {
				ok: false,
				fault: {
					operation: index,
					reason: error.reason,
					message: error.message,
					...(error.blockId === undefined ? {} : { blockId: error.blockId }),
				},
			};
		}
	}
	return { ok: true, blocks: roots, results };
}
