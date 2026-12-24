/**
 * The plaintext walk shared by the blocks that hold an `items` list of
 * container children (container, hero).
 */

import type { ContainerItem } from '@owlat/shared';
import { itemToBlock, type PlaintextWalk } from './_module';

/** Plaintext for an items block: each non-empty child on its own line. */
export const walkItemsPlaintext = (items: readonly ContainerItem[], walk: PlaintextWalk): string =>
	items
		.map((item) => walk(itemToBlock(item)))
		.filter(Boolean)
		.join('\n');
