import {
	CONTACT_CONDITION_VARIABLES,
	evaluateBlockCondition,
	type SendRegionVariables,
} from '@owlat/shared/sendRegions';
import type { EditorBlock, VariableType } from '../types';
import { conditionOf } from './blockCondition';
import { repeatOf } from './blockRepeat';
import { sampleValue } from './variables';

/**
 * The values a preview decides conditions with. A preview of a campaign or an
 * automation writes a sample contact into the text, so its conditions ask that
 * contact too.
 */
export function previewConditionValues(
	values: Readonly<Record<string, string>>,
	variableType: VariableType
): Record<string, unknown> {
	if (variableType === 'data') return { ...values };
	const contact = CONTACT_CONDITION_VARIABLES.map((key) => [key, values[key] || sampleValue(key)]);
	return { ...values, ...Object.fromEntries(contact) };
}

/** How many Blocks a preview leaves out, by the reason. */
export interface LeftOutBlocks {
	byCondition: number;
	/** Their list is missing, is none or has no entries. */
	byList: number;
}

const failsCondition = (block: EditorBlock, values: SendRegionVariables): boolean => {
	const condition = conditionOf(block);
	return !!condition && !evaluateBlockCondition(condition, values);
};

const hasNoEntries = (block: EditorBlock, values: SendRegionVariables): boolean => {
	const repeat = repeatOf(block);
	if (!repeat) return false;
	const list = values[repeat.variable];
	return !Array.isArray(list) || list.length === 0;
};

export function countLeftOut(
	blocks: readonly EditorBlock[],
	values: SendRegionVariables
): LeftOutBlocks {
	const byCondition = blocks.filter((block) => failsCondition(block, values)).length;
	const byList = blocks.filter(
		(block) => !failsCondition(block, values) && hasNoEntries(block, values)
	).length;
	return { byCondition, byList };
}

/** The Blocks as if none had a condition, and each list an entry. */
export const withEveryBlock = (
	blocks: readonly EditorBlock[],
	values: SendRegionVariables
): EditorBlock[] =>
	blocks.map((block) => {
		if (!conditionOf(block) && !hasNoEntries(block, values)) return block;
		const repeat = hasNoEntries(block, values) ? undefined : repeatOf(block);
		return { ...block, content: { ...block.content, condition: undefined, repeat } } as EditorBlock;
	});
