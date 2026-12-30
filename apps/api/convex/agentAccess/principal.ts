/**
 * Who an API key acts as when it runs an admin operation: the person who
 * created it, with the role they have now. A key whose creator left the
 * workspace, or a key that records no creator, can run none.
 */

import { v } from 'convex/values';
import { components } from '../_generated/api';
import type { Doc } from '../_generated/dataModel';
import { internalQuery, type MutationCtx, type QueryCtx } from '../_generated/server';
import { recordAuditLog } from '../lib/auditLog';
import { getSingletonOrganizationId } from '../lib/sessionOrganization';
import { internalMutation } from '../lib/writeFence';
import { isApiKeyUsable } from '../auth/apiKeyAuth';

/** What a key may not do for want of a person behind it, in words for its holder. */
const refused = (message: string) => ({ ok: false as const, message });

type Caller = { ok: true; userId: string; organizationId: string } | { ok: false; message: string };

const callerValidator = v.union(
	v.object({ ok: v.literal(true), userId: v.string(), organizationId: v.string() }),
	v.object({ ok: v.literal(false), message: v.string() })
);

async function resolveCaller(
	ctx: QueryCtx | MutationCtx,
	key: Doc<'apiKeys'> | null
): Promise<Caller> {
	if (!key || !isApiKeyUsable(key)) return refused('This API key is no longer valid.');
	// Plugin-bound keys are not a person's own; their scopes cannot reach here either.
	if (key.pluginId !== undefined) return refused('A key of a connected app cannot do this.');
	const userId = key.createdByUserId;
	if (!userId) return refused('This API key does not record who created it. Create a new key.');
	const organizationId = await getSingletonOrganizationId(ctx);
	const member: unknown = await ctx.runQuery(components.betterAuth.adapter.findOne, {
		model: 'member',
		where: [
			{ field: 'organizationId', value: organizationId },
			{ field: 'userId', value: userId },
		],
	});
	if (!member) {
		return refused('The person who created this API key is no longer a member. Create a new key.');
	}
	return { ok: true, userId, organizationId };
}

/** The person a key acts as for a read. A query, so parallel reads do not conflict. */
export const authorizeRead = internalQuery({
	args: { keyId: v.id('apiKeys') },
	returns: callerValidator,
	handler: async (ctx, args) => await resolveCaller(ctx, await ctx.db.get(args.keyId)),
});

/**
 * The person a key acts as for a write, put in the audit log. The entry is
 * written first, so a change is never missing from the log, and it names the
 * arguments but not their values: they can be secrets.
 */
export const authorizeWrite = internalMutation({
	args: {
		keyId: v.id('apiKeys'),
		operation: v.string(),
		argumentNames: v.array(v.string()),
	},
	returns: callerValidator,
	handler: async (ctx, args) => {
		const key = await ctx.db.get(args.keyId);
		const caller = await resolveCaller(ctx, key);
		if (!key || !caller.ok) return caller;
		await recordAuditLog(ctx, {
			userId: caller.userId,
			organizationId: caller.organizationId,
			action: 'api_key.operation_run',
			resource: 'api_key',
			resourceId: args.keyId,
			details: {
				keyName: key.name,
				operation: args.operation,
				arguments: args.argumentNames.join(', '),
			},
		});
		return caller;
	},
});
