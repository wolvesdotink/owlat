/**
 * What the owner reviews before approving an MCP action, and the digest that
 * binds the approval to it (`approve`, `getReview` and `listPending` in
 * `mcp/actions.ts`).
 *
 * Not a Convex function module.
 */

import type { Doc, Id } from '../_generated/dataModel';
import type { QueryCtx } from '../_generated/server';
import { stripPreheaderPadding } from '@owlat/email-renderer/preheader';
import { htmlToPlainText } from '@owlat/shared/html';
import { openMailDraftBody } from '../lib/messageBody';
import { sha256Hex } from '../lib/aiRouting/routeDigest';
import { loadEmailTheme } from '../lib/publishableEmailRender';
import type { MailApprovedSend } from '../lib/validators/mailContent';
import { renderOutgoingBodies, threadingHeaders } from '../mail/outbound/derive';
import { loadSealInputs } from '../mail/outboundQueries';
import {
	decideSeal,
	sealOutcomeOf,
	type SealOutcome,
	type SealSkipReason,
} from '../mail/sealPolicy';
import { normalizeEmail } from '@owlat/shared/address';
import { loadSenderContact, senderEvidenceOf } from '../mail/senderEvidence';
import type { McpCurrentAction, McpThreadAction } from '../lib/validators/mcp';
import { resolveMcpReach } from './access';
import { currentAction, currentToolName } from './currentAction';
import { plainBody } from './mailText';
import { scopeOfTool, type McpScopes } from './permissions';
import { hasHiddenContent } from './reviewHiddenContent';
import { reviewLinks, type ReviewLink } from './reviewLinks';

/** Characters of a drafted body the approval list shows before the card opens. */
const SUMMARY_PREVIEW_MAX = 160;

/** What a client reaches, kept per client while a list of actions is read. */
export type ReachCache = Map<
	Id<'mcpClients'>,
	{ mailboxIds: ReadonlySet<Id<'mailboxes'>>; scopes: McpScopes }
>;

/**
 * May the action's client still ask for this in its mailbox: the bound
 * `approve` enforces, so the card stops describing what approval would refuse.
 * A paused or expired client counts: the owner decides on what it asked before.
 */
export async function canReach(
	ctx: QueryCtx,
	row: Pick<Doc<'mcpPendingActions'>, 'clientId' | 'mailboxId' | 'action'>,
	cache: ReachCache = new Map()
): Promise<boolean> {
	let reach = cache.get(row.clientId);
	if (!reach) {
		const live = await resolveMcpReach(ctx, row.clientId);
		reach = live.ok
			? { mailboxIds: new Set(live.mailboxes.map((mailbox) => mailbox._id)), scopes: live.scopes }
			: { mailboxIds: new Set(), scopes: new Set() };
		cache.set(row.clientId, reach);
	}
	const scope = scopeOfTool(currentToolName(row.action.tool));
	return reach.scopes.has(scope) && reach.mailboxIds.has(row.mailboxId);
}

const INACCESSIBLE = { isInaccessible: true } as const;

type ThreadBase = { threadSubject?: string };
type DraftContent = { to: string[]; cc: string[]; subject: string; body: string };

/** What the approval card shows; spelled out so the web can narrow it by field. */
export type McpActionDetails =
	| typeof INACCESSIBLE
	| (ThreadBase & { isDraftGone: true })
	/** Edited since the client read it: the change it asked for no longer fits. */
	| (ThreadBase & { isDraftChanged: true })
	| (ThreadBase & DraftContent & { inReplyToSubject?: string })
	| (ThreadBase & {
			from: { address: string; mailboxName: string | null; isSendAs: boolean };
			to: string[];
			cc: string[];
			bcc: string[];
			subject: string;
			/**
			 * The HTML part as it goes out, unsanitized. The card renders it only
			 * through the allowlist for sent mail in a sandboxed frame that loads nothing
			 * remote, so the owner sees what the recipient sees, hidden text included.
			 */
			html: string;
			/** Every link of every part, with its real target. */
			links: ReviewLink[];
			/**
			 * Whether some of the HTML part shows only in some clients, modes or
			 * screen sizes, which the preview cannot show (`reviewHiddenContent.ts`).
			 */
			hasHiddenContent: boolean;
			/** The HTML part as text: every line of it, hidden or not, shown beside the preview. */
			body: string;
			/** The text/plain part, when it says something else than the HTML part. */
			plainTextBody?: string;
			inReplyToSubject?: string;
			sealing: { isSealed: true } | { isSealed: false; reason: SealSkipReason };
			attachments: Array<{ filename: string; size: number; isInline: boolean }>;
			/** Recipients nobody has written to from this mailbox yet. */
			newRecipients: string[];
			/** When it goes out; absent for at once. */
			sendAt?: number;
	  })
	/** A folder or label to create. */
	| { name: string }
	/** The conversations of a batch, and what the tool does to them. */
	| (ThreadBase & {
			threadSubjects: string[];
			folderName?: string;
			labelName?: string;
			isRemoval?: boolean;
			until?: number;
	  });

/** What the approval list shows of an action before its card loads the review. */
export type McpActionSummary =
	| typeof INACCESSIBLE
	| (ThreadBase & {
			subject?: string;
			firstRecipient?: string;
			recipientCount?: number;
			preview?: string;
			isRemoval?: boolean;
			threadCount?: number;
			/** The folder or label to create. */
			name?: string;
	  });

/** The From identity a draft goes out under; the header carries the address alone. */
async function fromIdentity(ctx: QueryCtx, draft: Doc<'mailDrafts'>) {
	const sending = await ctx.db.get(draft.sendAsMailboxId ?? draft.mailboxId);
	return {
		address: draft.fromAddress,
		mailboxName: sending?.displayName ?? sending?.address ?? null,
		isSendAs: draft.sendAsMailboxId !== undefined && draft.sendAsMailboxId !== draft.mailboxId,
	};
}

/**
 * What dispatch will derive for this draft's send, computed the way dispatch
 * computes it: the bodies through its renderer, the threading headers from
 * the live reply target, and the sealing from its seal decision on the
 * current key state. The review shows and digests these, and the approval run
 * binds the threading, light-only setting and sealing to the send (`approvedSendOf`).
 */
export async function sendInputs(ctx: QueryCtx, draft: Doc<'mailDrafts'>) {
	const opened = await openMailDraftBody(draft);
	const isLightOnly = (await loadEmailTheme(ctx))?.isLightOnly === true;
	const rendered = renderOutgoingBodies(opened, { isLightOnly });
	const original = draft.inReplyToMessageId ? await ctx.db.get(draft.inReplyToMessageId) : null;
	const sealInputs = await loadSealInputs(ctx, draft.fromAddress, [
		...draft.toAddresses,
		...draft.ccAddresses,
		...draft.bccAddresses,
	]);
	return {
		rendered,
		isLightOnly,
		original,
		threading: threadingHeaders(original),
		sealing: sealOutcomeOf(decideSeal(sealInputs)),
	};
}

/** The part of a send's inputs that dispatch reads again later, as the approval binds it. */
export function approvedSendOf(
	inputs: Pick<Awaited<ReturnType<typeof sendInputs>>, 'threading' | 'isLightOnly' | 'sealing'>
): MailApprovedSend {
	return {
		...inputs.threading,
		isLightOnly: inputs.isLightOnly,
		sealing: inputs.sealing.isSealed
			? { isSealed: true, keysDigest: inputs.sealing.keysDigest }
			: { isSealed: false },
	};
}

/** The sealing as the card states it; which keys stays in the digest. */
function shownSealing(sealing: SealOutcome) {
	return sealing.isSealed
		? { isSealed: true as const }
		: { isSealed: false as const, reason: sealing.reason };
}

const sameText = (a: string, b: string) =>
	a.replace(/\s+/g, ' ').trim() === b.replace(/\s+/g, ' ').trim();

/**
 * What the approval card shows for one action, the live names behind its ids,
 * and the digest `approve` binds to. The whole body goes to the card: what the
 * owner cannot read, they cannot approve. For a send the body is what dispatch
 * renders: its HTML part to preview as the recipient sees it, every link with
 * its real target, whether some of it is hidden from some recipients, and the
 * parts as text. The digest covers the rendered parts, the threading headers
 * and the sealing (to which keys), so any change to what would go out changes
 * it.
 * `null` when there is nothing to approve.
 */
export async function review(
	ctx: QueryCtx,
	row: Doc<'mcpPendingActions'>,
	isReachable: boolean
): Promise<{ details: McpActionDetails; reviewDigest: string | null }> {
	const action = currentAction(row.action);
	if (!isReachable) return { details: INACCESSIBLE, reviewDigest: null };
	const sealed: Sealer = (details, sent = {}) => ({
		details,
		reviewDigest: sha256Hex(JSON.stringify({ action, details, sent })),
	});
	switch (action.tool) {
		case 'create_draft': {
			const original = action.inReplyToMessageId
				? await ctx.db.get(action.inReplyToMessageId)
				: null;
			return sealed({
				to: action.to,
				cc: action.cc,
				subject: action.subject,
				body: action.body,
				...(original && original.mailboxId === row.mailboxId
					? { inReplyToSubject: original.subject }
					: {}),
			});
		}
		case 'update_draft':
		case 'discard_draft':
		case 'send_draft': {
			const draft = await ctx.db.get(action.draftId);
			if (!draft || draft.mailboxId !== row.mailboxId) {
				return { details: { isDraftGone: true }, reviewDigest: null };
			}
			return action.tool === 'send_draft'
				? reviewSend(ctx, draft, action, sealed)
				: reviewDraftChange(draft, action, sealed);
		}
		case 'create_folder':
		case 'create_label':
			return sealed({ name: action.name });
		default:
			return reviewThreads(ctx, row.mailboxId, action, sealed);
	}
}

type Review = { details: McpActionDetails; reviewDigest: string | null };
/** Bind the digest to the action, what the card shows and what else will be sent. */
type Sealer = (details: McpActionDetails, sent?: object) => Review;
type ActionOf<T extends McpCurrentAction['tool']> = Extract<McpCurrentAction, { tool: T }>;

async function reviewSend(
	ctx: QueryCtx,
	draft: Doc<'mailDrafts'>,
	action: ActionOf<'send_draft'>,
	sealed: Sealer
): Promise<Review> {
	const inputs = await sendInputs(ctx, draft);
	const body = htmlToPlainText(stripPreheaderPadding(inputs.rendered.html), {
		preserveBreaks: true,
	});
	return sealed(
		{
			from: await fromIdentity(ctx, draft),
			to: draft.toAddresses,
			cc: draft.ccAddresses,
			bcc: draft.bccAddresses,
			subject: draft.subject,
			html: inputs.rendered.html,
			links: reviewLinks(inputs.rendered),
			hasHiddenContent: hasHiddenContent(inputs.rendered.html),
			body,
			...(sameText(body, inputs.rendered.text) ? {} : { plainTextBody: inputs.rendered.text }),
			...(inputs.original && inputs.original.mailboxId === draft.mailboxId
				? { inReplyToSubject: inputs.original.subject }
				: {}),
			sealing: shownSealing(inputs.sealing),
			attachments: draft.attachments.map((file) => ({
				filename: file.filename,
				size: file.size,
				isInline: file.isInline,
			})),
			newRecipients: await newRecipients(ctx, draft),
			...(action.sendAt !== undefined ? { sendAt: action.sendAt } : {}),
		},
		{
			rendered: inputs.rendered,
			threading: inputs.threading,
			sealing: inputs.sealing,
			attachments: draft.attachments.map((file) => [
				file.storageId,
				file.contentType,
				file.contentId,
			]),
			sendAsMailboxId: draft.sendAsMailboxId,
			isReadReceiptRequested: draft.isReadReceiptRequested,
		}
	);
}

/**
 * The recipients this mailbox has never written to. An address-book entry alone
 * does not make one known: only mail that went out counts.
 */
async function newRecipients(ctx: QueryCtx, draft: Doc<'mailDrafts'>): Promise<string[]> {
	const unknown: string[] = [];
	const recipients = [...draft.toAddresses, ...draft.ccAddresses, ...draft.bccAddresses];
	for (const address of new Set(recipients.map(normalizeEmail))) {
		if (address === normalizeEmail(draft.fromAddress)) continue;
		const contact = await loadSenderContact(ctx, draft.mailboxId, address);
		if (!senderEvidenceOf(contact).hasCorresponded) unknown.push(address);
	}
	return unknown;
}

/** The draft as it will read after the change, or as it is before it is discarded. */
async function reviewDraftChange(
	draft: Doc<'mailDrafts'>,
	action: ActionOf<'update_draft'> | ActionOf<'discard_draft'>,
	sealed: Sealer
): Promise<Review> {
	const change: Partial<DraftContent> = action.tool === 'update_draft' ? action : {};
	if (action.tool === 'update_draft' && draft.lastEditedAt !== action.basedOnEdit) {
		return { details: { isDraftChanged: true }, reviewDigest: null };
	}
	const opened = await openMailDraftBody(draft);
	return sealed(
		{
			to: change.to ?? draft.toAddresses,
			cc: change.cc ?? draft.ccAddresses,
			subject: change.subject ?? draft.subject,
			body: change.body ?? plainBody({ html: opened.bodyHtml, text: opened.bodyText }),
		},
		{ lastEditedAt: draft.lastEditedAt }
	);
}

async function reviewThreads(
	ctx: QueryCtx,
	mailboxId: Id<'mailboxes'>,
	action: McpThreadAction,
	sealed: Sealer
): Promise<Review> {
	const threadSubjects: string[] = [];
	for (const threadId of action.threadIds) {
		const thread = await ctx.db.get(threadId);
		if (thread && thread.mailboxId === mailboxId) threadSubjects.push(thread.latestSubject);
	}
	const [first, ...others] = threadSubjects;
	if (first === undefined) return { details: INACCESSIBLE, reviewDigest: null };
	const folder = action.folderId ? await ctx.db.get(action.folderId) : null;
	const label = action.labelId ? await ctx.db.get(action.labelId) : null;
	return sealed({
		...(others.length === 0 ? { threadSubject: first } : {}),
		threadSubjects,
		...(folder ? { folderName: folder.name } : {}),
		...(label ? { labelName: label.name } : {}),
		...(action.isOn !== undefined ? { isRemoval: !action.isOn } : {}),
		...(action.until !== undefined ? { until: action.until } : {}),
	});
}

/**
 * What the approval list shows of one action, from the pending row and its
 * first conversation alone. A send's draft is not read here: its body may be
 * large, and the list reads up to fifty actions in one query. The card loads
 * the full review (`review`) when it opens.
 */
export async function summarize(
	ctx: QueryCtx,
	row: Doc<'mcpPendingActions'>,
	isReachable: boolean
): Promise<McpActionSummary> {
	if (!isReachable) return INACCESSIBLE;
	const action = currentAction(row.action);
	switch (action.tool) {
		case 'create_draft':
			return {
				subject: action.subject,
				...(action.to[0] ? { firstRecipient: action.to[0] } : {}),
				recipientCount: action.to.length + action.cc.length,
				preview: action.body.slice(0, SUMMARY_PREVIEW_MAX),
			};
		case 'create_folder':
		case 'create_label':
			return { name: action.name };
		case 'update_draft':
		case 'discard_draft':
		case 'send_draft':
			return {};
		default: {
			const thread = action.threadIds[0] ? await ctx.db.get(action.threadIds[0]) : null;
			if (thread && thread.mailboxId !== row.mailboxId) return INACCESSIBLE;
			return {
				...(thread ? { threadSubject: thread.latestSubject } : {}),
				threadCount: action.threadIds.length,
				...(action.isOn !== undefined ? { isRemoval: !action.isOn } : {}),
			};
		}
	}
}
