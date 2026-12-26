'use node';

/**
 * Outbound personal mail — the BUILD half.
 *
 * Everything that turns a `mailDrafts` row into wire bytes: inline-image
 * rewriting + attachment buffering (with the ClamAV gate), threading headers,
 * body rendering, the RFC 5322 assembly, and the Sealed Mail (E3) decision +
 * PGP/MIME sealing. Nothing here talks to a transport — that is
 * `./dispatch.ts`; `../outbound.ts` orchestrates the two.
 */

import type { ActionCtx } from '../../_generated/server';
import type { MailBlockedAttachment } from '../../lib/validators/mailContent';
import { internal } from '../../_generated/api';
import { logError } from '../../lib/runtimeLog';
import { renderOutgoingBodies, threadingHeaders } from './derive';
import { getMtaConfig, scanAttachmentBytes } from '../mtaClient';
import { buildMessageId } from '@owlat/mail-message';
import { composeDraft, type DraftRow } from '../rfc822';
import { rewriteInlineImageCids, isInlineImageReferenced } from '@owlat/shared/inlineImages';
import {
	decideSeal,
	sealOutcomeOf,
	type OutboundEncryptionInfo,
	type SealOutcome,
} from '../sealPolicy';
import { sealMime, type SealedMime } from '../../e2ee/seal';
import { openPrivateKey } from '../../e2ee/sealing';
import { ATTACHMENT_COMPOSE_LIMITS, MAX_ATTACHMENT_BYTES } from '@owlat/shared/attachments';

interface DraftAttachmentBuffer {
	filename: string;
	contentType: string;
	isInline: boolean;
	contentId?: string;
	data: Buffer;
}

/**
 * A file that keeps the message from being sent. It aborts the dispatch, and the
 * draft goes back to its author with `blocked` on it. The message is for the
 * log, so it holds no file name and no text of the scanner, which can name it.
 */
export class BlockedAttachmentError extends Error {
	constructor(
		message: string,
		public readonly blocked: MailBlockedAttachment
	) {
		super(message);
		this.name = 'BlockedAttachmentError';
	}
}

function missingSavedReplyFile(filename: string): BlockedAttachmentError {
	return new BlockedAttachmentError('Attachment removed from its saved reply', {
		reason: 'missing',
		filename,
	});
}

async function scanAttachment(filename: string, data: Buffer): Promise<void> {
	// Shared client owns the POST + fail-open (not-configured / scanner-down /
	// network error all resolve to 'skipped' and are surfaced via
	// warnScanSkipped). This path's POLICY: a confirmed-infected verdict and a
	// file-type refusal both throw so dispatch aborts; everything else proceeds.
	const verdict = await scanAttachmentBytes(getMtaConfig(), filename, data);
	if (verdict.kind === 'infected') {
		throw new BlockedAttachmentError('Malware in an attachment', { reason: 'malware', filename });
	}
	if (verdict.kind === 'refused') {
		throw new BlockedAttachmentError('Attachment type not accepted', { reason: 'type', filename });
	}
}

/**
 * Rewrite the draft's inline images and buffer its attachments.
 *
 * Inline body images: rewrite each `<img data-inline-cid="X">` the Simple
 * composer embedded to a `cid:X` reference (the body holds no src, or a dead
 * session preview from an older client) and learn which content-IDs it uses.
 * This runs BEFORE rendering so the wrapped body carries the final `cid:`
 * srcs, and BEFORE buffering attachments so an inline part whose image the
 * user deleted from the body is pruned rather than shipped.
 *
 * Every non-inline part is scanned through MTA's ClamAV endpoint before it is
 * allowed to ship; a confirmed verdict throws {@link BlockedAttachmentError} so
 * the caller can abort the dispatch and revert the draft.
 */
export async function bufferDraftAttachments(
	ctx: ActionCtx,
	draft: DraftRow
): Promise<{ inlinedHtml: string; attachments: DraftAttachmentBuffer[] }> {
	const { html: inlinedHtml, referencedCids } = rewriteInlineImageCids(draft.bodyHtml ?? '');
	const pending = draft.attachments.filter(
		(att) => !att.isInline || isInlineImageReferenced(referencedCids, att.contentId)
	);
	if (pending.length === 0) return { inlinedHtml, attachments: [] };
	if (pending.length > ATTACHMENT_COMPOSE_LIMITS.maxCount) {
		throw new BlockedAttachmentError('Too many attachments', { reason: 'count' });
	}
	// Old drafts can contain forged size fields. Inspect native metadata before
	// loading any bytes, including referenced inline images and repeated ids.
	const sizes = await ctx.runQuery(internal.storage.uploads.fileSizes, {
		storageIds: pending.map((att) => att.storageId),
	});
	let totalBytes = 0;
	for (const [index, size] of sizes.entries()) {
		if (size === null) continue;
		totalBytes += size;
		if (size > MAX_ATTACHMENT_BYTES || totalBytes > ATTACHMENT_COMPOSE_LIMITS.maxTotalBytes) {
			throw new BlockedAttachmentError('Attachment size limit exceeded', {
				reason: 'size',
				filename: pending[index]!.filename,
			});
		}
	}

	const attachments: DraftAttachmentBuffer[] = [];
	for (const [index, att] of pending.entries()) {
		// A file borrowed from a saved reply can go after it was inserted
		// (mail/savedReplyAttachments.ts). The person saw it on the draft, so
		// the send stops rather than going out without it.
		const isBorrowed = att.savedReplyId !== undefined;
		if (sizes[index] === null) {
			if (isBorrowed) throw missingSavedReplyFile(att.filename);
			continue;
		}
		const blob = await ctx.storage.get(att.storageId);
		if (!blob) {
			if (isBorrowed) throw missingSavedReplyFile(att.filename);
			continue;
		}
		const buf = Buffer.from(await blob.arrayBuffer());

		// Throws BlockedAttachmentError on a positive verdict. Anything else
		// (scanner missing, network blip, parse error) returns silently.
		await scanAttachment(att.filename, buf);

		attachments.push({
			filename: att.filename,
			contentType: att.contentType,
			isInline: att.isInline,
			contentId: att.contentId,
			data: buf,
		});
	}
	return { inlinedHtml, attachments };
}

/**
 * Whether a design goes out without dark-mode styles: as its owner approved it,
 * else as the brand kit says. Only a design reads the setting, so other mail
 * asks nothing.
 */
async function designIsLightOnly(ctx: ActionCtx, draft: DraftRow): Promise<boolean> {
	if (!draft.bodyBlocks) return false;
	const approved = draft.approvedSend?.isLightOnly;
	if (approved !== undefined) return approved;
	const theme = await ctx.runQuery(internal.emailBlocks.renderingPool.getEmailTheme, {});
	return theme?.isLightOnly === true;
}

/**
 * Assemble the RFC 5322 message: mint the Message-ID, resolve the
 * In-Reply-To/References headers from the message being replied to, render the
 * final bodies through @owlat/email-renderer, and build the MIME.
 *
 * `draft` is mutated in place with the rendered bodies — both simple-mode
 * (Tiptap) and full-mode (block-based EmailBuilder) flow through the same
 * pipeline, and the caller passes the rendered bodies on to the lifecycle.
 */
export async function buildOutboundMime(
	ctx: ActionCtx,
	draft: DraftRow,
	attachments: DraftAttachmentBuffer[]
): Promise<{
	raw: Buffer;
	rfc822MessageId: string;
	inReplyToHeaderValue?: string;
	referencesHeaderValue?: string;
}> {
	const domain = draft.fromAddress.split('@')[1] ?? 'localhost';
	const rfc822MessageId = buildMessageId(domain);

	// Threading headers. An approved send carries the ones its owner approved:
	// the reply target may have changed since.
	const { inReplyToHeaderValue, referencesHeaderValue } = draft.approvedSend
		? draft.approvedSend
		: threadingHeaders(
				draft.inReplyToMessageId
					? await ctx.runQuery(internal.mail.outboundQueries.getMessage, {
							messageId: draft.inReplyToMessageId,
						})
					: null
			);

	// Same derivation the composer's "Preview as sent" shows (idea 14) and the
	// approval card of an AI client's send: one implementation in
	// @owlat/email-renderer, so neither can drift from what goes on the wire.
	const rendered = renderOutgoingBodies(draft, {
		isLightOnly: await designIsLightOnly(ctx, draft),
		onBlockParseError: (err) =>
			logError('[Outbound] Failed to parse block-based body, falling back to bodyHtml:', err),
	});
	draft.bodyHtml = rendered.html;
	draft.bodyText = rendered.text;

	const raw = composeDraft(draft, attachments, {
		messageId: rfc822MessageId,
		inReplyTo: inReplyToHeaderValue,
		references: referencesHeaderValue,
	});

	return { raw, rfc822MessageId, inReplyToHeaderValue, referencesHeaderValue };
}

/**
 * Sealed Mail (E3): seal the built message into signed+encrypted PGP/MIME when
 * the org policy allows AND EVERY recipient has a usable pinned key.
 * One keyless recipient ⇒ plaintext with the reason
 * recorded — NEVER a mixed send. The agent-reply path flows through this
 * exact code (agent drafts dispatch via `dispatchDraft` too), so it seals
 * identically with no special-casing. When sealed, the stored `.eml` and the
 * on-wire body are ciphertext; the real subject travels inside and the outer
 * subject is the literal placeholder "...".
 *
 * `isFlagEnabled` is returned so the caller can keep a flag-off deployment
 * byte-identical: it neither stamps `encryptionInfo` on the row nor enforces
 * the unsealed-send consent gate.
 */
export async function sealOutboundMessage(
	ctx: ActionCtx,
	draft: DraftRow,
	raw: Buffer
): Promise<{
	storedBytes: Buffer;
	sealed: SealedMime | null;
	encryptionInfo: OutboundEncryptionInfo;
	/** What the sealing came to, for the check against an approved send. */
	sealOutcome: SealOutcome;
	isFlagEnabled: boolean;
}> {
	const sealRecipients = [...draft.toAddresses, ...draft.ccAddresses, ...draft.bccAddresses];
	let sealInputs = await ctx.runQuery(internal.mail.outboundQueries.getOutboundSealInputs, {
		fromAddress: draft.fromAddress,
		recipients: sealRecipients,
	});
	// First contact must get the same chance to seal as a previously-seen peer.
	// Refresh only absent/expired cache rows, only under auto-sealing. This runs
	// even when the sender has no signing key: a recipient who turns out to have
	// a key makes this a send that COULD have been sealed (`no_signing_key`),
	// which needs consent, rather than ordinary keyless mail. Discovery is
	// fail-soft and cache-aware; one peer's network failure becomes an honest
	// plaintext decision, never a stuck send.
	if (
		sealInputs.flagEnabled &&
		sealInputs.policy === 'auto' &&
		sealInputs.discoveryAddresses.length > 0
	) {
		await Promise.all(
			sealInputs.discoveryAddresses.map((address: string) =>
				ctx.runAction(internal.e2ee.discovery.discoverRecipientKey, { address })
			)
		);
		sealInputs = await ctx.runQuery(internal.mail.outboundQueries.getOutboundSealInputs, {
			fromAddress: draft.fromAddress,
			recipients: sealRecipients,
		});
	}
	const sealDecision = decideSeal(sealInputs);

	let storedBytes: Buffer = raw;
	let sealed: SealedMime | null = null;
	let encryptionInfo: OutboundEncryptionInfo;
	if (sealDecision.seal) {
		// Open the sender's private signing key from the vault (Node plane only).
		const signingRow = await ctx.runQuery(internal.e2ee.keys.getAddressKeyInternal, {
			address: draft.fromAddress,
		});
		if (!signingRow) {
			// The key vanished between the readiness check and here — fail SOFT to
			// plaintext with the reason recorded rather than blocking the send.
			encryptionInfo = { isSealed: false, reason: 'no_signing_key' };
		} else {
			const signingKeyArmored = openPrivateKey(signingRow.sealedPrivateKey);
			sealed = await sealMime(raw.toString('utf-8'), {
				recipientPublicKeysArmored: sealDecision.recipientPublicKeysArmored,
				signingKeyArmored,
				protectSubject: true,
			});
			storedBytes = Buffer.from(sealed.mime, 'utf-8');
			encryptionInfo = {
				isSealed: true,
				algorithm: sealed.encryptionInfo.algorithm,
				recipientFingerprints: sealed.encryptionInfo.recipientFingerprints,
				signingFingerprint: sealed.encryptionInfo.signingFingerprint,
			};
		}
	} else {
		encryptionInfo = { isSealed: false, reason: sealDecision.reason };
	}

	const sealOutcome: SealOutcome = encryptionInfo.isSealed
		? sealOutcomeOf(sealDecision)
		: { isSealed: false, reason: encryptionInfo.reason };
	return {
		storedBytes,
		sealed,
		encryptionInfo,
		sealOutcome,
		isFlagEnabled: sealInputs.flagEnabled,
	};
}
