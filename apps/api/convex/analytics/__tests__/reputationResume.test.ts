/**
 * When a suspension or a warning the reputation check set clears by itself, for fixed
 * evidence. `sendingReputation.integration.test.ts` holds the cron step to it.
 */
import { describe, expect, it } from 'vitest';
import {
	carryReplacedTrigger,
	decideAutoClear,
	keepsStoredTrigger,
	resumeCondition,
	resumeReason,
} from '../reputationResume';
import type { ReputationTrigger } from '../reputationEnforcement';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 10, 20, 12);
const NOTHING = { totalSent: 0, totalComplaints: 0, bounceRate: 0, complaintRate: 0 };
const org = (bounceRate: number, complaintRate = 0, totalSent = 1000) => ({
	marketing: {
		totalSent,
		totalComplaints: Math.round(totalSent * complaintRate),
		bounceRate,
		complaintRate,
	},
	transactional: NOTHING,
});

describe('resumeCondition', () => {
	it('clears an internal rate under the warning line, not under the suspension line', () => {
		expect(
			resumeCondition({ code: 'bounce_rate' }, { org: org(0.07), gmail: [] }, 'suspended')
		).toEqual({
			code: 'bounce_rate',
			limit: 0.05,
			current: 0.07,
			isClear: false,
			clearsAt: null,
		});
		expect(
			resumeCondition({ code: 'bounce_rate' }, { org: org(0.049), gmail: [] }, 'suspended').isClear
		).toBe(true);
		expect(
			resumeCondition(
				{ code: 'complaint_rate' },
				{ org: org(0, 0.0024, 5000), gmail: [] },
				'suspended'
			)
		).toMatchObject({ limit: 0.002, current: 0.0024, isClear: false });
	});

	it('lifts a complaint suspension once fewer complaints are left than it takes to suspend', () => {
		const left = (complaints: number, status: 'suspended' | 'warned') =>
			resumeCondition(
				{ code: 'complaint_rate' },
				{ org: org(0, complaints / 1000), gmail: [] },
				status
			).isClear;
		expect(left(5, 'suspended')).toBe(false);
		expect(left(4, 'suspended')).toBe(true);
		expect(left(4, 'warned')).toBe(false);
	});

	it('gives the reason that lifted a complaint suspension: the rate, or the count', () => {
		const reason = (complaints: number) =>
			resumeReason(
				resumeCondition(
					{ code: 'complaint_rate' },
					{ org: org(0, complaints / 1000), gmail: [] },
					'suspended'
				),
				'suspended'
			);
		expect(reason(1)).toBe('Resumed automatically: the complaint rate is back under 0.20%');
		expect(reason(4)).toBe(
			'Resumed automatically: fewer than 5 complaints are left in the last 30 days'
		);
	});

	it('reads the rates of the stream the trigger is about', () => {
		expect(
			resumeCondition(
				{ code: 'bounce_rate', stream: 'transactional' },
				{
					org: { marketing: NOTHING, transactional: { ...org(0.07).marketing } },
					gmail: [],
				},
				'suspended'
			)
		).toMatchObject({ stream: 'transactional', current: 0.07, isClear: false });
	});

	it('clears a warning under the line below the warning line', () => {
		expect(
			resumeCondition({ code: 'bounce_rate' }, { org: org(0.03), gmail: [] }, 'warned')
		).toMatchObject({ limit: 0.02, current: 0.03, isClear: false });
		expect(
			resumeCondition({ code: 'complaint_rate' }, { org: org(0, 0.0009), gmail: [] }, 'warned')
		).toMatchObject({ limit: 0.001, isClear: true });
	});

	it('treats an empty window as cleared, but judges a small one by its rate', () => {
		expect(
			resumeCondition({ code: 'bounce_rate' }, { org: org(0, 0, 0), gmail: [] }, 'suspended')
		).toMatchObject({ current: null, isClear: true });
		expect(
			resumeCondition({ code: 'bounce_rate' }, { org: org(12 / 90, 0, 90), gmail: [] }, 'suspended')
		).toMatchObject({ isClear: false });
	});

	it('clears Gmail once its last reading over the guidance leaves the window', () => {
		const condition = resumeCondition(
			{ code: 'gmail_spam_rate', domain: 'news.example.com' },
			{
				org: org(0),
				gmail: [
					{ domain: 'news.example.com', userReportedSpamRatio: 0.004, periodStart: NOW - 10 * DAY },
					{ domain: 'news.example.com', userReportedSpamRatio: 0.0002, periodStart: NOW - 2 * DAY },
					{ domain: 'other.example.com', userReportedSpamRatio: 0.009, periodStart: NOW - DAY },
				],
			},
			'suspended'
		);
		expect(condition).toEqual({
			code: 'gmail_spam_rate',
			domain: 'news.example.com',
			limit: 0.001,
			current: 0.004,
			isClear: false,
			clearsAt: NOW + 20 * DAY,
		});
	});
});

describe('decideAutoClear', () => {
	const cleared = resumeCondition(
		{ code: 'bounce_rate' },
		{ org: org(0.01), gmail: [] },
		'suspended'
	);
	const base = {
		status: 'suspended',
		trigger: { code: 'bounce_rate' as const },
		isManualResumeRequired: false,
		call: null,
		condition: cleared,
	};

	it('resumes a check-imposed suspension whose trigger cleared', () => {
		expect(decideAutoClear(base)).toBe(true);
		expect(decideAutoClear({ ...base, call: 'high' })).toBe(true);
	});

	it.each([
		['the instance requires a platform admin', { isManualResumeRequired: true }],
		['other evidence still calls for a suspension', { call: 'critical' as const }],
		['nothing recorded who imposed it', { trigger: undefined }],
		['it is a ban', { status: 'banned' }],
		['its trigger has not cleared', { condition: { ...cleared, isClear: false } }],
	])('does not resume when %s', (_label, override) => {
		expect(decideAutoClear({ ...base, ...override })).toBe(false);
	});

	it('clears a check-set warning whose trigger cleared, whatever the manual-check setting says', () => {
		expect(decideAutoClear({ ...base, status: 'warned' })).toBe(true);
		expect(decideAutoClear({ ...base, status: 'warned', isManualResumeRequired: true })).toBe(true);
	});

	it.each([
		['other evidence still calls for a warning', { call: 'high' as const }],
		['other evidence calls for a suspension', { call: 'critical' as const }],
		['nothing recorded who set it', { trigger: undefined }],
	])('keeps a warning when %s', (_label, override) => {
		expect(decideAutoClear({ ...base, status: 'warned', ...override })).toBe(false);
	});
});

describe('carryReplacedTrigger', () => {
	const carry = (trigger: ReputationTrigger, riskLevel: 'high' | 'critical', isClear: boolean) =>
		carryReplacedTrigger({
			status: 'suspended',
			trigger,
			condition: {
				...resumeCondition(trigger, { org: org(0), gmail: [] }, 'suspended'),
				isClear,
			},
			decision: {
				riskLevel,
				reason: '',
				trigger: { code: 'complaint_rate', stream: 'transactional' },
			},
		}).replaced;

	it('carries an uncleared marketing trigger into a suspension of all mail', () => {
		expect(carry({ code: 'bounce_rate' }, 'critical', false)).toEqual({ code: 'bounce_rate' });
		expect(carry({ code: 'bounce_rate' }, 'critical', true)).toBeUndefined();
	});

	it('drops it when the suspension ends in a warning', () => {
		const widened: ReputationTrigger = {
			code: 'complaint_rate',
			stream: 'transactional',
			replaced: { code: 'bounce_rate' },
		};
		expect(carry(widened, 'critical', true)).toEqual({ code: 'bounce_rate' });
		expect(carry(widened, 'high', true)).toBeUndefined();
	});
});

describe('keepsStoredTrigger', () => {
	const marketing: ReputationTrigger = { code: 'bounce_rate' };
	const transactional: ReputationTrigger = { code: 'complaint_rate', stream: 'transactional' };
	const keeps = (input: {
		status?: string;
		trigger: ReputationTrigger;
		to: ReputationTrigger;
		riskLevel?: 'high' | 'critical';
		isClear: boolean;
		isManualResumeRequired?: boolean;
	}) =>
		keepsStoredTrigger({
			status: input.status ?? 'suspended',
			trigger: input.trigger,
			isManualResumeRequired: input.isManualResumeRequired ?? false,
			decision: { riskLevel: input.riskLevel ?? 'critical', reason: '', trigger: input.to },
			condition: {
				...resumeCondition(input.trigger, { org: org(0), gmail: [] }, 'suspended'),
				isClear: input.isClear,
			},
		});

	it('keeps a trigger that has not cleared, and hands off one that has', () => {
		const to: ReputationTrigger = { code: 'complaint_rate' };
		expect(keeps({ trigger: marketing, to, isClear: false })).toBe(true);
		expect(keeps({ trigger: marketing, to, isClear: true })).toBe(false);
	});

	it('widens a marketing suspension to all mail at once, but not on a warning', () => {
		expect(keeps({ trigger: marketing, to: transactional, isClear: false })).toBe(false);
		expect(
			keeps({ trigger: marketing, to: transactional, riskLevel: 'high', isClear: false })
		).toBe(true);
	});

	it('narrows to marketing once the transactional trigger clears, unless an admin has to lift', () => {
		expect(keeps({ trigger: transactional, to: marketing, isClear: false })).toBe(true);
		expect(keeps({ trigger: transactional, to: marketing, isClear: true })).toBe(false);
		expect(
			keeps({
				trigger: transactional,
				to: marketing,
				isClear: true,
				isManualResumeRequired: true,
			})
		).toBe(true);
	});
});
