/**
 * Walks the schema's validators, for tests that hold a rule against every
 * field of a kind, so that a new table or field fails until the rule covers it.
 */

import schema from '../../schema';

export interface ValidatorJson {
	kind: string;
	tableName?: string;
	fields?: Record<string, ValidatorJson>;
	element?: ValidatorJson;
	members?: ValidatorJson[];
	/** The value of a record, or the constant of a literal. */
	value?: ValidatorJson;
	isOptional?: string;
}

export const schemaTables = (
	schema as unknown as { tables: Record<string, { validator: ValidatorJson }> }
).tables;

type Match = (validator: ValidatorJson, leaf: string) => boolean;

function collect(
	validator: ValidatorJson | undefined,
	match: Match,
	path: string,
	leaf: string,
	out: Set<string>
): void {
	if (!validator) return;
	switch (validator.kind) {
		case 'object':
			for (const [key, field] of Object.entries(validator.fields ?? {})) {
				collect(field, match, path ? `${path}.${key}` : key, key, out);
			}
			return;
		case 'array':
			collect(validator.element, match, `${path}[]`, leaf, out);
			return;
		case 'union':
			for (const member of validator.members ?? []) collect(member, match, path, leaf, out);
			return;
		case 'record':
			collect(validator.value, match, `${path}{}`, leaf, out);
			return;
		default:
			if (match(validator, leaf)) out.add(path);
	}
}

/** `table.field` for every schema field `match` accepts. */
export function schemaFields(match: Match): string[] {
	const refs: string[] = [];
	for (const [table, definition] of Object.entries(schemaTables)) {
		const fields = new Set<string>();
		collect(definition.validator, match, '', '', fields);
		for (const field of fields) refs.push(`${table}.${field}`);
	}
	return refs.sort();
}

/** `table.field` for every schema field that holds an id of `target`. */
export const referencesTo = (target: string) =>
	schemaFields((validator) => validator.kind === 'id' && validator.tableName === target);
