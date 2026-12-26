import { v } from 'convex/values';
import {
	DESTINATION_PROVIDER_KEYS,
	type DestinationProviderKey,
} from '@owlat/shared/deliverabilityRouting';
import type { DatabaseReader } from '../_generated/server';
import { authedQuery } from '../lib/authedFunctions';
import { getDailySendVolume } from '../lib/sendingLimits';
import { readInstanceCounter } from '../lib/instanceCounters';
import {
	summarize,
	readDomainReputationBucketGroups,
	summarizeDomainReputationGroups,
	type ReputationSummary,
} from './sendingReputation';
import type { RiskLevel } from './reputationEnforcement';
import { summarizeDomainSpamRateGroups, type SpamRateSummary } from './spamRate';
import { readSuspensionLift } from './reputationEvidence';
import { sendingStopScope } from '../workspaces/abuseGate';
import { loadPacedWarmingCapacity } from '../delivery/pacedWarmingCapacity';
import type { ProviderShares } from '../delivery/providerShares';
import { loadCampaignRelays, loadOverflowRelay } from '../lib/sendProviders/campaignRelays';
import { microsoftHeldIps, readSndsIpStandings } from '../delivery/sndsStanding';
import { buildCapacitySchedule } from '../campaigns/capacityPlan';
import { loadOverflowCapacity } from '../campaigns/dayCapacity';

/** The reputation card's UI shape, or `null` when there's no in-window activity. */
type ReputationDto = {
	bounceRate: number;
	complaintRate: number;
	riskLevel: string;
	totalSent: number;
	totalDelivered: number;
	totalBounced: number;
	totalComplaints: number;
} | null;

/**
 * Shape a rolling reputation summary for the overview card. Returns `null`
 * when the window has no sending activity yet, so the UI can render its empty
 * state instead of an all-zero "0% bounce" card that reads like a real signal.
 * Pure — no DB access — so the null-vs-populated decision is unit-testable.
 */
export function toReputationDto(summary: ReputationSummary): ReputationDto {
	const hasActivity =
		summary.totalSent > 0 ||
		summary.totalDelivered > 0 ||
		summary.totalBounced > 0 ||
		summary.totalComplaints > 0;

	if (!hasActivity) return null;

	return {
		bounceRate: summary.bounceRate,
		complaintRate: summary.complaintRate,
		riskLevel: summary.riskLevel,
		totalSent: summary.totalSent,
		totalDelivered: summary.totalDelivered,
		totalBounced: summary.totalBounced,
		totalComplaints: summary.totalComplaints,
	};
}

/**
 * The org's rolling 30-day reputation, shaped for a card: the single read the
 * Delivery overview and the Marketing overview share, so the two can never
 * quote different bounce/complaint rates for the same window.
 */
export async function readOrgReputation(db: DatabaseReader): Promise<ReputationDto> {
	return toReputationDto(await summarize(db, { kind: 'org' }));
}

// ============ PUBLIC QUERIES ============

/**
 * Get sending overview: warming state, volume, reputation, abuse status.
 * Tier-based limits have been removed — IP warming is handled by the MTA.
 */
// all-members: editors plan and send campaigns, and the campaign wizard shows
// this warm-up and reputation readout. Returns a projected operational DTO
// (sending IPs, caps, rates, abuse status), never the raw instanceSettings row.
export const getSendingOverview = authedQuery({
	args: {},
	handler: async (ctx) => {
		// Get instance settings
		const settings = await ctx.db.query('instanceSettings').first();

		if (!settings) {
			return null;
		}

		// Get warming state from MTA sync
		const warmingState = await ctx.db.query('warmingState').first();

		// Compute volume tracking
		const sends = await readInstanceCounter(ctx.db, 'sends');
		const volume = getDailySendVolume(sends.dailySendCount ?? 0, sends.dailySendCountResetAt);

		// Rolling 30-day org reputation, derived on read through the single
		// summarizer, then shaped for the card (`null` on no in-window
		// activity, so the UI can show its empty state).
		const reputation = await readOrgReputation(ctx.db);

		return {
			warming: warmingState
				? {
						phase: warmingState.phase,
						totalDailyCap: warmingState.totalDailyCap,
						totalSentToday: warmingState.totalSentToday,
						remainingToday: Math.max(0, warmingState.totalDailyCap - warmingState.totalSentToday),
						ipCount: warmingState.ipCount,
						ips: warmingState.ips,
						// The full pool lists: a row's own `pool` names only the first
						// pool of an address that serves both.
						pools: warmingState.pools ?? null,
						// Addresses that send Microsoft mail at a reduced rate.
						microsoftHeldIps: microsoftHeldIps(await readSndsIpStandings(ctx.db, Date.now())),
						syncedAt: warmingState.syncedAt,
					}
				: null,
			volume,
			reputation,
			abuseStatus: settings.abuseStatus ?? null,
			// What a suspension or ban stops: marketing mail alone, or all mail.
			sendingStopScope: sendingStopScope(settings),
			// The stored reason is shown to the members of the workspace it is
			// about. Its writers name the evidence (rates, sending domain, campaign
			// id) or carry an operator's note, never a credential.
			abuseStatusReason: settings.abuseStatusReason ?? null,
			abuseStatusChangedAt: settings.abuseStatusChangedAt ?? null,
			// Whether a suspension lifts by itself and on what condition.
			suspensionLift: await readSuspensionLift(ctx.db, settings, Date.now()),
		};
	},
});

/**
 * The mailbox providers that take less than the others right now, and what part of a
 * day each takes. A part and not a number of emails: the day itself grows during the
 * warm-up, and the send page shows only what is left of today.
 */
function slowProvidersOf(
	projection: { readonly providerShares?: ProviderShares } | null
): { provider: DestinationProviderKey; percentOfDay: number }[] {
	const shares = projection?.providerShares;
	if (!shares) return [];
	return DESTINATION_PROVIDER_KEYS.flatMap((provider) => {
		const share = shares[provider];
		if (share === undefined) return [];
		// Never 0% or 100%: each takes something, and less than all of it.
		return [{ provider, percentOfDay: Math.min(99, Math.max(1, Math.round(share * 100))) }];
	});
}

/**
 * Estimate how long a campaign will take to send based on IP warming state.
 * Structured fields only: the campaign editor words the estimate itself, in
 * the reader's language.
 */
// all-members: the campaign wizard's send-duration estimate for editors, who
// may send campaigns; derived from warm-up capacity only, no org data.
export const getCampaignSendEstimate = authedQuery({
	args: {
		recipientCount: v.number(),
		/** Decides whether a relay takes what is over the warm-up; without it none does. */
		fromEmail: v.optional(v.string()),
	},
	handler: async (ctx, args) => {
		const now = Date.now();
		const warmingState = await ctx.db.query('warmingState').first();

		if (!warmingState) {
			return {
				totalDailyCap: 0,
				remainingToday: 0,
				estimatedDays: 1,
				isTruncated: false,
				slowProviders: [],
				isFullyWarmed: false,
			};
		}

		const { totalDailyCap, totalSentToday } = warmingState;

		// The warm-up sets no pace for campaigns that go through relays alone. The
		// readiness line says how long the relays' accounts take
		// (`campaigns/sendingReadiness.ts`).
		// With a relay that takes what is over the warm-up, both carry the day, and
		// there is no limit to plan with when the relay's is unknown.
		const overflow = await loadOverflowRelay(ctx, { fromEmail: args.fromEmail, now });
		const overflowCapacity =
			overflow && (await loadOverflowCapacity(ctx, overflow, { now, warmingState }));
		if (
			(overflow !== null && overflowCapacity === null) ||
			(await loadCampaignRelays(ctx, now)) !== null
		) {
			return {
				totalDailyCap,
				remainingToday: Math.max(0, totalDailyCap - totalSentToday),
				estimatedDays: 1,
				isTruncated: false,
				slowProviders: [],
				isFullyWarmed: warmingState.phase === 'graduated',
			};
		}

		// Project forward off the SAME published warming schedule — and the SAME IP
		// population — the binding pre-flight gate uses (campaigns/capacityPlan.ts,
		// delivery/warmingCapacity.ts). The previous ad-hoc "cap grows ~1.5x/day"
		// heuristic could disagree with the gate about the day count, and taking
		// today's remainder from `totalDailyCap - totalSentToday` disagreed about the
		// IP population: that roll-up counts every campaign-pool IP regardless of
		// `active`, so a deactivated high-cap IP made this readout claim "fits
		// today" about a campaign the gate refused as a multi-day schedule. One
		// projection, one IP population, one answer — and the pace actuator's dial is
		// part of that one answer, so this readout goes through
		// `loadPacedWarmingCapacity` exactly as the gate and the walker do.
		//
		// ONE ANSWER ABOUT THE IPs — NOT ABOUT THE AUDIENCE. This readout meters the
		// WHOLE `recipientCount` against that projection, exactly as the multi-day
		// walker meters the whole audience, while the binding gate scales by the own
		// arm's share of the campaign stream. So on an `adaptive_mix` deployment the
		// gate can answer "fits" where this quotes five days — deliberately, because
		// the walker really will take five days. `campaigns/sendPlanQueries.ts` holds
		// the rest of that note, including what would close the gap.
		//
		// The singleton this handler already read is handed straight over rather
		// than letting the projection read it again: one document charged instead
		// of two, and — the reason that matters — the two halves of this answer
		// cannot end up describing different rows.
		const projection =
			overflowCapacity ?? (await loadPacedWarmingCapacity(ctx, { now, warmingState }));

		// `null` is "capacity unknown" — the gate is equally undecided there, so the
		// stale roll-up is only ever a DISPLAY fallback and can no longer contradict
		// a refusal.
		const remainingToday =
			projection?.remainingToday ?? Math.max(0, totalDailyCap - totalSentToday);

		// Whom the audience is made of is not counted here, so the days do not include
		// these: the campaign editor says that they can take longer.
		const slowProviders = slowProvidersOf(projection);

		// Check if all IPs are graduated
		const isFullyWarmed = warmingState.phase === 'graduated';

		if (isFullyWarmed) {
			return {
				totalDailyCap,
				remainingToday,
				estimatedDays: 1,
				isTruncated: false,
				slowProviders,
				isFullyWarmed: true,
			};
		}

		// Estimate days needed
		const { recipientCount } = args;
		if (recipientCount <= remainingToday) {
			return {
				totalDailyCap,
				remainingToday,
				estimatedDays: 1,
				isTruncated: false,
				slowProviders,
				isFullyWarmed: false,
			};
		}

		if (projection === null) {
			return {
				totalDailyCap,
				remainingToday,
				estimatedDays: 1,
				isTruncated: false,
				slowProviders,
				isFullyWarmed: false,
			};
		}

		// We want the SCHEDULE, not the fits/does-not-fit verdict — this is the
		// advisory readout, not the binding gate — so call the schedule builder
		// directly rather than the horizon-gated planner.
		const plan = buildCapacitySchedule({
			audienceSize: recipientCount,
			remainingCapacityByDay: projection.byDay,
			now,
		});

		// `days === 0` is the builder's "cannot be planned" sentinel (no positive
		// projected capacity). The branch above already established the campaign
		// does not fit inside day zero, so a real schedule always spans ≥ 2 days.
		if (plan.days === 0) {
			return {
				totalDailyCap,
				remainingToday,
				estimatedDays: 1,
				isTruncated: false,
				slowProviders,
				isFullyWarmed: false,
			};
		}

		return {
			totalDailyCap,
			remainingToday,
			estimatedDays: plan.days,
			// The walk stopped at MAX_PLAN_DAYS with recipients left, so
			// `estimatedDays` is a floor, not a finish.
			isTruncated: plan.truncated,
			slowProviders,
			isFullyWarmed: false,
		};
	},
});

/** Per-record email-auth verification state for a sending domain. */
type DomainAuthState = { spf: boolean; dkim: boolean; dmarc: boolean };

/** One row of the Delivery health page's domain table. */
interface DeliveryDomainRow {
	domain: string;
	status: 'registering' | 'pending' | 'verified' | 'failed';
	auth: DomainAuthState;
	/** Record names still failing/missing verification (e.g. ['DKIM','DMARC']). */
	missing: string[];
	sent30d: number;
	/**
	 * Rolling 30-day reputation risk for this domain, or `null` when it has no
	 * in-window sending activity (so the health dot can read neutral instead of a
	 * misleading green). This drives the row's health dot; verification drives the
	 * chip — two distinct signals, not the same status twice.
	 */
	riskLevel: RiskLevel | null;
	/** Rolling bounce rate (0–1), `null` when the domain has no in-window activity. */
	bounceRate: number | null;
	/** Rolling complaint rate (0–1), `null` when the domain has no in-window activity. */
	complaintRate: number | null;
	/** FBL complaints / delivered volume, the Gmail/Yahoo-facing rate. */
	spamRate: SpamRateSummary['spamRate'];
	spamRateStatus: SpamRateSummary['status'];
	delivered30d: number;
	complaints30d: number;
	cleanInternalDaysBelowHardThreshold: number;
	/** Latest provider-computed Google signal, distinct from Owlat's FBL rate. */
	googlePostmaster: {
		periodStart: number;
		userReportedSpamRatio: number;
	} | null;
}

/**
 * Whether a domain's SPF / DKIM / DMARC records are each verified, read from the
 * domain's `dnsRecords` and `verificationResults`. DKIM is an array (one entry
 * per selector); it counts as verified only when every selector is present and
 * verified.
 *
 * SPF follows `deriveVerificationVerdict`: an own-MTA domain publishes no apex
 * SPF record — SPF is evaluated against the MAIL FROM (bounce) host instead —
 * so with no apex `spf` record configured, SPF is satisfied by every
 * `mailFrom` record being verified. Pure — unit-testable, and the single place
 * the "is this record good?" rule lives.
 */
export function domainAuthState(
	dnsRecords: { spf?: unknown; mailFrom?: unknown[] | undefined } | undefined,
	results:
		| {
				spf?: { verified: boolean } | undefined;
				dkim?: Array<{ verified: boolean; optional?: boolean }> | undefined;
				dmarc?: { verified: boolean } | undefined;
				mailFrom?: Array<{ verified: boolean }> | undefined;
		  }
		| undefined
): DomainAuthState {
	const mailFromRecords = dnsRecords?.mailFrom ?? [];
	const spf = dnsRecords?.spf
		? results?.spf?.verified === true
		: mailFromRecords.length > 0 &&
			mailFromRecords.every((_, i) => results?.mailFrom?.[i]?.verified === true);
	// The optional Ed25519 record never makes DKIM missing: the RSA one signs.
	const dkimEntries = results?.dkim?.filter((r) => r.optional !== true);
	const dkim = Array.isArray(dkimEntries)
		? dkimEntries.length > 0 && dkimEntries.every((r) => r.verified)
		: false;
	const dmarc = results?.dmarc?.verified === true;
	return { spf, dkim, dmarc };
}

/** The record names in `auth` that are not yet verified, in display order. */
function missingAuthRecords(auth: DomainAuthState): string[] {
	const missing: string[] = [];
	if (!auth.spf) missing.push('SPF');
	if (!auth.dkim) missing.push('DKIM');
	if (!auth.dmarc) missing.push('DMARC');
	return missing;
}

/**
 * The Delivery health page's domain table: every configured sending domain (not
 * just the ones with in-window activity) joined with its email-auth
 * verification summary and its 30-day send volume. This is what lets the page
 * show "SPF · DKIM · DMARC ✓" or name the specific missing record with a fix
 * link, alongside health + volume — one table replacing the old split between
 * the domain reputation table and the separate verification view.
 */
// all-members: domain names, verification state and coarse 30d volumes/rates are org-wide operational status, member-visible — no credentials or per-recipient data.
export const getDeliveryDomainTable = authedQuery({
	args: {},
	handler: async (ctx): Promise<DeliveryDomainRow[]> => {
		const domains = await ctx.db.query('domains').collect(); // bounded: org-curated sending domains, low-tens at most
		const bucketGroups = await readDomainReputationBucketGroups(ctx.db);
		const summaries = summarizeDomainReputationGroups(bucketGroups);
		const spamSummaries = summarizeDomainSpamRateGroups(bucketGroups);
		// Keep the whole per-domain reputation summary, not just the volume, so the
		// row can show a health dot from real risk plus bounce/complaint detail.
		const summaryByDomain = new Map<string, (typeof summaries)[number]>();
		for (const summary of summaries) summaryByDomain.set(summary.domain, summary);
		const spamByDomain = new Map(spamSummaries.map((summary) => [summary.domain, summary]));
		const latestGoogleStats = await Promise.all(
			domains.map(async (domainRecord) => {
				const latest = await ctx.db
					.query('googlePostmasterStats')
					.withIndex('by_domain_period', (q) => q.eq('domain', domainRecord.domain))
					.order('desc')
					.first();
				return [domainRecord.domain, latest] as const;
			})
		); // bounded: one indexed point lookup per org-curated sending domain
		const googleByDomain = new Map(latestGoogleStats);

		const rows: DeliveryDomainRow[] = domains.map((domainRecord) => {
			const auth = domainAuthState(domainRecord.dnsRecords, domainRecord.verificationResults);
			const summary = summaryByDomain.get(domainRecord.domain);
			const spam = spamByDomain.get(domainRecord.domain);
			const google = googleByDomain.get(domainRecord.domain);
			return {
				domain: domainRecord.domain,
				status: domainRecord.status,
				auth,
				missing: missingAuthRecords(auth),
				sent30d: summary?.totalSent ?? 0,
				// The grouped summary only contains domains with in-window activity, so a
				// missing entry means no reputation signal yet → null, not zero.
				riskLevel: summary?.riskLevel ?? null,
				bounceRate: summary?.bounceRate ?? null,
				complaintRate: summary?.complaintRate ?? null,
				spamRate: spam?.spamRate ?? null,
				spamRateStatus: spam?.status ?? 'no_data',
				delivered30d: spam?.totalDelivered ?? 0,
				complaints30d: spam?.totalComplaints ?? 0,
				cleanInternalDaysBelowHardThreshold: spam?.cleanInternalDaysBelowHardThreshold ?? 0,
				googlePostmaster: google
					? {
							periodStart: google.periodStart,
							userReportedSpamRatio: google.userReportedSpamRatio,
						}
					: null,
			};
		});

		// Most-active domains first, then alphabetically for a stable order.
		rows.sort((a, b) => b.sent30d - a.sent30d || a.domain.localeCompare(b.domain));
		return rows;
	},
});
