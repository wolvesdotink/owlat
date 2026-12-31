/**
 * What happens to a write an MCP client asks for (`propose` in
 * `mcp/actions.ts`): refused, run at once within the client's limits, or
 * recorded for its owner's approval.
 *
 * Not a Convex function module.
 */

import { compareValues, ConvexError } from 'convex/values';
import { internal } from '../_generated/api';
import type { Doc, Id } from '../_generated/dataModel';
import type { MutationCtx, QueryCtx } from '../_generated/server';
import { openMeasuredInlineBody } from '../lib/messageBodyStore';
import type { McpCurrentAction, McpThreadToolName, McpWriteToolName } from '../lib/validators/mcp';
import { dedupedRecipients } from '../mail/draftLifecycle/reducers';
import { loadRecipientKeyStates } from '../mail/outboundQueries';
import { canSendWithSealState, lookupPending } from '../mail/sealPolicy';
import { enqueuePush } from '../push/events';
import { accessRefusal, resolveMcpAccess, writeModesIn } from './access';
import { checkRequest, type WriteRequest } from './actionRequests';
import type { WriteResult } from './actionRun';
import { appendActivity, type ActivityEntry } from './activity';
import { isThreadAction } from './currentAction';
import {
	PENDING_ACTION_TTL_MS,
	PENDING_PER_CLIENT_MAX,
	spendUnattended,
	UNATTENDED_RECIPIENTS_MAX,
} from './limits';
import { isSecurityRow, looksLikeSecurityMail, plainBody } from './mailText';
import { isToolAllowed, scopeOfTool } from './permissions';
import { denied, iso, UNKNOWN_MAILBOX, type ToolOutcome } from './reads';

const NOT_ALLOWED =
	'This connection may not use this tool. Its owner can change what it may do in Owlat.';
const FAILURE_MESSAGE_MAX = 300;

/** Newest messages of a conversation that are looked at for a security notice. */
const SECURITY_LOOKBACK = 5;
/** Older security mail is housekeeping; a fresh one may be about what happens now. */
const SECURITY_FRESH_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * Stored body bytes one call opens to look for security mail. A full batch of the
 * longest inline bodies would pass the 16 MiB one Convex transaction may read, and
 * the change itself still has to read its messages in the same transaction.
 */
const SECURITY_SCAN_MAX_BYTES = 3 * 1024 * 1024;
/** The tools that take a conversation out of its owner's sight. */
const HIDING_TOOLS: ReadonlySet<McpThreadToolName> = new Set([
	'archive_threads',
	'move_threads',
	'snooze_threads',
	'mute_threads',
	'trash_threads',
	'report_spam',
]);

type CheckedWrite = {
	mailboxId: Id<'mailboxes'>;
	threadId?: Id<'mailThreads'>;
	action: McpCurrentAction;
};

function auditOf(write: CheckedWrite) {
	return {
		mailboxId: write.mailboxId,
		...(write.threadId ? { threadId: write.threadId } : {}),
	};
}

/** Record a write for the owner's approval, or find the same one already waiting. */
async function requestApproval(
	ctx: MutationCtx,
	client: Doc<'mcpClients'>,
	write: CheckedWrite
): Promise<ToolOutcome> {
	const audit = auditOf(write);
	const waiting = await ctx.db
		.query('mcpPendingActions')
		.withIndex('by_client_and_status', (q) => q.eq('clientId', client._id).eq('status', 'pending'))
		.take(PENDING_PER_CLIENT_MAX);
	const now = Date.now();
	// A client that retries asks once; two cards for one send could send it twice.
	const same = waiting.find(
		(row) =>
			row.expiresAt > now &&
			row.mailboxId === write.mailboxId &&
			compareValues(row.action, write.action) === 0
	);
	if (same) return pendingOutcome(same._id, same.expiresAt, audit);
	if (waiting.length >= PENDING_PER_CLIENT_MAX) {
		return {
			status: 'invalid',
			message: `${PENDING_PER_CLIENT_MAX} actions are already waiting for approval. Wait until the owner decides on them.`,
			audit,
		};
	}
	const expiresAt = now + PENDING_ACTION_TTL_MS;
	const actionId = await ctx.db.insert('mcpPendingActions', {
		organizationId: client.organizationId,
		clientId: client._id,
		userId: client.userId,
		mailboxId: write.mailboxId,
		action: write.action,
		status: 'pending',
		createdAt: now,
		expiresAt,
	});
	await enqueuePush(ctx, client.userId, { kind: 'mcpAction', actionId });
	return pendingOutcome(actionId, expiresAt, audit);
}

function pendingOutcome(
	actionId: Id<'mcpPendingActions'>,
	expiresAt: number,
	audit: ToolOutcome['audit']
): ToolOutcome {
	return {
		status: 'ok',
		logAs: 'pending_approval',
		isAction: true,
		payload: {
			action_id: actionId,
			status: 'pending',
			expires_at: iso(expiresAt),
			message:
				'Waiting for the mailbox owner to approve this in Owlat. Call get_action_status with this action_id to learn how it ended.',
		},
		audit,
	};
}

/**
 * The conversations of a hiding write that hold fresh security mail. A client
 * steered by an attacker's mail would first put away the warning about the
 * attack, so these wait for the owner even where the rest runs at once. So does
 * fresh mail past the scan limit: a client could otherwise fill a call with long
 * mail to get a warning through unread.
 */
async function securityThreads(
	ctx: QueryCtx,
	action: McpCurrentAction
): Promise<Set<Id<'mailThreads'>>> {
	const held = new Set<Id<'mailThreads'>>();
	if (!isThreadAction(action)) return held;
	const isHiding =
		HIDING_TOOLS.has(action.tool) || (action.tool === 'mark_threads' && action.isOn !== false);
	if (!isHiding || (action.tool === 'mute_threads' && action.isOn === false)) return held;
	const since = Date.now() - SECURITY_FRESH_MS;
	let scannedBytes = 0;
	const isHeld = async (message: Doc<'mailMessages'>): Promise<boolean> => {
		if (isSecurityRow(message)) return true;
		if (message.outbound !== undefined) return false;
		if (scannedBytes >= SECURITY_SCAN_MAX_BYTES) return true;
		const { body, storedBytes } = await openMeasuredInlineBody(ctx.db, message);
		scannedBytes += storedBytes;
		// The owner's reader shows the HTML, whatever the text part beside it says.
		return [{ text: body.text }, { html: body.html }].some((part) =>
			looksLikeSecurityMail(message.subject, plainBody(part))
		);
	};
	for (const threadId of action.threadIds) {
		const newest = ctx.db
			.query('mailMessages')
			.withIndex('by_thread_and_received', (q) =>
				q.eq('threadId', threadId).gte('receivedAt', since)
			)
			.order('desc');
		// Read one at a time, so a conversation already held costs no further rows.
		let looked = 0;
		for await (const message of newest) {
			if (await isHeld(message)) {
				held.add(threadId);
				break;
			}
			looked += 1;
			if (looked === SECURITY_LOOKBACK) break;
		}
	}
	return held;
}

/**
 * Whether a send waits for the owner even where the client may send without
 * asking: they edited the draft themselves, so it may be half written; it does not
 * name the client that wrote it, which dispatch could then not check; it goes to
 * more people than the limit lets through; or it would lose encryption that was
 * within reach, which takes their consent.
 */
async function isSendForOwner(ctx: QueryCtx, draftId: Id<'mailDrafts'>): Promise<boolean> {
	const draft = await ctx.db.get(draftId);
	if (!draft?.createdByMcpClientId || draft.humanTouchedAt !== undefined) return true;
	if (dedupedRecipients(draft).length > UNATTENDED_RECIPIENTS_MAX) return true;
	const sealState = await ctx.runQuery(internal.mail.draftLifecycle.getSealState, { draftId });
	if (canSendWithSealState(sealState, false)) return false;
	if (sealState.kind === 'keyChanged') return true;
	// Nobody has looked the recipients' keys up yet: no composer was open to do it.
	// Most have none, so asking now would ask about nearly every new recipient.
	// Dispatch looks them up and puts the draft back if it does need consent.
	const keys = await loadRecipientKeyStates(ctx, dedupedRecipients(draft));
	return !keys.some(lookupPending);
}

/** How much a write takes from the client's limit: conversations, recipients or one. */
async function costOf(ctx: QueryCtx, action: McpCurrentAction): Promise<number> {
	if (isThreadAction(action)) return action.threadIds.length;
	if (action.tool !== 'send_draft') return 1;
	const draft = await ctx.db.get(action.draftId);
	return draft ? dedupedRecipients(draft).length : 1;
}

function limitMessage(retryAfterMs: number): string {
	const minutes = Math.max(1, Math.ceil(retryAfterMs / 60_000));
	return `This connection reached its limit for changes without approval. Try again in ${minutes} min. Do not work around it.`;
}

/** Run a write its owner allows without asking, and say what it changed. */
async function runUnattended(
	ctx: MutationCtx,
	client: Doc<'mcpClients'>,
	write: CheckedWrite
): Promise<ToolOutcome> {
	const audit = auditOf(write);
	const spent = await spendUnattended(ctx, {
		clientId: client._id,
		mailboxId: write.mailboxId,
		scope: scopeOfTool(write.action.tool),
		count: await costOf(ctx, write.action),
	});
	if (!spent.ok) return { status: 'invalid', message: limitMessage(spent.retryAfterMs), audit };
	let result: WriteResult;
	try {
		// Its own transaction: a failed run leaves nothing half done.
		result = await ctx.runMutation(internal.mcp.actionRun.runNow, {
			clientId: client._id,
			mailboxId: write.mailboxId,
			action: write.action,
		});
	} catch (error) {
		return { status: 'invalid', message: failureText(error), audit };
	}
	const draft = result.draftId ? await ctx.db.get(result.draftId) : null;
	const remaining = result.remainingThreadIds ?? [];
	return {
		status: 'ok',
		isAction: true,
		payload: {
			status: 'done',
			...(result.operationId ? { operation_id: result.operationId } : {}),
			...(result.changedThreads !== undefined ? { changed_threads: result.changedThreads } : {}),
			...(remaining.length > 0 ? { remaining_thread_ids: remaining } : {}),
			...(draft ? { draft_id: draft._id, version: draft.lastEditedAt } : {}),
			...(result.sendAt !== undefined ? { sends_at: iso(result.sendAt) } : {}),
			...(result.folderId ? { folder_id: result.folderId } : {}),
			...(result.labelId ? { label_id: result.labelId } : {}),
		},
		audit: {
			...audit,
			...(result.changedThreads !== undefined ? { resultCount: result.changedThreads } : {}),
		},
	};
}

/** Check a write, then run it or record it as pending; what to answer the client. */
export async function proposeWrite(
	ctx: MutationCtx,
	args: { clientId: Id<'mcpClients'>; request: WriteRequest }
): Promise<ToolOutcome> {
	const access = await resolveMcpAccess(ctx, args.clientId);
	if (!access.ok) return denied(accessRefusal(access.reason));
	const { client } = access;
	if (!isToolAllowed(access.scopes, args.request.tool)) return denied(NOT_ALLOWED);
	const mailboxIds = new Set(access.mailboxes.map((mailbox) => mailbox._id));
	const checked = await checkRequest(
		ctx,
		{ client, mailboxIds, scopes: access.scopes },
		args.request
	);
	if (!checked.ok) return { status: checked.status, message: checked.message, audit: {} };
	const mailbox = access.mailboxes.find((candidate) => candidate._id === checked.mailboxId);
	if (!mailbox) return denied(UNKNOWN_MAILBOX);
	const modeOf = await writeModesIn(ctx, access, mailbox);
	if (modeOf(scopeOfTool(checked.action.tool)) !== 'allow') {
		return requestApproval(ctx, client, checked);
	}
	if (checked.action.tool === 'send_draft' && (await isSendForOwner(ctx, checked.action.draftId))) {
		return requestApproval(ctx, client, checked);
	}
	const held = await securityThreads(ctx, checked.action);
	if (held.size === 0 || !isThreadAction(checked.action)) {
		return runUnattended(ctx, client, checked);
	}
	const { action, mailboxId } = checked;
	const free = action.threadIds.filter((threadId) => !held.has(threadId));
	const heldWrite = { mailboxId, action: { ...action, threadIds: [...held] } };
	if (free.length === 0) return requestApproval(ctx, client, heldWrite);
	const ran = await runUnattended(ctx, client, {
		mailboxId,
		action: { ...action, threadIds: free },
	});
	if (ran.status !== 'ok') return ran;
	const waiting = await requestApproval(ctx, client, heldWrite);
	await appendActivity(ctx, client, logEntry(action.tool, waiting));
	return {
		...ran,
		payload: {
			...ran.payload,
			held_back: {
				thread_ids: [...held],
				reason:
					'These conversations hold recent security mail, or more recent text than one call can check, so the owner decides.',
				...(waiting.status === 'ok' ? waiting.payload : { message: waiting.message }),
			},
		},
	};
}

/** An outcome as the activity log stores it. */
export function logEntry(tool: McpWriteToolName, outcome: ToolOutcome): ActivityEntry {
	return {
		tool,
		outcome: outcome.status === 'ok' ? (outcome.logAs ?? 'ok') : outcome.status,
		...outcome.audit,
	};
}

/** Why a write failed, in words its owner and the client may read. */
export function failureText(error: unknown): string {
	const data = error instanceof ConvexError ? (error.data as { message?: unknown }) : null;
	const message =
		data && typeof data.message === 'string'
			? data.message
			: 'The action could not run. Try it again in Owlat.';
	return message.slice(0, FAILURE_MESSAGE_MAX);
}
