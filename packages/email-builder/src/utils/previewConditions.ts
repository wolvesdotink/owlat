import {
	CONTACT_CONDITION_VARIABLES,
	evaluateBlockCondition,
	type SendRegionVariables,
} from '@owlat/shared/sendRegions';
import type { EditorBlock, VariableType } from '../types';
import { conditionOf } from './blockCondition';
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

/** How many Blocks these values leave out. */
export const countLeftOut = (blocks: readonly EditorBlock[], values: SendRegionVariables): number =>
	blocks.filter((block) => {
		const condition = conditionOf(block);
		return condition && !evaluateBlockCondition(condition, values);
	}).length;

/** The Blocks as if none had a condition. */
export const withoutConditions = (blocks: readonly EditorBlock[]): EditorBlock[] =>
	blocks.map((block) =>
		conditionOf(block)
			? ({ ...block, content: { ...block.content, condition: undefined } } as EditorBlock)
			: block
	);
