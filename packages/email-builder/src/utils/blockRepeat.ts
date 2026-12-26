import type { BlockRepeat, EditorBlock, Variable, VariableType } from '../types';

/**
 * Default item alias for a freshly-created repeat. The renderer substitutes
 * per-item placeholders as `{{itemAlias.key}}` (renderer.ts) with no fallback,
 * so an empty alias makes every `{{item.name}}`-style placeholder un-resolvable.
 * "item" matches the documented e-commerce example.
 */
export const DEFAULT_ITEM_ALIAS = 'item';

/**
 * Merge an edit into an existing (possibly partial) repeat config and return a
 * COMPLETE BlockRepeat. The renderer requires a non-empty `itemAlias` to build
 * the `{{itemAlias.key}}` substitution placeholders; if it is missing the loop
 * emits literal, un-substituted content. So we always emit `variable` +
 * `itemAlias`, defaulting the alias, and only keep `maxItems` when it is a
 * positive integer.
 */
export function normalizeRepeat(
	current: Partial<BlockRepeat> | undefined,
	patch: Partial<BlockRepeat>
): BlockRepeat {
	const merged = { ...current, ...patch };
	// A typed name keeps what neither ends its token nor is escaped in it. A stored
	// one stays, because the Block holds tokens with it.
	const alias = (patch.itemAlias?.replace(/[^\p{L}\p{N}_-]/gu, '') ?? merged.itemAlias)?.trim();
	const next: BlockRepeat = {
		variable: merged.variable ?? '',
		itemAlias: alias && alias.length > 0 ? alias : DEFAULT_ITEM_ALIAS,
	};
	const maxItems = merged.maxItems;
	if (typeof maxItems === 'number' && Number.isFinite(maxItems) && maxItems >= 1) {
		next.maxItems = Math.floor(maxItems);
	}
	return next;
}

export const repeatOf = (block: EditorBlock): BlockRepeat | undefined => block.content.repeat;

/** The lists a repeat can go through: only a transactional email's request holds any. */
export const repeatVariables = (
	variables: readonly Variable[],
	variableType: VariableType
): Variable[] => (variableType === 'data' ? variables.filter(({ type }) => type === 'array') : []);

/** The entries of a list's example, none for text that is no list. */
function exampleEntries(list: Variable | undefined): unknown[] {
	try {
		const entries: unknown = JSON.parse(list?.previewValue ?? '');
		return Array.isArray(entries) ? entries : [];
	} catch {
		return [];
	}
}

/** What stands for the fields of an entry inside the Block, as the list's example has them. */
export function entryTokens(list: Variable | undefined, alias: string): string[] {
	const fields = new Set(
		exampleEntries(list).flatMap((entry) =>
			entry && typeof entry === 'object' && !Array.isArray(entry) ? Object.keys(entry) : []
		)
	);
	return [...fields].map((field) => `{{${alias}.${field}}}`);
}
