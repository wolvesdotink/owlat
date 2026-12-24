'use node';

/**
 * Outbound personal mail — the DISPATCH half for hosted mailboxes.
 *
 * An already-built, already-stored message goes to the MTA once
 * (`/send/content`), then one POST per recipient names it on the `/send/postbox`
 * intake. Delivery outcomes arrive later by webhook; only synchronous refusals
 * are recorded here, through `mail.postboxOutboundLifecycle`. External mailboxes
 * go through `./externalDispatch.ts`, and `./build.ts` builds and seals.
 */

import { v } from 'convex/values';
import { validatorDecoder } from '@owlat/worker-protocol/decodeJson';
import type { ActionCtx } from '../../_generated/server';
import { internal } from '../../_generated/api';
import type { Id } from '../../_generated/dataModel';
import { logError, logEvent } from '../../lib/runtimeLog';
import { correlationHeader, mintCorrelationId } from '@owlat/shared/correlation';
import { redactEmailAddress } from '@owlat/shared/logRedaction';
import type { MtaConfig } from '../mtaClient';
import { FETCH_TIMEOUTS, fetchWithTimeout } from '../../lib/fetchWithTimeout';
import { mapWithConcurrency } from '../../lib/mapWithConcurrency';
import type { DraftRow } from '../rfc822';
import {
	MAX_SEND_CONTENT_BYTES,
	type MtaSendContentRequest,
	type MtaSendRequest,
} from '@owlat/mta-protocol/send';
import { parseMessage } from '@owlat/mail-message';
import { decideAfterUploadRefusal } from './decision';
import type { SealedMime } from '../../e2ee/seal';
import type { TransitionInput } from '../postboxOutboundLifecycle';

/**
 * How many MTA intake POSTs one send keeps in flight. A sealed message rides
 * whole in each of them (attachments included, up to ~14 MB of base64), so an
 * unbounded fan-out over a long recipient list could exhaust the action's
 * memory; six covers the usual To/Cc/Bcc list in a single round.
 */
const POSTBOX_SEND_CONCURRENCY = 6;

/** One finished message on its way to the MTA, on the first attempt or a later one. */
interface MtaDispatch {
	mailMessageId: Id<'mailMessages'>;
	fromAddress: string;
	/** Still waiting for the MTA; `idx` is the position in the row's recipients. */
	recipients: ReadonlyArray<{ idx: number; address: string }>;
	/** The finished message, or null when `content` carries the sealed one. */
	raw: Buffer | null;
	/** The bodies the MTA screens, and sends itself when it cannot take `raw`. */
	content: Pick<MtaSendRequest, 'subject' | 'html' | 'text' | 'amp' | 'sealedMimeBase64'>;
	recipientCount: number;
	fileCount: number;
	headers: Record<string, string>;
	allowedFromAddresses: string[];
	/** The From domain is registered with the MTA: hold rather than send unsigned. */
	requireDkimSignature: boolean;
	mta: MtaConfig | null;
	/** How many uploads of this message came back unanswered or refused before. */
	attempt: number;
}

/**
 * Hand a just-built message to the MTA.
 *
 * When sealing applied, the complete PGP/MIME bytes ride in every post; the
 * placeholder Subject and ciphertext body are already inside that envelope.
 * Otherwise the finished message is uploaded once and every post names it, so
 * each recipient gets the files, the cid: images and the Cc list the author
 * sees in the Sent copy. (The external worker fetches the same stored `.eml`.)
 */
export async function dispatchViaMta(
	ctx: ActionCtx,
	params: Pick<
		MtaDispatch,
		'mailMessageId' | 'allowedFromAddresses' | 'requireDkimSignature' | 'mta'
	> & {
		draft: DraftRow;
		sealed: SealedMime | null;
		raw: Buffer;
		recipients: string[];
		rfc822MessageId: string;
		inReplyToHeaderValue?: string;
		referencesHeaderValue?: string;
	}
): Promise<void> {
	const { draft, sealed } = params;
	await dispatchToMta(ctx, {
		mailMessageId: params.mailMessageId,
		fromAddress: draft.fromAddress,
		recipients: params.recipients.map((address, idx) => ({ idx, address })),
		raw: sealed ? null : params.raw,
		content: sealed
			? {
					subject: sealed.outerSubject,
					html: ' ',
					sealedMimeBase64: Buffer.from(sealed.mime, 'utf-8').toString('base64'),
				}
			: {
					subject: draft.subject || '(no subject)',
					html: draft.bodyHtml || ' ',
					text: draft.bodyText,
					...(draft.bodyAmp ? { amp: draft.bodyAmp } : {}),
				},
		recipientCount: params.recipients.length,
		fileCount: draft.attachments.length,
		headers: {
			'Message-ID': params.rfc822MessageId,
			...(params.inReplyToHeaderValue ? { 'In-Reply-To': params.inReplyToHeaderValue } : {}),
			...(params.referencesHeaderValue ? { References: params.referencesHeaderValue } : {}),
			...(draft.isReadReceiptRequested ? { 'Disposition-Notification-To': draft.fromAddress } : {}),
		},
		allowedFromAddresses: params.allowedFromAddresses,
		requireDkimSignature: params.requireDkimSignature,
		mta: params.mta,
		attempt: 0,
	});
}

/** Dispatch a message whose upload failed before, from its stored `.eml`. */
export async function redispatchViaMta(
	ctx: ActionCtx,
	params: Pick<
		MtaDispatch,
		| 'mailMessageId'
		| 'fromAddress'
		| 'recipients'
		| 'recipientCount'
		| 'allowedFromAddresses'
		| 'requireDkimSignature'
		| 'mta'
		| 'attempt'
	> & { raw: Buffer }
): Promise<void> {
	const parsed = parseMessage(params.raw);
	const references = [parsed.references ?? []].flat().join(' ');
	const receiptTo = parsed.headers.get('disposition-notification-to');
	await dispatchToMta(ctx, {
		...params,
		content: {
			subject: parsed.subject ?? '(no subject)',
			html: parsed.html || ' ',
			text: parsed.text,
		},
		fileCount: parsed.attachments.length,
		headers: {
			...(parsed.messageId ? { 'Message-ID': parsed.messageId } : {}),
			...(parsed.inReplyTo ? { 'In-Reply-To': parsed.inReplyTo } : {}),
			...(references ? { References: references } : {}),
			...(typeof receiptTo === 'string' ? { 'Disposition-Notification-To': receiptTo } : {}),
		},
	});
}

type ContentUpload = { contentId: string } | { status: number | null; detail: string };

const decodeUploadAnswer = validatorDecoder(v.object({ contentId: v.string() }));

/** Store the finished message with the MTA for the posts of these recipients. */
async function uploadContent(
	mta: MtaConfig,
	raw: Buffer,
	messageIds: string[],
	correlation: Record<string, string>
): Promise<ContentUpload> {
	// Checked here too: past this size the upload itself could not be read.
	if (raw.byteLength > MAX_SEND_CONTENT_BYTES) return { status: 413, detail: 'message too large' };
	try {
		const res = await fetchWithTimeout(
			`${mta.baseUrl}/send/content`,
			{
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					Authorization: `Bearer ${mta.apiKey}`,
					...correlation,
				},
				body: JSON.stringify({
					messageIds,
					mimeBase64: raw.toString('base64'),
				} satisfies MtaSendContentRequest),
			},
			FETCH_TIMEOUTS.mtaIntake
		);
		if (!res.ok) return { status: res.status, detail: (await res.text()).slice(0, 200) };
		const answer = decodeUploadAnswer(await res.json());
		if (answer.ok) return { contentId: answer.value.contentId };
		return { status: null, detail: `unreadable answer (${answer.issue})` };
	} catch (err) {
		return { status: null, detail: err instanceof Error ? err.message : String(err) };
	}
}

/**
 * POST to MTA /send for each recipient. We prefix the MTA messageId with
 * "pb-<mailMessagesId>-" so the bounce/sent webhook can look the row back up.
 */
async function dispatchToMta(ctx: ActionCtx, send: MtaDispatch): Promise<void> {
	const { mailMessageId, mta } = send;
	const dkimDomain = send.fromAddress.split('@')[1] ?? 'localhost';

	if (!mta) {
		logError(
			'[Outbound] MTA_API_URL/MTA_API_KEY not set — message saved to Sent but not dispatched'
		);
		return;
	}

	// One correlation id for the whole message, so every recipient's MTA job and
	// webhook joins this send's log lines.
	const correlationId = mintCorrelationId('pbx');
	const correlation = correlationHeader(correlationId, 'pbx');
	// Prefix lets the `pb-` branch of webhooks/dispatcher.ts parse the
	// Convex mailMessages id out of the `payload.messageId` that
	// webhooks/adapters/mta.ts reports on sent/bounced events. Matches the
	// recipients[idx].mtaJobId written by the lifecycle's
	// insert_mail_message effect.
	const mtaMessageIdOf = (idx: number) => `pb-${mailMessageId}-${idx}`;

	let contentId: string | undefined;
	if (send.raw) {
		const messageIds = send.recipients.map(({ idx }) => mtaMessageIdOf(idx));
		const upload = await uploadContent(mta, send.raw, messageIds, correlation);
		if ('contentId' in upload) {
			contentId = upload.contentId;
		} else {
			const plan = decideAfterUploadRefusal({
				...upload,
				attempt: send.attempt,
				// An MTA without the upload names one recipient, sends no files and
				// drops the threading headers.
				isStructuredComplete:
					send.recipientCount === 1 &&
					send.fileCount === 0 &&
					!send.headers['In-Reply-To'] &&
					!send.headers['References'],
			});
			logEvent(
				'postbox.mta_content.refused',
				{
					messageId: mailMessageId,
					correlationId,
					outcome: plan.kind,
					detail: { status: upload.status, error: upload.detail, attempt: send.attempt },
				},
				plan.kind === 'fail' ? 'error' : 'warn'
			);
			if (plan.kind === 'retry') {
				// The recipients stay `queued`: the stored `.eml` is sent again.
				await ctx.scheduler.runAfter(plan.delayMs, internal.mail.outbound.retryMtaDispatch, {
					mailMessageId,
					attempt: send.attempt + 1,
				});
				return;
			}
			if (plan.kind === 'fail') {
				const { errorMessage, errorCode } = plan;
				const input: TransitionInput = { to: 'failed', at: Date.now(), errorMessage, errorCode };
				await ctx.runMutation(internal.mail.postboxOutboundLifecycle.transitionRecipients, {
					mailMessageId,
					transitions: send.recipients.map(({ idx }) => ({ recipientIdx: idx, input })),
				});
				return;
			}
		}
	}

	// Every recipient is POSTed concurrently (up to POSTBOX_SEND_CONCURRENCY at
	// once) instead of one after another: each POST is an independent intake
	// with its own `pb-<id>-<idx>` job id, and each keeps its own outcome — a
	// refusal or a network error still lands on that recipient's index alone.
	await mapWithConcurrency(send.recipients, POSTBOX_SEND_CONCURRENCY, async (recipient) => {
		const { idx: i, address: to } = recipient;
		const mtaMessageId = mtaMessageIdOf(i);
		try {
			const res = await fetchWithTimeout(
				`${mta.baseUrl}/send/postbox`,
				{
					method: 'POST',
					headers: {
						'Content-Type': 'application/json',
						Authorization: `Bearer ${mta.apiKey}`,
						...correlation,
					},
					// The postbox intake wire, typed against its one declaration.
					// `sealedMimeBase64`, `amp` and `allowedFromAddresses` exist on
					// `MtaSendRequest` for THIS producer and the two in
					// `deliveryHooks.ts` only, so without the annotation they had no
					// compile-time producer at all: renaming one on the MTA side would
					// leave this literal emitting the old key, and the MTA silently
					// dropping the ciphertext / the AMP part / the From allow-list.
					body: JSON.stringify({
						messageId: mtaMessageId,
						from: send.fromAddress,
						to,
						...send.content,
						...(contentId ? { contentId } : {}),
						headers: send.headers,
						// Same IP pool as system/API mail, but not the same queue: the
						// MTA's /send/postbox route puts every job on the `postbox`
						// lane (its own per-domain group), so a transactional burst to
						// a domain does not hold a person's reply back. The lane comes
						// from the route, never from this body.
						ipPool: 'transactional',
						organizationId: 'postbox',
						dkimDomain,
						...(send.requireDkimSignature ? { requireDkimSignature: true } : {}),
						allowedFromAddresses: send.allowedFromAddresses,
					} satisfies MtaSendRequest),
				},
				FETCH_TIMEOUTS.mtaIntake
			);
			if (!res.ok) {
				const body = await res.text().catch(() => '');
				logEvent(
					'postbox.mta_intake.refused',
					{
						messageId: mtaMessageId,
						correlationId,
						outcome: 'refused',
						detail: { recipient: redactEmailAddress(to), status: res.status, error: body },
					},
					'error'
				);
				// Per-recipient synchronous bounce — record it now rather
				// than waiting forever in `queued`.
				// checkpoint: this recipient's intake is its own send; its refusal stands
				// even if the action dies later in the fan-out. A repeat leaves the recipient
				// as it is, and a change away from a terminal outcome is refused
				await ctx.runMutation(internal.mail.postboxOutboundLifecycle.transition, {
					mailMessageId,
					recipientIdx: i,
					input: {
						to: 'bounced',
						at: Date.now(),
						bounceMessage: `MTA POST ${res.status}: ${body.slice(0, 200)}`,
					},
				});
			}
		} catch (err) {
			logEvent(
				'postbox.mta_intake.failed',
				{
					messageId: mtaMessageId,
					correlationId,
					outcome: 'failed',
					detail: {
						recipient: redactEmailAddress(to),
						error: err instanceof Error ? err.message : String(err),
					},
				},
				'error'
			);
			// Per-recipient pre-MTA error (network failure, DNS, etc.).
			// Recipient resolves to `failed` instead of staying `queued`.
			// checkpoint: this recipient's intake is its own send; its failure stands
			// even if the action dies later in the fan-out. A repeat leaves the recipient
			// as it is, and a change away from a terminal outcome is refused
			await ctx.runMutation(internal.mail.postboxOutboundLifecycle.transition, {
				mailMessageId,
				recipientIdx: i,
				input: {
					to: 'failed',
					at: Date.now(),
					errorMessage: err instanceof Error ? err.message : String(err),
					errorCode: 'MTA_POST_NETWORK',
				},
			});
		}
	});
}
