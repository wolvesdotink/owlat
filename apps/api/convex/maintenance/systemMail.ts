'use node';

import { v } from 'convex/values';
import { redactEmailAddress } from '@owlat/shared/logRedaction';
import { nextDelay, type RetryPolicy } from '@owlat/shared/retryPolicy';
import { internal } from '../_generated/api';
import { internalAction, type ActionCtx } from '../_generated/server';
import { getOptional } from '../lib/env';
import { logWarn } from '../lib/runtimeLog';
import {
	EmailErrorCode,
	buildSystemMailExtrasFor,
	isSendProviderKind,
	type SendProviderKind,
} from '../lib/sendProviders';
import { sendProviderDispatch } from '../lib/sendProviders/dispatch';
import { defaultSendTransportId } from '../lib/sendProviders/transports';
import { recordSendResponseRefusal } from '../webhooks/providerSuppression';
import { systemEmailContentValidator, type SystemEmailContent } from '../lib/systemEmails';
import { renderSystemEmail } from '../lib/systemEmailRender';
import {
	systemMailRetryDisposition,
	type SystemMailAttemptOutcome,
	type SystemMailFailureCode,
} from '../lib/systemMailOutcome';

/**
 * Single transport for every system / auth / DOI email (password reset,
 * invitation, account-deletion, double opt-in, email-change).
 *
 * Routes through the configured delivery provider so a Resend/SES deployment does
 * NOT need the built-in MTA running just to send auth mail — the prerequisite
 * that lets the MTA become an opt-in service (see the `mta` docker profile).
 * EVERY kind takes one path through the shared `sendProviderDispatch`, and this
 * module names none of them: the per-send knobs come from `buildSystemMailExtras`
 * on the provider module (folding this file's `provider === 'mta'` arm and
 * `provider === 'resend'` ternary into the same contract the governed boundary
 * uses). The MTA's adapter still supplies ipPool 'transactional' plus the system
 * intake scope and still defaults dkimDomain to the from-domain, and its messageId
 * is the caller's key or one minted per call.
 *
 * Fail-closed: if no provider is configured the action throws — a deployment
 * that uses email-based auth must configure a transport. RFC 3834 §5: these are
 * machine-generated, so every path carries `Auto-Submitted: auto-generated` to
 * suppress auto-responders and break mail loops.
 *
 * Runs as a `'use node'` action — matching the other send actions
 * (`delivery/worker.ts`, `campaigns/testSend.ts`) so the SES adapter's AWS SDK
 * runs in the Node runtime it's designed for. Callers (default-runtime actions
 * and the BetterAuth hooks, all of which have an ActionCtx) reach it via
 * `ctx.runAction(internal.maintenance.systemMail.sendSystemEmail, …)`.
 */
export const systemMailArgs = {
	to: v.string(),
	from: v.string(),
	subject: v.string(),
	/** What the mail says; its HTML and text part are rendered here. */
	content: systemEmailContentValidator,
	idempotencyKey: v.optional(v.string()),
	replyTo: v.optional(v.string()),
	// Small files a system message carries (a booking's `.ics` invite).
	attachments: v.optional(
		v.array(
			v.object({
				filename: v.string(),
				contentType: v.string(),
				contentBase64: v.string(),
			})
		)
	),
};

type SystemMailArgs = {
	to: string;
	from: string;
	subject: string;
	content: SystemEmailContent;
	idempotencyKey?: string;
	replyTo?: string;
	attachments?: { filename: string; contentType: string; contentBase64: string }[];
	/** When the mail's link stops working. The mail server gives up shortly before. */
	linkExpiresAt?: number;
};

function failedAttempt(
	provider: SendProviderKind | null,
	args: SystemMailArgs,
	errorCode: SystemMailFailureCode,
	errorMessage: string
): SystemMailAttemptOutcome {
	return {
		status: 'failed',
		provider,
		errorCode,
		errorMessage,
		retryDisposition: systemMailRetryDisposition(
			provider ?? undefined,
			args.idempotencyKey,
			errorCode
		),
	};
}

export async function attemptSystemEmail(
	ctx: ActionCtx,
	args: SystemMailArgs
): Promise<SystemMailAttemptOutcome> {
	const configuredProvider = getOptional('EMAIL_PROVIDER');
	const provider = isSendProviderKind(configuredProvider) ? configuredProvider : null;
	let providerReady: boolean;
	try {
		providerReady = await ctx.runQuery(
			internal.lib.sendProviders.capability.environmentSendProviderReady,
			{}
		);
	} catch (error) {
		return failedAttempt(
			provider,
			args,
			EmailErrorCode.SERVER_ERROR,
			error instanceof Error ? error.message : 'System mail readiness check failed'
		);
	}
	if (!provider || !providerReady) {
		return failedAttempt(
			provider,
			args,
			'CONFIGURATION',
			'No system email transport configured: set EMAIL_PROVIDER to a registered transport and configure its requirements. System/auth emails (password reset, invitations, double opt-in) require a transport.'
		);
	}

	try {
		// ONE dispatch for every kind — built-in (mta / ses / resend / smtp /
		// mandrill) or plugin-contributed — carrying the RFC 3834 anti-loop header
		// and whatever per-send knobs the PROVIDER asks for.
		//
		// Keep provider names out of this call, as the governed boundary does: a
		// per-kind arm here (an inline MTA payload, a Resend dedup header) would be
		// a send path every new kind has to edit to be allowed any knob at all. The
		// facts go in, the module decides what to make of them.
		const dispatched = await sendProviderDispatch(
			ctx,
			defaultSendTransportId(provider),
			{
				to: args.to,
				from: args.from,
				subject: args.subject,
				...renderSystemEmail(args.content),
				...(args.replyTo ? { replyTo: args.replyTo } : {}),
				headers: { 'Auto-Submitted': 'auto-generated' },
				...(args.attachments?.length
					? {
							attachments: args.attachments.map((attachment) => ({
								filename: attachment.filename,
								contentType: attachment.contentType,
								content: new Uint8Array(Buffer.from(attachment.contentBase64, 'base64')),
							})),
						}
					: {}),
			},
			// One key for every attempt of this call, also when the caller has none:
			// the retry loop repeats an open outcome only under a key. The caller
			// never sees a minted one, so `failedAttempt` judges its own key.
			buildSystemMailExtrasFor(provider, {
				idempotencyKey: args.idempotencyKey ?? crypto.randomUUID(),
				...(args.linkExpiresAt === undefined
					? {}
					: { deliverBy: args.linkExpiresAt - LINK_MIN_REMAINING_MS }),
			})
		);
		if (!dispatched.result.success) {
			// Auth, double opt-in and test mail refused off the provider's reject
			// list: the same fact a campaign refusal is, mirrored the same way
			// before the failure is reported. Never throws.
			await recordSendResponseRefusal(ctx, {
				result: dispatched.result,
				providerType: dispatched.providerType,
				recipient: args.to,
			});
			return failedAttempt(
				provider,
				args,
				dispatched.result.errorCode,
				dispatched.result.errorMessage
			);
		}
		return {
			status: 'accepted',
			provider: dispatched.providerType,
			providerMessageId: dispatched.result.id,
			latencyMs: dispatched.latencyMs,
			attempts: dispatched.attempts,
		};
	} catch (error) {
		return failedAttempt(
			provider,
			args,
			EmailErrorCode.AMBIGUOUS_TIMEOUT,
			error instanceof Error ? error.message : 'System mail action failed without a receipt'
		);
	}
}

export const trySendSystemEmail = internalAction({
	args: systemMailArgs,
	handler: attemptSystemEmail,
});

export const sendSystemEmail = internalAction({
	args: { ...systemMailArgs, linkExpiresAt: v.optional(v.number()) },
	handler: sendSystemEmailOrThrow,
});

/** The body of `sendSystemEmail`: `attemptSystemEmail`, throwing on a failed attempt. */
export async function sendSystemEmailOrThrow(ctx: ActionCtx, args: SystemMailArgs) {
	const outcome = await attemptSystemEmail(ctx, args);
	if (outcome.status === 'failed') throw systemMailError(outcome);
	return outcome;
}

function systemMailError(outcome: Extract<SystemMailAttemptOutcome, { status: 'failed' }>): Error {
	return new Error(
		outcome.provider
			? `System email send failed via ${outcome.provider} (${outcome.errorCode}): ${outcome.errorMessage}`
			: outcome.errorMessage
	);
}

/**
 * The waits double up to a sixth of the time left, and at least ten minutes. A
 * link that works for days would otherwise be tried every ten minutes for days.
 */
function linkMailRetry(remainingMs: number): RetryPolicy {
	return { baseMs: 60_000, factor: 2, capMs: Math.max(10 * 60_000, remainingMs / 6) };
}

/** A link with less time left than this is not sent or delivered: the reader could hardly use it. */
const LINK_MIN_REMAINING_MS = 10 * 60_000;

export const linkMailArgs = {
	...systemMailArgs,
	idempotencyKey: v.string(),
	expiresAt: v.number(),
	/** The invitation the mail is for: no later try once it is settled or was sent again. */
	invitation: v.optional(v.object({ id: v.string(), sentAt: v.number() })),
	/** The double opt-in token the mail carries: no later try once nobody waits for it. */
	confirmationToken: v.optional(v.string()),
	/** Runs before this one; the caller leaves it out. */
	attempt: v.optional(v.number()),
};

/**
 * Send a mail whose link expires, and keep trying while the transport refuses it
 * and the link has time left. The person who asked is told to check their inbox
 * and hears of no error, so a mail given up on is one they wait for in vain.
 * Only an invitation keeps the failure, for the admins who see it as pending.
 *
 * All runs carry the caller's one key and only a failure that is safe to repeat
 * is repeated, so one call delivers at most one mail. The caller charges the
 * recipient's allowance before the call, which therefore also covers every retry.
 */
export const sendLinkEmail = internalAction({
	args: linkMailArgs,
	handler: async (ctx, args): Promise<null> => {
		const { expiresAt, invitation, confirmationToken, attempt = 0, ...mail } = args;
		const latestStart = expiresAt - LINK_MIN_REMAINING_MS;
		if (attempt > 0 && Date.now() > latestStart) {
			logWarn(
				`[SystemMail] gave up on a mail to ${redactEmailAddress(mail.to)}: its link is about to expire`
			);
			return null;
		}
		if (
			attempt > 0 &&
			invitation &&
			!(await ctx.runQuery(internal.auth.invitationResend.isMailStillWanted, invitation))
		) {
			return null;
		}
		if (
			attempt > 0 &&
			confirmationToken !== undefined &&
			!(await ctx.runQuery(internal.contacts.confirmationEmailQueries.isMailStillWanted, {
				email: mail.to,
				token: confirmationToken,
			}))
		) {
			return null;
		}
		const outcome = await attemptSystemEmail(ctx, { ...mail, linkExpiresAt: expiresAt });
		if (outcome.status === 'accepted') return null;

		const delayMs = Math.round(nextDelay(linkMailRetry(latestStart - Date.now()), attempt));
		if (outcome.retryDisposition === 'terminal' || Date.now() + delayMs > latestStart) {
			if (invitation) {
				await ctx.runMutation(internal.auth.invitationResend.recordMailFailure, {
					...invitation,
					errorCode: outcome.errorCode,
				});
			}
			throw systemMailError(outcome);
		}
		await ctx.scheduler.runAfter(delayMs, internal.maintenance.systemMail.sendLinkEmail, {
			...args,
			attempt: attempt + 1,
		});
		logWarn(
			`[SystemMail] a mail to ${redactEmailAddress(mail.to)} was refused (${outcome.errorCode}); next try in ${Math.round(delayMs / 60_000)} min`
		);
		return null;
	},
});
