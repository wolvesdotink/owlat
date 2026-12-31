/**
 * What the MCP draft tools write. A draft names the connection that made it
 * (`createdByMcpClientId`), which is what lets that connection change it later.
 *
 * None of this looks up the recipients' encryption keys, as the composer does
 * while a person types: the lookup asks the server of an address the client
 * chose, which would let a steered client send a signal out through a draft
 * nobody has sent. Sending it, or approving the send, looks them up instead.
 *
 * Not a Convex function module. The caller has checked that the client may
 * write in this mailbox.
 */

import { replyBodyToHtml } from '@owlat/shared/html';
import { internal } from '../_generated/api';
import type { Doc, Id } from '../_generated/dataModel';
import type { MutationCtx, QueryCtx } from '../_generated/server';
import { getOrThrow, throwInvalidState, throwNotFound } from '../_utils/errors';
import { sealBodyAtWrite } from '../lib/messageBody';
import type { McpCurrentAction } from '../lib/validators/mcp';
import { deleteDraftRow } from '../mail/answeredReply';
import { replySubject } from '../mail/drafts';
import { DRAFT_CHANGED } from './actionRequests';

type ActionOf<T extends McpCurrentAction['tool']> = Extract<McpCurrentAction, { tool: T }>;

async function sealedBody(body: string) {
	return {
		bodyText: await sealBodyAtWrite(body),
		bodyHtml: await sealBodyAtWrite(replyBodyToHtml(body)),
	};
}

export async function createDraft(
	ctx: MutationCtx,
	args: {
		mailboxId: Id<'mailboxes'>;
		clientId: Id<'mcpClients'>;
		action: ActionOf<'create_draft'>;
	}
): Promise<Id<'mailDrafts'>> {
	const { action } = args;
	const mailbox = await getOrThrow(ctx, args.mailboxId, 'Mailbox');
	const answered = action.inReplyToMessageId ? await ctx.db.get(action.inReplyToMessageId) : null;
	// A message of another mailbox must never be linked: sending marks it answered.
	const original = answered?.mailboxId === mailbox._id ? answered : null;
	const draftId: Id<'mailDrafts'> = await ctx.runMutation(internal.mail.draftLifecycle.create, {
		mailboxId: mailbox._id,
		fromAddress: mailbox.address,
		...(original ? { inReplyToMessageId: original._id, threadId: original.threadId } : {}),
		toAddresses: action.to,
		subject: action.subject || (original ? replySubject(original.subject) : ''),
		at: Date.now(),
	});
	await ctx.db.patch(draftId, {
		ccAddresses: action.cc,
		createdByMcpClientId: args.clientId,
		...(await sealedBody(action.body)),
	});
	return draftId;
}

/** The draft an action names, while it is still in this mailbox and being composed. */
export async function openDraft(
	ctx: QueryCtx,
	mailboxId: Id<'mailboxes'>,
	draftId: Id<'mailDrafts'>
): Promise<Doc<'mailDrafts'>> {
	const draft = await ctx.db.get(draftId);
	if (!draft || draft.mailboxId !== mailboxId) throwNotFound('Draft');
	if (draft.state !== 'draft') throwInvalidState('That draft is already being sent');
	return draft;
}

export async function updateDraft(
	ctx: MutationCtx,
	mailboxId: Id<'mailboxes'>,
	action: ActionOf<'update_draft'>
): Promise<Id<'mailDrafts'>> {
	const draft = await openDraft(ctx, mailboxId, action.draftId);
	if (draft.lastEditedAt !== action.basedOnEdit) throwInvalidState(DRAFT_CHANGED);
	await ctx.db.patch(draft._id, {
		...(action.to ? { toAddresses: action.to } : {}),
		...(action.cc ? { ccAddresses: action.cc } : {}),
		...(action.subject !== undefined ? { subject: action.subject } : {}),
		// A plain body replaces a designed one, which would otherwise be sent in its place.
		...(action.body !== undefined
			? {
					...(await sealedBody(action.body)),
					bodyBlocks: undefined,
					composerMode: undefined,
				}
			: {}),
		// The version a client reads: it has to move even within one millisecond.
		lastEditedAt: Math.max(Date.now(), draft.lastEditedAt + 1),
	});
	return draft._id;
}

export async function discardDraft(
	ctx: MutationCtx,
	mailboxId: Id<'mailboxes'>,
	action: ActionOf<'discard_draft'>
): Promise<void> {
	await deleteDraftRow(ctx, await openDraft(ctx, mailboxId, action.draftId));
}
