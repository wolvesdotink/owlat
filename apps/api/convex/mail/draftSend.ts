/**
 * Send-side handlers for personal-mail drafts: initiating a send (immediate or
 * scheduled), undoing one inside the undo window, and unscheduling a future
 * one. Split out of `mail/drafts.ts` (the public mutation surface, which keeps
 * the thin wrappers so the generated function paths are unchanged), the same
 * way `mail/draftQueries.ts` holds the read side.
 *
 * Every state write still goes through the Mail draft lifecycle module — the
 * sole writer of `mailDrafts.state`, `scheduledSendAt` and `undoToken`.
 */

import type { MutationCtx } from '../_generated/server';
import { internal } from '../_generated/api';
import type { Doc, Id } from '../_generated/dataModel';
import { requireMailboxAccess } from './permissions';
import { getOrThrow, throwForbidden, throwInvalidState, throwNotFound } from '../_utils/errors';
import type { TransitionOutcome as DraftTransitionOutcome } from './draftLifecycle/types';
import { markOnboardingStep } from '../auth/userOnboarding';
import { isFeatureEnabled } from '../lib/featureFlags';
import { canSendWithSealState } from './sealPolicy';
import { mailboxHasSendTransport } from './draftQueries';
import { openMailDraftBody } from '../lib/messageBody';
import { assertNoAnswerGaps } from './ai/composeDraftStore';
import { assertNothingOwed } from './draftExpectedAttachments';
import { assertBorrowedFilesPresent } from './savedReplyAttachments';
import { assertDraftFitsSendingLimit } from './sendingLimit';
import { recordPostboxSendCancelled, recordPostboxSendQueued } from './interpret/sendActivity';

/**
 * Initiate send: mark draft as pending_send with an undo window, schedule
 * the actual dispatch action. Returns an undoToken the client can use to
 * cancel within the window.
 */
export async function sendHandler(
	ctx: MutationCtx,
	args: SendOptions & { draftId: Id<'mailDrafts'> }
): Promise<{ undoToken: string; sendAt: number }> {
	const draft = await getOrThrow(ctx, args.draftId, 'Draft');
	const owned = await requireMailboxAccess(ctx, draft.mailboxId);
	if (!owned.ok) throwForbidden('Draft not accessible');
	return startSend(ctx, draft, owned, args);
}

type SendOptions = {
	undoSendDelayMs?: number;
	scheduledSendAt?: number;
	allowUnsealed?: boolean;
	afterSend?: 'keep' | 'done';
	afterSendChosenAt?: number;
};

/**
 * {@link sendHandler} once the caller is known to be allowed to send from this
 * mailbox as `sender`. An AI client its owner lets send without asking has no
 * session and starts here (`mcp/actionRun.ts`).
 */
export async function startSend(
	ctx: MutationCtx,
	draft: Doc<'mailDrafts'>,
	sender: { userId: string; mailbox: Doc<'mailboxes'> },
	args: SendOptions & { isUnattended?: boolean }
): Promise<{ undoToken: string; sendAt: number }> {
	// A file the draft was opened to carry is not on it yet (an RSVP's `.ics`).
	assertNothingOwed(draft);
	await assertBorrowedFilesPresent(ctx, draft);

	await assertDraftFitsSendingLimit(ctx, draft, args.scheduledSendAt !== undefined);

	// Answer mode gap placeholders block the send (mail/ai/composeDraftStore.ts).
	await assertNoAnswerGaps(ctx, { kind: 'mailDraft', draftId: draft._id }, async () => {
		const body = await openMailDraftBody(draft);
		return { html: body.bodyHtml, text: body.bodyText };
	});

	let isUnsealedSendAllowed = false;
	if (await isFeatureEnabled(ctx, 'sealedMail')) {
		const sealState = await ctx.runQuery(internal.mail.draftLifecycle.getSealState, {
			draftId: draft._id,
		});
		// Whether an unattended send needs its owner was settled before it started
		// (`mcp/proposals.ts`); dispatch refuses one that still lacks their consent.
		if (!args.isUnattended && !canSendWithSealState(sealState, args.allowUnsealed === true)) {
			throwInvalidState(
				sealState.kind === 'keyChanged'
					? 'A recipient sealing key changed and must be confirmed before sending'
					: 'Explicit confirmation is required to send this message unsealed'
			);
		}
		isUnsealedSendAllowed = sealState.kind === 'cannotSeal' && args.allowUnsealed === true;
	}

	// Record WHO is sending (team-inbox attribution). The dispatch runs later
	// in a session-less scheduled action, so the acting user must be captured
	// here; the sent-effects reducer copies it onto the message + thread.
	const now = Date.now();
	await ctx.db.patch(draft._id, {
		sentByUserId: sender.userId,
		isUnsealedSendAllowed,
		// Only an approval run sets it again, after this send (mcp/actionRun.ts).
		approvedSend: undefined,
		isUnattendedSend: args.isUnattended ? true : undefined,
		doneOnSendAt: doneOnSendCutoff(draft, args, now),
	});

	const outcome: DraftTransitionOutcome = await ctx.runMutation(
		internal.mail.draftLifecycle.transition,
		{
			draftId: draft._id,
			input: args.scheduledSendAt
				? {
						to: 'scheduled',
						at: now,
						scheduledSendAt: args.scheduledSendAt,
					}
				: {
						to: 'pending_send',
						at: now,
						undoSendDelayMs: args.undoSendDelayMs,
					},
		}
	);

	if (!outcome.ok) {
		switch (outcome.reason) {
			case 'illegal_edge':
				throwInvalidState('Draft already sending');
			case 'no_recipients':
				throwInvalidState('No recipients');
			case 'draft_not_found':
				throwNotFound('Draft');
			default:
				throwInvalidState(`Cannot send draft: ${outcome.reason}`);
		}
	}

	// The thread brief's activity: a reply is on its way (undo window / schedule).
	await recordPostboxSendQueued(ctx, draft, {
		userId: sender.userId,
		undoToken: outcome.undoToken,
		sendAt: outcome.sendAt,
		isScheduled: args.scheduledSendAt !== undefined,
	});

	// First send from this instance completes the member's onboarding
	// "firstSendDone" step (idempotent — only the first send ever writes it).
	// This is what the fresh-start welcome's optional "email yourself" step
	// rides on. Gate it on a real transport: on an instance that can't
	// dispatch this mailbox's mail the message is silently dropped, so
	// recording a completion would be a lie. Every legitimate send (which by
	// definition has a transport) still stamps it, for every send.
	if (await mailboxHasSendTransport(ctx, sender.mailbox)) {
		await markOnboardingStep(ctx, sender.userId, 'firstSendDone');
	}

	return { undoToken: outcome.undoToken!, sendAt: outcome.sendAt! };
}

/**
 * Cancel a pending_send draft (undo-send within the window).
 * Returns the draft to `state='draft'` via the lifecycle module's
 * token-keyed entry point.
 */
export async function cancelPendingSendHandler(
	ctx: MutationCtx,
	args: { undoToken: string }
): Promise<{ ok: false } | { ok: true; draftId: Id<'mailDrafts'> }> {
	// Ownership check before delegating — the undo token alone isn't
	// enough to authenticate the caller.
	const draft = await ctx.db
		.query('mailDrafts')
		.withIndex('by_undo_token', (q) => q.eq('undoToken', args.undoToken))
		.first();
	if (!draft) return { ok: false };
	const owned = await requireMailboxAccess(ctx, draft.mailboxId);
	if (!owned.ok) return { ok: false };

	const outcome: DraftTransitionOutcome = await ctx.runMutation(
		internal.mail.draftLifecycle.transitionByUndoToken,
		{
			undoToken: args.undoToken,
			input: { to: 'draft', at: Date.now(), reason: 'user_cancel' },
		}
	);

	if (!outcome.ok) return { ok: false };
	await recordPostboxSendCancelled(ctx, draft, { userId: owned.userId, at: Date.now() });
	return { ok: true, draftId: outcome.draftId };
}

/**
 * Cancel a scheduled send and return the draft to `state='draft'` so the
 * user can edit, reschedule, or discard it. Keyed by `draftId` (not the
 * undo token, which is only surfaced in the transient undo-send toast and
 * is unavailable across the days until a scheduled send fires).
 *
 * The already-scheduled `dispatchDraft` action no-ops once the row is back in
 * `'draft'` (it re-checks state + undoToken before sending).
 */
export async function cancelScheduledSendHandler(
	ctx: MutationCtx,
	args: { draftId: Id<'mailDrafts'> }
): Promise<{ ok: false } | { ok: true; draftId: Id<'mailDrafts'> }> {
	const draft = await getOrThrow(ctx, args.draftId, 'Draft');
	const owned = await requireMailboxAccess(ctx, draft.mailboxId);
	if (!owned.ok) throwForbidden('Draft not accessible');

	const outcome: DraftTransitionOutcome = await ctx.runMutation(
		internal.mail.draftLifecycle.transition,
		{
			draftId: args.draftId,
			input: { to: 'draft', at: Date.now(), reason: 'user_cancel' },
		}
	);

	if (!outcome.ok) {
		// `illegal_edge` here means the draft wasn't scheduled (or already
		// dispatched) — treat as a soft no-op rather than throwing so the
		// UI can simply re-render from the live query.
		return { ok: false };
	}
	await recordPostboxSendCancelled(ctx, draft, { userId: owned.userId, at: Date.now() });
	return { ok: true, draftId: outcome.draftId };
}

/**
 * Send a scheduled draft now instead of at its time, in one transaction: the
 * schedule is withdrawn (`scheduled → draft`, which drops the undo token the
 * scheduled dispatch hop carries) and the ordinary send starts
 * (`draft → pending_send` through {@link sendHandler}, with the same checks,
 * attribution and undo window as Send). A send the checks refuse throws and
 * rolls the withdrawal back with it, so the draft stays scheduled.
 *
 * The scheduled hop sends nothing afterwards: it compares its token on its
 * first read and again in every lifecycle transition it commits, so a hop that
 * was already building the message when Send now ran cannot take over the new
 * send or cut its undo window short.
 *
 * A draft that is no longer scheduled — dispatched, cancelled, or already
 * sent now by another tab — answers `{ ok: false }` and changes nothing, so a
 * lost race never queues a second send. The plaintext consent given when the
 * send was scheduled carries over: it was given for this send, and the
 * dispatch checks it again after discovery as it does for every send. So does
 * "send and mark done", with the cutoff chosen at scheduling time: the
 * withdrawal clears both, so they are read from the scheduled row first.
 */
export async function sendScheduledNowHandler(
	ctx: MutationCtx,
	args: { draftId: Id<'mailDrafts'>; undoSendDelayMs?: number }
): Promise<{ ok: false } | { ok: true; undoToken: string; sendAt: number }> {
	const draft = await ctx.db.get(args.draftId);
	if (!draft) return { ok: false };
	const owned = await requireMailboxAccess(ctx, draft.mailboxId);
	if (!owned.ok) throwForbidden('Draft not accessible');
	if (draft.state !== 'scheduled') return { ok: false };

	const withdrawn: DraftTransitionOutcome = await ctx.runMutation(
		internal.mail.draftLifecycle.transition,
		{
			draftId: args.draftId,
			input: { to: 'draft', at: Date.now(), reason: 'user_cancel' },
		}
	);
	if (!withdrawn.ok) return { ok: false };

	const sent = await sendHandler(ctx, {
		draftId: args.draftId,
		undoSendDelayMs: args.undoSendDelayMs,
		allowUnsealed: draft.isUnsealedSendAllowed === true,
		...(draft.doneOnSendAt !== undefined
			? { afterSend: 'done' as const, afterSendChosenAt: draft.doneOnSendAt }
			: {}),
	});
	return { ok: true, ...sent };
}

/**
 * When "send and mark done" was chosen, or `undefined` for a send that keeps
 * its conversation. Only a reply has a conversation to finish, so a new message
 * or a forward never carries it. The cutoff never lies in the server's future,
 * so a fast client clock cannot reach mail that arrives after the send; a
 * replayed offline send keeps the time the sender chose, so mail that arrived
 * while the device was offline (which they never saw) stays in the Inbox.
 */
export function doneOnSendCutoff(
	draft: Pick<Doc<'mailDrafts'>, 'inReplyToMessageId' | 'threadId'>,
	args: { afterSend?: 'keep' | 'done'; afterSendChosenAt?: number },
	now: number
): number | undefined {
	if (args.afterSend !== 'done' || !draft.inReplyToMessageId || !draft.threadId) return undefined;
	return Math.min(now, args.afterSendChosenAt ?? now);
}
