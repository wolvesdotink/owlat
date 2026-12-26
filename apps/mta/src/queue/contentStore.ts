/**
 * Message content shared by the jobs of one send.
 *
 * A send to many recipients is one job per recipient, a job can wait days on
 * its retry ladder, and GroupMQ keeps finished payloads for a while. A message
 * with attachments inside each payload would fill Redis, which runs
 * `noeviction`: at `--maxmemory` it refuses writes and all mail stops. The
 * bytes are therefore stored once, by content hash, and jobs carry the hash.
 *
 * Lifetime. Every job that needs the bytes is a HOLDER with its own deadline.
 * The content expires at its last holder's deadline and is deleted as soon as
 * the last holder is released, so nothing outlives the mail that needs it.
 * An uploader registers the holders it is about to enqueue with a short
 * deadline ({@link UPLOAD_HOLD_MS}); the intake extends a holder to the full
 * message lifetime when it accepts that job. A recipient that is refused, or
 * never posted, lapses on its own.
 *
 * Budget. All stored content together stays under {@link CONTENT_STORE_LIMITS}.
 * Past the limit of its class, new content is refused, so the sender hears about
 * it and tries again, instead of the queue losing its Redis.
 */

import { createHash } from 'node:crypto';
import { v } from 'convex/values';
import type Redis from 'ioredis';
import { GOVERNED_MTA_MAX_MESSAGE_AGE_MS } from '@owlat/shared';
import { decodeJsonText } from '@owlat/worker-protocol/decodeJson';
import { logger } from '../monitoring/logger.js';
import type { EmailAttachment, EmailJob } from '../types.js';
import type { MailClass } from './mailClass.js';

/**
 * A class stores nothing new while the content of all classes together would
 * exceed this. The highest limit is sized for the default 512 MB
 * `REDIS_MAXMEMORY`, leaving the queue its room. Each step leaves the more urgent
 * classes room for a message of the largest size (25 MiB, a third more as base64).
 */
export const CONTENT_STORE_LIMITS: Record<MailClass, number> = {
	personal: 200 * 1024 * 1024,
	transactional: 160 * 1024 * 1024,
	bulk: 120 * 1024 * 1024,
};

/** How long an uploaded message waits for the intake to accept a holder's job. */
export const UPLOAD_HOLD_MS = 20 * 60 * 1000;

/** Outlives the oldest job: the message age cap plus a day of redelivery margin. */
export const ACCEPTED_HOLD_MS = GOVERNED_MTA_MAX_MESSAGE_AGE_MS + 24 * 60 * 60 * 1000;

const CONTENT_ID = /^[a-f0-9]{64}$/;

export function isContentId(value: string): boolean {
	return CONTENT_ID.test(value);
}

// One hash tag, so the scripts' keys share a slot.
const PREFIX = 'mta:{content}:';
const INDEX_KEY = `${PREFIX}index`;
const SIZES_KEY = `${PREFIX}sizes`;
const TOTAL_KEY = `${PREFIX}total`;
const holdersKey = (id: string) => `${PREFIX}holders:${id}`;
const dataKey = (id: string) => `${PREFIX}data:${id}`;
const scriptKeys = (id: string): [string, string, string, string, string] => [
	INDEX_KEY,
	SIZES_KEY,
	TOTAL_KEY,
	holdersKey(id),
	dataKey(id),
];

/**
 * `forget` drops one content's bookkeeping. `sync` sets the expiry of the
 * content to its last holder's deadline, or deletes it when none is left.
 */
const LUA_PRELUDE = `
local index, sizes, total, holders, data = KEYS[1], KEYS[2], KEYS[3], KEYS[4], KEYS[5]
local function forget(id)
  local size = redis.call('HGET', sizes, id)
  if size then
    redis.call('HDEL', sizes, id)
    redis.call('DECRBY', total, size)
  end
  redis.call('ZREM', index, id)
end
local function sync(id)
  local last = redis.call('ZREVRANGE', holders, 0, 0, 'WITHSCORES')
  if #last == 0 then
    redis.call('DEL', data, holders)
    forget(id)
    return 0
  end
  redis.call('ZADD', index, last[2], id)
  redis.call('PEXPIREAT', holders, last[2])
  redis.call('PEXPIREAT', data, last[2])
  return 1
end
`;

/** ARGV: id, now, deadline, size, budget, holder... Returns 0 when over budget. */
const HOLD_LUA = `${LUA_PRELUDE}
for _, id in ipairs(redis.call('ZRANGEBYSCORE', index, '-inf', ARGV[2])) do forget(id) end
if redis.call('HEXISTS', sizes, ARGV[1]) == 0 then
  local used = tonumber(redis.call('GET', total) or '0')
  if used + tonumber(ARGV[4]) > tonumber(ARGV[5]) then return 0 end
  redis.call('HSET', sizes, ARGV[1], ARGV[4])
  redis.call('INCRBY', total, ARGV[4])
end
for i = 6, #ARGV do
  local held = redis.call('ZSCORE', holders, ARGV[i])
  if not held or tonumber(held) < tonumber(ARGV[3]) then
    redis.call('ZADD', holders, ARGV[3], ARGV[i])
  end
end
return sync(ARGV[1])
`;

/** ARGV: id. Gives freshly written bytes the expiry their holders already set. */
const SYNC_LUA = `${LUA_PRELUDE}
return sync(ARGV[1])
`;

/** ARGV: id, holder, deadline. Returns 0 when the content or the holder is unknown. */
const EXTEND_LUA = `${LUA_PRELUDE}
if redis.call('EXISTS', data) == 0 then return 0 end
if not redis.call('ZSCORE', holders, ARGV[2]) then return 0 end
redis.call('ZADD', holders, ARGV[3], ARGV[2])
return sync(ARGV[1])
`;

/** ARGV: id, holder. */
const RELEASE_LUA = `${LUA_PRELUDE}
if redis.call('ZREM', holders, ARGV[2]) == 0 then return 0 end
return sync(ARGV[1])
`;

/** The store is at the limit of this mail's class; the same content may fit once other mail is delivered. */
export class ContentStoreFullError extends Error {
	constructor() {
		super('The message store is full');
		this.name = 'ContentStoreFullError';
	}
}

/** A job's content is no longer in Redis, so there is nothing left to send. */
export class ContentMissingError extends Error {
	constructor(contentId: string) {
		super(`Message content ${contentId} is no longer stored`);
		this.name = 'ContentMissingError';
	}
}

/**
 * Store `bytes` for `holders` and return the content id. Storing the same bytes
 * again adds the holders and never shortens a deadline.
 */
export async function putContent(
	redis: Redis,
	bytes: Buffer,
	holders: readonly string[],
	holdMs: number,
	mailClass: MailClass
): Promise<string> {
	const id = createHash('sha256').update(bytes).digest('hex');
	const now = Date.now();
	const deadline = now + holdMs;
	const held = await redis.eval(
		HOLD_LUA,
		5,
		...scriptKeys(id),
		id,
		String(now),
		String(deadline),
		String(bytes.length),
		String(CONTENT_STORE_LIMITS[mailClass]),
		...holders
	);
	if (Number(held) !== 1) throw new ContentStoreFullError();
	// The bytes go in outside the script, which would hold extra copies of them.
	try {
		await redis.set(dataKey(id), bytes, 'PX', holdMs, 'NX');
		await redis.eval(SYNC_LUA, 5, ...scriptKeys(id), id);
	} catch (error) {
		await Promise.allSettled(holders.map((holder) => releaseContent(redis, id, holder)));
		throw error;
	}
	return id;
}

/**
 * Keep the content for `holder`'s whole delivery. False when it is gone or was
 * never stored for this holder.
 */
export async function acceptContentHolder(
	redis: Redis,
	contentId: string,
	holder: string
): Promise<boolean> {
	const extended = await redis.eval(
		EXTEND_LUA,
		5,
		...scriptKeys(contentId),
		contentId,
		holder,
		String(Date.now() + ACCEPTED_HOLD_MS)
	);
	return Number(extended) === 1;
}

/** The first `maxBytes` of the content, or null when it is gone. */
export async function readContentPrefix(
	redis: Redis,
	contentId: string,
	maxBytes: number
): Promise<Buffer | null> {
	const prefix = await redis.getrangeBuffer(dataKey(contentId), 0, maxBytes - 1);
	return prefix.length > 0 ? prefix : null;
}

export async function readContent(redis: Redis, contentId: string): Promise<Buffer> {
	const bytes = await redis.getBuffer(dataKey(contentId));
	if (!bytes) throw new ContentMissingError(contentId);
	return bytes;
}

/**
 * Drop one holder, and the content with its last one. Never throws: the job is
 * already settled, and an unreleased holder lapses at its deadline.
 */
export async function releaseContent(
	redis: Redis,
	contentId: string,
	holder: string
): Promise<void> {
	try {
		await redis.eval(RELEASE_LUA, 5, ...scriptKeys(contentId), contentId, holder);
	} catch (err) {
		logger.warn({ err, contentId }, 'Message content not released; it expires on its own');
	}
}

/** The identity a job holds its content under: the same for every defer successor. */
export function contentHolderOf(job: Pick<EmailJob, 'intakeReceiptId' | 'messageId'>): string {
	return job.intakeReceiptId ?? job.messageId;
}

/** Let go of a settled job's content. A job that carries its own body has none. */
export async function releaseJobContent(redis: Redis, job: EmailJob): Promise<void> {
	for (const id of [job.contentId, job.storedAttachments?.contentId]) {
		if (id) await releaseContent(redis, id, contentHolderOf(job));
	}
}

const attachmentsValidator = v.array(
	v.object({ filename: v.string(), contentType: v.string(), contentBase64: v.string() })
);

/** The files behind `EmailJob.storedAttachments`. Unreadable ones count as missing. */
export async function readStoredAttachments(
	redis: Redis,
	contentId: string
): Promise<EmailAttachment[]> {
	const text = (await readContent(redis, contentId)).toString('utf8');
	const decoded = decodeJsonText(text, attachmentsValidator);
	if (!decoded.ok) throw new ContentMissingError(contentId);
	return decoded.value;
}
