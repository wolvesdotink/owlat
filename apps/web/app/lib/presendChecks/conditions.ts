/** What the email shows only to some: values nobody has, and an email that can be empty. */
import type { BlockCondition } from '@owlat/shared';
import { CONTACT_CONDITION_VARIABLES } from '@owlat/shared/sendRegions';
import type { PresendInput } from './input';
import type { PresendCheck, PresendItem } from './types';

const KEY = 'components.campaigns.presendChecks';

const OPPOSITES: Partial<Record<BlockCondition['operator'], BlockCondition['operator']>> = {
	exists: 'notExists',
	equals: 'notEquals',
};

/** Whether two of the conditions are each other's opposite, so one of them always holds. */
const coversEveryone = (conditions: readonly BlockCondition[]): boolean =>
	conditions.some((one) =>
		conditions.some(
			(other) =>
				OPPOSITES[one.operator] === other.operator &&
				one.variable === other.variable &&
				(one.operator === 'exists' || one.value === other.value)
		)
	);

/** `null` for an email that shows every Block to everyone. */
export function conditionsCheck({ blocks, transactional }: PresendInput): PresendCheck | null {
	const conditional = blocks.flatMap(({ id, content }) =>
		content.condition ? [{ id, condition: content.condition }] : []
	);
	if (conditional.length === 0) return null;

	// A transactional email gets its values from each request, which may send more
	// than the email declares.
	const items: PresendItem[] = transactional
		? []
		: conditional
				.filter(({ condition }) => !CONTACT_CONDITION_VARIABLES.includes(condition.variable))
				.map(({ id, condition }) => ({
					label: condition.variable,
					reason: `${KEY}.reasons.conditionUnknown`,
					blockId: id,
				}));
	const canBeEmpty =
		conditional.length === blocks.length &&
		!coversEveryone(conditional.map(({ condition }) => condition));
	return {
		id: 'conditions',
		category: 'content',
		status: canBeEmpty || items.length > 0 ? 'warning' : 'pass',
		summary: canBeEmpty
			? `${KEY}.conditions.canBeEmpty`
			: items.length > 0
				? { key: `${KEY}.conditions.found`, params: { count: items.length } }
				: { key: `${KEY}.conditions.pass`, params: { count: conditional.length } },
		items,
	};
}
