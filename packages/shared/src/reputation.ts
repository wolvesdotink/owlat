/**
 * Deliverability reputation rate thresholds — the single source of truth shared
 * by the Convex backend's risk classification (`analytics/sendingReputation.ts`)
 * and the web reputation UI (`OrgReputationCard`, `DomainReputationTable`).
 *
 * A bounce/complaint rate (as a fraction of total sends) at or above each
 * boundary escalates the risk level. Industry context: Google and Yahoo publish
 * 0.3% as a complaint-rate ceiling; major ESPs warn above ~2% bounces.
 */
export const REPUTATION_THRESHOLDS = {
	bounce: { medium: 0.02, high: 0.05, critical: 0.1 },
	complaint: { medium: 0.001, high: 0.002, critical: 0.003 },
} as const;

/** Minimum sends before reputation enforcement kicks in (avoid penalizing tiny senders). */
export const REPUTATION_MIN_SAMPLE_SIZE = 100;

/**
 * Complaints a stream needs before its complaint rate may suspend it. At the
 * minimum sample a single report is a 1% rate, which says nothing about the
 * sender; five are over the 0.3% line for anyone sending up to about 1,700
 * messages in the window, and still come from five different messages. Below
 * the count a rate over the line warns. The bounce rate needs no such count:
 * 10% of the minimum sample already takes ten permanently refused addresses.
 */
export const REPUTATION_MIN_COMPLAINTS = 5;

/** Google/Yahoo operator-facing FBL spam-rate guidance (complaints / delivered). */
export const PROVIDER_SPAM_RATE_POLICY = {
	target: 0.001,
	hardThreshold: 0.003,
	internalCleanDayEvidenceDays: 7,
} as const;
