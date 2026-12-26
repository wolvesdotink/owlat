import { v, type ObjectType } from 'convex/values';
import { OWN_ARM_TRANSPORT_KIND } from '../lib/sendProviders/strategies/adaptive_mix';
import { extractDomainOrNull } from '@owlat/shared/address';
import {
	DESTINATION_PROVIDER_KEYS,
	isActionableDeliverabilitySignalSource,
} from '@owlat/shared/deliverabilityRouting';
import { internalMutation } from '../lib/writeFence';
import type { MutationCtx } from '../_generated/server';
import { internal } from '../_generated/api';
import { getSingletonOrganizationId } from '../lib/sessionOrganization';
import { loadStreamlessRouteState } from '../lib/deliverabilityRouteState';
import { scheduleMarketingNotice } from '../marketing/noticeEvents';
import { contactEmailOf, loadSend, resolveProviderMessageId } from './sendLifecycle/lookups';
import {
	deliverabilitySignalValidator,
	destinationProviderValidator,
} from '../lib/validators/deliverability';

export const DELIVERABILITY_SIGNAL_MAX_AGE_MS = 10 * 60 * 1000;
const DELIVERABILITY_MIN_HEALTHY_MS = 15 * 60 * 1000;
const DELIVERABILITY_FALLBACK_COOLDOWN_MS = 30 * 60 * 1000;
const STATE_RETENTION_MS = 24 * 60 * 60 * 1000;
/**
 * How long a learned domain row overrides the static address-domain list. Longer
 * than a month, so a monthly newsletter still finds what the last one learned. A
 * domain without a row counts as `other`. A domain that moved to another host is
 * corrected by its next delivery, not by the expiry.
 */
const DOMAIN_CLASSIFICATION_RETENTION_MS = 35 * 24 * 60 * 60 * 1000;
/**
 * How stale a CONFIRMING observation has to be before it is worth a write.
 *
 * The classifier row is a read dependency of the campaign enqueue transaction
 * (`delivery/sendAssignments.ts` keys the cell off it), while
 * {@link recordDestinationProviderDomain} runs once per delivered message. A
 * gmail-heavy campaign would otherwise patch `gmail.com` continuously and
 * invalidate the read set of every in-flight enqueue page, driving OCC retries
 * on a transaction that must not fail. A repeat observation of the SAME
 * provider carries no new information, so it is skipped inside this interval;
 * a CHANGED provider or an aged row always writes, leaving self-correction
 * untouched.
 */
const DOMAIN_CLASSIFICATION_REFRESH_MS = 60 * 60 * 1000;
const PROVIDERS = ['all', ...DESTINATION_PROVIDER_KEYS] as const;

export const routingSnapshotFields = {
	organizationId: v.string(),
	generatedAt: v.number(),
	signals: v.array(deliverabilitySignalValidator),
	appliedAt: v.number(),
};

/**
 * Apply one complete MTA snapshot. Convex serializes the mutation that calls
 * this, making the per-provider hysteresis transition OCC-safe and idempotent
 * by snapshot time: a snapshot no newer than a provider's stored one is skipped.
 */
export async function applyRoutingSnapshot(
	ctx: MutationCtx,
	args: ObjectType<typeof routingSnapshotFields>
): Promise<void> {
	for (const provider of PROVIDERS) {
		// The MTA snapshot owns the LEGACY stream-less row: it reports
		// infrastructure health for a provider slice, which is not per-stream.
		const existing = await loadStreamlessRouteState(ctx, args.organizationId, provider);
		if (existing && existing.snapshotGeneratedAt >= args.generatedAt) continue;

		const signals = args.signals
			.filter((signal) => signal.provider === provider)
			.map(({ source, severity, observedAt }) => ({ source, severity, observedAt }));
		// ONE RULE: only the four INFRASTRUCTURE sources flip the shipped
		// boolean. Advisory sources ("we could not complete the lookup", "part
		// of the pool is ejected") and outcome-derived sources (bounce,
		// complaint, engagement, placement) are persisted here so the ramp
		// controller and the dashboard can read them, and they move the
		// controller's share — but neither ever triggers relay fallback.
		const degraded = signals.some((signal) =>
			isActionableDeliverabilitySignalSource(signal.source)
		);
		let persistedSignals = signals;
		let isFallbackActive = existing?.isFallbackActive ?? false;
		let fallbackActiveSince = existing?.fallbackActiveSince;
		let healthySince = existing?.healthySince;
		if (degraded) {
			isFallbackActive = true;
			fallbackActiveSince ??= args.appliedAt;
			healthySince = undefined;
		} else if (isFallbackActive) {
			// Preserve the triggering reasons while hysteresis deliberately keeps
			// fallback active. Route resolution uses these reasons as its decision
			// input, so clearing them before failback would bypass the cooldown.
			// Advisory readings are refreshed rather than preserved: they carry no
			// routing weight and must reflect the latest snapshot.
			persistedSignals = [
				...(existing?.signals ?? []).filter((signal) =>
					isActionableDeliverabilitySignalSource(signal.source)
				),
				...signals.filter((signal) => !isActionableDeliverabilitySignalSource(signal.source)),
			];
			healthySince ??= args.appliedAt;
			const healthyLongEnough = args.appliedAt - healthySince >= DELIVERABILITY_MIN_HEALTHY_MS;
			const cooldownComplete =
				fallbackActiveSince !== undefined &&
				args.appliedAt - fallbackActiveSince >= DELIVERABILITY_FALLBACK_COOLDOWN_MS;
			if (healthyLongEnough && cooldownComplete) {
				isFallbackActive = false;
				persistedSignals = signals;
				fallbackActiveSince = undefined;
				healthySince = undefined;
			}
		} else {
			healthySince = undefined;
			fallbackActiveSince = undefined;
		}

		const fields = {
			organizationId: args.organizationId,
			destinationProvider: provider,
			isFallbackActive,
			signals: persistedSignals,
			fallbackActiveSince,
			healthySince,
			snapshotGeneratedAt: args.generatedAt,
			expiresAt: args.appliedAt + STATE_RETENTION_MS,
			updatedAt: args.appliedAt,
		};
		if (existing) await ctx.db.patch(existing._id, fields);
		else await ctx.db.insert('deliverabilityRouteStates', fields);

		// The MTA's breaker for this provider just opened (a bounce or
		// complaint spike): mail there is held back, or rerouted through the
		// relay when one is set up and verified. Only the edge notifies;
		// while hysteresis keeps the signal, every later snapshot is the
		// same hold. A row last written longer ago than a signal stays
		// fresh says nothing about now, so it counts as closed.
		const wasOpen =
			existing !== null &&
			args.appliedAt - existing.updatedAt <= DELIVERABILITY_SIGNAL_MAX_AGE_MS &&
			hasBreakerSignal(existing.signals);
		if (provider !== 'all' && hasBreakerSignal(persistedSignals) && !wasOpen) {
			await scheduleMarketingNotice(ctx, {
				kind: 'delivery_hold',
				provider,
				openedAt: args.appliedAt,
			});
		}
	}
}

/**
 * One routing snapshot on its own. Nothing in this release calls it (the
 * warming sync applies the snapshot in its own commit); an action of the
 * previous release still mid-sync during the deploy does, and a snapshot no
 * newer than the stored one changes nothing. Remove after release 0.6.17.
 */
export const applySnapshot = internalMutation({
	args: routingSnapshotFields,
	handler: async (ctx, args) => {
		await applyRoutingSnapshot(ctx, args);
	},
});

function hasBreakerSignal(signals: ReadonlyArray<{ source: string }>): boolean {
	return signals.some((signal) => signal.source === 'breaker_open');
}

/**
 * Cache the MTA's MX-derived provider identity after a successful delivery.
 * Retries are idempotent by observation time. A recipient domain that moved to
 * another host is corrected by the first delivery there, without a backfill.
 */
export const recordDestinationProviderDomain = internalMutation({
	args: {
		providerMessageId: v.string(),
		destinationProvider: destinationProviderValidator,
		observedAt: v.number(),
	},
	handler: async (ctx, args) => {
		const now = Date.now();
		if (
			!args.providerMessageId ||
			args.providerMessageId.length > 256 ||
			args.observedAt > now + 2 * 60 * 1000 ||
			now - args.observedAt > DOMAIN_CLASSIFICATION_RETENTION_MS
		) {
			return { recorded: false };
		}
		const ref = await resolveProviderMessageId(ctx, args.providerMessageId);
		if (!ref) return { recorded: false };
		const send = await loadSend(ctx, ref);
		if (!send || send.providerType !== OWN_ARM_TRANSPORT_KIND) return { recorded: false };
		const organizationId = await getSingletonOrganizationId(ctx);
		const domain = extractDomainOrNull(contactEmailOf(send));
		if (!domain) return { recorded: false };
		const existing = await ctx.db
			.query('destinationProviderDomains')
			.withIndex('by_org_domain', (q) =>
				q.eq('organizationId', organizationId).eq('domain', domain)
			)
			.first();
		if (existing && existing.observedAt >= args.observedAt) return { recorded: false };
		// Cooled write: a confirming observation inside the refresh interval is a
		// no-op (see DOMAIN_CLASSIFICATION_REFRESH_MS). Fixture-pinned.
		if (
			existing &&
			existing.destinationProvider === args.destinationProvider &&
			args.observedAt - existing.observedAt < DOMAIN_CLASSIFICATION_REFRESH_MS
		) {
			return { recorded: false };
		}
		const fields = {
			organizationId,
			domain,
			destinationProvider: args.destinationProvider,
			observedAt: args.observedAt,
			expiresAt: args.observedAt + DOMAIN_CLASSIFICATION_RETENTION_MS,
		};
		if (existing) await ctx.db.patch(existing._id, fields);
		else await ctx.db.insert('destinationProviderDomains', fields);
		return { recorded: true };
	},
});

export const cleanupExpired = internalMutation({
	args: { continuation: v.optional(v.number()) },
	handler: async (ctx, args) => {
		const now = Date.now();
		const expired = await ctx.db
			.query('deliverabilityRouteStates')
			.withIndex('by_expires_at', (q) => q.lt('expiresAt', now))
			.take(128);
		for (const row of expired) await ctx.db.delete(row._id);
		const expiredDomains = await ctx.db
			.query('destinationProviderDomains')
			.withIndex('by_expires_at', (q) => q.lt('expiresAt', now))
			.take(128);
		for (const row of expiredDomains) await ctx.db.delete(row._id);
		const hasMore = expired.length === 128 || expiredDomains.length === 128;
		const continuation = args.continuation ?? 0;
		if (hasMore && continuation < 15) {
			await ctx.scheduler.runAfter(1_000, internal.delivery.deliverabilityRouting.cleanupExpired, {
				continuation: continuation + 1,
			});
		}
		return { deleted: expired.length + expiredDomains.length, hasMore };
	},
});
