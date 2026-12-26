import { v } from 'convex/values';
import { DELIVERABILITY_CHECKLIST } from '@owlat/shared/deliverabilityChecklistCatalog';
import {
	DELIVERABILITY_DIAGNOSTIC_LENGTH,
	DELIVERABILITY_OBSERVED_VALUE_LENGTH,
	DELIVERABILITY_OBSERVED_VALUE_LIMIT,
	sanitizeDeliverabilityText,
} from '@owlat/shared/deliverabilityDiagnostics';
import type {
	DeliverabilityCheckId,
	DeliverabilityChecklistStatus,
} from '@owlat/shared/deliverabilityChecklist';
import { internal } from '../_generated/api';
import type { MutationCtx } from '../_generated/server';
import { internalMutation } from '../lib/writeFence';
import type { Id } from '../_generated/dataModel';
import { deliverabilityStatusValidator } from '../lib/convexValidators';
import { literalUnion } from '../lib/literalUnion';
import { CURRENT_DELIVERABILITY_OBSERVED_VALUES_VERSION } from '../lib/constants';
import { DEPLOYMENT_CHECK_IDS, checklistTraits } from './checklistTraits';
import { resolveOpenItemAlerts } from './checklistAlertResolution';
import { isEmailOnAffectedTransport, scheduleAlertWebhook } from './checklistAlertChannelLedger';
import {
	isChecklistItemApplicable,
	loadDeliverabilitySendPaths,
	retireInapplicableCheck,
} from './checklistApplicability';
import { ipv6SendingAddresses, isIpv6CheckId } from './checklistIpv6';
import { scheduleMarketingNotice } from '../marketing/noticeEvents';

const LEASE_MS = 2 * 60_000;
const SCHEDULED_RETRY_GRACE_MS = 60_000;
export const DNS_RETRY_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000] as const;

export function nextDnsRetry(
	retryIndex: number,
	status: DeliverabilityChecklistStatus,
	isDnsBacked: boolean,
	validator?: string
): { delayMs: number; retryIndex: number } | null {
	const retryableDns = status === 'pending-dns' && isDnsBacked;
	const retryableValidator = status === 'warn' && validator === 'checklist.orchestrator';
	if (!retryableDns && !retryableValidator) return null;
	if (retryIndex >= DNS_RETRY_DELAYS_MS.length) return null;
	const delayIndex = Math.max(0, Math.min(retryIndex, DNS_RETRY_DELAYS_MS.length - 1));
	return {
		delayMs: DNS_RETRY_DELAYS_MS[delayIndex]!,
		retryIndex: Math.min(retryIndex + 1, DNS_RETRY_DELAYS_MS.length),
	};
}

export const deliverabilityCheckIdValidator = literalUnion(
	DELIVERABILITY_CHECKLIST.map((item) => item.id)
);

export function deliverabilityTargetKey(organizationId: string, domainId?: Id<'domains'>): string {
	return domainId
		? `${organizationId.length}:${organizationId}|domain:${domainId}`
		: `${organizationId.length}:${organizationId}|deployment`;
}

function boundedDiagnostic(value: string): string {
	return sanitizeDeliverabilityText(value).slice(0, DELIVERABILITY_DIAGNOSTIC_LENGTH);
}

export function boundedObservedValues(values: readonly string[]): string[] {
	const truncated =
		values.length > DELIVERABILITY_OBSERVED_VALUE_LIMIT
			? values.length - (DELIVERABILITY_OBSERVED_VALUE_LIMIT - 1)
			: 0;
	const retained =
		truncated > 0 ? values.slice(0, DELIVERABILITY_OBSERVED_VALUE_LIMIT - 1) : values;
	const bounded = retained.map((value) =>
		boundedDiagnostic(value).slice(0, DELIVERABILITY_OBSERVED_VALUE_LENGTH)
	);
	return truncated > 0 ? [...bounded, `truncated-observations=${truncated}`] : bounded;
}

export const claimVerification = internalMutation({
	args: {
		organizationId: v.string(),
		itemId: deliverabilityCheckIdValidator,
		domainId: v.optional(v.id('domains')),
		attemptId: v.string(),
		leaseToken: v.string(),
		now: v.number(),
		expectedGeneration: v.optional(v.number()),
		preserveScheduledRetry: v.optional(v.boolean()),
	},
	handler: async (ctx, args) => {
		const definition = DELIVERABILITY_CHECKLIST.find((item) => item.id === args.itemId);
		if (!definition) throw new Error('Unknown deliverability checklist item');
		if ((checklistTraits(definition.id).scope === 'domain') !== Boolean(args.domainId)) {
			throw new Error('Checklist scope does not match the requested target');
		}
		if (args.domainId && !(await ctx.db.get(args.domainId))) {
			throw new Error('Sending domain not found');
		}

		const targetKey = deliverabilityTargetKey(args.organizationId, args.domainId);
		if (!isChecklistItemApplicable(args.itemId, await loadDeliverabilitySendPaths(ctx))) {
			await retireInapplicableCheck(ctx, { ...args, targetKey });
			return { claimed: false as const, reason: 'not_applicable' as const };
		}
		const existing = await ctx.db
			.query('deliverabilityVerificationState')
			.withIndex('by_org_target_item', (q) =>
				q
					.eq('organizationId', args.organizationId)
					.eq('targetKey', targetKey)
					.eq('itemId', args.itemId)
			)
			.unique();
		if (
			args.expectedGeneration === undefined &&
			args.preserveScheduledRetry === true &&
			existing?.nextCheckAt !== undefined &&
			existing.nextCheckAt >= args.now - SCHEDULED_RETRY_GRACE_MS
		) {
			return {
				claimed: false as const,
				reason: 'scheduled_retry' as const,
				nextCheckAt: existing.nextCheckAt,
			};
		}
		if (args.expectedGeneration !== undefined) {
			if (
				!existing ||
				existing.generation !== args.expectedGeneration ||
				existing.nextCheckAt === undefined ||
				existing.nextCheckAt > args.now
			) {
				return { claimed: false as const, reason: 'stale_retry' as const };
			}
			if (existing.leaseExpiresAt > args.now) {
				return {
					claimed: false as const,
					attemptId: existing.attemptId,
					nextCheckAt: existing.nextCheckAt,
				};
			}
			await ctx.db.patch(existing._id, {
				attemptId: args.attemptId,
				leaseToken: args.leaseToken,
				leaseExpiresAt: args.now + LEASE_MS,
				nextCheckAt: undefined,
				updatedAt: args.now,
			});
			return {
				claimed: true as const,
				generation: existing.generation,
				targetKey,
				retryIndex: existing.retryIndex,
			};
		}
		if (existing && existing.leaseExpiresAt > args.now) {
			return {
				claimed: false as const,
				attemptId: existing.attemptId,
				nextCheckAt: existing.nextCheckAt,
			};
		}
		const generation = (existing?.generation ?? 0) + 1;
		const state = {
			organizationId: args.organizationId,
			itemId: args.itemId,
			targetKey,
			...(args.domainId ? { domainId: args.domainId } : {}),
			attemptId: args.attemptId,
			generation,
			retryIndex: 0,
			nextCheckAt: undefined,
			leaseToken: args.leaseToken,
			leaseExpiresAt: args.now + LEASE_MS,
			...(existing?.currentEvidenceId ? { currentEvidenceId: existing.currentEvidenceId } : {}),
			...(existing?.notApplicableAt !== undefined
				? { notApplicableAt: existing.notApplicableAt }
				: {}),
			updatedAt: args.now,
		};
		if (existing) await ctx.db.replace(existing._id, state);
		else await ctx.db.insert('deliverabilityVerificationState', state);
		return {
			claimed: true as const,
			generation,
			targetKey,
			retryIndex: 0,
		};
	},
});

interface RecordEvidenceArgs {
	organizationId: string;
	itemId: DeliverabilityCheckId;
	domainId?: Id<'domains'>;
	attemptId: string;
	generation: number;
	leaseToken: string;
	validator: string;
	status: DeliverabilityChecklistStatus;
	observedValues: string[];
	diagnostic: string;
	isInconclusive?: boolean;
	observedAt: number;
}

async function insertRegressionAlert(
	ctx: MutationCtx,
	args: RecordEvidenceArgs,
	targetKey: string,
	previousEvidenceId: Id<'deliverabilityEvidence'>,
	regressedEvidenceId: Id<'deliverabilityEvidence'>
): Promise<void> {
	const identity = `${targetKey.length}:${targetKey}|${args.itemId}|${previousEvidenceId}`;
	const definition = DELIVERABILITY_CHECKLIST.find((item) => item.id === args.itemId);
	const existing = await ctx.db
		.query('deliverabilityRegressionAlerts')
		.withIndex('by_org_identity', (q) =>
			q.eq('organizationId', args.organizationId).eq('identity', identity)
		)
		.unique();
	// A sending domain's DNS record broke (a failure, not a warning, and not
	// the server's own records): admins hear about it by the DNS notice, which
	// has its own switch. The alert may already exist from a warning that came
	// first; the notification is keyed by the alert, so repeated failures of
	// one regression notify once.
	const isDomainDnsFailure = Boolean(
		args.domainId && args.status === 'fail' && definition?.dnsBacked
	);
	let alertId = existing?._id;
	if (!alertId) {
		alertId = await ctx.db.insert('deliverabilityRegressionAlerts', {
			organizationId: args.organizationId,
			identity,
			itemId: args.itemId,
			targetKey,
			...(args.domainId ? { domainId: args.domainId } : {}),
			previousEvidenceId,
			regressedEvidenceId,
			observedAt: args.observedAt,
			message: boundedDiagnostic(
				`${definition?.title ?? 'A deliverability check'} regressed after a confirmed pass: ${args.diagnostic}`
			),
			emailNotificationState: 'pending',
			...(isEmailOnAffectedTransport(args.itemId) ? { isEmailOnAffectedTransport: true } : {}),
			createdAt: args.observedAt,
		});
		await ctx.scheduler.runAfter(0, internal.delivery.checklistAlerts.deliverRegressionEmail, {
			identity,
			organizationId: args.organizationId,
		});
		// The email leaves through the mail path the alert may be about, so the
		// same admins also get an in-app notice and a push, and the operator's
		// alert webhook hears about it; none of those do.
		if (!isDomainDnsFailure) {
			await scheduleMarketingNotice(ctx, { kind: 'deliverability_alert', alertId });
		}
		await scheduleAlertWebhook(ctx, alertId, { kind: 'raised' });
	}
	if (isDomainDnsFailure) {
		await scheduleMarketingNotice(ctx, { kind: 'domain_dns', alertId });
	}
}

async function resolveRecoveredAlerts(
	ctx: MutationCtx,
	organizationId: string,
	targetKey: string,
	itemId: DeliverabilityCheckId,
	resolvedAt: number
): Promise<void> {
	await resolveOpenItemAlerts(ctx, { organizationId, targetKey, itemId }, resolvedAt);
}

const IPV6_CHECK_IDS = DEPLOYMENT_CHECK_IDS.filter(isIpv6CheckId);

/** The Center's reading of the opt-in: the MTA's last reported pools hold an IPv6 address. */
async function isIpv6SendingEnabled(ctx: MutationCtx): Promise<boolean> {
	const warming = await ctx.db.query('warmingState').first(); // bounded: singleton row
	return ipv6SendingAddresses(warming).length > 0;
}

/**
 * While IPv6 is off the Center hides the IPv6 checks and their alerts, and the
 * checks keep warning ("IPv6 remains disabled") instead of ever passing again.
 * An open IPv6 alert then can neither be seen, acknowledged, nor recovered, so
 * turning IPv6 off closes them — and cancels any email still pending for one.
 */
export async function resolveIpv6RegressionAlerts(
	ctx: MutationCtx,
	organizationId: string,
	resolvedAt: number
): Promise<void> {
	const targetKey = deliverabilityTargetKey(organizationId);
	for (const itemId of IPV6_CHECK_IDS) {
		await resolveRecoveredAlerts(ctx, organizationId, targetKey, itemId, resolvedAt);
	}
}

export const recordEvidence = internalMutation({
	args: {
		organizationId: v.string(),
		itemId: deliverabilityCheckIdValidator,
		domainId: v.optional(v.id('domains')),
		attemptId: v.string(),
		generation: v.number(),
		leaseToken: v.string(),
		validator: v.string(),
		status: deliverabilityStatusValidator,
		observedValues: v.array(v.string()),
		diagnostic: v.string(),
		isInconclusive: v.optional(v.boolean()),
		observedAt: v.number(),
	},
	handler: async (ctx, args) => {
		const targetKey = deliverabilityTargetKey(args.organizationId, args.domainId);
		const state = await ctx.db
			.query('deliverabilityVerificationState')
			.withIndex('by_org_target_item', (q) =>
				q
					.eq('organizationId', args.organizationId)
					.eq('targetKey', targetKey)
					.eq('itemId', args.itemId)
			)
			.unique();
		if (
			!state ||
			state.attemptId !== args.attemptId ||
			state.generation !== args.generation ||
			state.leaseToken !== args.leaseToken ||
			state.leaseExpiresAt < args.observedAt
		) {
			return { recorded: false as const, reason: 'stale_attempt' as const };
		}
		// The deployment can change its send paths while a check runs.
		if (!isChecklistItemApplicable(args.itemId, await loadDeliverabilitySendPaths(ctx))) {
			await ctx.db.patch(state._id, { leaseExpiresAt: args.observedAt });
			await retireInapplicableCheck(ctx, { ...args, targetKey, now: args.observedAt });
			return { recorded: false as const, reason: 'not_applicable' as const };
		}

		const duplicate = await ctx.db
			.query('deliverabilityEvidence')
			.withIndex('by_org_attempt', (q) =>
				q.eq('organizationId', args.organizationId).eq('attemptId', args.attemptId)
			)
			.unique();
		if (duplicate) {
			return { recorded: false as const, reason: 'duplicate_attempt' as const };
		}
		const lastConfirmedPass = await ctx.db
			.query('deliverabilityEvidence')
			.withIndex('by_org_target_item_status_observed', (q) =>
				q
					.eq('organizationId', args.organizationId)
					.eq('targetKey', targetKey)
					.eq('itemId', args.itemId)
					.eq('status', 'pass')
			)
			.order('desc')
			.first();
		const baselinePass =
			lastConfirmedPass &&
			lastConfirmedPass.observedAt > (state.notApplicableAt ?? Number.NEGATIVE_INFINITY)
				? lastConfirmedPass
				: null;
		const evidenceId = await ctx.db.insert('deliverabilityEvidence', {
			organizationId: args.organizationId,
			itemId: args.itemId,
			scopeKind: args.domainId ? 'domain' : 'deployment',
			targetKey,
			...(args.domainId ? { domainId: args.domainId } : {}),
			attemptId: args.attemptId,
			validator: boundedDiagnostic(args.validator).slice(0, 128),
			status: args.status,
			observedValues: boundedObservedValues(args.observedValues),
			observedValuesVersion: CURRENT_DELIVERABILITY_OBSERVED_VALUES_VERSION,
			diagnostic: boundedDiagnostic(args.diagnostic),
			observedAt: args.observedAt,
			createdAt: args.observedAt,
		});

		// A check the Center hides (IPv6 while it is off) must not alert: nobody
		// could see or acknowledge the alert, and admins would still be emailed.
		const isHiddenIpv6Check = isIpv6CheckId(args.itemId) && !(await isIpv6SendingEnabled(ctx));
		if (
			!isHiddenIpv6Check &&
			baselinePass &&
			(args.status === 'fail' || args.status === 'warn') &&
			!args.isInconclusive &&
			args.validator !== 'checklist.orchestrator'
		) {
			await insertRegressionAlert(ctx, args, targetKey, baselinePass._id, evidenceId);
		}
		if (args.status === 'pass' || isHiddenIpv6Check) {
			await resolveRecoveredAlerts(
				ctx,
				args.organizationId,
				targetKey,
				args.itemId,
				args.observedAt
			);
		}

		const definition = DELIVERABILITY_CHECKLIST.find((item) => item.id === args.itemId)!;
		const retry = nextDnsRetry(state.retryIndex, args.status, definition.dnsBacked, args.validator);
		const nextCheckAt = retry ? args.observedAt + retry.delayMs : undefined;
		await ctx.db.patch(state._id, {
			retryIndex: retry?.retryIndex ?? 0,
			nextCheckAt,
			leaseExpiresAt: args.observedAt,
			currentEvidenceId: evidenceId,
			updatedAt: args.observedAt,
		});
		if (nextCheckAt !== undefined) {
			await ctx.scheduler.runAt(nextCheckAt, internal.delivery.checklistVerification.retry, {
				organizationId: args.organizationId,
				itemId: args.itemId,
				...(args.domainId ? { domainId: args.domainId } : {}),
				expectedGeneration: args.generation,
			});
		}
		return { recorded: true as const, evidenceId, nextCheckAt };
	},
});
