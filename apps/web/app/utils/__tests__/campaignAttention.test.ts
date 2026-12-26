/**
 * Campaign attention classifier (utils/campaignAttention):
 *   - precedence: send paused > A/B decision > needs review > didn't start > send stopped >
 *     scheduled today
 *   - draft / sent / plain-scheduled-future campaigns do NOT need attention
 *   - overdue-but-still-scheduled surfaces as "going out today"
 *   - each attention bucket carries the right inline action label.
 */
import { describe, it, expect } from 'vitest';
import { CAMPAIGN_ATTENTION_DISPLAY, classifyCampaignAttention } from '../campaignAttention';
import { createTestI18n } from '~/__tests__/i18n';

/**
 * The reason → copy map is a module-scope table, so it carries catalog keys
 * rather than sentences. Rendering them through the real English catalog keeps
 * these assertions on the copy a person reads.
 */
const { t } = createTestI18n().global;

// A fixed clock at midday so "today" boundaries are unambiguous.
const NOW = new Date('2026-07-07T12:00:00').getTime();
const LATER_TODAY = new Date('2026-07-07T18:00:00').getTime();
const OVERDUE = new Date('2026-07-07T09:00:00').getTime();
const TOMORROW = new Date('2026-07-08T09:00:00').getTime();

describe('classifyCampaignAttention', () => {
	it('a plain draft needs no attention', () => {
		const r = classifyCampaignAttention({ status: 'draft', now: NOW });
		expect(r.needsAttention).toBe(false);
		expect(r.reason).toBeNull();
		expect(r.actionLabel).toBeNull();
	});

	it('a sent campaign needs no attention', () => {
		expect(classifyCampaignAttention({ status: 'sent', now: NOW }).needsAttention).toBe(false);
	});

	it('a campaign that paused itself comes before its open A/B decision', () => {
		const sendPause = { reason: 'complaints', pausedAt: NOW, sent: 1000, count: 5 };
		const paused = {
			isABTest: true,
			abTestStatus: 'testing',
			sendPause,
			now: NOW,
		} as const;
		const r = classifyCampaignAttention({ ...paused, status: 'sending' });
		expect(r.reason).toBe('send_paused');
		expect(t(r.actionLabel!)).toBe('Review');
		// The stored pause outlives the send; it asks for nothing then.
		expect(
			classifyCampaignAttention({ ...paused, abWinner: 'A', status: 'sent' }).needsAttention
		).toBe(false);
	});

	it('a campaign whose rest was cancelled has no A/B winner to pick', () => {
		const open = { status: 'sent', isABTest: true, abTestStatus: 'testing', now: NOW } as const;
		expect(classifyCampaignAttention(open).reason).toBe('ab_decision');
		const sendCancel = { cancelledAt: NOW, cancelledBy: 'user_1' };
		expect(classifyCampaignAttention({ ...open, sendCancel }).needsAttention).toBe(false);
	});

	it('an A/B test still testing with no winner asks to Pick winner', () => {
		const r = classifyCampaignAttention({
			status: 'sending',
			isABTest: true,
			abTestStatus: 'testing',
			abWinner: null,
			now: NOW,
		});
		expect(r).toEqual({
			needsAttention: true,
			reason: 'ab_decision',
			actionLabel: CAMPAIGN_ATTENTION_DISPLAY.ab_decision.actionLabel,
		});
		expect(t(r.actionLabel!)).toBe('Pick winner');
	});

	it('an A/B test with a declared winner no longer needs the decision', () => {
		const r = classifyCampaignAttention({
			status: 'sent',
			isABTest: true,
			abTestStatus: 'winner_selected',
			abWinner: 'B',
			now: NOW,
		});
		expect(r.needsAttention).toBe(false);
	});

	it('a not-yet-started A/B draft does not ask to pick a winner', () => {
		const r = classifyCampaignAttention({
			status: 'draft',
			isABTest: true,
			abTestStatus: 'testing',
			now: NOW,
		});
		expect(r.needsAttention).toBe(false);
	});

	it('a pending_review campaign asks for Review', () => {
		const r = classifyCampaignAttention({ status: 'pending_review', now: NOW });
		expect(r).toEqual({
			needsAttention: true,
			reason: 'needs_review',
			actionLabel: CAMPAIGN_ATTENTION_DISPLAY.needs_review.actionLabel,
		});
		expect(t(r.actionLabel!)).toBe('Review');
	});

	it('a draft with blocked content asks for Review', () => {
		const r = classifyCampaignAttention({
			status: 'draft',
			contentBlockReason: 'flagged phrase',
			now: NOW,
		});
		expect(r.reason).toBe('needs_review');
	});

	it('a sent campaign with a stale block reason does not re-open for review', () => {
		const r = classifyCampaignAttention({
			status: 'sent',
			contentBlockReason: 'flagged phrase',
			now: NOW,
		});
		expect(r.needsAttention).toBe(false);
	});

	it('a cancelled send asks to Resume', () => {
		const r = classifyCampaignAttention({ status: 'cancelled', now: NOW });
		expect(r).toEqual({
			needsAttention: true,
			reason: 'send_stopped',
			actionLabel: CAMPAIGN_ATTENTION_DISPLAY.send_stopped.actionLabel,
		});
		expect(t(r.actionLabel!)).toBe('Resume');
	});

	it('a campaign scheduled later today surfaces without an inline action', () => {
		const r = classifyCampaignAttention({
			status: 'scheduled',
			scheduledAt: LATER_TODAY,
			now: NOW,
		});
		expect(r).toEqual({ needsAttention: true, reason: 'scheduled_today', actionLabel: null });
	});

	it('an overdue-but-still-scheduled campaign surfaces as going out today', () => {
		const r = classifyCampaignAttention({
			status: 'scheduled',
			scheduledAt: OVERDUE,
			now: NOW,
		});
		expect(r.reason).toBe('scheduled_today');
	});

	it('a campaign scheduled for a future day needs no attention', () => {
		const r = classifyCampaignAttention({
			status: 'scheduled',
			scheduledAt: TOMORROW,
			now: NOW,
		});
		expect(r.needsAttention).toBe(false);
	});

	it('A/B decision outranks a same-day schedule', () => {
		const r = classifyCampaignAttention({
			status: 'scheduled',
			scheduledAt: LATER_TODAY,
			isABTest: true,
			abTestStatus: 'testing',
			abWinner: null,
			now: NOW,
		});
		expect(r.reason).toBe('ab_decision');
	});

	// The start gate puts a campaign whose scheduled start it gave up on back to
	// draft with the reason stored; that draft waits on a person.
	it('a draft whose scheduled start was refused asks for Review', () => {
		const r = classifyCampaignAttention({
			status: 'draft',
			startRefusal: { reason: 'mail_server_not_ready' },
			now: NOW,
		});
		expect(r.reason).toBe('start_refused');
		expect(t(r.actionLabel!)).toBe('Review');
		expect(t(CAMPAIGN_ATTENTION_DISPLAY.start_refused.chipLabel)).toBe("Didn't start");
	});

	it('blocked content outranks a refused start on the same draft', () => {
		const r = classifyCampaignAttention({
			status: 'draft',
			contentBlockReason: 'phishing link',
			startRefusal: { reason: 'mail_server_not_ready' },
			now: NOW,
		});
		expect(r.reason).toBe('needs_review');
	});

	it('needs-review outranks send-stopped when both could apply', () => {
		const r = classifyCampaignAttention({
			status: 'pending_review',
			contentBlockReason: 'flagged',
			now: NOW,
		});
		expect(r.reason).toBe('needs_review');
	});
});

describe('CAMPAIGN_ATTENTION_DISPLAY — chip copy', () => {
	it('renders each reason chip through the catalog', () => {
		expect(t(CAMPAIGN_ATTENTION_DISPLAY.ab_decision.chipLabel)).toBe('Winner pending');
		expect(t(CAMPAIGN_ATTENTION_DISPLAY.needs_review.chipLabel)).toBe('Needs review');
		expect(t(CAMPAIGN_ATTENTION_DISPLAY.send_stopped.chipLabel)).toBe('Send stopped');
		expect(t(CAMPAIGN_ATTENTION_DISPLAY.scheduled_today.chipLabel)).toBe('Going out today');
	});

	it('leaves the view-only bucket without an inline action', () => {
		expect(CAMPAIGN_ATTENTION_DISPLAY.scheduled_today.actionLabel).toBeNull();
	});
});
