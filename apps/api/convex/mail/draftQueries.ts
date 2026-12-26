/** Query handlers and shared read-side helpers for personal-mail drafts. */

import type { Doc, Id } from '../_generated/dataModel';
import type { MutationCtx, QueryCtx } from '../_generated/server';
import { isFeatureEnabled } from '../lib/featureFlags';
import { htmlToPlainText } from '@owlat/shared/html';
import { openMailDraftBody, openMessageBody } from '../lib/messageBody';
import { requireMailboxAccess } from './permissions';
import { expectedAttachmentsView } from './draftExpectedAttachments';
import { getMailSyncConfig, getMtaConfig } from './mtaClient';
import { resolveMailboxTransport } from './outboundTransport';
import { hasActiveSigningKey, loadRecipientKeyStates } from './outboundQueries';
import {
	deriveSealState,
	toRecipientSealViews,
	type RecipientSealView,
	type SealState,
} from './sealPolicy';

/**
 * True iff this mailbox has the same outbound transport the dispatcher would
 * use. Shared by the read-side onboarding gate and the send-time milestone.
 */
export async function mailboxHasSendTransport(
	ctx: QueryCtx | MutationCtx,
	mailbox: Doc<'mailboxes'>
): Promise<boolean> {
	const transport = await resolveMailboxTransport(ctx, mailbox);
	return transport.kind === 'external' ? getMailSyncConfig() !== null : getMtaConfig() !== null;
}

export async function canSendFromHandler(
	ctx: QueryCtx,
	args: { mailboxId: Id<'mailboxes'> }
): Promise<boolean> {
	const owned = await requireMailboxAccess(ctx, args.mailboxId);
	if (!owned.ok) return false;
	return mailboxHasSendTransport(ctx, owned.mailbox);
}

export async function getDraftHandler(ctx: QueryCtx, args: { draftId: Id<'mailDrafts'> }) {
	const draft = await ctx.db.get(args.draftId);
	// A draft a sent reply answered is hidden until a bounce restores it (mail/answeredReply.ts).
	if (!draft || draft.obsoleted) return null;
	const owned = await requireMailboxAccess(ctx, draft.mailboxId);
	if (!owned.ok) return null;
	const opened = await openMailDraftBody(draft);
	if (!draft.expectedAttachments) return opened;
	return { ...opened, expectedAttachments: expectedAttachmentsView(draft.expectedAttachments) };
}

/**
 * The composer's view of sealing for one draft: the aggregate verdict, plus the
 * per-recipient key states it was derived from (plan idea 11) so the envelope
 * can say WHO is blocking encryption instead of only that someone is.
 * `recipients` carries public trust state only — never key material — and is
 * empty whenever the aggregate verdict did not turn on recipient keys at all
 * (flag off, no draft recipients).
 */
interface ComposerSealView {
	state: SealState;
	recipients: RecipientSealView[];
}

/**
 * Derive the composer's seal promise from the same policy, recipient-key, and
 * sender-signing-key inputs used by dispatch, without exposing private keys.
 */
export async function getComposerSealStateHandler(
	ctx: QueryCtx,
	args: { draftId: Id<'mailDrafts'> }
): Promise<ComposerSealView | null> {
	const draft = await ctx.db.get(args.draftId);
	if (!draft) return null;
	const owned = await requireMailboxAccess(ctx, draft.mailboxId);
	if (!owned.ok) return null;
	if (!(await isFeatureEnabled(ctx, 'sealedMail'))) {
		return { state: { kind: 'cannotSeal', reason: 'flag_off' }, recipients: [] };
	}
	const settings = await ctx.db.query('instanceSettings').first();
	const policy = settings?.sealPolicy ?? 'auto';
	const recipients = await loadRecipientKeyStates(ctx, [
		...draft.toAddresses,
		...draft.ccAddresses,
		...draft.bccAddresses,
	]);
	const hasSigningKey = await hasActiveSigningKey(ctx, draft.fromAddress);
	return {
		state: deriveSealState(policy, recipients, hasSigningKey),
		// Same list, same order, projected to the public verdict per address —
		// derived from the very states the aggregate above was computed from, so
		// the chips and the lock cannot disagree.
		recipients: toRecipientSealViews(recipients),
	};
}

/** Characters of a draft's text a Drafts row shows. */
const DRAFT_PREVIEW_CHARS = 100;

/**
 * A draft as the Drafts lists show it: who it is for, when it was edited and the
 * start of its text. The body stays on the server, because a reply carries the
 * whole mail it quotes and the list is sent again on every autosave of any
 * draft in it. The editor loads the draft itself through `drafts.get`.
 */
export async function draftListRow(draft: Doc<'mailDrafts'>) {
	return {
		_id: draft._id,
		mailboxId: draft.mailboxId,
		inReplyToMessageId: draft.inReplyToMessageId,
		toAddresses: draft.toAddresses,
		subject: draft.subject,
		state: draft.state,
		scheduledSendAt: draft.scheduledSendAt,
		sendLimitHit: draft.sendLimitHit,
		blockedAttachment: draft.blockedAttachment,
		lastEditedAt: draft.lastEditedAt,
		preview: htmlToPlainText(await openMessageBody(draft.bodyHtml)).slice(0, DRAFT_PREVIEW_CHARS),
	};
}

export async function listForMailboxHandler(ctx: QueryCtx, args: { mailboxId: Id<'mailboxes'> }) {
	const owned = await requireMailboxAccess(ctx, args.mailboxId);
	if (!owned.ok) return [];
	const drafts = await ctx.db
		.query('mailDrafts')
		// Live drafts only, selected before the limit (mail/answeredReply.ts hides
		// answered ones).
		.withIndex('by_mailbox_live_and_edited', (q) =>
			q.eq('mailboxId', args.mailboxId).eq('obsoleted.at', undefined)
		)
		.order('desc')
		.take(100);
	return await Promise.all(drafts.map((draft) => draftListRow(draft)));
}

export async function getInternalHandler(ctx: QueryCtx, args: { draftId: Id<'mailDrafts'> }) {
	const draft = await ctx.db.get(args.draftId);
	return draft === null ? null : await openMailDraftBody(draft);
}
