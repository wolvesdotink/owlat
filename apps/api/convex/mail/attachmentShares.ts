/**
 * Attachment share links (plan idea 10) — the DATABASE half.
 *
 * The composer's attachment meter has always nudged people "toward a link for
 * oversized files" and there was no link to reach for. This is it: a file the
 * message cannot carry is taken out of the draft, kept in the storage blob it
 * was already uploaded to, and replaced in the body by a URL that lapses.
 *
 * WHAT LIVES WHERE. Creation is an ACTION (`attachmentSharesActions.ts`),
 * because a file only becomes shareable after the same ClamAV gate the outbound
 * send path runs, and that gate is a `fetch`. Serving is an HTTP action
 * (`attachmentShareHttp.ts`). Expiry is a cron (`attachmentShareRetention.ts`).
 * This module owns the rows: the owner's management list, immediate revoke,
 * scope narrowing, and the two internal mutations the action drives.
 *
 * Revoke deletes blobs owned by this share and always clears `storageId`.
 * Legacy references have no upload receipt proving exclusive ownership, so
 * revoking those links must leave the underlying bytes intact. The ROW survives the grace window
 * so the list can still tell the owner what happened to a link a recipient is
 * asking about; the retention sweep deletes the record afterwards.
 *
 * SCOPE NARROWING IS A PARTIAL REVOKE. Moving a link from `anyone` to `mailbox`
 * kills the public URL while keeping the file reachable from inside the app —
 * the "I shared that with the wrong person" move that should not also destroy
 * the only copy of the file.
 */

import { v } from 'convex/values';
import { deleteOwnedUpload, transferOwnedUpload } from '../storage/uploads';
import {
	attachmentShareExpiryAt,
	attachmentShareState,
	attachmentShareUrl,
	isAttachmentShareServable,
	isAttachmentShareToken,
	resolveAttachmentShareExpiryDays,
	type AttachmentShareState,
} from '@owlat/shared/attachmentShares';
import { internalQuery } from '../_generated/server';
import { internalMutation } from '../lib/writeFence';
import { publicQuery } from '../lib/authedFunctions';
import { postboxQuery, postboxMutation } from './_helpers';
import {
	mailAttachmentShareScanValidator,
	mailAttachmentShareScopeValidator,
} from '../lib/validators/mailContent';
import { throwForbidden, throwInvalidInput } from '../_utils/errors';
import { getOptional } from '../lib/env';
import { logError } from '../lib/runtimeLog';
import { withoutAttachment } from './draftExpectedAttachments';
import { isMailboxActive, personalMailEnabled, requireMailboxAccess } from './permissions';
import type { Doc, Id } from '../_generated/dataModel';
import type { MutationCtx, QueryCtx } from '../_generated/server';
import { humanEdit } from './draftProvenance';

/**
 * Defensive cap on the management list. Share links are created one deliberate
 * click at a time, so this sits far above any real usage; it exists so the
 * settings query can never become an unbounded read.
 */
const ATTACHMENT_SHARE_LIST_LIMIT = 200;

/**
 * The row projection the management list reads, plus its state at `now`.
 *
 * `publicUrl` is present ONLY while the link would actually resolve. The list
 * offers a copy button beside it, and a copyable URL for a link the route
 * refuses is a support ticket waiting to happen — so the same predicate that
 * gates serving gates whether a URL is handed out at all. It is also why the
 * raw token is not projected: there is no surface that needs it without the
 * origin in front, and a bare token in a client payload is one careless log
 * line away from being a leak.
 */
function projectShare(row: Doc<'mailAttachmentShares'>, now: number, siteUrl: string | undefined) {
	const servable = isAttachmentShareServable(
		{ ...row, hasBytes: row.storageId !== undefined },
		now
	);
	return {
		_id: row._id,
		filename: row.filename,
		contentType: row.contentType,
		size: row.size,
		publicUrl: servable && siteUrl ? attachmentShareUrl(siteUrl, row.token) : null,
		scope: row.scope,
		expiresAt: row.expiresAt,
		revokedAt: row.revokedAt,
		scanVerdict: row.scanVerdict,
		downloadCount: row.downloadCount,
		lastAccessedAt: row.lastAccessedAt,
		createdAt: row.createdAt,
		hasBytes: row.storageId !== undefined,
		state: attachmentShareState(row, now) satisfies AttachmentShareState,
	};
}

/**
 * Release a share's reference, deleting bytes only with matching ownership.
 * Both revoke and the expiry sweep (`attachmentShareRetention.ts`) go through
 * this helper. Clearing `storageId` also stops legacy shares from serving blobs
 * whose deletion authority cannot safely be inferred from the reference.
 *
 * Tolerant of a blob that is already gone (a retried sweep, a storage delete
 * that raced): the goal is "these bytes are not reachable", and a throw there
 * would leave the row pointing at nothing forever.
 */
export async function releaseShareBytes(
	ctx: MutationCtx,
	row: Doc<'mailAttachmentShares'>,
	patch: { revokedAt?: number }
): Promise<void> {
	if (row.storageId) {
		try {
			await deleteOwnedUpload(ctx, row.storageId, `mailAttachmentShares:${row._id}`);
		} catch (err) {
			logError(`[attachmentShares] failed to delete blob for ${row._id}: ${String(err)}`);
		}
	}
	await ctx.db.patch(row._id, { ...patch, storageId: undefined, updatedAt: Date.now() });
}

/**
 * Load a share the CALLER is allowed to administer. Two gates, both required:
 * access to the mailbox the file came from, and authorship of the link itself.
 * The second matters in a shared team inbox — every member can read the
 * mailbox, but "revoke this link" is the creator's decision about something
 * they handed to a person outside the company, and the member list is not a
 * list of people who should be able to break it.
 */
async function requireOwnShare(
	ctx: QueryCtx | MutationCtx,
	shareId: Id<'mailAttachmentShares'>
): Promise<Doc<'mailAttachmentShares'>> {
	const row = await ctx.db.get(shareId);
	if (!row) throwInvalidInput('Share link not found');
	const owned = await requireMailboxAccess(ctx, row.mailboxId);
	if (!owned.ok || owned.userId !== row.userId) throwForbidden('Share link not accessible');
	return row;
}

/**
 * This person's share links for one mailbox, newest first.
 *
 * Deliberately NOT filtered to live links: a link that expired last week is
 * exactly what someone comes here to check when a recipient says the download
 * is broken, and hiding it turns a two-second answer into a mystery.
 */
// public: soft-auth — returns empty for anonymous; mailbox access is still enforced in-handler
export const list = publicQuery({
	args: { mailboxId: v.id('mailboxes') },
	handler: async (ctx, args) => {
		const owned = await requireMailboxAccess(ctx, args.mailboxId);
		if (!owned.ok) return [];
		const rows = await ctx.db
			.query('mailAttachmentShares')
			.withIndex('by_mailbox_user', (q) =>
				q.eq('mailboxId', args.mailboxId).eq('userId', owned.userId)
			)
			.take(ATTACHMENT_SHARE_LIST_LIMIT);
		const now = Date.now();
		const siteUrl = getOptional('CONVEX_SITE_URL');
		return rows
			.map((row) => projectShare(row, now, siteUrl))
			.sort((a, b) => b.createdAt - a.createdAt);
	},
});

/**
 * Kill a link now. Idempotent — a second click on an already-revoked row is a
 * no-op rather than an error, because the button stays on screen while the
 * query round-trips and a double-click must not surface a failure.
 */
// authz: requireOwnShare — mailbox access AND authorship of this link.
export const revoke = postboxMutation({
	args: { shareId: v.id('mailAttachmentShares') },
	handler: async (ctx, args) => {
		const row = await requireOwnShare(ctx, args.shareId);
		if (row.revokedAt !== undefined) return { ok: true as const, revoked: false };
		await releaseShareBytes(ctx, row, { revokedAt: Date.now() });
		return { ok: true as const, revoked: true };
	},
});

/**
 * Narrow (or re-widen) who may fetch a link.
 *
 * Narrowing to `mailbox` is the partial revoke — the public URL stops
 * resolving, the file survives. Re-widening is allowed only while the bytes are
 * still there: once revoke or the sweep has reclaimed them, `anyone` would be a
 * link that resolves to nothing, which is a worse answer than refusing.
 */
// authz: requireOwnShare — mailbox access AND authorship of this link.
export const setScope = postboxMutation({
	args: {
		shareId: v.id('mailAttachmentShares'),
		scope: mailAttachmentShareScopeValidator,
	},
	handler: async (ctx, args) => {
		const row = await requireOwnShare(ctx, args.shareId);
		if (args.scope === 'anyone' && row.storageId === undefined) {
			throwInvalidInput('This share link no longer has a file behind it');
		}
		if (row.scope !== args.scope) {
			await ctx.db.patch(row._id, { scope: args.scope, updatedAt: Date.now() });
		}
		return { ok: true as const, scope: args.scope };
	},
});

/**
 * The AUTHED way back to the bytes, for the owner rather than the recipient.
 *
 * Narrowing a link to `mailbox` kills the public route — `consumeShareToken`
 * refuses anything that is not scoped `anyone` — and without this the owner's
 * own file would be unreachable from the moment they pressed the partial
 * revoke, which turns "stop the stranger" into "lose the file too". So the
 * management list can still open it, through a short-lived Convex storage URL
 * minted only after the same two gates the revoke button passes: access to the
 * mailbox, and authorship of the link.
 *
 * Returns `null` rather than throwing once the bytes are gone (revoked, or
 * swept), because the row deliberately outlives its file so the list can
 * explain a dead link — and asking for the download of a dead link is a normal
 * thing to do from a screen that still shows the row.
 */
// authz: requireOwnShare — mailbox access AND authorship of this link.
export const downloadUrl = postboxQuery({
	args: { shareId: v.id('mailAttachmentShares') },
	handler: async (ctx, args): Promise<string | null> => {
		const row = await requireOwnShare(ctx, args.shareId);
		if (!row.storageId) return null;
		return await ctx.storage.getUrl(row.storageId);
	},
});

// ─── Internal: the create path the action drives ─────────────────────────────

/**
 * Authorize + describe one draft attachment before it is scanned.
 *
 * Split out of the insert so the ACTION can refuse an inaccessible draft
 * without first pulling the bytes and paying for a ClamAV round trip; the
 * insert re-checks everything anyway, because the two run in separate
 * transactions and the draft can change in between.
 */
export const prepareShare = internalQuery({
	args: { draftId: v.id('mailDrafts'), storageId: v.id('_storage') },
	handler: async (ctx, args) => {
		const draft = await ctx.db.get(args.draftId);
		if (!draft) return null;
		const owned = await requireMailboxAccess(ctx, draft.mailboxId);
		if (!owned.ok) return null;
		const attachment = draft.attachments.find((a) => a.storageId === args.storageId);
		// Inline parts are body images with a Content-ID the rendered HTML points
		// at; pulling one out into a link would leave a broken image behind. A
		// file borrowed from a saved reply is the reply's: the share would have
		// to take over bytes the draft does not own.
		if (!attachment || attachment.isInline || attachment.savedReplyId) return null;
		const settings = await ctx.db
			.query('mailUserSettings')
			.withIndex('by_user', (q) => q.eq('userId', owned.userId))
			.first();
		return {
			mailboxId: draft.mailboxId,
			userId: owned.userId,
			filename: attachment.filename,
			contentType: attachment.contentType,
			size: attachment.size,
			expiryDays: resolveAttachmentShareExpiryDays(settings?.shareLinkExpiryDays),
		};
	},
});

/**
 * Detach the attachment from the draft and record the share, in one
 * transaction.
 *
 * The two halves cannot be separated. Detaching without inserting orphans the
 * blob (the draft no longer knows the id, so `discard` will never clean it up);
 * inserting without detaching ships the file BOTH as a wire attachment and as a
 * link, which is the bounce this feature exists to prevent. The attachment is
 * removed WITHOUT the storage delete `drafts.removeAttachment` performs — the
 * share row is taking ownership of exactly those bytes.
 */
export const createShare = internalMutation({
	args: {
		draftId: v.id('mailDrafts'),
		storageId: v.id('_storage'),
		token: v.string(),
		expiryDays: v.number(),
		scanVerdict: mailAttachmentShareScanValidator,
	},
	handler: async (ctx, args) => {
		if (!isAttachmentShareToken(args.token)) throwInvalidInput('Malformed share token');
		const draft = await ctx.db.get(args.draftId);
		if (!draft) throwInvalidInput('Draft not found');
		const owned = await requireMailboxAccess(ctx, draft.mailboxId);
		if (!owned.ok) throwForbidden('Draft not accessible');
		const attachment = draft.attachments.find((a) => a.storageId === args.storageId);
		if (!attachment || attachment.isInline || attachment.savedReplyId) {
			throwInvalidInput('Attachment not found');
		}

		const now = Date.now();
		const expiresAt = attachmentShareExpiryAt(now, args.expiryDays);
		await ctx.db.patch(args.draftId, {
			...withoutAttachment(draft, args.storageId),
			...humanEdit(now),
		});
		const shareId = await ctx.db.insert('mailAttachmentShares', {
			mailboxId: draft.mailboxId,
			userId: owned.userId,
			storageId: args.storageId,
			filename: attachment.filename,
			contentType: attachment.contentType,
			size: attachment.size,
			token: args.token,
			scope: 'anyone',
			sourceDraftId: args.draftId,
			expiresAt,
			scanVerdict: args.scanVerdict,
			downloadCount: 0,
			createdAt: now,
			updatedAt: now,
		});
		await transferOwnedUpload(
			ctx,
			args.storageId,
			`mailDrafts:${args.draftId}`,
			`mailAttachmentShares:${shareId}`
		);
		return {
			shareId,
			token: args.token,
			expiresAt,
			filename: attachment.filename,
			size: attachment.size,
		};
	},
});

// ─── Internal: the serving path ──────────────────────────────────────────────

/** The share a public token may serve right now, or `null` for any refusal. */
async function loadServableShare(ctx: QueryCtx, token: string, now: number) {
	if (!isAttachmentShareToken(token)) return null;
	// Links follow the personal-mail feature flags like the Postbox paths that
	// mint them: with personal mail off, no link serves.
	if (!(await personalMailEnabled(ctx))) return null;
	const row = await ctx.db
		.query('mailAttachmentShares')
		.withIndex('by_token', (q) => q.eq('token', token))
		.first();
	if (!row || !row.storageId) return null;
	if (row.scope !== 'anyone') return null;
	if (attachmentShareState(row, now) !== 'live') return null;
	// A link pauses with its mailbox: the owner cannot reach the list to revoke it
	// while the mailbox is disconnected. The row stays as it is, so reconnecting
	// brings back every link that has not lapsed meanwhile.
	const mailbox = await ctx.db.get(row.mailboxId);
	if (!mailbox || !isMailboxActive(mailbox)) return null;
	return row;
}

/**
 * Whether a token may be served, without counting a hit. The public route
 * asks this before it charges the token's own rate-limit bucket, so an
 * invented token never gets one (lib/publicTokenPolicy.ts).
 */
export const isServableShareToken = internalQuery({
	args: { token: v.string() },
	handler: async (ctx, args) => (await loadServableShare(ctx, args.token, Date.now())) !== null,
});

/**
 * Resolve a token for the public route and, when it may be served, record the
 * hit. A MUTATION rather than a query because the download counter is what lets
 * an owner tell a link nobody used from one that leaked, and a serving path
 * that forgets to count is a management list that quietly lies.
 *
 * Every refusal collapses to the same `null`: an expired link, a revoked link,
 * a mailbox-scoped link, a link whose mailbox is not active, any link while
 * personal mail is turned off and a token that never existed are
 * indistinguishable from outside, so the route cannot be used to probe which
 * tokens are real.
 */
export const consumeShareToken = internalMutation({
	args: { token: v.string() },
	handler: async (ctx, args) => {
		const now = Date.now();
		const row = await loadServableShare(ctx, args.token, now);
		if (!row?.storageId) return null;
		await ctx.db.patch(row._id, {
			downloadCount: row.downloadCount + 1,
			lastAccessedAt: now,
			updatedAt: now,
		});
		return {
			storageId: row.storageId,
			filename: row.filename,
			contentType: row.contentType,
		};
	},
});
