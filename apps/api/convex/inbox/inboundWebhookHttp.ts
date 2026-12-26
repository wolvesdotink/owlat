/**
 * Team-inbox (AI shared inbox) webhook handler.
 *
 * Endpoint: POST /webhooks/mta-inbound
 * Events: 'inbound.received'
 *
 * WHY THIS IS NOT A PIPELINE ADAPTER. `inbound.received` used to arrive on
 * `POST /webhooks/mta`, which runs `webhooks/pipeline.ts`, which caps a request
 * body at `MAX_WEBHOOK_BODY_BYTES` (5 MiB) BEFORE authenticating it and answers
 * 413 above that. Now that the payload carries the whole message, that cap
 * would reject any mail over roughly 3.75 MiB of raw bytes — and the MTA reads
 * a 413 as a retryable HTTP failure, so the message would burn six delivery
 * attempts and land in the Redis DLQ where nobody is looking. A standalone
 * `httpAction` never runs the pipeline, so neither of its two byte checks
 * exists on this route and a message at the 10 MiB the inbound listener accepts
 * (~13.3 MiB once base64'd) arrives intact — exactly as it already does on the
 * personal-mailbox route this file is modelled on (`mail/webhookHttp.ts`).
 *
 * TWO ceilings remain, and neither is this route's to raise:
 *   · Convex's 16 MiB ARGUMENT cap, which the forward is budgeted against —
 *     see `fitsForwardedArgBudget` below for the whole reasoning;
 *   · Convex's 1 MiB DOCUMENT cap, for everything on the row EXCEPT the body.
 *     A body part too large for the row is written to a sealed blob before the
 *     insert (`inbox/bodyStorage.ts`, staged by
 *     `receiveInbound.receiveStoringLargeBodies`), so a 1.5 MiB HTML
 *     newsletter is stored like any other message. The header map,
 *     `references` and the attachment metadata are still inlined unbounded, so
 *     a message with most of a megabyte of headers still fails its insert.
 *
 * Everything the two routes share — the per-source rate limit, the
 * `verifyMtaSignedRequest` HMAC, the unbounded body read and the bounded audit row —
 * is `webhooks/adapters/mtaRawRoute.ts`, one implementation for both. The
 * argument budget is NOT shared: it lives below, because only this route has a
 * deliver-without-the-raw branch to take when it trips.
 */

import { isRecord } from '@owlat/shared/utils/guards';
import { httpAction } from '../_generated/server';
import { internal } from '../_generated/api';
import { logError, logWarn } from '../lib/runtimeLog';
import { jsonResponse } from '../webhooks/inboundHttp';
import {
	isWorkspaceBeingDeleted,
	isWorkspaceDeletionRefusal,
	workspaceDeletionAck,
} from '../webhooks/workspaceDeletionAck';
import {
	base64ByteLength,
	clampAuditField,
	readVerifiedMtaBody,
	storeRawRouteAudit,
	unsupportedEventResponse,
} from '../webhooks/adapters/mtaRawRoute';
import {
	decodeMtaInboundWire,
	getInboundChannelAdapter,
} from '../webhooks/adapters/inboundRegistry';

/**
 * Convex caps a function's ARGUMENTS at 16 MiB. Budgeted below that so the
 * overhead this route forwards beside the strings — headers, the attachment
 * metadata, the envelope fields — cannot be what tips a message over.
 */
const MAX_FORWARDED_ARG_BYTES = 15 * 1024 * 1024;

/**
 * Do these caller-supplied strings fit in one `ctx.runAction` argument?
 *
 * THIS ROUTE'S CEILING, not a shared one. It forwards the base64 message AND
 * the bodies the MTA already parsed out of it, so a 10 MiB message (13.3 MiB
 * base64) with a few megabytes of HTML clears the cap between them.
 * `runAction` THROWS there, the route answers 500, and the MTA — which reads
 * 5xx as retryable — burns its attempts and dead-letters mail that was
 * perfectly deliverable. The answer here is to forward the message WITHOUT its
 * raw bytes, which is exactly what the pre-raw route always delivered.
 *
 * The sibling mailbox route (`mail/webhookHttp.ts`) has no such branch to
 * take: `rawBytesBase64` is a REQUIRED argument of
 * `mail.delivery.ingestFromWebhook`, so dropping it there is not "deliver
 * less", it is "do not deliver". Rather than let a shared helper imply a cover
 * it does not give, the budget lives with the one route that can act on it.
 *
 * Measured in UTF-8 BYTES, not characters: the cap is on bytes, and a body of
 * non-ASCII text costs up to three of them per UTF-16 code unit.
 */
export function fitsForwardedArgBudget(values: Array<string | undefined>): boolean {
	const strings = values.filter((value): value is string => typeof value === 'string');
	// One UTF-16 code unit is at least one UTF-8 byte and at most three, so the
	// character count decides both extremes without encoding anything. Only the
	// band in between — where a body of non-ASCII text could be the difference —
	// pays for an exact measurement.
	const chars = strings.reduce((sum, value) => sum + value.length, 0);
	if (chars > MAX_FORWARDED_ARG_BYTES) return false;
	if (chars * 3 <= MAX_FORWARDED_ARG_BYTES) return true;
	const encoder = new TextEncoder();
	let bytes = 0;
	for (const value of strings) {
		bytes += encoder.encode(value).byteLength;
		if (bytes > MAX_FORWARDED_ARG_BYTES) return false;
	}
	return true;
}

export const handleInboundWebhook = httpAction(async (ctx, request) => {
	const verified = await readVerifiedMtaBody(ctx, request, {
		logTag: '[Inbound Webhook]',
		rateLimitKeyPrefix: 'mta-inbound',
	});
	if (!verified.ok) return verified.response;
	const { bodyText } = verified;

	// Parsed to `unknown`: the audit below reads identifiers off whatever
	// arrived, and the shape is checked only once the event is known.
	let parsed: unknown = null;
	try {
		parsed = JSON.parse(bodyText);
	} catch {
		parsed = null;
	}
	const envelope = parsed === null ? null : isRecord(parsed) ? parsed : {};

	// Audit EVERY body, including one we could not parse — an MTA sending us
	// garbage is precisely what the audit trail is for. The write runs beside
	// the ingest rather than ahead of it (it never rejects), and every response
	// below waits for it, so no request is answered unaudited.
	const ip = isRecord(envelope?.['inboundPayload']) ? envelope['inboundPayload'] : undefined;
	const audited = storeRawRouteAudit(ctx, {
		source: 'mta-inbound',
		logTag: '[Inbound Webhook]',
		bodyText,
		payload: envelope,
		envelope: {
			messageId: clampAuditField(ip?.['messageId'] ?? envelope?.['messageId']),
			organizationId: clampAuditField(envelope?.['organizationId']),
			from: clampAuditField(ip?.['from']),
			to: clampAuditField(ip?.['to']),
			subject: clampAuditField(ip?.['subject']),
			rawMessageBytes: base64ByteLength(ip?.['rawBytesBase64']),
			attachmentCount: Array.isArray(ip?.['attachments']) ? ip['attachments'].length : undefined,
		},
	});

	if (!envelope) {
		await audited;
		return jsonResponse(400, { error: 'Invalid JSON' });
	}

	if (envelope['event'] !== 'inbound.received' || !envelope['inboundPayload']) {
		await audited;
		return unsupportedEventResponse(envelope['event']);
	}

	// Accept and drop while the workspace is being deleted (see
	// `webhooks/workspaceDeletionAck.ts`): no raw bytes stored, no DLQ replay.
	if (await isWorkspaceBeingDeleted(ctx)) {
		await audited;
		return workspaceDeletionAck('[Inbound Webhook]');
	}

	// The fields the ingest reads, checked before any of them is: a wrong type
	// is a 400 naming the path, not a 500 from the ingest action's validator.
	const decoded = decodeMtaInboundWire(envelope);
	if (!decoded.ok) {
		await audited;
		return jsonResponse(400, { error: decoded.failure.message });
	}
	const payload = decoded.value;

	// Envelope normalization is the SHARED parser the legacy `/webhooks/mta`
	// route also runs (`webhooks/adapters/mtaEventParsers.ts`), so the two
	// surfaces cannot drift on field extraction. Named `input` on purpose:
	// `check-body-access.sh` treats a body-field read off any other receiver as
	// a stored-row read, and this is the INGEST BOUNDARY — every field came off
	// the wire, never out of the database.
	const input = getInboundChannelAdapter('mta').parseInbound(payload);

	// THE BODIES WIN OVER THE BYTES — see `fitsForwardedArgBudget` for why the
	// raw is what gets dropped when the two together will not fit.
	const rawBytesBase64 = fitsForwardedArgBudget([
		payload.inboundPayload.rawBytesBase64,
		input.textBody,
		input.htmlBody,
	])
		? payload.inboundPayload.rawBytesBase64
		: undefined;
	if (payload.inboundPayload.rawBytesBase64 && !rawBytesBase64) {
		logWarn('[Inbound Webhook] payload over the action-argument budget — stored without raw', {
			messageId: input.messageId,
			rawMessageBytes: base64ByteLength(payload.inboundPayload.rawBytesBase64),
		});
	}

	try {
		const [result] = await Promise.all([
			ctx.runAction(internal.inbox.inboundIngest.ingestFromWebhook, {
				mail: input,
				rawBytesBase64,
			}),
			audited,
		]);
		// `duplicate` is a SUCCESS: the MTA retried a delivery we already
		// completed (a slow scan tripped its 10 s fetch timeout, say). Answering
		// 200 is what stops the retry loop; the field is there so an operator
		// reading the MTA's log can tell a re-ack from a first delivery.
		return jsonResponse(200, { success: true, duplicate: result.isDuplicate });
	} catch (err) {
		await audited;
		// A deletion that began after the check above.
		if (isWorkspaceDeletionRefusal(err)) return workspaceDeletionAck('[Inbound Webhook]');
		logError('[Inbound Webhook] Ingest failed:', err);
		return jsonResponse(500, { error: 'Ingest failed' });
	}
});
