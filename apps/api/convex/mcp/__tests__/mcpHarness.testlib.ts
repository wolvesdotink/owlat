/**
 * What the Postbox MCP server tests share: a workspace, a client and calls
 * through the real HTTP router. Each test file mocks the session itself.
 */
import { convexTest, type TestConvex } from 'convex-test';
import rateLimiterTest from '@convex-dev/rate-limiter/test';
import schema from '../../schema';
import betterAuthSchema from '../../betterAuth/schema';
import { api, components } from '../../_generated/api';
import type { Id } from '../../_generated/dataModel';
import { betterAuthModules } from '../../__tests__/testModules';
import { enableFeatures } from '../../__tests__/factories';
import { _resetSingletonOrgCacheForTests } from '../../lib/sessionOrganization';
import { modules, seedFolder, seedMailbox } from '../../mail/__tests__/helpers.testlib';

export type Harness = TestConvex<typeof schema>;

/** A workspace with the mail server on, `user-a` (editor) and `user-b` (owner). */
export async function openHarness(
	options: { transactionLimits?: boolean } = {}
): Promise<{ t: Harness; orgId: string }> {
	_resetSingletonOrgCacheForTests();
	const t = convexTest({ schema, modules, ...options });
	t.registerComponent('betterAuth', betterAuthSchema, betterAuthModules);
	rateLimiterTest.register(t);
	const org = (await t.mutation(components.betterAuth.adapter.create, {
		input: { model: 'organization', data: { name: 'Acme', slug: 'acme', createdAt: 0 } },
	} as never)) as { _id: string };
	for (const [userId, role] of [
		['user-a', 'editor'],
		['user-b', 'owner'],
	] as const) {
		await t.mutation(components.betterAuth.adapter.create, {
			input: { model: 'member', data: { organizationId: org._id, userId, role, createdAt: 0 } },
		} as never);
	}
	await enableFeatures(t, ['mail.external', 'mail.mcp']);
	return { t, orgId: org._id };
}

export async function mailbox(t: Harness, orgId: string, userId: string, address: string) {
	const id = await seedMailbox(t, { userId, organizationId: orgId, address });
	await seedFolder(t, id, 'inbox');
	return id;
}

export async function rpc(
	t: Harness,
	token: string | null,
	body: unknown,
	headers: Record<string, string> = {}
) {
	const response = await t.fetch('/mcp/postbox', {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			...(token ? { Authorization: `Bearer ${token}` } : {}),
			...headers,
		},
		body: JSON.stringify(body),
	});
	const text = await response.text();
	return { status: response.status, body: text ? JSON.parse(text) : null };
}

export function callTool(
	t: Harness,
	token: string,
	name: string,
	args: Record<string, unknown> = {}
) {
	return rpc(t, token, {
		jsonrpc: '2.0',
		id: 7,
		method: 'tools/call',
		params: { name, arguments: args },
	});
}

export async function activity(t: Harness) {
	return t.run((ctx) => ctx.db.query('mcpClientActivity').collect());
}

export async function readWriteClient(t: Harness, mailboxIds: Id<'mailboxes'>[]) {
	return t.mutation(api.mcp.clients.create, {
		label: 'Claude',
		mailboxIds,
		access: 'read_write',
	});
}

export type ActionAnswer = {
	action_id: Id<'mcpPendingActions'>;
	status: string;
	draft_id?: string;
	error?: string;
};

export function structured(result: { body: { result: { structuredContent: unknown } } }) {
	return result.body.result.structuredContent as ActionAnswer;
}

export function last<T>(rows: T[]): T | undefined {
	return rows[rows.length - 1];
}

export async function pendingRows(t: Harness) {
	return t.run((ctx) => ctx.db.query('mcpPendingActions').collect());
}

export async function drafts(t: Harness) {
	return t.run((ctx) => ctx.db.query('mailDrafts').collect());
}

/** The full review the approval card loads for one action. */
export async function cardOf(t: Harness, actionId: Id<'mcpPendingActions'>) {
	const card = await t.query(api.mcp.actions.getReview, { actionId });
	if (!card) throw new Error('no card for that action');
	return card;
}

/** Approve an action as its card showed it. */
export async function approveShown(t: Harness, actionId: Id<'mcpPendingActions'>) {
	return t.mutation(api.mcp.actions.approve, {
		actionId,
		reviewDigest: await digestOf(t, actionId),
	});
}

export async function digestOf(t: Harness, actionId: Id<'mcpPendingActions'>): Promise<string> {
	const card = (await cardOf(t, actionId)) as { reviewDigest?: string | null };
	if (!card.reviewDigest) throw new Error('the card carries no review digest');
	return card.reviewDigest;
}
