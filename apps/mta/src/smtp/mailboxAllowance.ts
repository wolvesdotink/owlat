/**
 * Asks the backend whether a mailbox may send to the recipients of a submitted
 * message, before the message is accepted. The backend keeps the count, because
 * mail submitted over SMTP and mail sent in Postbox share one limit per mailbox
 * (`mail/sendingLimit.ts` in the API).
 */

import type Redis from 'ioredis';
import type { SmtpReply } from '@owlat/smtp-listener';
import { signMtaRequest } from '@owlat/mta-protocol/signer';
import { GOVERNED_MTA_MAX_MESSAGE_AGE_MS } from '@owlat/shared';
import { isRecord } from '@owlat/shared/utils/guards';
import type { MtaConfig } from '../config.js';
import { logger } from '../monitoring/logger.js';

/**
 * Generous, because an answer given up on may already have been counted.
 * Clients wait minutes for the reply to DATA.
 */
const TIMEOUT_MS = 20_000;

type Allowance =
	| { allowed: true }
	| { allowed: false; window: 'hour' | 'day'; limit: number; retryAfterMs: number | null };

function decodeAllowance(value: unknown): Allowance {
	if (isRecord(value)) {
		if (value['allowed'] === true) return { allowed: true };
		const { window, limit, retryAfterMs } = value;
		if (
			value['allowed'] === false &&
			(window === 'hour' || window === 'day') &&
			typeof limit === 'number' &&
			(retryAfterMs === null || typeof retryAfterMs === 'number')
		) {
			return { allowed: false, window, limit, retryAfterMs };
		}
	}
	throw new Error('The backend answered the mailbox allowance with an unexpected body');
}

async function requestAllowance(
	config: Pick<MtaConfig, 'convexSiteUrl' | 'webhookSecret'>,
	mailboxId: string,
	recipientCount: number
): Promise<Allowance> {
	const body = JSON.stringify({ mailboxId, recipientCount });
	const response = await fetch(`${config.convexSiteUrl}/webhooks/mta-mailbox-allowance`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', ...signMtaRequest(config.webhookSecret, body) },
		body,
		signal: AbortSignal.timeout(TIMEOUT_MS),
	});
	// A backend from before the route has no limit to ask about. The route
	// itself never answers 404.
	if (response.status === 404) {
		logger.warn('The backend has no mailbox sending limit yet; accepting without one');
		return { allowed: true };
	}
	if (!response.ok) {
		throw new Error(`The backend answered the mailbox allowance with HTTP ${response.status}`);
	}
	return decodeAllowance(await response.json());
}

/** "40 minutes", "15 hours": how long until the window ends, rounded up. */
function waitText(retryAfterMs: number): string {
	const minutes = Math.max(1, Math.ceil(retryAfterMs / 60_000));
	if (minutes < 120) return minutes === 1 ? '1 minute' : `${minutes} minutes`;
	return `${Math.ceil(minutes / 60)} hours`;
}

/**
 * Count a submission's recipients against its mailbox. Returns the reply that
 * refuses the message, or null when it may be accepted. The whole message is
 * refused or accepted: the reply to DATA is one for all recipients.
 *
 * A client that lost the reply submits the same message again. Its recipients
 * are remembered under the submission's fingerprint, for no longer than the
 * intake receipts that keep the second submission from being sent, so a retry
 * is not counted again and every message that is sent is. The exception is a
 * backend that counts but whose answer is lost: the client is told to try later,
 * and that retry counts again. This errs towards a lower limit, never a higher
 * one.
 */
export async function claimMailboxAllowance(
	deps: { redis: Redis; config: Pick<MtaConfig, 'convexSiteUrl' | 'webhookSecret'> },
	mailboxId: string,
	fingerprint: string,
	recipients: readonly string[]
): Promise<SmtpReply | null> {
	const { redis, config } = deps;
	const key = `mta:mailbox-allowance:${mailboxId}:${fingerprint}`;
	const counted = new Set(await redis.smembers(key));
	const added = recipients.filter((recipient) => !counted.has(recipient));
	if (added.length === 0) return null;

	let allowance: Allowance;
	try {
		allowance = await requestAllowance(config, mailboxId, added.length);
	} catch (err) {
		logger.error({ err, mailboxId }, 'Mailbox allowance could not be read');
		return {
			code: 451,
			enhanced: '4.3.0',
			text: 'The sending limit could not be checked. Try again later',
		};
	}
	if (allowance.allowed) {
		// NX keeps the first expiry. Extending it would let a recipient outlive its
		// intake receipt and be sent again uncounted.
		await redis
			.multi()
			.sadd(key, ...added)
			.pexpire(key, GOVERNED_MTA_MAX_MESSAGE_AGE_MS, 'NX')
			.exec();
		return null;
	}

	const { window, limit, retryAfterMs } = allowance;
	logger.warn(
		{ mailboxId, recipients: added.length, window, limit },
		'SMTP submission refused: mailbox sending limit'
	);
	const perWindow = `${limit} recipients ${window === 'hour' ? 'an hour' : 'a day'}`;
	if (retryAfterMs === null) {
		return {
			code: 554,
			enhanced: '5.5.3',
			text: `Too many recipients: this mailbox can send to ${perWindow}`,
		};
	}
	return {
		code: 451,
		enhanced: '4.7.1',
		text: `This mailbox has reached its sending limit of ${perWindow}. Try again in ${waitText(retryAfterMs)}`,
	};
}
