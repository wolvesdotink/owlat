/** What the email shows only to some: values nobody has, and an email that can be empty. */
import type { BlockCondition } from '@owlat/shared';
import { CONTACT_CONDITION_VARIABLES, evaluateBlockCondition } from '@owlat/shared/sendRegions';
import type { PresendInput } from './input';
import type { PresendCheck, PresendItem } from './types';

const KEY = 'components.campaigns.presendChecks';

/** Text no condition compares with. */
const SOMETHING_ELSE = '\u0000';

/** Values that tell the conditions on `variable` apart; `undefined` for a missing one. */
function possibleValues(
	variable: string,
	conditions: readonly BlockCondition[],
	isCampaign: boolean
): (string | undefined)[] {
	if (isCampaign && !CONTACT_CONDITION_VARIABLES.includes(variable)) return [undefined];
	const filledIn = [SOMETHING_ELSE, ...conditions.flatMap(({ value }) => value || [])];
	// A campaign only reaches contacts with an address.
	return isCampaign && variable === 'email' ? filledIn : [undefined, '', ...filledIn];
}

/** Whether somebody meets none of the conditions: each variable has a value that fails all of its own. */
const canMeetNone = (conditions: readonly BlockCondition[], isCampaign: boolean): boolean =>
	[...new Set(conditions.map(({ variable }) => variable))].every((variable) => {
		const own = conditions.filter((condition) => condition.variable === variable);
		return possibleValues(variable, own, isCampaign).some((value) =>
			own.every((condition) => !evaluateBlockCondition(condition, { [variable]: value }))
		);
	});

const COMPARES: ReadonlySet<BlockCondition['operator']> = new Set([
	'equals',
	'notEquals',
	'contains',
]);

/** `null` for an email that shows every Block to everyone. */
export function conditionsCheck({ blocks, transactional }: PresendInput): PresendCheck | null {
	const conditional = blocks.flatMap(({ id, content }) =>
		content.condition ? [{ id, condition: content.condition }] : []
	);
	if (conditional.length === 0) return null;

	// A transactional email gets its values from each request, which may send more
	// than the email declares.
	const reasonFor = ({ variable, operator, value }: BlockCondition): string | null => {
		if (!transactional && !CONTACT_CONDITION_VARIABLES.includes(variable))
			return `${KEY}.reasons.conditionUnknown`;
		return COMPARES.has(operator) && !value ? `${KEY}.reasons.conditionUnfinished` : null;
	};
	const items: PresendItem[] = conditional.flatMap(({ id, condition }) => {
		const reason = reasonFor(condition);
		return reason ? [{ label: condition.variable, reason, blockId: id }] : [];
	});
	const canBeEmpty =
		conditional.length === blocks.length &&
		canMeetNone(
			conditional.map(({ condition }) => condition),
			!transactional
		);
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
