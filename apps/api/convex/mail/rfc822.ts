'use node';

/**
 * Convex adapter over the pure `@owlat/mail-message` composer: maps the send
 * path's `DraftRow` onto `composeMessage`.
 *
 * The orchestration that calls it — scanning, storage, lifecycle, transport
 * — lives in `outbound.ts`.
 */

import { composeMessage, type ComposeAttachment } from '@owlat/mail-message';
import type { Id } from '../_generated/dataModel';
import type { MailApprovedSend } from '../lib/validators/mailContent';

/**
 * The subset of a draft row the send path reads. `outbound.ts` fetches
 * the full row via the lifecycle query and passes it straight through.
 */
export interface DraftRow {
	_id: Id<'mailDrafts'>;
	mailboxId: Id<'mailboxes'>;
	// Send-as choice: the mailbox the reply is sent FROM (a teammate's personal
	// mailbox) when it differs from the thread's `mailboxId`. Unset ⇒ the team/own
	// identity — the classic path. Drives transport + Sent-copy routing.
	sendAsMailboxId?: Id<'mailboxes'>;
	inReplyToMessageId?: Id<'mailMessages'>;
	threadId?: Id<'mailThreads'>;
	toAddresses: string[];
	ccAddresses: string[];
	bccAddresses: string[];
	fromAddress: string;
	subject: string;
	bodyHtml: string;
	bodyText?: string;
	bodyBlocks?: string;
	composerMode?: 'simple' | 'full';
	attachments: Array<{
		storageId: Id<'_storage'>;
		filename: string;
		contentType: string;
		size: number;
		isInline: boolean;
		contentId?: string;
		savedReplyId?: Id<'mailSnippets'>;
	}>;
	state: 'draft' | 'pending_send' | 'scheduled';
	isUnsealedSendAllowed?: boolean;
	/** What the owner approved for an AI client's send; dispatch holds the send to it. */
	approvedSend?: MailApprovedSend;
	isReadReceiptRequested?: boolean;
	undoToken?: string;
	scheduledSendAt?: number;
}

/** The draft as an RFC 5322 message, before any sealing. */
export function composeDraft(
	draft: DraftRow,
	attachments: ComposeAttachment[],
	headers: { messageId: string; inReplyTo?: string; references?: string }
): Buffer {
	return composeMessage({
		from: draft.fromAddress,
		to: draft.toAddresses,
		// The composed message names no Bcc recipient: the transport takes them
		// from the draft.
		cc: draft.ccAddresses,
		subject: draft.subject || '(no subject)',
		html: draft.bodyHtml,
		text: draft.bodyText,
		attachments,
		...headers,
		...(draft.isReadReceiptRequested ? { dispositionNotificationTo: draft.fromAddress } : {}),
		// A recipient whose address needs UTF-8 must not turn the subject and the
		// names into UTF-8 as well: a client that cannot read raw UTF-8 headers
		// still shows encoded words.
		eai: false,
	}).raw;
}
