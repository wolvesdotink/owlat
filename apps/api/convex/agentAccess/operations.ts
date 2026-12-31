/**
 * The operations an API key can run on the app itself: what an admin does in
 * the settings, offered to agents through the workspace MCP server
 * (`mcp/adminTools.ts`).
 *
 * Each one is a public function of this backend, run as the person who created
 * the key (`runOperation.ts`), so its own permission checks apply. The scope of
 * its area comes on top: a key can do less than that person, never more.
 *
 * `__tests__/catalog.test.ts` makes a decision necessary for every public
 * function: in a catalog here, or named there as left out.
 */

import type { AreaCatalog } from './catalog/types';
import { AI_CATALOG } from './catalog/ai';
import { AUDIENCE_CATALOG } from './catalog/audience';
import { DELIVERY_CATALOG } from './catalog/delivery';
import { INBOX_CATALOG } from './catalog/inbox';
import { INTEGRATIONS_CATALOG } from './catalog/integrations';
import { MAILBOXES_CATALOG } from './catalog/mailboxes';
import { MARKETING_CATALOG } from './catalog/marketing';
import { REPORTS_CATALOG } from './catalog/reports';
import { SYSTEM_CATALOG } from './catalog/system';
import { WORKSPACE_CATALOG } from './catalog/workspace';
import type { ObjectValidator } from './arguments';
import schemas from './operationSchemas.json';
import { WEB_OPERATIONS } from './webOperations';

export const AREA_CATALOGS = {
	workspace: WORKSPACE_CATALOG,
	delivery: DELIVERY_CATALOG,
	audience: AUDIENCE_CATALOG,
	marketing: MARKETING_CATALOG,
	ai: AI_CATALOG,
	integrations: INTEGRATIONS_CATALOG,
	mailboxes: MAILBOXES_CATALOG,
	inbox: INBOX_CATALOG,
	reports: REPORTS_CATALOG,
	system: SYSTEM_CATALOG,
} as const satisfies Record<string, AreaCatalog>;

export type AdminArea = keyof typeof AREA_CATALOGS;
export const ADMIN_AREAS = Object.keys(AREA_CATALOGS) as AdminArea[];

export const SECRETS_SCOPE = 'secrets:write';

export type FunctionKind = 'query' | 'mutation' | 'action';

export interface AdminOperation {
	name: string;
	area: AdminArea;
	access: 'read' | 'write';
	summary: string;
	args: ObjectValidator;
	secretArgs: readonly string[];
	hidesUrls: boolean;
	refuse?: (args: Record<string, unknown>) => string | null;
	target: { type: 'function'; path: string; kind: FunctionKind } | { type: 'web'; path: string };
}

/** `domains/domains:setDmarcPolicy` is `domains.set_dmarc_policy`. */
export function operationName(functionPath: string): string {
	return functionPath
		.split(/[/:]/)
		.filter((part, index, parts) => part !== parts[index - 1])
		.map((part) => part.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`))
		.join('.');
}

const SCHEMAS = schemas as unknown as Record<
	string,
	{ kind: FunctionKind; args: ObjectValidator } | undefined
>;

function buildOperations(): ReadonlyMap<string, AdminOperation> {
	const operations = new Map<string, AdminOperation>();
	for (const area of ADMIN_AREAS) {
		const catalog: AreaCatalog = AREA_CATALOGS[area];
		for (const [path, entry] of Object.entries(catalog)) {
			const schema = SCHEMAS[path];
			if (!schema) continue;
			const name = operationName(path);
			operations.set(name, {
				name,
				area,
				access: schema.kind === 'query' || entry.isReadOnly ? 'read' : 'write',
				summary: entry.summary,
				args: schema.args,
				secretArgs: entry.secretArgs ?? [],
				hidesUrls: entry.hidesUrls === true,
				target: { type: 'function', path, kind: schema.kind },
			});
		}
	}
	for (const { path, ...operation } of WEB_OPERATIONS) {
		operations.set(operation.name, {
			...operation,
			access: 'write',
			hidesUrls: false,
			target: { type: 'web', path },
		});
	}
	return operations;
}

let cached: ReadonlyMap<string, AdminOperation> | null = null;

/** Every operation by name. Built on the first use: every HTTP route shares this isolate. */
export function adminOperations(): ReadonlyMap<string, AdminOperation> {
	cached ??= buildOperations();
	return cached;
}

/** The scopes a key needs to run `operation` with `args`. */
export function neededScopes(operation: AdminOperation, args: Record<string, unknown>): string[] {
	const scopes = [`${operation.area}:${operation.access}`];
	const setsSecret = operation.secretArgs.some(
		(name) => args[name] !== undefined && args[name] !== null
	);
	if (setsSecret) scopes.push(SECRETS_SCOPE);
	return scopes;
}
