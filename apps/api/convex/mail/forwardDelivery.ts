'use node';

/**
 * Forwards a delivered message to the mailbox's forwarding targets, as far as
 * its sending limit allows. The step before the vacation reply in
 * `deliveryHooks.ts`.
 */

import sanitizeHtml from 'sanitize-html';
import { POSTBOX_SANITIZE_CONFIG } from '@owlat/shared/postboxSanitize';
import { correlationHeader, mintCorrelationId } from '@owlat/shared/correlation';
import { redactEmailAddress } from '@owlat/shared/logRedaction';
import type { MtaSendRequest } from '@owlat/mta-protocol/send';
import type { ActionCtx } from '../_generated/server';
import type { Id } from '../_generated/dataModel';
import { internal } from '../_generated/api';
import { logEvent } from '../lib/runtimeLog';
import { FETCH_TIMEOUTS, fetchWithTimeout } from '../lib/fetchWithTimeout';

/**
 * Sanitize inbound HTML before re-emitting it through our outbound MTA.
 * The forwarded message ships out under the user's domain and may be
 * DKIM-signed by the MTA, which would launder the original sender's
 * phishing/XSS payload through the user's reputation. We re-run the
 * Postbox allowlist over the body to strip script tags, event handlers,
 * meta-refresh, base href, etc.
 */
function sanitizeForwardedHtml(html: string): string {
	return sanitizeHtml(html, POSTBOX_SANITIZE_CONFIG);
}

/**
 * Re-emit a delivered message to a forwarding target via the outbound MTA.
 *
 * Exported for unit testing: the forward re-originates under the mailbox's own
 * domain (so the outbound DKIM/SPF check passes) and therefore must carry the
 * original sender in Reply-To, or replies would land on the forwarding mailbox
 * instead of the person who actually wrote the message.
 */
export async function forwardToTarget(
	mta: { baseUrl: string; apiKey: string },
	args: {
		mailboxId: string;
		mailboxAddress: string;
		fromAddress: string;
		subject: string;
		bodyText?: string;
		bodyHtml?: string;
		/** The mailbox's domain is registered with the MTA: hold rather than send unsigned. */
		requireDkimSignature?: boolean;
	},
	target: string,
	correlationId?: string
): Promise<void> {
	const selfLower = args.mailboxAddress.toLowerCase();
	// Same intake budget as a Postbox send: a hung MTA would otherwise hold the
	// hook action, and every later forwarding target behind it, until the runtime
	// kills it.
	await fetchWithTimeout(
		`${mta.baseUrl}/send/postbox`,
		{
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Authorization: `Bearer ${mta.apiKey}`,
				...correlationHeader(correlationId, 'fwd'),
			},
			// Typed against the wire's one declaration: this is the same
			// `/send/postbox` body `mail/outbound.ts` posts, and `allowedFromAddresses`
			// is the field the MTA enforces From ownership with — a rename that left
			// this literal behind would refuse every forward with a 403.
			body: JSON.stringify({
				messageId: `pb-fwd-${args.mailboxId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
				from: args.mailboxAddress,
				// Re-originating under the mailbox's domain (so DKIM/SPF pass on the
				// outbound hop) drops the original sender from the From line. Point
				// Reply-To at the original sender so a reply reaches them, not the
				// forwarder. A non-ARC remail: legitimate, but it must preserve the
				// original sender's reply context (RFC 7960).
				replyTo: args.fromAddress,
				to: target,
				subject: `Fwd: ${args.subject}`,
				html: args.bodyHtml
					? sanitizeForwardedHtml(args.bodyHtml)
					: `<pre>${(args.bodyText ?? '').replace(/</g, '&lt;')}</pre>`,
				text: args.bodyText,
				headers: {
					'X-Owlat-Forwarded': args.mailboxAddress,
					'X-Owlat-Forwarded-From': args.fromAddress,
					'Auto-Submitted': 'auto-forwarded',
				},
				ipPool: 'transactional',
				organizationId: 'postbox',
				dkimDomain: selfLower.split('@')[1] ?? 'localhost',
				...(args.requireDkimSignature ? { requireDkimSignature: true } : {}),
				allowedFromAddresses: [args.mailboxAddress.toLowerCase()],
			} satisfies MtaSendRequest),
		},
		FETCH_TIMEOUTS.mtaIntake
	);
}

/**
 * How long a forward waits for its mailbox to have room under the sending
 * limit. The message itself stays in the mailbox either way.
 */
const HELD_FORWARD_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;

/** How soon a forward is tried again when it could not be counted. */
const UNCOUNTED_FORWARD_RETRY_MS = 60 * 1000;

/**
 * Held forwards of one mailbox all wait for the same moment and write the same
 * counters, so their runs are spread out to keep them from conflicting.
 */
const HELD_FORWARD_SPREAD_MS = 5 * 60 * 1000;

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

/**
 * Forward a delivered message to every target its mailbox still has room for
 * under the sending limit. Returns the rest with the moment to try them again,
 * or null when nothing is left to do.
 */
export async function sendForwards(
	ctx: ActionCtx,
	mta: { baseUrl: string; apiKey: string },
	args: Parameters<typeof forwardToTarget>[1] & {
		mailboxId: Id<'mailboxes'>;
		filterForwardTo?: string[];
		heldForwards?: { targets: string[]; since: number };
	},
	isDkimSignatureRequired: () => Promise<boolean>
): Promise<{ runAt: number; heldForwards: { targets: string[]; since: number } } | null> {
	const forwarding = await ctx.runQuery(internal.mail.forwarding.internalListForMailbox, {
		mailboxId: args.mailboxId,
	});
	const held = args.heldForwards;
	const targets = forwardTargets({
		candidates: [
			...forwarding.filter((r) => r.isEnabled).map((r) => r.forwardTo),
			...(args.filterForwardTo ?? []),
		],
		mailboxAddress: args.mailboxAddress,
		heldTargets: held?.targets,
	});
	const heldTargets: string[] = [];
	let retryAt: number | undefined;
	let heldReason = 'mailbox_limit';
	for (const target of targets) {
		if (retryAt !== undefined) {
			heldTargets.push(target.toLowerCase());
			continue;
		}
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
		if (!charged) return null;
		if (!charged.ok) {
			retryAt = charged.retryAt;
			heldTargets.push(target.toLowerCase());
			continue;
		}
		const correlationId = mintCorrelationId('fwd');
		try {
			await forwardToTarget(
				mta,
				{ ...args, requireDkimSignature: await isDkimSignatureRequired() },
				target,
				correlationId
			);
			logEvent('postbox.forward.sent', {
				correlationId,
				outcome: 'sent',
				detail: {
					mailbox: redactEmailAddress(args.mailboxAddress),
					target: redactEmailAddress(target),
				},
			});
		} catch (err) {
			logEvent(
				'postbox.forward.failed',
				{
					correlationId,
					outcome: 'failed',
					detail: { error: err instanceof Error ? err.message : String(err) },
				},
				'error'
			);
		}
	}
	if (retryAt === undefined) return null;

	const since = held?.since ?? Date.now();
	const isGivenUp = retryAt - since > HELD_FORWARD_MAX_AGE_MS;
	logEvent(
		isGivenUp ? 'postbox.forward.dropped' : 'postbox.forward.held',
		{
			outcome: isGivenUp ? 'dropped' : 'held',
			detail: {
				mailbox: redactEmailAddress(args.mailboxAddress),
				targets: heldTargets.length,
				reason: heldReason,
			},
		},
		'warn'
	);
	if (isGivenUp) return null;
	return {
		runAt: retryAt + Math.floor(Math.random() * HELD_FORWARD_SPREAD_MS),
		heldForwards: { targets: heldTargets, since },
	};
}
