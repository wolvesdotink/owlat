/**
 * What the email shows only to some or once per entry of a list: values and
 * lists nobody has, entry tokens nothing fills, and an email that can be empty.
 */
import type { BlockCondition, EditorBlock } from '@owlat/shared';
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

const conditionReason = (
	{ variable, operator, value }: BlockCondition,
	isCampaign: boolean
): string | null => {
	// A transactional email gets its values from each request, which may send more
	// than the email declares.
	if (isCampaign && !CONTACT_CONDITION_VARIABLES.includes(variable)) return 'conditionUnknown';
	return COMPARES.has(operator) && !value ? 'conditionUnfinished' : null;
};

/**
 * `{{item.name}}` and `{{$index}}`, which only the repeat of their own Block
 * fills. Without `|` and `'`: `{{photo|'https://…'}}` is a variable.
 */
const ENTRY_TOKEN = /\{\{(?:[^{}|'"\\.]+\.[^{}|'"\\]+|\$index)\}\}/g;

const strayEntryTokens = (content: EditorBlock['content']): string[] => {
	const alias = content.repeat?.itemAlias;
	const tokens = [...JSON.stringify(content).matchAll(ENTRY_TOKEN)]
		.map(([token]) => token)
		.filter((token) => !alias || !(token === '{{$index}}' || token.startsWith(`{{${alias}.`)));
	return [...new Set(tokens)];
};

/** `null` for an email that shows every Block to everyone, once. */
export function conditionsCheck({ blocks, transactional }: PresendInput): PresendCheck | null {
	const decided = blocks.filter(({ content }) => content.condition || content.repeat);
	const items: PresendItem[] = blocks.flatMap(({ id, content }) => {
		const { condition, repeat } = content;
		const reason = condition && conditionReason(condition, !transactional);
		return [
			...(reason
				? [{ label: condition.variable, reason: `${KEY}.reasons.${reason}`, blockId: id }]
				: []),
			...(repeat && !transactional
				? [{ label: repeat.variable, reason: `${KEY}.reasons.repeatWithoutList`, blockId: id }]
				: []),
			...strayEntryTokens(content).map((label) => ({
				label,
				reason: `${KEY}.reasons.entryOutsideRepeat`,
				blockId: id,
			})),
		];
	});
	if (decided.length === 0 && items.length === 0) return null;

	// A list can be empty whatever the conditions say, so a repeated Block never
	// keeps the email from being empty.
	const canBeEmpty =
		decided.length === blocks.length &&
		canMeetNone(
			decided.flatMap(({ content }) =>
				content.condition && !content.repeat ? [content.condition] : []
			),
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
				: { key: `${KEY}.conditions.pass`, params: { count: decided.length } },
		items,
	};
}
