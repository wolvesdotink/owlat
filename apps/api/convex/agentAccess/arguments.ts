/**
 * What an operation takes, read from the Convex validator of the function
 * behind it: the JSON Schema an agent is shown, and a check of its arguments
 * that says what is wrong. Convex checks them again, but a production
 * deployment answers a mismatch only with "Server Error".
 *
 * Pure: the validators come from `operationSchemas.json`.
 */

import type { ValidatorJSON } from 'convex/values';
import { isRecord } from '@owlat/shared/utils/guards';

type JsonSchema = Record<string, unknown>;

export type ObjectValidator = Extract<ValidatorJSON, { type: 'object' }>;

const PAGINATION = 'paginationOpts';
const PAGE_SIZE_DEFAULT = 50;
const PAGE_SIZE_MAX = 200;

const PAGINATION_SCHEMA: JsonSchema = {
	type: 'object',
	description: `Which page to read. ${PAGE_SIZE_DEFAULT} rows from the start if absent; pass the continueCursor of a page as cursor to read the next one.`,
	properties: {
		numItems: { type: 'integer', minimum: 1, maximum: PAGE_SIZE_MAX },
		cursor: { type: ['string', 'null'] },
	},
	required: ['numItems', 'cursor'],
	additionalProperties: false,
};

function schemaOf(validator: ValidatorJSON): JsonSchema {
	switch (validator.type) {
		case 'null':
		case 'string':
		case 'number':
		case 'boolean':
			return { type: validator.type };
		case 'id':
			return { type: 'string', description: `An id from ${validator.tableName}.` };
		case 'literal':
			return { const: validator.value };
		case 'array':
			return { type: 'array', items: schemaOf(validator.value) };
		case 'record':
			return { type: 'object', additionalProperties: schemaOf(validator.values.fieldType) };
		case 'object':
			return objectSchema(validator);
		case 'union':
			return validator.value.every((option) => option.type === 'literal')
				? { enum: validator.value.map((option) => (option as { value: unknown }).value) }
				: { anyOf: validator.value.map(schemaOf) };
		default:
			return {};
	}
}

function objectSchema(validator: ObjectValidator): JsonSchema {
	const fields = Object.entries(validator.value);
	const required = fields.filter(([, field]) => !field.optional).map(([name]) => name);
	return {
		type: 'object',
		properties: Object.fromEntries(
			fields.map(([name, field]) => [name, schemaOf(field.fieldType)])
		),
		...(required.length > 0 ? { required } : {}),
		additionalProperties: false,
	};
}

/** The JSON Schema of an operation's arguments. */
export function argumentsSchema(validator: ObjectValidator): JsonSchema {
	const schema = objectSchema(validator);
	if (!(PAGINATION in validator.value)) return schema;
	const required = (schema['required'] as string[]).filter((name) => name !== PAGINATION);
	return {
		type: 'object',
		properties: { ...(schema['properties'] as JsonSchema), [PAGINATION]: PAGINATION_SCHEMA },
		...(required.length > 0 ? { required } : {}),
		additionalProperties: false,
	};
}

const describe = (validator: ValidatorJSON): string => {
	switch (validator.type) {
		case 'literal':
			return JSON.stringify(validator.value);
		case 'union':
			return `one of ${validator.value.map(describe).join(', ')}`;
		case 'id':
			return `an id from ${validator.tableName}`;
		case 'array':
			return 'a list';
		case 'object':
		case 'record':
			return 'an object';
		case 'null':
			return 'null';
		default:
			return `a ${validator.type}`;
	}
};

/** What is wrong with `value`, or null. Never repeats the value: it can be a secret. */
function mismatch(validator: ValidatorJSON, value: unknown, path: string): string | null {
	const wrong = `${path} must be ${describe(validator)}.`;
	switch (validator.type) {
		case 'any':
			return null;
		case 'null':
			return value === null ? null : wrong;
		case 'id':
		case 'string':
			return typeof value === 'string' ? null : wrong;
		case 'number':
			return typeof value === 'number' ? null : wrong;
		case 'boolean':
			return typeof value === 'boolean' ? null : wrong;
		case 'literal':
			return value === validator.value ? null : wrong;
		case 'array': {
			if (!Array.isArray(value)) return wrong;
			return firstProblem(value, (item, index) =>
				mismatch(validator.value, item, `${path}[${index}]`)
			);
		}
		case 'record':
			if (!isRecord(value)) return wrong;
			return firstProblem(Object.entries(value), ([key, item]) =>
				mismatch(validator.values.fieldType, item, `${path}.${key}`)
			);
		case 'object':
			return isRecord(value) ? objectMismatch(validator, value, `${path}.`) : wrong;
		case 'union': {
			const problems = validator.value.map((option) => mismatch(option, value, path));
			if (problems.includes(null)) return null;
			// With one object among the options, its own problem says more than "one of".
			const objects = validator.value.flatMap((option, index) =>
				option.type === 'object' && isRecord(value) ? [problems[index] as string] : []
			);
			return objects.length === 1 ? (objects[0] ?? wrong) : wrong;
		}
		default:
			return `${path} cannot be set by an agent.`;
	}
}

function firstProblem<T>(
	items: readonly T[],
	check: (item: T, index: number) => string | null
): string | null {
	for (const [index, item] of items.entries()) {
		const problem = check(item, index);
		if (problem) return problem;
	}
	return null;
}

function objectMismatch(
	validator: ObjectValidator,
	value: Record<string, unknown>,
	prefix: string
): string | null {
	const known = Object.keys(validator.value);
	const unknown = Object.keys(value).find((name) => !known.includes(name));
	if (unknown !== undefined) {
		return `Unknown argument: ${prefix}${unknown}. Known: ${known.join(', ') || 'none'}.`;
	}
	return firstProblem(Object.entries(validator.value), ([name, field]) => {
		if (value[name] === undefined) {
			return field.optional ? null : `${prefix}${name} is required.`;
		}
		return mismatch(field.fieldType, value[name], `${prefix}${name}`);
	});
}

export type CheckedArguments =
	| { ok: true; args: Record<string, unknown> }
	| { ok: false; message: string };

/** The arguments to run with, the default page filled in, or what is wrong with them. */
export function checkArguments(
	validator: ObjectValidator,
	input: Record<string, unknown>
): CheckedArguments {
	let args = input;
	if (PAGINATION in validator.value) {
		const page = input[PAGINATION] ?? { numItems: PAGE_SIZE_DEFAULT, cursor: null };
		args = { ...input, [PAGINATION]: page };
		const size = isRecord(page) ? page['numItems'] : undefined;
		if (typeof size === 'number' && (size < 1 || size > PAGE_SIZE_MAX)) {
			return {
				ok: false,
				message: `${PAGINATION}.numItems must be between 1 and ${PAGE_SIZE_MAX}.`,
			};
		}
	}
	const problem = objectMismatch(validator, args, '');
	return problem ? { ok: false, message: problem } : { ok: true, args };
}
