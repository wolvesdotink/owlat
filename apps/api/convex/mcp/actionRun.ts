/**
 * Run one MCP write: at once when the owner allowed the client to act without
 * asking (`runNow`), or once they approved it (`run`). Called only by
 * `mcp/actions.ts`, which has checked the client's reach.
 *
 * Each is one transaction: a step that throws undoes the steps before it, so a
 * draft is never left half written.
 *
 * An approved send goes through the public mutation, in the session of the owner
 * who approves it. One the owner allowed without asking has no session: it starts
 * behind that mutation's gate, under the client's own checked reach, and is
 * attributed to the owner as well.
 */

import { v } from 'convex/values';
import { api, internal } from '../_generated/api';
import type { Doc, Id } from '../_generated/dataModel';
import type { MutationCtx } from '../_generated/server';
import { internalMutation } from '../lib/writeFence';
import { getOrThrow, throwInvalidState, throwNotFound } from '../_utils/errors';
import {
	mcpActionValidator,
	type McpCurrentAction,
	type McpThreadAction,
} from '../lib/validators/mcp';
import { newestThreadMessageCreation } from '../mail/flagWrites';
import { startSend } from '../mail/draftSend';
import { insertFolder } from '../mail/folders';
import { insertLabel } from '../mail/labelsTree';
import { approvedSendOf, canReach, sendInputs } from './actionReview';
import { createDraft, discardDraft, openDraft, updateDraft } from './draftWrites';
import { applyThreadChange } from './threadChanges';
import { currentAction, isThreadAction } from './currentAction';
import { UNATTENDED_SEND_DELAY_MS } from './limits';

/** What a write came to, for the answer to the client and the pending row. */
export type WriteResult = {
	draftId?: Id<'mailDrafts'>;
	folderId?: Id<'mailFolders'>;
	labelId?: Id<'mailLabels'>;
	operationId?: Id<'mcpOperations'>;
	changedThreads?: number;
	remainingThreadIds?: Id<'mailThreads'>[];
	/** When an email sent without asking leaves. */
	sendAt?: number;
};

type WriteArgs<A> = {
	client: Doc<'mcpClients'>;
	mailboxId: Id<'mailboxes'>;
	action: A;
	ceiling?: number;
};

async function writeThreads(
	ctx: MutationCtx,
	args: WriteArgs<McpThreadAction>
): Promise<WriteResult> {
	const { client, mailboxId, action } = args;
	const result = await applyThreadChange(ctx, {
		mailboxId,
		userId: client.userId,
		action,
		...(args.ceiling !== undefined ? { ceiling: args.ceiling } : {}),
	});
	const operationId =
		result.changes.length > 0
			? await ctx.db.insert('mcpOperations', {
					clientId: client._id,
					userId: client.userId,
					mailboxId,
					tool: action.tool,
					threadCount: result.changedThreadIds.length,
					changes: result.changes,
				})
			: undefined;
	return {
		...(operationId ? { operationId } : {}),
		changedThreads: result.changedThreadIds.length,
		remainingThreadIds: result.remainingThreadIds,
	};
}

/** A write under the client's own checked reach. */
async function write(ctx: MutationCtx, args: WriteArgs<McpCurrentAction>): Promise<WriteResult> {
	const { client, mailboxId, action } = args;
	if (isThreadAction(action)) return writeThreads(ctx, { ...args, action });
	switch (action.tool) {
		case 'create_draft':
			return { draftId: await createDraft(ctx, { mailboxId, clientId: client._id, action }) };
		case 'update_draft':
			return { draftId: await updateDraft(ctx, mailboxId, action) };
		case 'discard_draft':
			await discardDraft(ctx, mailboxId, action);
			return {};
		case 'create_folder':
			return { folderId: await insertFolder(ctx, { mailboxId, name: action.name }) };
		case 'create_label':
			return { labelId: await insertLabel(ctx, { mailboxId, name: action.name }) };
		case 'send_draft':
			return { sendAt: await sendUnattended(ctx, { client, mailboxId, action }) };
	}
}

/**
 * Send a draft nobody approved. Never passes the consent to send unsealed: only
 * the owner gives that. A time the client names cannot shorten the wait that lets
 * the owner stop it.
 */
async function sendUnattended(
	ctx: MutationCtx,
	args: WriteArgs<Extract<McpCurrentAction, { tool: 'send_draft' }>>
): Promise<number> {
	const { client, mailboxId, action } = args;
	const draft = await openDraft(ctx, mailboxId, action.draftId);
	const mailbox = await getOrThrow(ctx, mailboxId, 'Mailbox');
	const isLater =
		action.sendAt !== undefined && action.sendAt > Date.now() + UNATTENDED_SEND_DELAY_MS;
	const { sendAt } = await startSend(
		ctx,
		draft,
		{ userId: client.userId, mailbox },
		{
			isUnattended: true,
			...(isLater
				? { scheduledSendAt: action.sendAt }
				: { undoSendDelayMs: UNATTENDED_SEND_DELAY_MS }),
		}
	);
	return sendAt;
}

/** Run a write its owner allows without asking. The caller checked that and spent the limit. */
export const runNow = internalMutation({
	args: {
		clientId: v.id('mcpClients'),
		mailboxId: v.id('mailboxes'),
		action: mcpActionValidator,
	},
	handler: async (ctx, args): Promise<WriteResult> => {
		const client = await getOrThrow(ctx, args.clientId, 'Client');
		return write(ctx, {
			client,
			mailboxId: args.mailboxId,
			action: currentAction(args.action),
		});
	},
});

/** Run an approved action, inside the owner's session. */
export const run = internalMutation({
	args: { actionId: v.id('mcpPendingActions') },
	handler: async (ctx, args): Promise<WriteResult> => {
		const row = await ctx.db.get(args.actionId);
		if (!row) throwNotFound('Action');
		const action = currentAction(row.action);
		if (action.tool === 'send_draft') {
			await send(ctx, row.mailboxId, action);
			return {};
		}
		const client = await getOrThrow(ctx, row.clientId, 'Client');
		const result = await write(ctx, { client, mailboxId: row.mailboxId, action });
		await scheduleRest(ctx, row._id, result);
		return result;
	},
});

/**
 * An approval covers the whole conversation: what one transaction cannot reach
 * runs in the next. Each pass changes at least one message, or it stops.
 */
async function scheduleRest(
	ctx: MutationCtx,
	actionId: Id<'mcpPendingActions'>,
	result: WriteResult,
	ceiling?: number
): Promise<void> {
	const threadIds = result.remainingThreadIds ?? [];
	if (threadIds.length === 0) return;
	let newest = 0;
	if (ceiling === undefined) {
		for (const threadId of threadIds) {
			newest = Math.max(newest, await newestThreadMessageCreation(ctx, threadId));
		}
	}
	await ctx.scheduler.runAfter(0, internal.mcp.actionRun.continueApproved, {
		actionId,
		threadIds,
		ceiling: ceiling ?? newest,
	});
}

/** The rest of an approved action on long conversations; scheduled only by `run`. */
export const continueApproved = internalMutation({
	args: {
		actionId: v.id('mcpPendingActions'),
		threadIds: v.array(v.id('mailThreads')),
		ceiling: v.number(),
	},
	handler: async (ctx, args): Promise<void> => {
		const row = await ctx.db.get(args.actionId);
		if (!row || row.status !== 'approved' || !(await canReach(ctx, row))) return;
		const action = currentAction(row.action);
		const client = await ctx.db.get(row.clientId);
		if (!client || !isThreadAction(action)) return;
		const result = await writeThreads(ctx, {
			client,
			mailboxId: row.mailboxId,
			action: { ...action, threadIds: args.threadIds },
			ceiling: args.ceiling,
		});
		await scheduleRest(ctx, row._id, result, args.ceiling);
	},
});

async function send(
	ctx: MutationCtx,
	mailboxId: Id<'mailboxes'>,
	action: Extract<McpCurrentAction, { tool: 'send_draft' }>
): Promise<void> {
	const draft = await openDraft(ctx, mailboxId, action.draftId);
	if (action.sendAt !== undefined && action.sendAt <= Date.now()) {
		throwInvalidState('The time to send it at has passed.');
	}
	// Derived in the transaction whose digest check passed, so these are the
	// values the owner approved. Dispatch reads them again later.
	const inputs = await sendInputs(ctx, draft);
	await ctx.runMutation(api.mail.drafts.send, {
		draftId: draft._id,
		...(action.sendAt !== undefined ? { scheduledSendAt: action.sendAt } : {}),
		// The card said that it goes out unencrypted and why, so the approval is the
		// consent. A changed recipient key is still refused.
		...(inputs.sealing.isSealed ? {} : { allowUnsealed: true }),
	});
	await ctx.db.patch(draft._id, { approvedSend: approvedSendOf(inputs) });
}
