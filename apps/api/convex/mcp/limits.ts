/**
 * How much one client may change without asking, so a client that went wrong
 * is stopped while what it did can still be looked through and undone. A write
 * its owner approves does not count: the owner already looked at it.
 *
 * Not a Convex function; `mcp/actions.ts` calls it.
 */

import type { MailAgentWriteScope } from '@owlat/shared/mailAgentScopes';
import type { Id } from '../_generated/dataModel';
import type { MutationCtx } from '../_generated/server';
import { rateLimiter } from '../lib/rateLimiter';
import { liveAccountFor } from '../mail/external/remoteAccount';

/** How long an action waits for the owner before it lapses. */
export const PENDING_ACTION_TTL_MS = 24 * 60 * 60 * 1000;
/** Actions one client may have waiting at once; past it, new writes are refused. */
export const PENDING_PER_CLIENT_MAX = 20;

/** Recipients one email may have to leave without asking: what `mcpSend` holds at most. */
export const UNATTENDED_RECIPIENTS_MAX = 50;
/**
 * How long an email sent without asking waits before it leaves. Longer than the
 * member's own undo window: they have to notice it first, then pause the client.
 */
export const UNATTENDED_SEND_DELAY_MS = 60_000;

type LimitPair = readonly [
	burst: 'mcpOrganize' | 'mcpOrganizeExternal' | 'mcpTrash' | 'mcpDraft' | 'mcpSend',
	daily:
		| 'mcpOrganizeDaily'
		| 'mcpOrganizeExternalDaily'
		| 'mcpTrashDaily'
		| 'mcpDraftDaily'
		| 'mcpSendDaily',
];

async function limitsFor(
	ctx: MutationCtx,
	scope: MailAgentWriteScope,
	mailboxId: Id<'mailboxes'>
): Promise<LimitPair> {
	if (scope === 'postbox:send') return ['mcpSend', 'mcpSendDaily'];
	if (scope === 'postbox:draft') return ['mcpDraft', 'mcpDraftDaily'];
	if (scope === 'postbox:trash') return ['mcpTrash', 'mcpTrashDaily'];
	return (await liveAccountFor(ctx, mailboxId)) === null
		? ['mcpOrganize', 'mcpOrganizeDaily']
		: ['mcpOrganizeExternal', 'mcpOrganizeExternalDaily'];
}

/** Spend `count` from the client's limits, or say how long to wait. Nothing is spent on a refusal. */
export async function spendUnattended(
	ctx: MutationCtx,
	args: {
		clientId: Id<'mcpClients'>;
		mailboxId: Id<'mailboxes'>;
		scope: MailAgentWriteScope;
		count: number;
	}
): Promise<{ ok: true } | { ok: false; retryAfterMs: number }> {
	const names = await limitsFor(ctx, args.scope, args.mailboxId);
	const spend = { key: args.clientId, count: args.count };
	for (const name of names) {
		const status = await rateLimiter.check(ctx, name, spend);
		if (!status.ok) return { ok: false, retryAfterMs: status.retryAfter ?? 60_000 };
	}
	for (const name of names) await rateLimiter.limit(ctx, name, spend);
	return { ok: true };
}
