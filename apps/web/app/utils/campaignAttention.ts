/**
 * Campaign attention classifier — the single roll-up that decides whether a
 * campaign genuinely needs a human decision, and (if so) what the one inline
 * action should say.
 *
 * The campaign command center opens on "Needs attention" so the operator sees
 * only campaigns that are actually waiting on them — a paused send, an undecided A/B test, a
 * stopped/failed send, something held for review, a scheduled start that was
 * refused, or a send that goes out today. Everything else is browsing (All / Drafts / Scheduled / Sent).
 *
 * Precedence (highest first) — a campaign lands in exactly one bucket so the
 * row shows at most one attention chip + at most one inline action:
 *   1. Send paused     — by itself or by a person; held mail is dropped after four days.
 *   2. A/B decision   — the test has run and no winner is picked yet.
 *   3. Needs review    — held in review, or its content was blocked.
 *   4. Didn't start    — a draft again because its scheduled start was refused.
 *   5. Send stopped    — a cancelled/failed send the operator may want to revive.
 *   6. Going out today  — scheduled for today (or overdue and still scheduled).
 *
 * Copy is human: "Pick winner", "Review", "Resume" — no enum strings, no AI
 * jargon. Pure and clock-injectable so the ordering logic is unit-testable.
 *
 * Being a module-scope table it cannot call `useI18n`, so the copy travels as
 * message KEYS (the registry convention) and the row that renders them
 * translates with `t(…)`.
 */

import type { CampaignStatus } from '~/composables/useCampaignStatusBadge';

/** Message-key root for this module; see `i18n/locales/en.json`. */
const K = 'shared.campaignAttention';

export type CampaignAttentionReason =
	| 'send_paused'
	| 'ab_decision'
	| 'needs_review'
	| 'start_refused'
	| 'send_stopped'
	| 'scheduled_today';

/** The raw campaign signals the classifier reads (a subset of the list row). */
export interface CampaignAttentionInput {
	status: CampaignStatus;
	scheduledAt?: number | null;
	isABTest?: boolean | null;
	abTestStatus?: 'pending' | 'testing' | 'winner_selected' | null;
	abWinner?: 'A' | 'B' | null;
	contentBlockReason?: string | null;
	/** Why the last scheduled start did not happen (the start gate's stored refusal). */
	startRefusal?: object | null;
	/** The campaign paused itself, or a person paused it. */
	sendPause?: object | null;
	sendCancel?: object | null;
	/** Injectable clock for deterministic tests. Defaults to `Date.now()`. */
	now?: number;
}

export interface CampaignAttention {
	needsAttention: boolean;
	reason: CampaignAttentionReason | null;
	/** Message key for the inline primary action, or null when the row is view-only. */
	actionLabel: string | null;
}

/** How one attention reason presents in the UI. */
export interface CampaignAttentionDisplay {
	/** Message key for the roll-up chip shown on the row (the state). */
	chipLabel: string;
	/** Status-dot utility class for the chip. */
	dot: string;
	/** Message key for the inline primary action (the verb), or null when view-only. */
	actionLabel: string | null;
}

/**
 * The single reason → copy map. Chip label (state) and action label (verb) live
 * together so they can't drift into a near-duplicate ("Pick a winner" chip next
 * to a "Pick winner" button); the classifier and the row both read from here.
 */
export const CAMPAIGN_ATTENTION_DISPLAY: Record<CampaignAttentionReason, CampaignAttentionDisplay> =
	{
		send_paused: {
			chipLabel: `${K}.send_paused.chip`,
			dot: 'bg-warning',
			actionLabel: `${K}.send_paused.action`,
		},
		ab_decision: {
			chipLabel: `${K}.ab_decision.chip`,
			dot: 'bg-brand',
			actionLabel: `${K}.ab_decision.action`,
		},
		needs_review: {
			chipLabel: `${K}.needs_review.chip`,
			dot: 'bg-warning',
			actionLabel: `${K}.needs_review.action`,
		},
		start_refused: {
			chipLabel: `${K}.start_refused.chip`,
			dot: 'bg-warning',
			actionLabel: `${K}.start_refused.action`,
		},
		send_stopped: {
			chipLabel: `${K}.send_stopped.chip`,
			dot: 'bg-error',
			actionLabel: `${K}.send_stopped.action`,
		},
		scheduled_today: {
			chipLabel: `${K}.scheduled_today.chip`,
			dot: 'bg-brand',
			actionLabel: null,
		},
	};

const NOT_NEEDED: CampaignAttention = {
	needsAttention: false,
	reason: null,
	actionLabel: null,
};

/** Build the attention verdict for a reason, taking its action label from the map. */
function needing(reason: CampaignAttentionReason): CampaignAttention {
	return {
		needsAttention: true,
		reason,
		actionLabel: CAMPAIGN_ATTENTION_DISPLAY[reason].actionLabel,
	};
}

/** Exclusive upper bound (ms epoch) of the calendar day containing `now`. */
function endOfLocalDay(now: number): number {
	const d = new Date(now);
	d.setHours(23, 59, 59, 999);
	return d.getTime();
}

/**
 * Classify one campaign into its attention bucket (or none). The first matching
 * rule wins, so the returned reason is the single most-actionable one.
 */
export function classifyCampaignAttention(input: CampaignAttentionInput): CampaignAttention {
	const now = input.now ?? Date.now();

	// 1. A paused campaign. Before the A/B decision: a winner picked
	//    now would not go out until the campaign is resumed.
	if (input.status === 'sending' && input.sendPause != null) {
		return needing('send_paused');
	}

	// 2. An A/B test whose split has run but has no declared winner is the most
	//    actionable state — a human must pick. A `winner_selected` test is done.
	if (
		input.isABTest === true &&
		input.abTestStatus === 'testing' &&
		input.abWinner == null &&
		input.sendCancel == null &&
		input.status !== 'draft'
	) {
		return needing('ab_decision');
	}

	// 3. Held for review, or content the scanner blocked — a decision either way.
	if (
		input.status === 'pending_review' ||
		(input.contentBlockReason != null &&
			input.contentBlockReason !== '' &&
			input.status !== 'sent' &&
			input.status !== 'sending')
	) {
		return needing('needs_review');
	}

	// 4. The start gate gave up on a scheduled start and put the campaign back
	//    to draft with the reason. It stays a draft until someone fixes the cause
	//    and schedules it again, which clears the refusal.
	if (input.status === 'draft' && input.startRefusal != null) {
		return needing('start_refused');
	}

	// 5. A stopped/failed send the operator may want to revive.
	if (input.status === 'cancelled') {
		return needing('send_stopped');
	}

	// 6. Scheduled for today, or overdue and still scheduled (the cron hasn't
	//    fired yet) — surfaced so it isn't a surprise. View-only; no inline action.
	if (
		input.status === 'scheduled' &&
		input.scheduledAt != null &&
		input.scheduledAt <= endOfLocalDay(now)
	) {
		return needing('scheduled_today');
	}

	return NOT_NEEDED;
}
