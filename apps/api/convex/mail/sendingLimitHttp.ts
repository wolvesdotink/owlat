/**
 * The MTA asks here whether a mailbox may send to more recipients, before it
 * accepts a message submitted over SMTP.
 *
 * Endpoint: POST /webhooks/mta-mailbox-allowance
 * Body:    { mailboxId, recipientCount }
 * Returns: { allowed: true }
 *        | { allowed: false, window: 'hour' | 'day', limit, retryAfterMs: number | null }
 *
 * `allowed: true` has counted the recipients. `retryAfterMs: null` means the
 * message alone has more recipients than the limit, so waiting does not help.
 *
 * Signed like every MTA request (`webhooks/mtaSignature.ts`).
 */

import type { HttpRouter } from 'convex/server';
import { v } from 'convex/values';
import { decodeJsonText } from '@owlat/worker-protocol/decodeJson';
import { httpAction } from '../_generated/server';
import { internal } from '../_generated/api';
import { getOptional } from '../lib/env';
import { errorResponse, jsonResponse } from '../lib/httpResponse';
import { BodyTooLargeError, readBodyText } from '../lib/readBody';
import { logError } from '../lib/runtimeLog';
import {
	MTA_REQUEST_TOLERANCE_SECONDS,
	readMtaSignatureHeaders,
	verifyMtaSignedRequest,
} from '../webhooks/mtaSignature';

const MAX_BODY_BYTES = 10_000;

const allowanceBody = v.object({ mailboxId: v.string(), recipientCount: v.number() });

const handleMailboxAllowance = httpAction(async (ctx, request) => {
	const secret = getOptional('MTA_WEBHOOK_SECRET');
	if (!secret) {
		logError('[mta-mailbox-allowance] MTA_WEBHOOK_SECRET not configured');
		return errorResponse('network', 'Endpoint not configured');
	}
	const signatureWindow = { toleranceSeconds: MTA_REQUEST_TOLERANCE_SECONDS };
	if (!readMtaSignatureHeaders(request, signatureWindow).ok) {
		return errorResponse('unauthenticated', 'Missing or stale signature');
	}

	let bodyText: string;
	try {
		bodyText = await readBodyText(request, MAX_BODY_BYTES);
	} catch (error) {
		const isTooLarge = error instanceof BodyTooLargeError;
		return errorResponse('invalid_input', isTooLarge ? 'Payload too large' : 'Unreadable body');
	}
	const verdict = await verifyMtaSignedRequest(request, bodyText, { ...signatureWindow, secret });
	if (!verdict.ok) return errorResponse('unauthenticated', 'Invalid signature');

	const decoded = decodeJsonText(bodyText, allowanceBody);
	if (!decoded.ok) return errorResponse('invalid_input', decoded.failure.message);
	const { mailboxId, recipientCount } = decoded.value;
	if (!Number.isInteger(recipientCount) || recipientCount < 1) {
		return errorResponse('invalid_input', 'recipientCount must be a positive whole number');
	}

	const result = await ctx.runMutation(internal.mail.sendingLimit.charge, {
		mailboxId,
		recipientCount,
	});
	// Never 404: the MTA reads that as a backend from before this route.
	if (!result) return errorResponse('forbidden', 'Mailbox is not active');
	if (result.ok) return jsonResponse({ allowed: true });
	const { window, limit, retryAt } = result;
	return jsonResponse({
		allowed: false,
		window,
		limit,
		retryAfterMs: retryAt === undefined ? null : Math.max(0, retryAt - Date.now()),
	});
});

export function registerMailboxAllowanceRoute(http: HttpRouter): void {
	http.route({
		path: '/webhooks/mta-mailbox-allowance',
		method: 'POST',
		handler: handleMailboxAllowance,
	});
}
