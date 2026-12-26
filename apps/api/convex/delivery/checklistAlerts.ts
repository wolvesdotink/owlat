'use node';

import { createHash } from 'node:crypto';
import { v } from 'convex/values';
import type { DeliverabilityAlertAdminRecipient } from '@owlat/shared';
import { internal } from '../_generated/api';
import { internalAction, type ActionCtx } from '../_generated/server';
import { getOptional } from '../lib/env';
import { EmailErrorCode } from '../lib/sendProviders';
import { SYSTEM_SENDER_NOT_CONFIGURED_MESSAGE, systemSenderAddress } from '../lib/systemSender';
import {
	systemMailRetryDisposition,
	type SystemMailAttemptOutcome,
	type SystemMailRetryDisposition,
} from '../lib/systemMailOutcome';

import { inlineText, paragraphsEmail, type SystemEmailContent } from '../lib/systemEmails';
import { alertEmailCopy } from './alertEmailCopy';
import { loadDeliverabilityAlertAdminRecipients } from './checklistAlertAudience';

export { loadDeliverabilityAlertAdminRecipients };

export const REGRESSION_EMAIL_RETRY_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000] as const;

type RegressionEmailResult = {
	sent: boolean;
	reason?:
		| 'not_pending'
		| 'no_admin_recipient'
		| 'delivery_in_progress'
		| 'retry_scheduled'
		| 'delivery_failed';
};

export function regressionEmailRetryDelay(attempt: number): number | null {
	return REGRESSION_EMAIL_RETRY_DELAYS_MS[attempt] ?? null;
}

type RegressionEmailArgs = {
	organizationId: string;
	identity: string;
};

type RegressionEmailPayload = {
	to: string;
	from: string;
	subject: string;
	content: SystemEmailContent;
	idempotencyKey: string;
};

export type RegressionEmailDependencies = {
	loadRecipients: (
		ctx: ActionCtx,
		organizationId: string
	) => Promise<DeliverabilityAlertAdminRecipient[]>;
	/** Each recipient's interface language; one left out reads as English. */
	loadLocales: (ctx: ActionCtx, userIds: string[]) => Promise<Map<string, string>>;
	sendEmail: (ctx: ActionCtx, payload: RegressionEmailPayload) => Promise<SystemMailAttemptOutcome>;
	boundaryFailureRetryDisposition: (payload: RegressionEmailPayload) => SystemMailRetryDisposition;
	now: () => number;
	randomId: () => string;
};

const regressionEmailDependencies: RegressionEmailDependencies = {
	loadRecipients: loadDeliverabilityAlertAdminRecipients,
	loadLocales: loadRecipientLocales,
	sendEmail: (ctx, payload) =>
		ctx.runAction(internal.maintenance.systemMail.trySendSystemEmail, payload),
	boundaryFailureRetryDisposition: (payload) =>
		systemMailRetryDisposition(
			getOptional('EMAIL_PROVIDER'),
			payload.idempotencyKey,
			EmailErrorCode.AMBIGUOUS_TIMEOUT
		),
	now: Date.now,
	randomId: () => crypto.randomUUID(),
};

/** `userProfiles.locale` for each of these accounts, for a Node action that has no `ctx.db`. */
export async function loadRecipientLocales(
	ctx: ActionCtx,
	userIds: string[]
): Promise<Map<string, string>> {
	const rows = await ctx.runQuery(internal.auth.userProfiles.localesOf, { authUserIds: userIds });
	return new Map(rows.map((row) => [row.authUserId, row.locale]));
}

/**
 * The regression alert email. It may travel through the server the alert is
 * about, so it names the channels that do not: whoever reads it learns where
 * to look when it is late.
 */
export function regressionEmail(
	message: string,
	locale: string | undefined
): { subject: string; content: SystemEmailContent } {
	const copy = alertEmailCopy(locale);
	return {
		subject: copy.regressionSubject,
		content: paragraphsEmail(copy.regressionSubject, locale, [
			copy.regressionIntro,
			inlineText(message),
			copy.regressionOpen,
			copy.otherChannels,
		]),
	};
}

function recipientIdempotencyKey(
	organizationId: string,
	identity: string,
	userId: string,
	email: string
): string {
	return `deliverability-alert-${createHash('sha256')
		.update(
			`${organizationId.length}:${organizationId}|${identity.length}:${identity}|${userId.length}:${userId}|${email}`
		)
		.digest('hex')}`;
}

function retryAtForFailure(
	attemptCount: number,
	now: number,
	retryDisposition: SystemMailRetryDisposition
): number | undefined {
	if (retryDisposition !== 'safe_to_retry') return undefined;
	const delay = regressionEmailRetryDelay(attemptCount - 1);
	return delay === null ? undefined : now + delay;
}

async function attemptRegressionEmail(
	ctx: ActionCtx,
	payload: RegressionEmailPayload,
	dependencies: RegressionEmailDependencies
): Promise<SystemMailAttemptOutcome> {
	try {
		return await dependencies.sendEmail(ctx, payload);
	} catch (error) {
		return {
			status: 'failed',
			provider: null,
			errorCode: EmailErrorCode.AMBIGUOUS_TIMEOUT,
			errorMessage:
				error instanceof Error ? error.message : 'System mail action failed without a receipt',
			retryDisposition: dependencies.boundaryFailureRetryDisposition(payload),
		};
	}
}

export async function deliverRegressionEmailHandler(
	ctx: ActionCtx,
	args: RegressionEmailArgs,
	dependencies: RegressionEmailDependencies = regressionEmailDependencies
): Promise<RegressionEmailResult> {
	const alert = (await ctx.runQuery(internal.delivery.checklistAlertState.getPending, {
		organizationId: args.organizationId,
		identity: args.identity,
	})) as { emailDirectoryAttemptCount?: number } | null;
	if (!alert) return { sent: false, reason: 'not_pending' };

	let currentRecipients: DeliverabilityAlertAdminRecipient[];
	try {
		currentRecipients = await dependencies.loadRecipients(ctx, args.organizationId);
	} catch {
		const now = dependencies.now();
		const delay = regressionEmailRetryDelay(alert.emailDirectoryAttemptCount ?? 0);
		const deferred = await ctx.runMutation(
			internal.delivery.checklistAlertState.deferRecipientDirectory,
			{
				organizationId: args.organizationId,
				identity: args.identity,
				now,
				...(delay === null ? {} : { retryAt: now + delay }),
			}
		);
		return deferred.retryScheduled
			? { sent: false, reason: 'retry_scheduled' }
			: { sent: deferred.state === 'sent', reason: 'delivery_failed' };
	}

	// Read before the claim below: a failed lookup must not strand claimed
	// recipients, and it costs them only the language, never the email.
	const locales = await dependencies
		.loadLocales(
			ctx,
			currentRecipients.map((recipient) => recipient.userId)
		)
		.catch(() => new Map<string, string>());

	const attemptToken = dependencies.randomId();
	// checkpoint: claims the recipients before the irreversible sends; the claim
	// schedules expireRecipientAttempts, which settles a claim a crash strands as
	// outcome unknown rather than mailing that admin a second time.
	const prepared = await ctx.runMutation(
		internal.delivery.checklistAlertState.prepareRecipientAttempts,
		{
			organizationId: args.organizationId,
			identity: args.identity,
			recipients: currentRecipients,
			attemptToken,
			now: dependencies.now(),
		}
	);
	if (!prepared) return { sent: false, reason: 'not_pending' };
	if (prepared.claims.length === 0) {
		if (prepared.state === 'sent') return { sent: true };
		return {
			sent: false,
			reason: prepared.state === 'pending' ? 'delivery_in_progress' : 'no_admin_recipient',
		};
	}

	const fromEmail = systemSenderAddress();
	const deliveries = await Promise.all(
		prepared.claims.map((claim): Promise<SystemMailAttemptOutcome> => {
			// No sender is a configuration failure, the same terminal outcome the
			// transport reports when none is configured, so the claim settles as
			// failed instead of waiting on a retry that cannot succeed.
			if (!fromEmail) {
				return Promise.resolve({
					status: 'failed',
					provider: null,
					errorCode: 'CONFIGURATION',
					errorMessage: SYSTEM_SENDER_NOT_CONFIGURED_MESSAGE,
					retryDisposition: 'terminal',
				});
			}
			const payload = {
				to: claim.email,
				from: `Owlat <${fromEmail}>`,
				...regressionEmail(prepared.message, locales.get(claim.userId)),
				idempotencyKey: recipientIdempotencyKey(
					args.organizationId,
					args.identity,
					claim.userId,
					claim.email
				),
			};
			return attemptRegressionEmail(ctx, payload, dependencies);
		})
	);
	const completedAt = dependencies.now();
	const results = prepared.claims.map((claim, index) => {
		const delivery = deliveries[index]!;
		const isSuccess = delivery.status === 'accepted';
		const retryAt = isSuccess
			? undefined
			: retryAtForFailure(claim.attemptCount, completedAt, delivery.retryDisposition);
		return {
			userId: claim.userId,
			isSuccess,
			...(retryAt === undefined ? {} : { retryAt }),
		};
	});
	const completion = await ctx.runMutation(
		internal.delivery.checklistAlertState.completeRecipientAttempts,
		{
			organizationId: args.organizationId,
			identity: args.identity,
			attemptToken,
			results,
			now: completedAt,
		}
	);
	const sent = results.some((result) => result.isSuccess) || completion.state === 'sent';
	if (completion.retryScheduled) return { sent, reason: 'retry_scheduled' };
	return completion.state === 'sent' ? { sent: true } : { sent: false, reason: 'delivery_failed' };
}

export const deliverRegressionEmail = internalAction({
	args: {
		organizationId: v.string(),
		identity: v.string(),
	},
	handler: (ctx, args): Promise<RegressionEmailResult> => deliverRegressionEmailHandler(ctx, args),
});
