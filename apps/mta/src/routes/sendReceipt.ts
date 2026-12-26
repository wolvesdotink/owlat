/** Durable MTA intake receipts used to reconcile a lost POST /send response. */

import type { Context } from 'hono';
import type { Queue } from 'groupmq';
import type Redis from 'ioredis';
import type { AuthContext } from '../server.js';
import type { EmailJob } from '../types.js';
import { GOVERNED_MTA_MAX_MESSAGE_AGE_MS } from '@owlat/shared';
import { isRecord } from '@owlat/shared/utils/guards';

export type IntakeReceipt =
	| { state: 'reserved'; messageId: string; reservedAt: number }
	| { state: 'accepted'; messageId: string; acceptedAt: number };

export const INTAKE_RESERVATION_LEASE_MS = 30_000;

export function intakeReceiptKey(intakeReceiptId: string): string {
	return `mta:work-attempts:${intakeReceiptId}`;
}

function resolveIntakeReceiptId(job: EmailJob): string | undefined {
	return job.intakeReceiptId ?? job.workAttemptId;
}

export function parseIntakeReceipt(value: string | null): IntakeReceipt | null {
	if (!value) return null;
	// A pre-receipt deployment wrote the literal `1` only after reservation.
	// Its deterministic GroupMQ job is checked by the caller before treating it
	// as accepted.
	if (value === '1') return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(value);
	} catch {
		// Malformed receipts are never positive acceptance evidence.
		return null;
	}
	if (!isRecord(parsed)) return null;
	const { state, messageId, reservedAt, acceptedAt } = parsed;
	if (typeof messageId !== 'string') return null;
	// Fields this build does not know stay on the receipt the lookup route answers with.
	if (state === 'reserved' && typeof reservedAt === 'number') {
		return { ...parsed, state, messageId, reservedAt };
	}
	if (state === 'accepted' && typeof acceptedAt === 'number') {
		return { ...parsed, state, messageId, acceptedAt };
	}
	return null;
}

export async function hasAcceptedIntakeReceipt(
	redis: Redis,
	key: string,
	messageId: string
): Promise<boolean> {
	const receipt = parseIntakeReceipt(await redis.get(key));
	return receipt?.state === 'accepted' && receipt.messageId === messageId;
}

/**
 * Whether this message was accepted before, so a repeat gets the same answer.
 * A receipt can still say `reserved` for a message that is in the queue, when
 * the process ended between the two writes; the job is then the proof, and the
 * receipt is completed from it.
 */
export async function isAcceptedIntake(
	queue: Pick<Queue<EmailJob>, 'getJob'>,
	redis: Redis,
	intakeReceiptId: string,
	messageId: string
): Promise<boolean> {
	const key = intakeReceiptKey(intakeReceiptId);
	const raw = await redis.get(key);
	if (!raw) return false;
	const receipt = parseIntakeReceipt(raw);
	if (receipt && receipt.messageId !== messageId) return false;
	if (receipt?.state === 'accepted') return true;
	const queued = await queue.getJob(intakeReceiptId).catch(() => null); // rejects for an unknown id
	if (queued) {
		await redis.set(
			key,
			JSON.stringify({ state: 'accepted', messageId, acceptedAt: Date.now() }),
			'PX',
			GOVERNED_MTA_MAX_MESSAGE_AGE_MS
		);
	}
	// Read again: a worker may have accepted and finished it in between.
	return hasAcceptedIntakeReceipt(redis, key, messageId);
}

/**
 * A reserved GroupMQ job proves intake acceptance as soon as its worker starts.
 * The CAS prevents a colliding work attempt from overwriting another message's
 * receipt, and the write must succeed before any SMTP or terminal processing.
 */
export async function promoteIntakeReceipt(redis: Redis, job: EmailJob): Promise<void> {
	const receiptId = resolveIntakeReceiptId(job);
	const key = intakeReceiptKey(receiptId ?? job.messageId);
	const raw = await redis.get(key);
	// Retained jobs from before durable intake receipts have neither an explicit
	// receipt nor a governed work-attempt identity. Preserve their historical
	// worker path unless a newer producer actually reserved a message-id receipt.
	if (!receiptId && !raw) return;
	const receipt = parseIntakeReceipt(raw);
	if (receipt?.state === 'accepted' && receipt.messageId === job.messageId) {
		// A message can be deferred right up to the four-day max age, and the
		// give-up bounce is emitted by a worker run at that age. Anchoring the
		// receipt to the first run would expire it a hair before that run, so
		// this promotion would throw, the job would dead-letter, and the Convex
		// Send would stay `queued` with no terminal edge at all. Every run that
		// still owns the receipt therefore re-arms its horizon.
		await redis.eval(
			"if redis.call('GET', KEYS[1]) == ARGV[1] then redis.call('PEXPIRE', KEYS[1], ARGV[2]) end return 1",
			1,
			key,
			raw as string,
			String(GOVERNED_MTA_MAX_MESSAGE_AGE_MS)
		);
		return;
	}
	if (!raw || receipt?.state !== 'reserved' || receipt.messageId !== job.messageId) {
		throw new Error('Intake receipt is missing or bound to another message');
	}
	const accepted = JSON.stringify({
		state: 'accepted',
		messageId: job.messageId,
		acceptedAt: Date.now(),
	});
	const promoted = (await redis.eval(
		"if redis.call('GET', KEYS[1]) == ARGV[1] then redis.call('SET', KEYS[1], ARGV[2], 'PX', ARGV[3]); return 1 end return 0",
		1,
		key,
		raw,
		accepted,
		String(GOVERNED_MTA_MAX_MESSAGE_AGE_MS)
	)) as number;
	if (promoted !== 1) {
		const raced = parseIntakeReceipt(await redis.get(key));
		if (raced?.state === 'accepted' && raced.messageId === job.messageId) return;
		throw new Error('Intake receipt promotion lost its ownership');
	}
}

/** Reserve a receipt before a non-HTTP producer exposes its GroupMQ job. */
export async function reserveNewIntakeReceipt(
	redis: Redis,
	intakeReceiptId: string,
	messageId: string,
	now = Date.now()
): Promise<void> {
	const reserved = await redis.set(
		intakeReceiptKey(intakeReceiptId),
		JSON.stringify({ state: 'reserved', messageId, reservedAt: now }),
		'PX',
		GOVERNED_MTA_MAX_MESSAGE_AGE_MS,
		'NX'
	);
	if (reserved !== 'OK') {
		throw new Error('Intake receipt identity is already reserved');
	}
}

/** Authenticated durable acceptance lookup used after a lost intake response. */
export function createSendReceiptHandler(redis: Redis) {
	return async (c: Context) => {
		const auth = c.get('auth') as AuthContext;
		if (!auth.isMasterKey) return c.json({ error: 'Master credential required' }, 403);
		const workAttemptId = c.req.param('workAttemptId');
		if (!workAttemptId || workAttemptId.length > 128) {
			return c.json({ error: 'Invalid work attempt id' }, 400);
		}
		const receipt = parseIntakeReceipt(await redis.get(intakeReceiptKey(workAttemptId)));
		if (!receipt) return c.json({ state: 'absent' as const });
		if (receipt.state === 'reserved') return c.json({ state: 'pending' as const });
		return c.json(receipt);
	};
}
