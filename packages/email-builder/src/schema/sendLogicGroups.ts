import type { EditorBlock } from '../types';
import { conditionOf, type ConditionContext } from '../utils/blockCondition';
import { repeatOf } from '../utils/blockRepeat';
import { conditionGroup, repeatGroup } from './definitions/_shared';
import type { PropertyGroup } from './types';

/**
 * The groups in which a send decides about the Block, closed unless one is set.
 * One that no send reads here is still listed while it is set, so it can be removed.
 */
export function sendLogicGroups(
	block: EditorBlock,
	context: ConditionContext | undefined
): PropertyGroup[] {
	const hasCondition = !!conditionOf(block);
	const hasRepeat = !!repeatOf(block);
	const isHonoured = context?.isHonoured(block.id) ?? false;
	return [
		...(hasCondition || isHonoured ? [{ ...conditionGroup, collapsed: !hasCondition }] : []),
		...(hasRepeat || (isHonoured && context?.sendsLists)
			? [{ ...repeatGroup, collapsed: !hasRepeat }]
			: []),
	];
}
