/**
 * What an MCP client may reach at the moment of a call.
 *
 * A token is never trusted on its own. Every call reloads the client row and
 * re-derives its reach from the live state the web app uses: the `mail.mcp`
 * flag, the owner's membership in the client's organization, and the owner's
 * own Postbox mailbox list (`loadAccessibleMailboxes`, the list the mailbox
 * switcher shows). The client sees the intersection of that list with the
 * mailboxes chosen when the token was made. Removing the member, their
 * membership of a team inbox, or the flag cuts the token off on the next call
 * without touching the row.
 *
 * The mailbox list, not `requireMailboxAccess`, is the bound on purpose: the
 * session gate also lets an org owner or admin open any mailbox by id, and a
 * token must not turn that into a standing grant over a teammate's personal
 * mail.
 *
 * Not a Convex function; the helpers `mcp/reads.ts` builds on.
 */

import type { MailAgentWriteScope } from '@owlat/shared/mailAgentScopes';
import { components } from '../_generated/api';
import type { Doc, Id } from '../_generated/dataModel';
import type { QueryCtx } from '../_generated/server';
import { isFeatureEnabled } from '../lib/featureFlags';
import { isPersonalMailbox, loadAccessibleMailboxes } from '../mail/permissions';
import { scopesOf, writeModeOf, type McpScopes, type WriteMode } from './permissions';

type GoneReason = 'client_missing' | 'revoked' | 'feature_off' | 'not_member';

/** What a client reaches: its live mailboxes and scopes. */
export type McpReach = {
	ok: true;
	client: Doc<'mcpClients'>;
	mailboxes: Array<Doc<'mailboxes'>>;
	scopes: McpScopes;
};

export type McpAccess = McpReach | { ok: false; reason: GoneReason | 'paused' | 'expired' };

/** What to tell a client that may not act right now. */
export function accessRefusal(reason: Extract<McpAccess, { ok: false }>['reason']): string {
	if (reason === 'paused') {
		return 'The mailbox owner paused this connection. Stop and tell them; they can resume it in Owlat.';
	}
	if (reason === 'expired') {
		return 'This connection has expired. Its owner can extend it in Owlat.';
	}
	return 'This connection no longer has access. Ask its owner to check it in Owlat.';
}

/** Is `userId` still a member of `organizationId`? */
export async function isOrganizationMember(
	ctx: QueryCtx,
	organizationId: string,
	userId: string
): Promise<boolean> {
	const member = await ctx.runQuery(components.betterAuth.adapter.findOne, {
		model: 'member',
		where: [
			{ field: 'organizationId', value: organizationId },
			{ field: 'userId', value: userId },
		],
	});
	return member !== null;
}

/**
 * The mailboxes `userId` sees in their own Postbox in `organizationId`, active
 * ones only. The organization filter also covers the owned side, which
 * `loadAccessibleMailboxes` reads by user alone.
 */
export async function loadMcpEligibleMailboxes(
	ctx: QueryCtx,
	userId: string,
	organizationId: string
): Promise<Array<Doc<'mailboxes'>>> {
	const mailboxes = await loadAccessibleMailboxes(ctx, userId, organizationId);
	return mailboxes.filter(
		(mailbox) => mailbox.status === 'active' && mailbox.organizationId === organizationId
	);
}

/**
 * What the client reaches, paused or not. The owner's own decisions on it
 * (approving a waiting write) use this: a pause stops the client, not its owner.
 */
export async function resolveMcpReach(
	ctx: QueryCtx,
	clientId: Id<'mcpClients'>
): Promise<McpReach | { ok: false; reason: GoneReason }> {
	const client = await ctx.db.get(clientId);
	if (!client) return { ok: false, reason: 'client_missing' };
	if (client.revokedAt !== undefined) return { ok: false, reason: 'revoked' };
	if (!(await isFeatureEnabled(ctx, 'mail.mcp'))) return { ok: false, reason: 'feature_off' };
	if (!(await isOrganizationMember(ctx, client.organizationId, client.userId))) {
		return { ok: false, reason: 'not_member' };
	}
	const chosen = new Set<Id<'mailboxes'>>(client.mailboxIds);
	const eligible = await loadMcpEligibleMailboxes(ctx, client.userId, client.organizationId);
	return {
		ok: true,
		client,
		mailboxes: eligible.filter((mailbox) => chosen.has(mailbox._id)),
		scopes: new Set(scopesOf(client)),
	};
}

export function isClientExpired(client: Pick<Doc<'mcpClients'>, 'expiresAt'>, now: number) {
	return client.expiresAt !== undefined && client.expiresAt <= now;
}

/** What the client may do at this moment, for a call it makes. */
export async function resolveMcpAccess(
	ctx: QueryCtx,
	clientId: Id<'mcpClients'>
): Promise<McpAccess> {
	const reach = await resolveMcpReach(ctx, clientId);
	if (!reach.ok) return reach;
	if (reach.client.pausedAt !== undefined) return { ok: false, reason: 'paused' };
	if (isClientExpired(reach.client, Date.now())) return { ok: false, reason: 'expired' };
	return reach;
}

/** Whether the client's owner owns this mailbox: their own, or a team inbox they are an owner of. */
async function isMailboxOwner(
	ctx: QueryCtx,
	mailbox: Doc<'mailboxes'>,
	userId: string
): Promise<boolean> {
	if (mailbox.userId === userId) return true;
	const membership = await ctx.db
		.query('mailboxMembers')
		.withIndex('by_mailbox_user', (q) => q.eq('mailboxId', mailbox._id).eq('authUserId', userId))
		.unique();
	return membership?.role === 'owner';
}

/** How each kind of write runs in one mailbox right now. */
export async function writeModesIn(
	ctx: QueryCtx,
	reach: McpReach,
	mailbox: Doc<'mailboxes'>
): Promise<(scope: MailAgentWriteScope) => WriteMode> {
	const isUnattendedEnabled = await isFeatureEnabled(ctx, 'mail.mcpUnattended');
	const isTeamInbox = !isPersonalMailbox(mailbox);
	const isOwner = !isTeamInbox || (await isMailboxOwner(ctx, mailbox, reach.client.userId));
	const client = {
		scopes: reach.scopes,
		unattended: new Set(reach.client.unattendedScopes ?? []),
	};
	return (scope) => writeModeOf(scope, client, { isTeamInbox, isOwner }, isUnattendedEnabled);
}

/**
 * May a send its client started without asking still leave? Asked again when it
 * leaves: a pause, a revoked token, a narrower permission or the feature switched
 * off in between stops mail that is queued or scheduled too.
 */
export async function isUnattendedSendAllowed(
	ctx: QueryCtx,
	draft: Pick<Doc<'mailDrafts'>, 'createdByMcpClientId' | 'mailboxId'>
): Promise<boolean> {
	if (!draft.createdByMcpClientId) return false;
	const access = await resolveMcpAccess(ctx, draft.createdByMcpClientId);
	if (!access.ok) return false;
	const mailbox = access.mailboxes.find((candidate) => candidate._id === draft.mailboxId);
	if (!mailbox) return false;
	return (await writeModesIn(ctx, access, mailbox))('postbox:send') === 'allow';
}
