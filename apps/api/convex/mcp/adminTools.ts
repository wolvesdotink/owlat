/**
 * The workspace MCP server's tools for the settings of the app. There are
 * hundreds of operations (`agentAccess/operations.ts`), too many to show an
 * agent as one tool each, so it finds them with a list and a description and
 * runs them through two tools: one that only reads and one that changes things,
 * which lets an MCP client ask its user before the second.
 */

import type { ActionCtx } from '../_generated/server';
import { argumentsSchema } from '../agentAccess/arguments';
import {
	ADMIN_AREAS,
	SECRETS_SCOPE,
	adminOperations,
	type AdminOperation,
} from '../agentAccess/operations';
import { runAdminOperation } from '../agentAccess/runOperation';
import type { AuthenticatedContext } from '../auth/apiHandlers';
import { isRecord } from '@owlat/shared/utils/guards';
import { actionResult, toolError } from './protocol';
import type { WorkspaceTool } from './workspaceTools';

const LIST = 'list_admin_operations';
const DESCRIBE = 'describe_admin_operation';
const READ = 'run_admin_read';
const CHANGE = 'run_admin_change';

const nameProperty = {
	type: 'string',
	description: `The name of an operation, from ${LIST}.`,
};

const runSchema = {
	type: 'object',
	properties: {
		name: nameProperty,
		arguments: {
			type: 'object',
			description: `The arguments, as ${DESCRIBE} shows them.`,
		},
	},
	required: ['name'],
	additionalProperties: false,
};

const READ_ONLY = {
	readOnlyHint: true,
	destructiveHint: false,
	idempotentHint: true,
	openWorldHint: false,
};

const FINDING_TOOLS: readonly WorkspaceTool[] = [
	{
		name: LIST,
		title: 'List admin operations',
		description:
			'List the operations on the settings and data of this Owlat workspace that this API key may run: domains, delivery, features, AI, webhooks, mailboxes, automations, segments, reports and more. Narrow it with area or search.',
		inputSchema: {
			type: 'object',
			properties: {
				area: { type: 'string', enum: [...ADMIN_AREAS] },
				search: { type: 'string', description: 'Words the name or summary must contain.' },
			},
			additionalProperties: false,
		},
		annotations: READ_ONLY,
	},
	{
		name: DESCRIBE,
		title: 'Describe an admin operation',
		description: 'Read what an admin operation does and the JSON Schema of its arguments.',
		inputSchema: {
			type: 'object',
			properties: { name: nameProperty },
			required: ['name'],
			additionalProperties: false,
		},
		annotations: READ_ONLY,
	},
];

const READ_TOOL: WorkspaceTool = {
	name: READ,
	title: 'Run an admin read',
	description: `Run an admin operation with access read. It changes nothing. Secrets in the answer are shown as [hidden].`,
	inputSchema: runSchema,
	// Some reads ask a DNS server or a provider.
	annotations: { ...READ_ONLY, openWorldHint: true },
};

const CHANGE_TOOL: WorkspaceTool = {
	name: CHANGE,
	title: 'Run an admin change',
	description:
		'Run an admin operation with access write, as the person who created this API key. It takes effect at once and is recorded in the audit log.',
	inputSchema: runSchema,
	annotations: {
		readOnlyHint: false,
		destructiveHint: true,
		idempotentHint: false,
		openWorldHint: true,
	},
};

const scopeOf = (operation: AdminOperation) => `${operation.area}:${operation.access}`;

const mayRun = (scopes: readonly string[], access: AdminOperation['access']) =>
	ADMIN_AREAS.some((area) => scopes.includes(`${area}:${access}`));

/** The admin tools a key with these scopes is shown: none without an admin scope. */
export function adminToolsFor(scopes: readonly string[]): readonly WorkspaceTool[] {
	const reads = mayRun(scopes, 'read');
	const writes = mayRun(scopes, 'write');
	if (!reads && !writes) return [];
	return [...FINDING_TOOLS, ...(reads ? [READ_TOOL] : []), ...(writes ? [CHANGE_TOOL] : [])];
}

function listOperations(scopes: readonly string[], args: Record<string, unknown>) {
	const { area, search } = args;
	const words = typeof search === 'string' ? search.toLowerCase().split(/\s+/).filter(Boolean) : [];
	const operations = [...adminOperations().values()].filter((operation) => {
		if (!scopes.includes(scopeOf(operation))) return false;
		if (area !== undefined && operation.area !== area) return false;
		const text = `${operation.name} ${operation.summary}`.toLowerCase();
		return words.every((word) => text.includes(word));
	});
	return actionResult({
		operations: operations.map(({ name, access, summary }) => ({ name, access, summary })),
	});
}

function describeOperation(operation: AdminOperation) {
	return actionResult({
		name: operation.name,
		access: operation.access,
		summary: operation.summary,
		scope: scopeOf(operation),
		...(operation.secretArgs.length > 0
			? { argumentsThatNeedSecretsWrite: operation.secretArgs, secretScope: SECRETS_SCOPE }
			: {}),
		runWith: operation.access === 'read' ? READ : CHANGE,
		arguments: argumentsSchema(operation.args),
	});
}

/** Answer a call of an admin tool, or null when the name is not one this key is shown. */
export async function callAdminTool(
	ctx: ActionCtx,
	auth: AuthenticatedContext,
	tool: string,
	args: Record<string, unknown>
): Promise<unknown> {
	if (!adminToolsFor(auth.scopes).some(({ name }) => name === tool)) return null;
	if (tool === LIST) return listOperations(auth.scopes, args);

	const operation = adminOperations().get(String(args['name']));
	if (!operation) {
		return toolError(`No operation has this name. Find it with ${LIST}.`);
	}
	if (tool === DESCRIBE) return describeOperation(operation);

	const expected = operation.access === 'read' ? READ : CHANGE;
	if (tool !== expected) return toolError(`Run ${operation.name} with ${expected}.`);
	const input = args['arguments'] ?? {};
	if (!isRecord(input)) return toolError('arguments must be an object.');
	const outcome = await runAdminOperation(ctx, auth, operation, input);
	return outcome.ok ? actionResult({ result: outcome.result }) : toolError(outcome.message);
}
