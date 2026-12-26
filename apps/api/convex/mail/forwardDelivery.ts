'use node';

/**
 * Forwards a delivered message to the mailbox's forwarding targets, as far as
 * its sending limit allows and the MTA takes them; the rest waits for a later
 * run. The step before the vacation reply in `deliveryHooks.ts`.
 */

import { createHash } from 'node:crypto';
import { v, type Infer } from 'convex/values';
import { composeMessage, htmlToPlainText } from '@owlat/mail-message';
import { isRecord } from '@owlat/shared/utils/guards';
import { correlationHeader, mintCorrelationId } from '@owlat/shared/correlation';
import { redactEmailAddress } from '@owlat/shared/logRedaction';
import type { ActionCtx } from '../_generated/server';
import type { Doc, Id } from '../_generated/dataModel';
import { internal } from '../_generated/api';
import { logError, logEvent } from '../lib/runtimeLog';
import { loadForwardContent, type ForwardContent } from './forwardContent';
import { fileForwardFailure } from './forwardFailureFiling';
import type { ForwardFailureReason } from './forwardFailure';
import { postPostboxMessage, type MtaConfig, type MtaPostRefusal } from './mtaClient';
import { decideAfterPostRefusal, LAST_RETRIED_ATTEMPT } from './outbound/decision';
import { uploadContent } from './outbound/dispatch';

/**
 * The id a forward is posted under. It names the message and the target, so
 * every repeat has the same one and the MTA drops a copy it already took. The
 * letter before the hash keeps `parsePostboxMtaId` from reading the hash as a
 * recipient index of a sent message.
 */
export function forwardMessageId(messageId: string, target: string): string {
	const hash = createHash('sha256').update(target.toLowerCase()).digest('hex').slice(0, 16);
	return `pb-fwd-${messageId}-t${hash}`;
}

/**
 * Re-emit a delivered message to a forwarding target via the outbound MTA.
 * Null when the MTA took it, else why not.
 *
 * Exported for unit testing: the forward re-originates under the mailbox's own
 * domain (so the outbound DKIM/SPF check passes) and therefore must carry the
 * original sender in Reply-To, or replies would land on the forwarding mailbox
 * instead of the person who actually wrote the message.
 *
 * A forward with files is composed here and uploaded, because the intake takes
 * files only inside a finished message; the MTA composes one without. Every try
 * composes the same bytes: the date and the ids come from the arguments. The
 * boundary seed cannot be guessed by the sender, since the message's id did not
 * exist when they wrote it.
 */
export async function forwardToTarget(
	mta: MtaConfig,
	args: {
		messageId: string;
		mailboxAddress: string;
		fromAddress: string;
		subject: string;
		content: Pick<ForwardContent, 'html' | 'text' | 'files'>;
		/** When the message was first forwarded. */
		since: number;
		/** The mailbox's domain is registered with the MTA: hold rather than send unsigned. */
		requireDkimSignature?: boolean;
	},
	target: string,
	correlationId?: string
): Promise<MtaPostRefusal | null> {
	const selfLower = args.mailboxAddress.toLowerCase();
	const domain = selfLower.split('@')[1] ?? 'localhost';
	const messageId = forwardMessageId(args.messageId, target);
	const correlation = correlationHeader(correlationId, 'fwd');
	const { html, text, files } = args.content;
	const message = {
		from: args.mailboxAddress,
		// Re-originating under the mailbox's domain (so DKIM/SPF pass on the
		// outbound hop) drops the original sender from the From line. Point
		// Reply-To at the original sender so a reply reaches them, not the
		// forwarder. A non-ARC remail: legitimate, but it must preserve the
		// original sender's reply context (RFC 7960).
		replyTo: args.fromAddress,
		subject: `Fwd: ${args.subject}`,
		html,
		text,
		headers: {
			'X-Owlat-Forwarded': args.mailboxAddress,
			'X-Owlat-Forwarded-From': args.fromAddress,
			'Auto-Submitted': 'auto-forwarded',
		},
	};
	let contentId: string | undefined;
	if (files.length > 0) {
		const seed = createHash('sha256').update(messageId).digest('hex').slice(0, 32);
		const { raw } = composeMessage({
			...message,
			to: [target],
			text: text || htmlToPlainText(html),
			attachments: files,
			messageId: `<${seed}@${domain}>`,
			date: new Date(args.since),
			boundarySeed: seed,
		});
		const upload = await uploadContent(mta, raw, [messageId], correlation);
		if (!('contentId' in upload)) {
			// An update deploys the backend before the MTA, which then does not know
			// the route yet: that passes, unlike any other 4xx.
			return upload.status === 404 ? { ...upload, status: null } : upload;
		}
		contentId = upload.contentId;
	}
	return postPostboxMessage(
		mta,
		{
			...message,
			messageId,
			to: target,
			...(contentId ? { contentId } : {}),
			ipPool: 'transactional',
			organizationId: 'postbox',
			dkimDomain: domain,
			...(args.requireDkimSignature ? { requireDkimSignature: true } : {}),
			allowedFromAddresses: [selfLower],
		},
		correlation
	);
}

/**
 * How long a forward waits, for its mailbox to have room under the sending
 * limit and for the MTA to take it together. Long enough for a weekend without
 * a mail server, and less than the four days the MTA remembers the ids it took,
 * so the last repeat of a post that got no answer is still recognised.
 */
const HELD_FORWARD_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;

/** How soon a forward is tried again when it could not be counted, or its message not read. */
const UNCOUNTED_FORWARD_RETRY_MS = 60 * 1000;

/** Longest wait between two tries to read a message. */
const UNREAD_FORWARD_MAX_WAIT_MS = 30 * 60 * 1000;

/**
 * Held forwards of one mailbox all wait for the same moment and write the same
 * counters, so their runs are spread out to keep them from conflicting.
 */
const HELD_FORWARD_SPREAD_MS = 5 * 60 * 1000;

/** Forwards of one message that wait for a later run. */
export const heldForwardsValidator = v.object({
	/** Lower case. Absent when the first run could not read where to forward to. */
	targets: v.optional(v.array(v.string())),
	/** When the message was first forwarded or held. */
	since: v.number(),
	/**
	 * How often the MTA did not take them. Set only when they are counted against
	 * the sending limit already; absent when the limit is what holds them.
	 */
	attempt: v.optional(v.number()),
});
type HeldForwards = Infer<typeof heldForwardsValidator>;

/**
 * Where a message is forwarded: each address once, never the mailbox itself (a
 * loop), and in a later run only the targets that were held back.
 */
function forwardTargets(input: {
	candidates: readonly string[];
	mailboxAddress: string;
	/** Lower case, or undefined on the first run. */
	heldTargets: readonly string[] | undefined;
}): string[] {
	const seen = new Set([input.mailboxAddress.toLowerCase()]);
	return input.candidates.filter((target) => {
		const lower = target.toLowerCase();
		if (seen.has(lower) || (input.heldTargets && !input.heldTargets.includes(lower))) return false;
		seen.add(lower);
		return true;
	});
}

/** What the MTA gave as its reason, for a person to read; the status when it gave none. */
function refusalSentence(refusal: MtaPostRefusal): string {
	try {
		const answer: unknown = JSON.parse(refusal.detail);
		if (isRecord(answer) && typeof answer['error'] === 'string') return answer['error'];
	} catch {
		// Not the MTA's own answer, such as a proxy's page.
	}
	return `HTTP ${refusal.status}`;
}

/**
 * The filter targets that still apply, or null when a held message must not be
 * forwarded any more: its mailbox was suspended or deleted, or the message was
 * deleted or marked as spam. A target no rule or filter names now is not sent
 * to, and a new target gets only mail that arrives after it was added.
 */
async function currentFilterTargets(
	ctx: ActionCtx,
	args: { mailboxId: Id<'mailboxes'>; messageId: Id<'mailMessages'>; filterForwardTo?: string[] }
): Promise<string[] | null> {
	const { mailboxId, messageId } = args;
	const state = await ctx.runQuery(internal.mail.forwarding.internalLoadHeld, {
		mailboxId,
		messageId,
	});
	if (!state || state.folderRole === 'spam') return null;
	return (args.filterForwardTo ?? []).filter((target) =>
		state.filterForwardTo.includes(target.toLowerCase())
	);
}

/** Where the message goes in this run, and the message; null when nothing is left to send. */
async function loadForwards(
	ctx: ActionCtx,
	args: {
		mailboxId: Id<'mailboxes'>;
		messageId: Id<'mailMessages'>;
		mailboxAddress: string;
		filterForwardTo?: string[];
		heldForwards?: HeldForwards;
	}
): Promise<{ targets: string[]; message: Doc<'mailMessages'> } | null> {
	const held = args.heldForwards;
	const filterTargets = held ? await currentFilterTargets(ctx, args) : (args.filterForwardTo ?? []);
	if (!filterTargets) return null;
	const forwarding = await ctx.runQuery(internal.mail.forwarding.internalListForMailbox, {
		mailboxId: args.mailboxId,
	});
	const targets = forwardTargets({
		candidates: [...forwarding.map((r) => r.forwardTo), ...filterTargets],
		mailboxAddress: args.mailboxAddress,
		heldTargets: held?.targets,
	});
	if (targets.length === 0) return null;
	const message = await ctx.runQuery(internal.mail.outboundQueries.getMessage, {
		messageId: args.messageId,
	});
	// Null when it was deleted before it was forwarded.
	return message && { targets, message };
}

/**
 * Forward a delivered message to every target its mailbox still has room for
 * under the sending limit. Returns the forwards that wait, with the moment to
 * try them again: those over the limit, those the MTA did not take (`mta` is null
 * when none is configured), and all of them when the message could not be read.
 * A forward that is given up leaves a notice in the mailbox.
 */
export async function sendForwards(
	ctx: ActionCtx,
	mta: MtaConfig | null,
	args: Omit<Parameters<typeof forwardToTarget>[1], 'messageId' | 'content' | 'since'> & {
		bodyText?: string;
		bodyHtml?: string;
		mailboxId: Id<'mailboxes'>;
		messageId: Id<'mailMessages'>;
		filterForwardTo?: string[];
		heldForwards?: HeldForwards;
	},
	isDkimSignatureRequired: () => Promise<boolean>
): Promise<Array<{ runAt: number; heldForwards: HeldForwards }>> {
	const held = args.heldForwards;
	const since = held?.since ?? Date.now();
	const failed: Array<{ target: string; reason: ForwardFailureReason; detail?: string }> = [];
	const fileFailures = async () => {
		for (const failure of failed) {
			await fileForwardFailure(ctx, { ...args, ...failure, since }).catch((err) =>
				logError('[Forward] could not file the notice about a failed forward', err)
			);
		}
	};
	let loaded: Awaited<ReturnType<typeof loadForwards>>;
	try {
		loaded = await loadForwards(ctx, args);
	} catch (err) {
		// Nothing runs a failed action again. The wait grows with the age.
		const waitMs = Math.floor((Date.now() - since) / 4);
		const runAt =
			Date.now() +
			Math.min(Math.max(waitMs, UNCOUNTED_FORWARD_RETRY_MS), UNREAD_FORWARD_MAX_WAIT_MS);
		const isGivenUp = runAt - since > HELD_FORWARD_MAX_AGE_MS;
		logEvent(
			isGivenUp ? 'postbox.forward.dropped' : 'postbox.forward.held',
			{
				outcome: isGivenUp ? 'dropped' : 'held',
				detail: {
					mailbox: redactEmailAddress(args.mailboxAddress),
					reason: 'not_read',
					error: err instanceof Error ? err.message : String(err),
				},
			},
			isGivenUp ? 'error' : 'warn'
		);
		if (!isGivenUp) return [{ runAt, heldForwards: { ...held, since } }];
		failed.push(
			...(held?.targets ?? []).map((target) => ({ target, reason: 'unavailable' }) as const)
		);
		await fileFailures();
		return [];
	}
	if (!loaded) return [];
	const { targets, message } = loaded;
	const attempt = held?.attempt ?? 0;
	// Read once for all targets, and only when one of them may be sent to.
	let loading: Promise<ForwardContent> | undefined;
	const loadContent = (config: MtaConfig) =>
		(loading ??= loadForwardContent(ctx, config, message, args, attempt >= LAST_RETRIED_ATTEMPT));
	const overLimit: string[] = [];
	const notTaken: string[] = [];
	let limitRetryAt: number | undefined;
	let heldReason: 'mailbox_limit' | 'not_counted' = 'mailbox_limit';
	let mtaDelayMs = 0;
	for (const target of targets) {
		if (limitRetryAt !== undefined) {
			overLimit.push(target.toLowerCase());
			continue;
		}
		if (held?.attempt === undefined) {
			// checkpoint: each forward is counted right before it is posted, so a
			// run that dies here has counted at most one that did not leave.
			const charged = await ctx
				.runMutation(internal.mail.sendingLimit.charge, {
					mailboxId: args.mailboxId,
					recipientCount: 1,
				})
				.catch(() => {
					heldReason = 'not_counted';
					return { ok: false as const, retryAt: Date.now() + UNCOUNTED_FORWARD_RETRY_MS };
				});
			if (!charged) break;
			if (!charged.ok) {
				limitRetryAt = charged.retryAt;
				overLimit.push(target.toLowerCase());
				continue;
			}
		}
		const correlationId = mintCorrelationId('fwd');
		const detail = {
			mailbox: redactEmailAddress(args.mailboxAddress),
			target: redactEmailAddress(target),
		};
		let refusal: MtaPostRefusal | null;
		try {
			if (!mta) throw new Error('no mail server is configured');
			const requireDkimSignature = await isDkimSignatureRequired();
			const content = await loadContent(mta);
			refusal = await forwardToTarget(
				mta,
				{ ...args, content, since, requireDkimSignature },
				target,
				correlationId
			);
			if (!refusal) {
				const { omitted, files } = content;
				logEvent('postbox.forward.sent', {
					correlationId,
					outcome: 'sent',
					detail: { ...detail, files: files.length, omitted },
				});
				continue;
			}
		} catch (err) {
			refusal = { status: null, detail: err instanceof Error ? err.message : String(err) };
		}
		// The waits of a personal message, then its longest one until the age limit.
		const plan = decideAfterPostRefusal({
			...refusal,
			attempt: Math.min(attempt, LAST_RETRIED_ATTEMPT),
		});
		const isRetried =
			plan.kind === 'retry' && Date.now() + plan.delayMs - since <= HELD_FORWARD_MAX_AGE_MS;
		logEvent(
			isRetried ? 'postbox.forward.waiting' : 'postbox.forward.failed',
			{
				correlationId,
				outcome: isRetried ? 'waiting' : 'failed',
				detail: { ...detail, status: refusal.status, error: refusal.detail, attempt },
			},
			isRetried ? 'warn' : 'error'
		);
		if (isRetried) {
			notTaken.push(target.toLowerCase());
			mtaDelayMs = plan.delayMs;
		} else if (plan.kind === 'retry') {
			failed.push({ target, reason: 'unavailable' });
		} else {
			failed.push({ target, reason: 'refused', detail: refusalSentence(refusal) });
		}
	}

	const waiting: Array<{ runAt: number; heldForwards: HeldForwards }> = [];
	if (notTaken.length > 0) {
		waiting.push({
			runAt: Date.now() + mtaDelayMs,
			heldForwards: { targets: notTaken, since, attempt: attempt + 1 },
		});
	}
	if (limitRetryAt !== undefined) {
		const isGivenUp = limitRetryAt - since > HELD_FORWARD_MAX_AGE_MS;
		logEvent(
			isGivenUp ? 'postbox.forward.dropped' : 'postbox.forward.held',
			{
				outcome: isGivenUp ? 'dropped' : 'held',
				detail: {
					mailbox: redactEmailAddress(args.mailboxAddress),
					targets: overLimit.length,
					reason: heldReason,
				},
			},
			'warn'
		);
		if (isGivenUp) {
			const reason = heldReason === 'mailbox_limit' ? 'limit' : 'unavailable';
			failed.push(...overLimit.map((target) => ({ target, reason }) as const));
		} else {
			waiting.push({
				runAt: limitRetryAt + Math.floor(Math.random() * HELD_FORWARD_SPREAD_MS),
				heldForwards: { targets: overLimit, since },
			});
		}
	}
	await fileFailures();
	return waiting;
}
