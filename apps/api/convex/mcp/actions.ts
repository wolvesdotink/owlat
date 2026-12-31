/**
 * Writes an MCP client asks for: run at once, or recorded for their owner to
 * approve.
 *
 * `propose` checks the request against the client's reach and scopes, as the
 * read tools do. Where the owner let the client act without asking, it runs
 * now, within the limits of `mcp/limits.ts`, and the owner can undo it
 * (`mcp/undo.ts`). Otherwise it becomes a pending action that the token's owner
 * approves or rejects in Owlat. Approval checks the reach again, because
 * membership, a team inbox or the token may have gone in between, and runs in
 * the owner's session (`mcp/actionRun.ts`). A send always waits.
 *
 * The owner approves what the card showed them, not an id. The card carries a
 * digest of everything the run will act on (for a send: recipients, subject,
 * the whole body, attachments and From identity), and `approve` recomputes it
 * in its own transaction: a draft another session or a teammate changed after
 * the card loaded is refused, never sent.
 *
 * A pending action lapses after a day, goes with its
 * token when that is revoked, and every step is written to the client's
 * activity log.
 */

import { v } from 'convex/values';
import { internal } from '../_generated/api';
import type { Doc, Id } from '../_generated/dataModel';
import { internalQuery, type MutationCtx, type QueryCtx } from '../_generated/server';
import { internalMutation } from '../lib/writeFence';
import { throwNotFound } from '../_utils/errors';
import { isFeatureEnabled } from '../lib/featureFlags';
import type { McpAction, McpActionStatus, McpActivityOutcome } from '../lib/validators/mcp';
import { scheduleRecipientDiscovery } from '../mail/drafts';
import { loadDiscoveryAddresses } from '../mail/outboundQueries';
import { accessRefusal, resolveMcpAccess } from './access';
import { appendActivity } from './activity';
import { mcpMutation, mcpQuery } from './_helpers';
import { writeRequestValidator } from './actionRequests';
import { canReach, review, summarize, type ReachCache } from './actionReview';
import type { WriteResult } from './actionRun';
import { currentToolName } from './currentAction';
import { PENDING_PER_CLIENT_MAX } from './limits';
import { failureText, logEntry, proposeWrite } from './proposals';
import { denied, iso, type ToolOutcome } from './reads';

/** Decided actions stay readable by `get_action_status` this long, then the sweep deletes them. */
export const DECIDED_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
/** What a client changed can be undone this long. */
export const UNDO_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
/** Rows one sweep pass touches; a full batch schedules the next pass. */
const SWEEP_BATCH = 100;

const LOST_ACCESS = 'The connection no longer has access to this mailbox.';
const CHANGED = 'This changed after you opened it. Check it again, then approve.';
const KEYS_LOOKED_UP =
	'Owlat is checking whether it can encrypt this for its recipients. Check it again, then approve.';

function threadOf(action: McpAction): Id<'mailThreads'> | undefined {
	if ('threadId' in action) return action.threadId;
	return 'threadIds' in action && action.threadIds.length === 1 ? action.threadIds[0] : undefined;
}

/**
 * Run or record a write the client asked for, after checking it, and log the step in
 * the same transaction, so the HTTP action commits once. Called by
 * `mcp/serverHttp.ts` for every write tool.
 */
export const propose = internalMutation({
	args: { clientId: v.id('mcpClients'), request: writeRequestValidator },
	handler: async (ctx, args): Promise<ToolOutcome> => {
		const outcome = await proposeWrite(ctx, args);
		const client = await ctx.db.get(args.clientId);
		if (client) await appendActivity(ctx, client, logEntry(args.request.tool, outcome));
		return outcome;
	},
});

/** `get_action_status`: one of this client's own actions, never another client's. */
export const getStatus = internalQuery({
	args: { clientId: v.id('mcpClients'), actionId: v.string() },
	handler: async (ctx, args): Promise<ToolOutcome> => {
		const access = await resolveMcpAccess(ctx, args.clientId);
		if (!access.ok) return denied(accessRefusal(access.reason));
		const actionId = ctx.db.normalizeId('mcpPendingActions', args.actionId);
		const row = actionId ? await ctx.db.get(actionId) : null;
		if (!row || row.clientId !== args.clientId) {
			return denied('No action with that id belongs to this connection.');
		}
		return {
			status: 'ok',
			isAction: true,
			payload: {
				action_id: row._id,
				tool: currentToolName(row.action.tool),
				status: row.status,
				created_at: iso(row.createdAt),
				expires_at: iso(row.expiresAt),
				...(row.decidedAt !== undefined ? { decided_at: iso(row.decidedAt) } : {}),
				...(row.resultDraftId ? { draft_id: row.resultDraftId } : {}),
				...(row.failureMessage ? { error: row.failureMessage } : {}),
			},
			audit: { mailboxId: row.mailboxId },
		};
	},
});

/** `list_pending_actions`: what this client still waits for. */
export const listWaiting = internalQuery({
	args: { clientId: v.id('mcpClients') },
	handler: async (ctx, args): Promise<ToolOutcome> => {
		const access = await resolveMcpAccess(ctx, args.clientId);
		if (!access.ok) return denied(accessRefusal(access.reason));
		const rows = await ctx.db
			.query('mcpPendingActions')
			.withIndex('by_client_and_status', (q) =>
				q.eq('clientId', args.clientId).eq('status', 'pending')
			)
			.take(PENDING_PER_CLIENT_MAX);
		const now = Date.now();
		const actions = rows
			.filter((row) => row.expiresAt > now)
			.map((row) => ({
				action_id: row._id,
				tool: currentToolName(row.action.tool),
				mailbox_id: row.mailboxId,
				created_at: iso(row.createdAt),
				expires_at: iso(row.expiresAt),
			}));
		return {
			status: 'ok',
			isAction: true,
			payload: { actions },
			audit: { resultCount: actions.length },
		};
	},
});

/** Move a pending action to its final status and log the step. */
async function settle(
	ctx: MutationCtx,
	row: Doc<'mcpPendingActions'>,
	status: Exclude<McpActionStatus, 'pending'>,
	outcome: McpActivityOutcome,
	extra: { resultDraftId?: Id<'mailDrafts'>; failureMessage?: string } = {}
): Promise<void> {
	await ctx.db.patch(row._id, { status, decidedAt: Date.now(), ...extra });
	const client = await ctx.db.get(row.clientId);
	if (!client) return;
	const threadId = threadOf(row.action);
	await appendActivity(ctx, client, {
		tool: currentToolName(row.action.tool),
		outcome,
		mailboxId: row.mailboxId,
		...(threadId ? { threadId } : {}),
	});
}

/** The caller's own action, or a not-found that does not say whether the id exists. */
async function loadOwnAction(
	ctx: QueryCtx,
	actionId: Id<'mcpPendingActions'>,
	session: { userId: string; activeOrganizationId: string }
): Promise<Doc<'mcpPendingActions'>> {
	const row = await ctx.db.get(actionId);
	if (
		!row ||
		row.userId !== session.userId ||
		row.organizationId !== session.activeOrganizationId
	) {
		throwNotFound('Action');
	}
	return row;
}

/**
 * Look the recipients' encryption keys up before a send is approved, once per
 * action. Nothing did while the draft was written (`mcp/draftWrites.ts`), and a
 * key that turns up only at dispatch would send something else than the card
 * showed. True when the owner has to look again.
 */
async function lookUpKeysFirst(ctx: MutationCtx, row: Doc<'mcpPendingActions'>): Promise<boolean> {
	if (row.action.tool !== 'send_draft' || row.keysLookedUpAt !== undefined) return false;
	if (!(await isFeatureEnabled(ctx, 'sealedMail'))) return false;
	const draft = await ctx.db.get(row.action.draftId);
	if (!draft) return false;
	const recipients = [...draft.toAddresses, ...draft.ccAddresses, ...draft.bccAddresses];
	if ((await loadDiscoveryAddresses(ctx, recipients)).length === 0) return false;
	await scheduleRecipientDiscovery(ctx, recipients);
	await ctx.db.patch(row._id, { keysLookedUpAt: Date.now() });
	return true;
}

// authz: self-scope — only the client's owner decides (row.userId === session.userId);
// the run then goes through the Postbox mutations' own mailbox gates under that session.
export const approve = mcpMutation({
	args: { actionId: v.id('mcpPendingActions'), reviewDigest: v.string() },
	handler: async (
		ctx,
		args,
		session
	): Promise<{ status: McpActionStatus; failureMessage?: string; isChanged?: true }> => {
		const row = await loadOwnAction(ctx, args.actionId, session);
		if (row.status !== 'pending') return { status: row.status };
		if (row.expiresAt <= Date.now()) {
			await settle(ctx, row, 'expired', 'expired');
			return { status: 'expired' };
		}
		if (!(await canReach(ctx, row))) {
			await settle(ctx, row, 'failed', 'denied', { failureMessage: LOST_ACCESS });
			return { status: 'failed', failureMessage: LOST_ACCESS };
		}
		// Same transaction as the run below, so nothing can change in between.
		const { reviewDigest } = await review(ctx, row, true);
		if (reviewDigest !== null && reviewDigest !== args.reviewDigest) {
			return { status: 'pending', isChanged: true, failureMessage: CHANGED };
		}
		if (await lookUpKeysFirst(ctx, row)) {
			return { status: 'pending', isChanged: true, failureMessage: KEYS_LOOKED_UP };
		}
		try {
			// Its own transaction: a failed run leaves nothing half done.
			const result: WriteResult = await ctx.runMutation(internal.mcp.actionRun.run, {
				actionId: row._id,
			});
			await settle(
				ctx,
				row,
				'approved',
				'approved',
				result.draftId ? { resultDraftId: result.draftId } : {}
			);
			return { status: 'approved' };
		} catch (error) {
			const failureMessage = failureText(error);
			await settle(ctx, row, 'failed', 'error', { failureMessage });
			return { status: 'failed', failureMessage };
		}
	},
});

// authz: self-scope — only the client's owner decides (row.userId === session.userId).
export const reject = mcpMutation({
	args: { actionId: v.id('mcpPendingActions') },
	handler: async (ctx, args, session): Promise<{ status: McpActionStatus }> => {
		const row = await loadOwnAction(ctx, args.actionId, session);
		if (row.status !== 'pending') return { status: row.status };
		await settle(ctx, row, 'rejected', 'rejected');
		return { status: 'rejected' };
	},
});

/** Cancel every action still waiting on a client; its token was revoked. */
export async function cancelPendingForClient(
	ctx: MutationCtx,
	clientId: Id<'mcpClients'>
): Promise<void> {
	// bounded: `propose` keeps at most PENDING_PER_CLIENT_MAX waiting per client.
	const waiting = await ctx.db
		.query('mcpPendingActions')
		.withIndex('by_client_and_status', (q) => q.eq('clientId', clientId).eq('status', 'pending'))
		.take(PENDING_PER_CLIENT_MAX);
	for (const row of waiting) await settle(ctx, row, 'cancelled', 'cancelled');
}

/** Cancel what a client may no longer ask for, after its owner narrowed what it may do. */
export async function cancelOutOfReach(
	ctx: MutationCtx,
	clientId: Id<'mcpClients'>
): Promise<void> {
	const waiting = await ctx.db
		.query('mcpPendingActions')
		.withIndex('by_client_and_status', (q) => q.eq('clientId', clientId).eq('status', 'pending'))
		.take(PENDING_PER_CLIENT_MAX);
	const cache: ReachCache = new Map();
	for (const row of waiting) {
		if (!(await canReach(ctx, row, cache))) await settle(ctx, row, 'cancelled', 'cancelled');
	}
}

/**
 * The caller's waiting actions as short summaries. The full review of one,
 * and the digest approval needs, come from `getReview`: fifty drafts with
 * their bodies would not fit in one query's reads or its answer.
 */
// authz: self-scope — the caller's own pending actions, read by their userId; what
// each describes is shown only while its client can still reach the mailbox.
export const listPending = mcpQuery({
	args: {},
	handler: async (ctx, _args, session) => {
		const rows = await ctx.db
			.query('mcpPendingActions')
			.withIndex('by_user_org_and_status', (q) =>
				q
					.eq('userId', session.userId)
					.eq('organizationId', session.activeOrganizationId)
					.eq('status', 'pending')
			)
			.order('desc')
			.take(50);
		const reach: ReachCache = new Map();
		const result = [];
		for (const row of rows) {
			const client = await ctx.db.get(row.clientId);
			const isReachable = await canReach(ctx, row, reach);
			const mailbox = isReachable ? await ctx.db.get(row.mailboxId) : null;
			result.push({
				_id: row._id,
				tool: currentToolName(row.action.tool),
				clientLabel: client?.label ?? '',
				mailboxAddress: mailbox?.address ?? null,
				createdAt: row.createdAt,
				expiresAt: row.expiresAt,
				summary: await summarize(ctx, row, isReachable),
			});
		}
		return result;
	},
});

/**
 * Everything the approval card shows for one waiting action, and the digest
 * `approve` takes. `null` for an action that is not the caller's or no longer
 * waits, without saying which.
 */
// authz: self-scope — the caller's own action (row.userId === session.userId); what it
// describes is shown only while its client can still reach the mailbox.
export const getReview = mcpQuery({
	args: { actionId: v.id('mcpPendingActions') },
	handler: async (ctx, args, session) => {
		const row = await ctx.db.get(args.actionId);
		if (
			!row ||
			row.userId !== session.userId ||
			row.organizationId !== session.activeOrganizationId ||
			row.status !== 'pending'
		) {
			return null;
		}
		const { details, reviewDigest } = await review(ctx, row, await canReach(ctx, row));
		return { _id: row._id, tool: currentToolName(row.action.tool), details, reviewDigest };
	},
});

/**
 * Lapse the actions nobody decided on in time, and delete decided ones and the
 * changes that can no longer be undone past their retention. Patching a row out of `pending`, or deleting it, takes it
 * out of the index range read here, so each pass starts from the front.
 */
export const sweep = internalMutation({
	args: {},
	handler: async (ctx) => {
		const now = Date.now();
		const lapsed = await ctx.db
			.query('mcpPendingActions')
			.withIndex('by_status_and_expires', (q) => q.eq('status', 'pending').lte('expiresAt', now))
			.take(SWEEP_BATCH);
		for (const row of lapsed) await settle(ctx, row, 'expired', 'expired');
		const stale = await ctx.db
			.query('mcpPendingActions')
			.withIndex('by_decided_at', (q) =>
				q.gte('decidedAt', 0).lt('decidedAt', now - DECIDED_RETENTION_MS)
			)
			.take(SWEEP_BATCH);
		for (const row of stale) await ctx.db.delete(row._id);
		const past = await ctx.db
			.query('mcpOperations')
			.withIndex('by_creation_time', (q) => q.lt('_creationTime', now - UNDO_RETENTION_MS))
			.take(SWEEP_BATCH);
		for (const row of past) await ctx.db.delete(row._id);
		if ([lapsed, stale, past].some((batch) => batch.length === SWEEP_BATCH)) {
			await ctx.scheduler.runAfter(0, internal.mcp.actions.sweep, {});
		}
	},
});
