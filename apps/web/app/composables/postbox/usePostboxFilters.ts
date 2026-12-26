/**
 * Postbox filters composable — list / create / update / delete inbound
 * mail filters that run during delivery, plus the three things idea 39 added:
 * the match-any grouping, a writable run order, and the retroactive sweep over
 * mail that arrived before the rule existed.
 */

import { api } from '@owlat/api';
import type { Id } from '@owlat/api/dataModel';
import type { ArrivalFilterActionType } from '@owlat/shared/arrival';

export type FilterField =
	| 'from'
	| 'to'
	| 'cc'
	| 'subject'
	| 'body'
	| 'header'
	| 'size'
	| 'hasAttachment';

export type FilterOp =
	| 'contains'
	| 'notContains'
	| 'equals'
	/** The sender's whole domain; `from` only. */
	| 'domainIs'
	| 'matches'
	| 'greaterThan'
	| 'lessThan'
	| 'isTrue';

export type FilterActionType =
	| 'moveToFolder'
	| 'addLabel'
	| 'markRead'
	| 'markFlagged'
	| 'forward'
	| 'delete'
	/** Split inbox (idea 24): file into a named inbox SECTION, moving nothing. */
	| 'pinToSection'
	| 'discard'
	/** Keeps a proven sender out of Spam; hosted mailboxes only. */
	| 'neverSpam'
	/** Read on arrival: placement-only or delayed; the rules UI writes them. */
	| ArrivalFilterActionType;

export interface MailFilterCondition {
	field: FilterField;
	headerName?: string;
	op: FilterOp;
	value?: string;
	valueNumber?: number;
}

/** One grouping level: `all` AND-s the conditions, `any` OR-s them. */
export type FilterMatchType = 'all' | 'any';

/**
 * Actions a RETROACTIVE run may perform. `forward`, `delete` and `discard` are
 * irreversible and were authored for the inbound moment, so the backend skips
 * them on a sweep; the UI reads the same set to say when a rule has nothing
 * safe to apply. Mirrors `SAFE_ACTION_TYPES` in mail/filterRun.ts.
 */
const RETROACTIVE_ACTION_TYPES: ReadonlySet<FilterActionType> = new Set<FilterActionType>([
	'moveToFolder',
	'addLabel',
	'markRead',
	'markFlagged',
	'pinToSection',
	'neverSpam',
]);

export function hasRetroactiveActions(actions: readonly FilterAction[]): boolean {
	return actions.some((action) => RETROACTIVE_ACTION_TYPES.has(action.type));
}

/** The two fields of a mailbox row that decide which rules see its new mail. */
export interface FilterMailbox {
	kind?: 'hosted' | 'external';
	scope?: 'personal' | 'shared' | 'seed';
}

/**
 * Which rules run on a mailbox's new mail. Hosted delivery runs the editor's
 * filters before the insert (`mail/delivery.ts`); mail synced from a provider
 * skips that pass (`mail/external/delivery.ts`). The plain-language and AI pass
 * after the insert runs for personal mailboxes only (`mail/rules/rulesPass.ts`),
 * hosted or synced. A connected team inbox therefore runs neither.
 */
export function filtersOnNewMail(mailbox: FilterMailbox): {
	editorFilters: boolean;
	plainRules: boolean;
} {
	return {
		editorFilters: mailbox.kind !== 'external',
		plainRules: (mailbox.scope ?? 'personal') === 'personal',
	};
}

/**
 * Whether a filter action can ever take effect on this mailbox. A connected
 * mailbox's filters run only through "Run on existing mail", so only the
 * actions that run applies are worth offering there.
 */
export function isFilterActionAvailable(type: FilterActionType, mailbox: FilterMailbox): boolean {
	if (filtersOnNewMail(mailbox).editorFilters) return true;
	// Synced mail carries no sender checks, so nothing there proves a sender.
	return type !== 'neverSpam' && RETROACTIVE_ACTION_TYPES.has(type);
}

/**
 * The sender an enabled filter keeps out of Spam, when that is all it does:
 * "Never send to Spam" in the reader writes this shape. Null for any other
 * filter, which stays in the filter list.
 */
export function neverSpamSenderOf(filter: {
	isEnabled: boolean;
	conditions: ReadonlyArray<{ field: string; op: string; value?: string }>;
	actions: ReadonlyArray<{ type: string }>;
}): { scope: 'address' | 'domain'; value: string } | null {
	const [condition] = filter.conditions;
	if (!filter.isEnabled || filter.conditions.length !== 1 || !condition?.value) return null;
	if (filter.actions.length !== 1 || filter.actions[0]?.type !== 'neverSpam') return null;
	if (condition.op !== 'equals' && condition.op !== 'domainIs') return null;
	return {
		scope: condition.op === 'equals' ? 'address' : 'domain',
		// The spelling the server compares, so a pasted space does not hide a block.
		value: condition.value.trim().toLowerCase(),
	};
}

export interface FilterAction {
	type: FilterActionType;
	folderId?: Id<'mailFolders'>;
	labelId?: Id<'mailLabels'>;
	forwardTo?: string;
	/** For `pinToSection` — the section name, which IS the section's identity. */
	sectionName?: string;
	/** For `archiveAfter` — hours after arrival, 1..720. */
	hours?: number;
}

export function usePostboxFilters(mailboxId: Ref<Id<'mailboxes'> | null>) {
	const { t } = useI18n();
	const { data, isLoading, error, refetch } = useConvexQuery(api.mail.filters.list, () =>
		mailboxId.value ? { mailboxId: mailboxId.value } : 'skip'
	);
	const filters = computed(() => data.value ?? []);

	const createMutation = useBackendOperation(api.mail.filters.create, {
		label: () => t('shared.postbox.usePostboxFilters.createFilter'),
	});
	const updateMutation = useBackendOperation(api.mail.filters.update, {
		label: () => t('shared.postbox.usePostboxFilters.updateFilter'),
	});
	const removeMutation = useBackendOperation(api.mail.filters.remove, {
		label: () => t('shared.postbox.usePostboxFilters.deleteFilter'),
	});
	const reorderMutation = useBackendOperation(api.mail.filters.reorder, {
		label: () => t('shared.postbox.usePostboxFilters.reorderFilters'),
	});

	async function create(args: {
		name: string;
		conditions: MailFilterCondition[];
		actions: FilterAction[];
		matchType?: FilterMatchType;
		stopProcessing?: boolean;
	}) {
		if (!mailboxId.value) throw new Error('No mailbox');
		return createMutation.run({
			mailboxId: mailboxId.value,
			name: args.name,
			conditions: args.conditions,
			actions: args.actions,
			matchType: args.matchType,
			stopProcessing: args.stopProcessing,
		});
	}

	/** Write the whole run order — `priority` ascending is evaluation order. */
	async function reorder(filterIds: Id<'mailFilters'>[]) {
		if (!mailboxId.value) return;
		await reorderMutation.run({ mailboxId: mailboxId.value, filterIds });
	}

	async function setEnabled(filterId: Id<'mailFilters'>, enabled: boolean) {
		await updateMutation.run({ filterId, isEnabled: enabled });
	}

	async function update(
		filterId: Id<'mailFilters'>,
		patch: {
			name?: string;
			conditions?: MailFilterCondition[];
			actions?: FilterAction[];
			matchType?: FilterMatchType;
			stopProcessing?: boolean;
			priority?: number;
		}
	) {
		return updateMutation.run({ filterId, ...patch });
	}

	async function remove(filterId: Id<'mailFilters'>) {
		await removeMutation.run({ filterId });
	}

	return { filters, isLoading, error, refetch, create, update, setEnabled, remove, reorder };
}
