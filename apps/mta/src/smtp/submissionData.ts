/**
 * The submission DATA hook: per-recipient job fan-out off the authenticated
 * SMTP envelope, the From forgery 553 5.7.1 guard for Postbox and per-org
 * credential sessions, and AMP `text/x-amp-html` recovery.
 */

import type { SmtpHandlerResult } from '@owlat/smtp-listener';
import { parseMessage, parseMimeTree, walkLeaves, transferDecode } from '@owlat/mail-message';
import { escapeHtml } from '@owlat/shared/html';
import { emailDomain } from '@owlat/shared/spfAlignment';
import type { EmailJob } from '../types.js';
import { buildGroupKey, extractDomain } from '../queue/groups.js';
import { mapToPriority, priorityToOrderMs } from '../intelligence/engagementPriority.js';
import { logger } from '../monitoring/logger.js';
import { enqueueReconciledIntake, isIntakeCommitted } from '../queue/intakeEnqueue.js';
import {
	bindSubmissionClientRequest,
	normalizeEnvelopeAddress,
	resolveSubmissionIdentity,
	submissionRecipientJobId,
} from './submissionIdentity.js';
import { claimMailboxAllowance } from './mailboxAllowance.js';
import type { SubmissionDeps, SubmissionSession } from './submissionSession.js';
import { isSameMailbox } from './authoredMessage.js';
import { normalizeSubmission, prepareSubmittedMessage } from './submittedMessage.js';
import type { FileCheck } from '../intelligence/attachmentScan.js';
import {
	acceptContentHolder,
	ContentStoreFullError,
	putContent,
	UPLOAD_HOLD_MS,
} from '../queue/contentStore.js';

function submissionRecipients(session: SubmissionSession): string[] {
	const seen = new Set<string>();
	const recipients: string[] = [];
	for (const recipient of session.rcptTo) {
		const normalized = normalizeEnvelopeAddress(recipient.address);
		if (!normalized || seen.has(normalized)) continue;
		seen.add(normalized);
		recipients.push(normalized);
	}
	return recipients;
}

/**
 * Recover the AMP alternative (`text/x-amp-html`) from a raw (binary-string)
 * message, if present. `parseMessage` neither folds a `text/x-amp-html` part
 * into `html`/`text` nor (absent a filename/attachment disposition) surfaces it
 * in `attachments`, so the AMP alternative is recovered by walking the MIME tree
 * directly — preserving the behavior the old `mailparser`-attachment path
 * provided (RFC 2046 §5.1.4).
 *
 * The first `text/x-amp-html` leaf in document order wins, decoded with the
 * package's single `transferDecode` (7bit / QP / base64 — one decoder, no second
 * copy). NOTE (sanctioned divergence, PR body): `MimeNode.rawBody` is CRLF→LF
 * normalized for nested non-`message/*` leaves, so a multi-line
 * AMP document's `job.amp` carries LF line endings rather than the wire's CRLF.
 * This is immaterial: the sender re-encodes the part when re-emitting it, applying
 * canonical CRLF + transfer-encoding on the way out.
 */
function extractAmpHtml(binary: string): string | undefined {
	let amp: string | undefined;
	walkLeaves(parseMimeTree(binary), (leaf) => {
		if (amp !== undefined) return; // first-in-document-order wins
		if (leaf.contentType.value !== 'text/x-amp-html') return;
		const bytes = transferDecode(leaf.rawBody, leaf.headers.last('content-transfer-encoding'));
		amp = Buffer.from(bytes).toString('utf-8');
	});
	return amp;
}

/**
 * DATA handler: parse the body, extract recipients, enforce the From-forgery
 * guard for Postbox sessions, and fan out one queue job per recipient. Exported
 * for tests. Returns a rejection {@link SmtpHandlerResult} to refuse, or nothing
 * to accept with the listener's default 250.
 */
export function buildOnData(deps: SubmissionDeps & { checkFile: FileCheck }) {
	const { queue, redis, checkFile } = deps;
	return async function onData(
		received: Buffer,
		session: SubmissionSession
	): Promise<SmtpHandlerResult> {
		try {
			const authData = session.state.auth;
			if (!authData) {
				return { code: 530, enhanced: '5.7.0', text: 'Authentication required' };
			}

			// The listener hands us the fully-buffered, byte-budget-bounded (I4),
			// dot-decoded message. `parseMessage` reads it as a binary string.
			const message = normalizeSubmission(received);
			const binary = message.toString('latin1');
			const parsed = parseMessage(binary);

			const recipients = submissionRecipients(session);

			if (recipients.length === 0) {
				return { code: 554, enhanced: '5.5.0', text: 'No valid recipients' };
			}

			const envelope = session.mailFrom;
			if (!envelope?.address) {
				return { code: 503, enhanced: '5.5.1', text: 'MAIL FROM required' };
			}
			const identity = resolveSubmissionIdentity(authData, envelope, parsed.headers, message);
			if (!identity.ok) {
				return { code: 554, enhanced: '5.5.4', text: identity.message };
			}
			const submitted = prepareSubmittedMessage(message, identity.fingerprint.slice(0, 32));
			if (!submitted.ok) return { code: 554, enhanced: '5.6.0', text: submitted.error };
			const { fromAddress } = submitted;
			const fromDomain = emailDomain(fromAddress);

			// RFC 2046 §5.1.4: preserve the AMP alternative so the sender re-emits the
			// `text/x-amp-html` part (see {@link extractAmpHtml}).
			const amp = extractAmpHtml(binary);

			// Postbox sessions MUST send From: their bound mailbox. Anyone who
			// exfiltrates an app password should not be able to forge identities.
			if (authData.postbox && !isSameMailbox(fromAddress, authData.postbox.mailboxAddress)) {
				logger.warn(
					{ expected: authData.postbox.mailboxAddress, got: fromAddress },
					'SMTP submission rejected — From-address mismatch'
				);
				return {
					code: 553,
					enhanced: '5.7.1',
					text: 'From address must match authenticated mailbox',
				};
			}

			// Per-org credential sessions (not Postbox, not the master key) MUST send
			// From a domain in their organization's verified-sending-domain set (H2).
			// Otherwise a per-org credential could send From any domain and — before
			// the org-scoped DKIM guard — have it signed with another tenant's key.
			// The master session (organizationId '__master__') carries no allowedDomains
			// and keeps broad send; legacy credentials with none recorded stay unscoped
			// here (the DKIM signer is the fail-closed backstop). A present-but-empty
			// set authorizes no domain (fail-closed).
			if (!authData.postbox && authData.allowedDomains) {
				const allowed = new Set(authData.allowedDomains.map((domain) => domain.toLowerCase()));
				if (!allowed.has(fromDomain)) {
					logger.warn(
						{ organizationId: authData.organizationId, fromDomain },
						'SMTP submission rejected — From domain not in organization verified set'
					);
					return {
						code: 553,
						enhanced: '5.7.1',
						text: 'From domain is not authorized for this organization',
					};
				}
			}

			for (const file of submitted.files()) {
				const refusal = await checkFile(file.filename, file.bytes);
				if (refusal) {
					logger.warn({ refusal }, 'SMTP submission rejected — attachment refused');
					return {
						code: 554,
						enhanced: '5.7.1',
						text: `Attachment refused: ${refusal.replace(/[^\x20-\x7e]/g, '?').slice(0, 300)}`,
					};
				}
			}

			const clientRequestBinding = await bindSubmissionClientRequest(redis, identity, recipients);
			if (clientRequestBinding === 'conflict' || clientRequestBinding === 'recipient-expansion') {
				return {
					code: 554,
					enhanced: '5.5.4',
					text:
						clientRequestBinding === 'conflict'
							? 'Idempotency key is already bound to different message content or sender'
							: 'Idempotency key cannot add recipients after first use',
				};
			}

			if (authData.postbox) {
				const { mailboxId } = authData.postbox;
				const refusal = await claimMailboxAllowance(
					deps,
					mailboxId,
					identity.fingerprint,
					recipients
				);
				if (refusal) return refusal;
			}

			// Postbox-prefixed messageId so the bounce/sent webhook can look the
			// row back up — same convention as the webmail dispatch path.
			const prefix = authData.postbox ? `pb-smtp-${authData.postbox.mailboxId}` : 'smtp';
			const intakes: { to: string; messageId: string; isCommitted: boolean }[] = [];
			for (const to of recipients) {
				const messageId = submissionRecipientJobId(prefix, identity.fingerprint, to);
				const isCommitted = await isIntakeCommitted(queue, redis, messageId, messageId);
				intakes.push({ to, messageId, isCommitted });
			}
			const pending = intakes.filter((intake) => !intake.isCommitted);
			// Not for a recipient an earlier try committed: that job may be delivered
			// already, and then nobody would release a new hold.
			const contentId =
				pending.length > 0
					? await putContent(
							redis,
							submitted.bytes,
							pending.map((intake) => intake.messageId),
							UPLOAD_HOLD_MS
						)
					: undefined;

			// Fan out: one job per recipient. The content is held for the whole delivery
			// before its job exists. When the enqueue fails the hold stays: the job may
			// be queued all the same, and the client's retry uses the same content.
			for (const { to, messageId } of pending) {
				if (!contentId || !(await acceptContentHolder(redis, contentId, messageId))) {
					throw new Error('The message content was not stored');
				}
				const job: EmailJob & { intakeReceiptId: string } = {
					messageId,
					intakeReceiptId: messageId,
					to,
					from: fromAddress,
					// The recipient gets `contentId`; content screening reads these.
					contentId,
					subject: parsed.subject ?? '(no subject)',
					html: submitted.html || `<pre>${escapeHtml(submitted.text ?? '')}</pre>`,
					text: submitted.text,
					...(amp ? { amp } : {}),
					ipPool: 'transactional',
					...(authData.postbox ? { queueLane: 'postbox' as const } : {}),
					organizationId: authData.organizationId,
					dkimDomain: fromDomain,
					// From is the bound mailbox (checked above), so the requirement the
					// credential check answered for the mailbox holds for this domain.
					...(authData.postbox?.requireDkimSignature ? { requireDkimSignature: true } : {}),
					firstEnqueuedAt: Date.now(),
				};

				const domain = extractDomain(to);
				const groupId = buildGroupKey(job.ipPool, domain, job.queueLane);
				const priority = mapToPriority(undefined);

				await enqueueReconciledIntake(queue, redis, {
					groupId,
					data: job,
					orderMs: priorityToOrderMs(priority),
				});
			}

			logger.info(
				{
					from: fromAddress,
					recipients: recipients.length,
					queued: pending.length,
					submissionIdentityMode: identity.mode,
				},
				'SMTP submission accepted'
			);
			return;
		} catch (err) {
			if (err instanceof ContentStoreFullError) {
				logger.error({ bytes: received.length }, 'SMTP submission deferred — message store full');
				return { code: 452, enhanced: '4.3.1', text: 'Too much mail is waiting, try again later' };
			}
			logger.error({ err }, 'SMTP submission processing error');
			return { code: 451, enhanced: '4.3.0', text: 'Processing failed' };
		}
	};
}
