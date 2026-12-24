/**
 * How many recipients one mailbox may send to per hour and per day.
 *
 * Every way mail leaves a mailbox through this instance is counted here,
 * against the mailbox it leaves from: a Postbox draft in the commit that turns
 * it into sent mail (`draftLifecycle.commitSent`), mail submitted over SMTP
 * before the MTA accepts it (`sendingLimitHttp.ts`, all app passwords of the
 * mailbox together), and forwards and vacation replies before they are posted
 * (`deliveryHooks.ts`). A mailbox that sends through its owner's own SMTP
 * server is not counted: that server has its own limits and its own reputation.
 *
 * Personal mailboxes and team inboxes have the same limit. A stolen password
 * does the same harm in both.
 *
 * The windows are the UTC hour and day. Usage is counted against a fixed
 * ceiling, not held as "what is left", so a limit an operator changes decides
 * the very next message (see `transactional/sendCaps.ts`).
 */

import { DAY, HOUR, type RateLimitConfig } from '@convex-dev/rate-limiter';
import { v } from 'convex/values';
import type { Doc, Id } from '../_generated/dataModel';
import type { MutationCtx, QueryCtx } from '../_generated/server';
import { internal } from '../_generated/api';
import { throwInvalidInput, throwRateLimited } from '../_utils/errors';
import { getOptional, type EnvKey } from '../lib/env';
import { rateLimiter } from '../lib/rateLimiter';
import { logWarn } from '../lib/runtimeLog';
import type { MailboxSendLimitHit } from '../lib/validators/mailContent';
import { internalMutation } from '../lib/writeFence';
import { PER_API_KEY_DAILY_CONFIG, readBucketUsage } from '../transactional/sendCaps';
import { dedupedRecipients } from './draftLifecycle/reducers';
import { resolveMailboxTransport } from './outboundTransport';

/** Google Workspace allows 2,000 messages a day, larger hosts 10,000 recipients. */
const DEFAULT_HOURLY_RECIPIENTS = 500;
const DEFAULT_DAILY_RECIPIENTS = 2_000;

type LimitWindow = MailboxSendLimitHit['window'];

const WINDOWS: ReadonlyArray<{
	window: LimitWindow;
	envKey: EnvKey;
	fallback: number;
	bucket: string;
	period: number;
}> = [
	{
		window: 'hour',
		envKey: 'MAILBOX_HOURLY_RECIPIENT_LIMIT',
		fallback: DEFAULT_HOURLY_RECIPIENTS,
		bucket: 'mailboxHourlyRecipients',
		period: HOUR,
	},
	{
		window: 'day',
		envKey: 'MAILBOX_DAILY_RECIPIENT_LIMIT',
		fallback: DEFAULT_DAILY_RECIPIENTS,
		bucket: 'mailboxDailyRecipients',
		period: DAY,
	},
];

/** At most one notice per mailbox and 24 hours, however many sends are refused. */
const NOTICE_BUCKET = 'mailboxSendingLimitNotice';
const NOTICE_CONFIG: RateLimitConfig = {
	kind: 'token bucket',
	rate: 1,
	period: DAY,
	capacity: 1,
};

/** The limit an operator set, `null` for 0 (off), the default for anything else. */
function configuredLimit(envKey: EnvKey, fallback: number): number | null {
	const raw = getOptional(envKey)?.trim();
	if (!raw) return fallback;
	const limit = Number(raw);
	if (!Number.isInteger(limit) || limit < 0) {
		logWarn(`[mail] ${envKey} is not a whole number of recipients; using ${fallback}`);
		return fallback;
	}
	return limit === 0 ? null : limit;
}

type SendingLimitRefusal = { ok: false } & MailboxSendLimitHit;

interface WindowUsage {
	window: LimitWindow;
	limit: number;
	used: number;
	/** When this window ends and its count starts again. */
	endsAt: number;
	bucket: string;
	config: RateLimitConfig;
}

async function readUsage(
	ctx: QueryCtx,
	mailboxId: Id<'mailboxes'>,
	now: number
): Promise<WindowUsage[]> {
	const usages: WindowUsage[] = [];
	for (const { window, envKey, fallback, bucket, period } of WINDOWS) {
		const limit = configuredLimit(envKey, fallback);
		if (limit === null) continue;
		const config = { ...PER_API_KEY_DAILY_CONFIG, period } as RateLimitConfig;
		const { used, windowStart } = await readBucketUsage(ctx, bucket, mailboxId, config, now);
		usages.push({ window, limit, used, endsAt: windowStart + period, bucket, config });
	}
	return usages;
}

/** The longest window with no room for `recipientCount` more. `usages` has the shortest first. */
function longestWithoutRoom(
	usages: readonly WindowUsage[],
	recipientCount: number
): WindowUsage | undefined {
	let longest: WindowUsage | undefined;
	for (const usage of usages) {
		if (usage.used + recipientCount > usage.limit) longest = usage;
	}
	return longest;
}

/**
 * Why `recipientCount` more recipients do not fit, or null when they do. A
 * message with more recipients than a limit allows can never be sent, so it is
 * refused without a time. When both windows are full the day decides: the
 * mailbox cannot send before it ends.
 */
function refusalFor(
	usages: readonly WindowUsage[],
	recipientCount: number
): SendingLimitRefusal | null {
	const tooSmall = usages.find((usage) => recipientCount > usage.limit);
	if (tooSmall) return { ok: false, window: tooSmall.window, limit: tooSmall.limit };
	const full = longestWithoutRoom(usages, recipientCount);
	if (!full) return null;
	return { ok: false, window: full.window, limit: full.limit, retryAt: full.endsAt };
}

/** Tell the mailbox owner and the admins that a limit was hit, once per 24 hours. */
async function notifyOnce(
	ctx: MutationCtx,
	mailboxId: Id<'mailboxes'>,
	hit: { window: LimitWindow; limit: number; retryAt: number }
): Promise<void> {
	const { ok } = await rateLimiter.limit(ctx, NOTICE_BUCKET, {
		key: mailboxId,
		config: NOTICE_CONFIG,
	});
	const mailbox = ok ? await ctx.db.get(mailboxId) : null;
	if (!mailbox) return;
	await ctx.scheduler.runAfter(0, internal.mail.sendingLimitNotice.deliver, {
		notice: { mailboxId, address: mailbox.address, ownerUserId: mailbox.userId, ...hit },
	});
}

/**
 * Count recipients a mailbox is about to send to, or refuse and count nothing.
 * Count a message once, when it is accepted: its retries are not new mail.
 */
export async function chargeMailboxSend(
	ctx: MutationCtx,
	mailboxId: Id<'mailboxes'>,
	recipientCount: number
): Promise<{ ok: true } | SendingLimitRefusal> {
	const usages = await readUsage(ctx, mailboxId, Date.now());
	const refusal = refusalFor(usages, recipientCount);
	if (refusal) {
		const { window, limit, retryAt } = refusal;
		if (retryAt !== undefined) await notifyOnce(ctx, mailboxId, { window, limit, retryAt });
		return refusal;
	}
	for (const { bucket, config } of usages) {
		await rateLimiter.limit(ctx, bucket, { key: mailboxId, count: recipientCount, config });
	}
	// A refused Send in the composer rolls its transaction back and cannot
	// notify anyone, so the notice also goes out with the send that uses up the
	// limit.
	const reached = longestWithoutRoom(usages, recipientCount + 1);
	if (reached) {
		const { window, limit, endsAt } = reached;
		await notifyOnce(ctx, mailboxId, { window, limit, retryAt: endsAt });
	}
	return { ok: true };
}

/** The mailbox a draft is counted against, or null when it leaves through another server. */
async function limitedMailboxOf(
	ctx: QueryCtx,
	draft: Doc<'mailDrafts'>
): Promise<Id<'mailboxes'> | null> {
	const mailbox = await ctx.db.get(draft.sendAsMailboxId ?? draft.mailboxId);
	if (!mailbox) return null;
	const transport = await resolveMailboxTransport(ctx, mailbox);
	return transport.kind === 'hosted' ? mailbox._id : null;
}

/** {@link chargeMailboxSend} for a draft at dispatch. */
export async function chargeDraftSend(
	ctx: MutationCtx,
	draft: Doc<'mailDrafts'>
): Promise<{ ok: true } | SendingLimitRefusal> {
	const mailboxId = await limitedMailboxOf(ctx, draft);
	if (!mailboxId) return { ok: true };
	return chargeMailboxSend(ctx, mailboxId, dedupedRecipients(draft).length);
}

/**
 * Refuse a Send the limit would stop, while the composer is still open. Counts
 * nothing: the dispatch does, after the undo window. A send scheduled for later
 * is refused only when it can never fit.
 */
export async function assertDraftFitsSendingLimit(
	ctx: MutationCtx,
	draft: Doc<'mailDrafts'>,
	isScheduled: boolean
): Promise<void> {
	const mailboxId = await limitedMailboxOf(ctx, draft);
	if (!mailboxId) return;
	const now = Date.now();
	const refusal = refusalFor(await readUsage(ctx, mailboxId, now), dedupedRecipients(draft).length);
	if (!refusal) return;
	const { window, limit, retryAt } = refusal;
	const unit = window === 'hour' ? 'an hour' : 'a day';
	if (retryAt === undefined) {
		throwInvalidInput(
			`This email has too many recipients: a mailbox can send to ${limit} recipients ${unit}.`,
			{
				sendLimitHit: { window, limit },
				messageKey: `components.postbox.sendLimit.tooMany.${window}`,
				messageParams: { limit },
			}
		);
	}
	if (isScheduled) return;
	const minutes = Math.ceil((retryAt - now) / 60_000);
	const wait = window === 'hour' ? minutes : Math.ceil(minutes / 60);
	throwRateLimited(
		`This mailbox has reached its limit of ${limit} recipients ${unit}. You can send again in about ${wait} ${window === 'hour' ? 'min' : 'h'}.`,
		retryAt - now,
		{
			sendLimitHit: { window, limit, retryAt },
			messageKey: `components.postbox.sendLimit.waiting.${window}`,
			messageParams: { limit, wait },
		}
	);
}

/**
 * {@link chargeMailboxSend} for the callers outside a mutation: the MTA's
 * submission route and the post-delivery hooks. `null` when the mailbox does
 * not exist or is no longer active.
 */
export const charge = internalMutation({
	args: { mailboxId: v.string(), recipientCount: v.number() },
	handler: async (ctx, args): Promise<{ ok: true } | SendingLimitRefusal | null> => {
		const mailboxId = ctx.db.normalizeId('mailboxes', args.mailboxId);
		const mailbox = mailboxId ? await ctx.db.get(mailboxId) : null;
		if (!mailbox || mailbox.status !== 'active') return null;
		return chargeMailboxSend(ctx, mailbox._id, args.recipientCount);
	},
});
