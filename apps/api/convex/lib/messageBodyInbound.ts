/**
 * Shape 1 of the message-body family (see `messageBody.ts`): the Team Inbox
 * `inboundMessages` body, and the ONE accessor every reader of it goes through.
 *
 * A part (text, HTML) is stored in exactly one of two places. Small mail keeps
 * both inline on the row, sealed with the text cipher, as it always has. When
 * the two together would crowd the 1 MiB document limit, the ingest action
 * moves the larger part — or both — into a sealed storage blob
 * (`inbox/bodyStorage.ts` decides, `lib/sealedBlob.storeSealedBlob` writes) and
 * the row keeps a bounded `bodyExcerpt` in place of whatever a reader would
 * have shown.
 *
 * WHY THE STORAGE ARGUMENT IS REQUIRED. Blob contents are readable from actions
 * only; a query or a mutation holding the same row can see the inline parts and
 * the excerpt and nothing else. Making every call site say which it is — pass
 * `ctx.storage` from an action, `null` from a query or mutation — is what stops
 * an action from quietly reading half a message, and `isComplete` is how a
 * query-side reader knows it got the excerpt rather than the body.
 *
 * Not a copy of Postbox's reader (`readMailMessageText`) because the contracts
 * differ: a `mailMessages` row keeps an inline SNIPPET beside its blob and its
 * readers only ever want text, while a Team Inbox row keeps nothing inline for a
 * stored part and its readers — the security scan, the phishing check, the
 * handling rules — need the HTML too. The blob cipher and the blob reader are
 * the same ones (`readSealedBlobBytes`).
 */

import type { Doc, Id } from '../_generated/dataModel';
import { openMessageBody } from './messageBody';
import { isSealedBytesAtRest } from './atRestBodies';
import { getOptional } from './env';
import { readSealedBlobBytes, type BlobGet } from './sealedBlob';
import { deleteBlobQuietly, type BlobStorage } from './storageBlobs';
import { withShownDraftVariants, type DraftVariantFields } from './draftVariants';
import { withHeldGapDraft, type HeldGapDraftFields } from './heldGapDraft';

/** The body columns of an `inboundMessages` row. `null` is tolerated so a
 * projection that carries a part as `string | null` passes through unchanged. */
export interface InboundMessageBodyFields {
	textBody?: string | null;
	htmlBody?: string | null;
	textBodyStorageId?: Id<'_storage'> | null;
	htmlBodyStorageId?: Id<'_storage'> | null;
	bodyExcerpt?: string | null;
}

/** A decrypted body. Absent parts are `undefined`; a present one is returned
 * verbatim — this accessor never fabricates or strips content. */
export interface InboundMessageBody {
	text: string | undefined;
	html: string | undefined;
}

/** What one read of a row yielded. */
export interface InboundMessageBodyRead extends InboundMessageBody {
	/**
	 * Every part the message has is in `text` / `html`. False when a part lives
	 * in storage and this read could not fetch it — a query or mutation, or a
	 * blob that is gone — and then `excerpt` is the only stand-in there is.
	 */
	isComplete: boolean;
	/** The decrypted `bodyExcerpt`, when the row has one. */
	excerpt: string | undefined;
}

/** Read the RAW body columns of a row, without decrypting or fetching. For
 * shape checks only; use {@link openInboundMessageBody} for content. */
export function inboundMessageBody(row: InboundMessageBodyFields): InboundMessageBody {
	return { text: row.textBody ?? undefined, html: row.htmlBody ?? undefined };
}

async function openOptional(stored: string | null | undefined): Promise<string | undefined> {
	return stored == null ? undefined : openMessageBody(stored);
}

const decoder = new TextDecoder();

/** One part: inline, fetched from its blob, or missing from this read. */
async function openPart(
	inline: string | null | undefined,
	storageId: Id<'_storage'> | null | undefined,
	storage: BlobGet | null
): Promise<{ value: string | undefined; isMissing: boolean }> {
	if (inline != null) return { value: await openMessageBody(inline), isMissing: false };
	if (storageId == null) return { value: undefined, isMissing: false };
	if (storage === null) return { value: undefined, isMissing: true };
	const bytes = await readSealedBlobBytes(storage, storageId);
	if (bytes === null) return { value: undefined, isMissing: true };
	// Without the key a sealed blob comes back as its ciphertext. Fail exactly
	// as the inline branch does (`openMessageBody` requires the secret) rather
	// than decode it into text a model or a reader would take for the body.
	if (getOptional('INSTANCE_SECRET') === undefined && isSealedBytesAtRest(bytes)) {
		throw new Error('Missing required environment variable: INSTANCE_SECRET');
	}
	return { value: decoder.decode(bytes), isMissing: false };
}

/**
 * Read AND UNSEAL an `inboundMessages` body.
 *
 * `storage` is an action's `ctx.storage` (the full body, blobs fetched) or
 * `null` from a query or mutation — or from an action that only wants the
 * bounded view, like the agent's thread history — for the inline parts plus
 * the excerpt. Legacy plaintext columns and unsealed blobs pass through
 * unchanged.
 */
export async function openInboundMessageBody(
	row: InboundMessageBodyFields,
	storage: BlobGet | null
): Promise<InboundMessageBodyRead> {
	const [text, html, excerpt] = await Promise.all([
		openPart(row.textBody, row.textBodyStorageId, storage),
		openPart(row.htmlBody, row.htmlBodyStorageId, storage),
		openOptional(row.bodyExcerpt),
	]);
	return {
		text: text.value,
		html: html.value,
		isComplete: !text.isMissing && !html.isMissing,
		excerpt,
	};
}

/**
 * Open the body columns of a WHOLE row, for a read that hands the row itself
 * to a client — the thread view, the review queue, the quarantine and failed
 * lists render straight off the row they were given. Sealing is an at-rest
 * property, so a row leaving the access-checked read boundary carries
 * plaintext: the inline parts and the excerpt. A stored part stays a storage
 * id; the thread view fetches it through `inbox/bodyText.getInboundMessageText`.
 *
 * Only keys the row actually HAS are rewritten, so an absent column never
 * starts travelling as a present `undefined`.
 *
 * The agent's draft variants leave only with the draft they belong to
 * (`draftVariants.withShownDraftVariants`), and an agent draft with gaps
 * nobody agreed to does not leave at all (`heldGapDraft.withHeldGapDraft`).
 */
export async function openInboundMessageRow<
	T extends InboundMessageBodyFields & DraftVariantFields & HeldGapDraftFields,
>(stored: T): Promise<T> {
	const row = withHeldGapDraft(withShownDraftVariants(stored));
	if (row.textBody == null && row.htmlBody == null && row.bodyExcerpt == null) return row;
	const [text, html, excerpt] = await Promise.all([
		openOptional(row.textBody),
		openOptional(row.htmlBody),
		openOptional(row.bodyExcerpt),
	]);
	return {
		...row,
		...(row.textBody != null ? { textBody: text } : {}),
		...(row.htmlBody != null ? { htmlBody: html } : {}),
		...(row.bodyExcerpt != null ? { bodyExcerpt: excerpt } : {}),
	};
}

/**
 * A row without its body columns: what a client gets for a message whose body
 * it asks for separately (`inbox/threadPage.ts`). Nothing is opened, so a long
 * history costs no decryption for the messages nobody expands. The draft
 * columns follow the same rules as in {@link openInboundMessageRow}.
 * `isBodyDeferred` tells the client the body is missing on purpose, not empty.
 */
export type InboundMessageEnvelope<T> = Omit<T, 'textBody' | 'htmlBody' | 'bodyExcerpt'> & {
	textBody?: undefined;
	htmlBody?: undefined;
	bodyExcerpt?: undefined;
	isBodyDeferred: true;
};

export function inboundMessageEnvelope<
	T extends InboundMessageBodyFields & DraftVariantFields & HeldGapDraftFields,
>(stored: T): InboundMessageEnvelope<T> {
	const {
		textBody: _text,
		htmlBody: _html,
		bodyExcerpt: _excerpt,
		...rest
	} = withHeldGapDraft(withShownDraftVariants(stored));
	return { ...rest, isBodyDeferred: true };
}

/**
 * A message as the review queue (`inbox/queries.getReviewQueue`) lists it. The
 * queue is a list: a message with a thread is read and answered on that thread's
 * page, which loads its bodies itself, so only one without a thread carries the
 * text its card shows. The HTML body, the headers and the draft's edit history
 * are never shown there, and the queue is sent again whenever any draft in it is
 * saved.
 */
export async function reviewQueueMessage(row: Doc<'inboundMessages'>, hasThread: boolean) {
	const { headers: _headers, draftRevisions: _revisions, ...message } = inboundMessageEnvelope(row);
	if (hasThread) return { ...message, textBody: undefined, bodyExcerpt: undefined };
	const { text, excerpt } = await openInboundMessageBody(row, null);
	return { ...message, textBody: text, bodyExcerpt: excerpt };
}

/** More than the three lines the delivery lists show of a message. */
const ADMIN_LIST_TEXT_CHARS = 1000;

/**
 * A message as the quarantine and failed lists show it: the start of its text,
 * without the HTML body and the headers. Both lists are sent again whenever any
 * message enters or leaves them.
 */
export async function adminListMessage(row: Doc<'inboundMessages'>) {
	const { headers: _headers, ...message } = inboundMessageEnvelope(row);
	const [text, excerpt] = await Promise.all([
		openOptional(row.textBody),
		openOptional(row.bodyExcerpt),
	]);
	return {
		...message,
		textBody: text?.slice(0, ADMIN_LIST_TEXT_CHARS),
		bodyExcerpt: excerpt?.slice(0, ADMIN_LIST_TEXT_CHARS),
	};
}

/** {@link openInboundMessageRow} over a page of rows, preserving order. */
export async function openInboundMessageRows<
	T extends InboundMessageBodyFields & DraftVariantFields & HeldGapDraftFields,
>(rows: T[]): Promise<T[]> {
	return Promise.all(rows.map((row) => openInboundMessageRow(row)));
}

/** The body blobs a row owns. The raw `.eml` is not one of them. */
export function inboundBodyBlobIds(row: InboundMessageBodyFields): Id<'_storage'>[] {
	const ids: Id<'_storage'>[] = [];
	if (row.textBodyStorageId) ids.push(row.textBodyStorageId);
	if (row.htmlBodyStorageId) ids.push(row.htmlBodyStorageId);
	return ids;
}

/**
 * Delete a row's body blobs, for every path that deletes the row: contact
 * erasure, workspace deletion, the dev reset. Never throws — the same
 * `deleteBlobQuietly` policy those paths already apply to the raw `.eml`,
 * because nothing walks storage looking for blobs whose row is gone.
 */
export async function deleteInboundBodyBlobs(
	storage: BlobStorage,
	row: InboundMessageBodyFields & { _id: Id<'inboundMessages'> },
	logTag: string
): Promise<void> {
	for (const storageId of inboundBodyBlobIds(row)) {
		await deleteBlobQuietly(storage, storageId, `${logTag} body`, { rowId: row._id });
	}
}
