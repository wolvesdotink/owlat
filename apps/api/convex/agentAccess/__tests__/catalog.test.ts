/**
 * The catalog of admin operations against the real functions: each entry names
 * one, each public function is either in a catalog or left out for a reason,
 * and no argument that looks like a secret goes unmarked.
 *
 * `operationSchemas.json` holds what each operation takes. After changing the
 * arguments of a listed function, write it again with
 * `npx vitest run convex/agentAccess/__tests__/catalog.test.ts -u`.
 */

import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ValidatorJSON } from 'convex/values';
import { functionModules, readFunctions } from '../../__tests__/schemaCompat/functions';
import { ADMIN_SCOPES } from '../../auth/apiScopes';
import { isSecretName } from '../redact';
import { ADMIN_AREAS, AREA_CATALOGS, SECRETS_SCOPE, adminOperations } from '../operations';
import type { AreaCatalog } from '../catalog/types';
import { WEB_OPERATIONS } from '../webOperations';
import { NOT_EXPOSED } from './notExposed';

const CONVEX_ROOT = resolve(import.meta.dirname, '../..');
const FUNCTIONS = new Map(
	Object.entries(await readFunctions(CONVEX_ROOT, functionModules(CONVEX_ROOT)))
		.filter(([, signature]) => signature.visibility === 'public')
		.map(([path, { kind, args }]) => [path, { kind, args }])
);
const ENTRIES = Object.values(AREA_CATALOGS).flatMap((catalog: AreaCatalog) =>
	Object.entries(catalog)
);
const LISTED = new Set(ENTRIES.map(([path]) => path));

/** The names of the arguments that look like secrets, by the top-level argument they are in. */
function secretLookingArgs(args: ValidatorJSON): string[] {
	const holdsSecret = (name: string, validator: ValidatorJSON): boolean => {
		if (isSecretName(name)) return true;
		switch (validator.type) {
			case 'object':
				return Object.entries(validator.value).some(([key, field]) =>
					holdsSecret(key, field.fieldType)
				);
			case 'union':
				return validator.value.some((option) => holdsSecret('', option));
			case 'array':
				return holdsSecret('', validator.value);
			default:
				return false;
		}
	};
	if (args.type !== 'object') return [];
	return Object.entries(args.value)
		.filter(([name, field]) => holdsSecret(name, field.fieldType))
		.map(([name]) => name);
}

describe('the admin operation catalog', () => {
	it('lists only public functions, each once', () => {
		expect([...LISTED].filter((path) => !FUNCTIONS.has(path))).toEqual([]);
		expect(ENTRIES).toHaveLength(LISTED.size);
	});

	it('has the current arguments of every operation', async () => {
		const lines = [...LISTED]
			.sort()
			.map((path) => `\t${JSON.stringify(path)}: ${JSON.stringify(FUNCTIONS.get(path))}`);
		await expect(`{\n${lines.join(',\n')}\n}\n`).toMatchFileSnapshot('../operationSchemas.json');
	});

	it('decides about every public function', () => {
		const modulesWithEntries = new Set([...LISTED].map((path) => path.split(':')[0]));
		const undecided = [...FUNCTIONS.keys()].filter((path) => {
			if (LISTED.has(path) || path in NOT_EXPOSED) return false;
			const module = path.split(':')[0] as string;
			if (modulesWithEntries.has(module)) return true;
			return !(module in NOT_EXPOSED) && !(`${module.split('/')[0]}/` in NOT_EXPOSED);
		});
		expect(undecided).toEqual([]);
	});

	it('leaves out only what exists and is not listed', () => {
		const paths = [...FUNCTIONS.keys()].filter((path) => !LISTED.has(path));
		const stale = Object.keys(NOT_EXPOSED).filter(
			(key) =>
				!paths.some((path) =>
					key.endsWith('/') ? path.startsWith(key) : path === key || path.startsWith(`${key}:`)
				)
		);
		expect(stale).toEqual([]);
	});

	it('marks every argument that can hold a secret', () => {
		const unmarked = ENTRIES.flatMap(([path, entry]) => {
			const fn = FUNCTIONS.get(path);
			return fn
				? secretLookingArgs(fn.args)
						.filter((name) => !entry.secretArgs?.includes(name))
						.map((name) => `${path} ${name}`)
				: [];
		});
		expect(unmarked).toEqual([]);
	});

	it('says of a query that it reads by nature, not by a flag', () => {
		const flagged = ENTRIES.filter(
			([path, entry]) => entry.isReadOnly && FUNCTIONS.get(path)?.kind !== 'action'
		);
		expect(flagged).toEqual([]);
	});

	it('gives every operation a name of its own', () => {
		expect(adminOperations().size).toBe(LISTED.size + WEB_OPERATIONS.length);
	});

	it('has a scope for what every area offers, and no other', () => {
		const used = new Set([...adminOperations().values()].map((op) => `${op.area}:${op.access}`));
		expect([...used, SECRETS_SCOPE].sort()).toEqual([...ADMIN_SCOPES].sort());
		expect(ADMIN_AREAS.every((area) => used.has(`${area}:read`))).toBe(true);
	});
});
