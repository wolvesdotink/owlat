import type { ComputedRef } from 'vue';
import { CONTACT_CONDITION_VARIABLES, evaluateBlockCondition } from '@owlat/shared/sendRegions';
import type { BlockCondition, EditorBlock, Variable, VariableType } from '../types';

export type ConditionOperator = BlockCondition['operator'];

/** Operators that compare the variable against a `value`. The rest only test presence. */
const VALUE_OPERATORS: ReadonlySet<ConditionOperator> = new Set([
	'equals',
	'notEquals',
	'contains',
]);

export const conditionOperatorOptions: { label: string; value: ConditionOperator }[] = [
	{ label: 'Is filled in', value: 'exists' },
	{ label: 'Is empty', value: 'notExists' },
	{ label: 'Is exactly', value: 'equals' },
	{ label: 'Is not', value: 'notEquals' },
	{ label: 'Contains', value: 'contains' },
];

/** Default operator for a freshly-created condition (matches the most common "show if set" intent). */
export const DEFAULT_CONDITION_OPERATOR: ConditionOperator = 'exists';

/** Whether the given operator needs an accompanying `value` input. */
export function conditionNeedsValue(operator: ConditionOperator | undefined): boolean {
	return VALUE_OPERATORS.has(operator ?? DEFAULT_CONDITION_OPERATOR);
}

/**
 * Merge an edit into an existing (possibly partial) condition and return a COMPLETE
 * BlockCondition. The renderer's evaluateCondition() switches on `operator`; if it is
 * missing the switch falls through to `default: return true` and the block is always
 * shown. So we always emit `variable` + `operator`, and only keep `value` for the
 * operators that use it.
 */
export function normalizeCondition(
	current: Partial<BlockCondition> | undefined,
	patch: Partial<BlockCondition>
): BlockCondition {
	const merged = { ...current, ...patch };
	const operator = merged.operator ?? DEFAULT_CONDITION_OPERATOR;
	const next: BlockCondition = {
		variable: merged.variable ?? '',
		operator,
	};
	if (conditionNeedsValue(operator) && merged.value !== undefined) {
		next.value = merged.value;
	}
	return next;
}

/** What the editor knows about conditions and repeats in the email it holds. */
export interface ConditionContext {
	/** The variables a condition can ask about. */
	variables: readonly Variable[];
	/** Whether a name outside `variables` can be right: a saved block goes into any email. */
	allowsOther: boolean;
	/** The lists a repeat can go through. */
	lists: readonly Variable[];
	/** Whether any send of this email can hold a list. */
	sendsLists: boolean;
	/** Whether a send reads the condition and the repeat of this Block. */
	isHonoured: (blockId: string) => boolean;
}

/** The key of the `ConditionContext`; without a provider no Block is offered a condition. */
export const CONDITION_CONTEXT_KEY = 'conditionContext';
export type ProvidedConditionContext = ComputedRef<ConditionContext>;

/**
 * The variables a condition can ask about. A list is none: an empty one counts
 * as filled in, which nobody would expect.
 */
export function conditionVariables(
	variables: readonly Variable[],
	variableType: VariableType
): Variable[] {
	return variables.filter(({ key, type }) =>
		variableType === 'data' ? type !== 'array' : CONTACT_CONDITION_VARIABLES.includes(key)
	);
}

export const conditionOf = (block: EditorBlock): BlockCondition | undefined =>
	block.content.condition;

/** Whether the Block shows when the send has no value for the variable. */
export const showsWithoutValue = (condition: BlockCondition): boolean =>
	evaluateBlockCondition(condition, {});

const DESCRIPTIONS: Record<ConditionOperator, string> = {
	exists: 'builder.condition.exists',
	notExists: 'builder.condition.notExists',
	equals: 'builder.condition.equals',
	notEquals: 'builder.condition.notEquals',
	contains: 'builder.condition.contains',
};

/** The condition as a sentence, such as "Only if First name is filled in". */
export function describeCondition(
	condition: BlockCondition,
	variables: readonly Variable[],
	t: (key: string, params?: Record<string, string>) => string
): string {
	const { variable, operator, value = '' } = condition;
	const name = variables.find(({ key }) => key === variable)?.label ?? variable;
	return t(DESCRIPTIONS[operator] ?? 'builder.condition.other', { variable: name, value });
}
