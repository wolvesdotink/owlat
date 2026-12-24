import { describe, it, expect } from 'vitest';
import { classifyResult, reduce, type DispatchOutcome } from '../outcome.js';
import { dispatchOutcomeCause } from '../../intelligence/bounceCause.js';
import { classifySmtpResponse } from '../../intelligence/smtpClassifier.js';
import type { DestinationProviderKey } from '@owlat/shared/deliverabilityRouting';
import { SMTP_BLOCK_CATEGORIES, type SmtpFailureCategory } from '@owlat/shared/smtpBlockCategories';
import type { AttemptCtx } from '../types.js';
import type { EmailJob, EmailJobResult } from '../../types.js';

function makeJob(overrides: Partial<EmailJob> = {}): EmailJob {
	return {
		messageId: 'msg-001',
		to: 'user@example.com',
		from: 'sender@owlat.com',
		subject: 'Test',
		html: '<p>Hello</p>',
		ipPool: 'transactional',
		organizationId: 'org-1',
		dkimDomain: 'owlat.com',
		...overrides,
	};
}

function makeCtx(overrides: Partial<AttemptCtx> = {}): AttemptCtx {
	const job = overrides.job ?? makeJob();
	return {
		job,
		domain: 'example.com',
		destination: {
			recipientDomain: 'example.com',
			providerKey: 'other',
			throttleKey: 'example.com',
			mx: {
				status: 'deliverable',
				source: 'mx',
				hosts: [{ exchange: 'mx.example.com', priority: 0 }],
			},
			daneDiscoveryAuthenticated: true,
		},
		fromDomain: 'owlat.com',
		pool: 'transactional',
		dedicatedIp: undefined,
		ip: '10.0.0.1',
		eligibilityGeneration: 1,
		providerVolumePressure: 0,
		utcDate: '2026-03-01',
		durationMs: 421,
		...overrides,
	};
}

/** Is `category` a refusal (a ramp hard stop) rather than rate pressure? */
const isBlockCategory = (category: string) =>
	(SMTP_BLOCK_CATEGORIES as ReadonlySet<string>).has(category);

interface PermanentRefusalSample {
	readonly smtpCode: number;
	readonly response: string;
	readonly enhancedCode: string;
	readonly provider: DestinationProviderKey;
	readonly category: SmtpFailureCategory;
}

/** A real `550 5.7.1 ... blocked` reply. */
const BLOCKED_550: PermanentRefusalSample = {
	smtpCode: 550,
	response:
		'550-5.7.1 [203.0.113.10] Our system has detected that this message is likely unsolicited mail. To reduce the amount of spam sent to Gmail, this message has been blocked.',
	enhancedCode: '5.7.1',
	provider: 'gmail',
	category: 'content_rejected',
};

/** Real 5xx refusals receivers return, each with the category the ramp halts on. */
const PERMANENT_REFUSALS: readonly PermanentRefusalSample[] = [
	BLOCKED_550,
	{
		smtpCode: 550,
		response:
			'550 5.7.1 Service unavailable, Client host [203.0.113.10] blocked using Spamhaus; To request removal from this list see https://www.spamhaus.org/query/ip/203.0.113.10',
		enhancedCode: '5.7.1',
		provider: 'microsoft',
		category: 'content_rejected',
	},
	{
		smtpCode: 550,
		response: '550 5.7.23 Sender address rejected: SPF fail for sender domain example.com',
		enhancedCode: '5.7.23',
		provider: 'microsoft',
		category: 'policy_rejected',
	},
	{
		smtpCode: 550,
		response:
			'550 5.7.25 [203.0.113.10] The IP address sending this message does not have a PTR record setup, or the corresponding forward DNS entry does not point to the sending IP.',
		enhancedCode: '5.7.25',
		provider: 'microsoft',
		category: 'policy_rejected',
	},
];

function hardBounceResult(sample: {
	smtpCode: number;
	response: string;
	enhancedCode?: string;
}): EmailJobResult {
	return {
		success: false,
		bounceType: 'hard',
		smtpCode: sample.smtpCode,
		error: sample.response,
		...(sample.enhancedCode === undefined ? {} : { enhancedCode: sample.enhancedCode }),
	};
}

describe('classifyResult', () => {
	it('success → delivered', () => {
		const result: EmailJobResult = {
			success: true,
			smtpCode: 250,
			smtpResponse: 'Queued',
			remoteMessageId: '<remote@isp>',
			enhancedCode: '2.0.0',
		};
		expect(classifyResult(result)).toEqual({
			kind: 'delivered',
			smtpCode: 250,
			smtpResponse: 'Queued',
			remoteMessageId: '<remote@isp>',
			enhancedCode: '2.0.0',
		});
	});

	it('delivered defaults smtpCode to 250 when missing', () => {
		const out = classifyResult({ success: true });
		expect(out.kind).toBe('delivered');
		if (out.kind === 'delivered') expect(out.smtpCode).toBe(250);
	});

	it('bounceType=hard → hard_bounce', () => {
		const out = classifyResult({
			success: false,
			bounceType: 'hard',
			smtpCode: 550,
			error: 'User unknown',
			enhancedCode: '5.1.1',
		});
		expect(out.kind).toBe('hard_bounce');
		if (out.kind === 'hard_bounce') {
			expect(out.smtpCode).toBe(550);
			expect(out.error).toBe('User unknown');
			// The classifier's 5xx fallback must be reachable from dispatch.
			expect(out.classification).toEqual(classifySmtpResponse(550, 'User unknown', '5.1.1'));
			expect(out.classification.category).toBe('unknown');
		}
	});

	it('classifies a 550 5.7.1 block as content_rejected on the hard-bounce path', () => {
		const out = classifyResult(hardBounceResult(BLOCKED_550), BLOCKED_550.provider);
		if (out.kind !== 'hard_bounce') throw new Error('expected a hard bounce');
		expect(out.classification.category).toBe('content_rejected');
		expect(isBlockCategory(out.classification.category)).toBe(true);
	});

	it.each(PERMANENT_REFUSALS)(
		'classifies the $smtpCode $enhancedCode $provider sample as $category on the hard-bounce path',
		(sample) => {
			// The ramp halts on these categories; the hard bounce is the path a 5xx
			// reply actually takes through dispatch.
			const out = classifyResult(hardBounceResult(sample), sample.provider);
			if (out.kind !== 'hard_bounce') throw new Error('expected a hard bounce');
			expect(out.classification.category).toBe(sample.category);
			expect(out.classification).toEqual(
				classifySmtpResponse(sample.smtpCode, sample.response, sample.enhancedCode, sample.provider)
			);
		}
	);

	it('hard_bounce defaults smtpCode to 550', () => {
		const out = classifyResult({ success: false, bounceType: 'hard', error: 'x' });
		expect(out.kind).toBe('hard_bounce');
		if (out.kind === 'hard_bounce') expect(out.smtpCode).toBe(550);
	});

	it('bounceType=deferred → deferred with classification', () => {
		const out = classifyResult({
			success: false,
			bounceType: 'deferred',
			smtpCode: 421,
			error: 'Greylisted, try again in 60 seconds',
		});
		expect(out.kind).toBe('deferred');
		if (out.kind === 'deferred') {
			expect(out.smtpCode).toBe(421);
			expect(out.classification.category).toBe('greylisted');
			expect(out.classification.suggestedDelayMs).toBeGreaterThan(0);
		}
	});

	it('failure without bounceType → soft_bounce', () => {
		const out = classifyResult({ success: false, error: 'Connection refused' });
		expect(out).toEqual({ kind: 'soft_bounce', error: 'Connection refused' });
	});

	// W8 AMBIGUOUS_TIMEOUT: the post-DATA drop gets its OWN discriminated arm — it
	// must NOT collapse into hard_bounce (no fabricated smtpCode, no suppression).
	it('bounceType=ambiguous → ambiguous (never hard_bounce)', () => {
		const out = classifyResult({
			success: false,
			bounceType: 'ambiguous',
			error: 'connection dropped after DATA',
		});
		expect(out).toEqual({ kind: 'ambiguous', error: 'connection dropped after DATA' });
		expect(out.kind).not.toBe('hard_bounce');
	});
});

describe('reduce(delivered)', () => {
	const outcome: DispatchOutcome = {
		kind: 'delivered',
		smtpCode: 250,
		smtpResponse: 'Queued',
		remoteMessageId: '<remote@isp>',
		enhancedCode: '2.0.0',
	};

	it('produces the canonical 8-effect list and no defer', () => {
		const { effects, defer } = reduce(outcome, makeCtx());
		expect(defer).toBeUndefined();
		expect(effects.map((e) => e.kind)).toEqual([
			'domain_throttle_success',
			'circuit_breaker_outcome',
			'smtp_response',
			'warming_record',
			'metrics_record',
			'domain_failure_clear',
			'log_delivery_event',
			'notify_convex',
		]);
	});

	it('emits the email.sent notify_convex event', () => {
		const { effects } = reduce(outcome, makeCtx());
		const notify = effects.find((e) => e.kind === 'notify_convex');
		expect(notify).toBeDefined();
		if (notify?.kind === 'notify_convex') {
			expect(notify.event.event).toBe('sent');
			expect(notify.event.messageId).toBe('msg-001');
			expect(notify.event.organizationId).toBe('org-1');
			expect(notify.event.recipient).toBe('user@example.com');
			expect(notify.event.destinationProvider).toBe('other');
			expect(notify.event.remoteMessageId).toBe('<remote@isp>');
		}
	});

	// PR-15: a delivery for a campaign-stream job bumps the per-campaign
	// delivered counter — the denominator for the bounce-side complaint rate.
	it('emits campaign_delivery_record when the job carries a campaign Feedback-ID', () => {
		// A realistic Convex doc id (the parser now rejects non-id-shaped values).
		const campaignId = 'jh71d9k2m3n4p5q6r7s8t9v0w1x2y3z4';
		const job = makeJob({ headers: { 'Feedback-ID': `campaign:${campaignId}:topic:ab12cd` } });
		const { effects } = reduce(outcome, makeCtx({ job }));
		const record = effects.find((e) => e.kind === 'campaign_delivery_record');
		expect(record).toEqual({ kind: 'campaign_delivery_record', campaignId });
	});

	it('echoes the job correlation id on every webhook it reduces to, and none when absent', () => {
		const job = makeJob({ correlationId: 'txn_V1StGXR8_Z5jdHi6' });
		const correlated = reduce(outcome, makeCtx({ job })).effects;
		const plain = reduce(outcome, makeCtx()).effects;

		for (const effect of correlated.filter((e) => e.kind === 'notify_convex')) {
			expect(effect).toMatchObject({ event: { correlationId: 'txn_V1StGXR8_Z5jdHi6' } });
		}
		for (const effect of plain.filter((e) => e.kind === 'notify_convex')) {
			if (effect.kind === 'notify_convex') expect(effect.event).not.toHaveProperty('correlationId');
		}
	});

	it('does NOT emit campaign_delivery_record for a txn Feedback-ID', () => {
		const job = makeJob({ headers: { 'Feedback-ID': 'txn:none:none:ab12cd' } });
		const { effects } = reduce(outcome, makeCtx({ job }));
		expect(effects.some((e) => e.kind === 'campaign_delivery_record')).toBe(false);
	});

	it('does NOT emit campaign_delivery_record when the job has no headers', () => {
		const { effects } = reduce(outcome, makeCtx());
		expect(effects.some((e) => e.kind === 'campaign_delivery_record')).toBe(false);
	});
});

describe('reduce(hard_bounce)', () => {
	const outcome: DispatchOutcome = {
		kind: 'hard_bounce',
		smtpCode: 550,
		error: 'User unknown',
		enhancedCode: '5.1.1',
		classification: classifySmtpResponse(550, 'User unknown', '5.1.1'),
	};

	it('produces the canonical 9-effect list with suppress_recipient last and no defer', () => {
		const { effects, defer } = reduce(outcome, makeCtx());
		expect(defer).toBeUndefined();
		expect(effects.map((e) => e.kind)).toEqual([
			'circuit_breaker_outcome',
			'smtp_response',
			'domain_throttle_reject',
			'warming_record',
			'metrics_record',
			'log_delivery_event',
			'notify_convex',
			'notify_convex',
			'suppress_recipient',
		]);
	});

	it('notifies the bounce with the receiver text, then the classified response', () => {
		const { effects } = reduce(outcome, makeCtx());
		const notified = effects.flatMap((e) => (e.kind === 'notify_convex' ? [e.event] : []));
		expect(notified.map((event) => event.event)).toEqual(['bounced', 'smtp.classified']);
		expect(notified[0]?.message).toBe('User unknown');
		expect(notified[0]?.smtpCategory).toBeUndefined();
		expect(notified[1]?.smtpCategory).toBe('unknown');
	});

	it('logs the classified category beside the hard bounce', () => {
		const { effects } = reduce(outcome, makeCtx());
		const log = effects.find((e) => e.kind === 'log_delivery_event');
		if (log?.kind !== 'log_delivery_event') throw new Error('expected a delivery log');
		expect(log.event).toMatchObject({ status: 'bounced', bounceType: 'hard', category: 'unknown' });
	});

	it('reports a 550 5.7.1 block as content_rejected (issue #866)', () => {
		// THE CLEAREST REFUSAL SIGNAL a receiver sends. It used to reach Convex only
		// as a bounce, so the ramp's block clause never counted it.
		const blocked = classifyResult(hardBounceResult(BLOCKED_550), BLOCKED_550.provider);
		const classified = reduce(blocked, makeCtx()).effects.find(
			(e) => e.kind === 'notify_convex' && e.event.event === 'smtp.classified'
		);
		if (classified?.kind !== 'notify_convex') throw new Error('expected a classified response');
		expect(classified.event.smtpCategory).toBe('content_rejected');
		expect(isBlockCategory(classified.event.smtpCategory ?? '')).toBe(true);
	});

	it('suppress_recipient targets the recipient with hard_bounce reason', () => {
		const { effects } = reduce(outcome, makeCtx());
		const suppress = effects.find((e) => e.kind === 'suppress_recipient');
		expect(suppress).toEqual({
			kind: 'suppress_recipient',
			address: 'user@example.com',
			reason: 'hard_bounce',
		});
	});

	it('notify_convex carries bounceType: hard', () => {
		const { effects } = reduce(outcome, makeCtx());
		const notify = effects.find((e) => e.kind === 'notify_convex');
		if (notify?.kind === 'notify_convex') {
			expect(notify.event.event).toBe('bounced');
			expect(notify.event.bounceType).toBe('hard');
		}
	});
});

describe('member test delivery effect isolation', () => {
	it.each([
		{
			outcome: {
				kind: 'delivered',
				smtpCode: 250,
				smtpResponse: 'Queued',
				remoteMessageId: undefined,
				enhancedCode: '2.0.0',
			},
			notifications: 1,
		},
		{
			outcome: {
				kind: 'hard_bounce',
				smtpCode: 550,
				error: 'No such user',
				enhancedCode: '5.1.1',
				classification: classifySmtpResponse(550, 'No such user', '5.1.1'),
			},
			notifications: 2,
		},
	] satisfies { outcome: DispatchOutcome; notifications: number }[])(
		'retains lifecycle/log evidence but no production state for $outcome.kind',
		({ outcome, notifications }) => {
			const job = makeJob({ deliveryDomain: 'member_test' });
			const { effects } = reduce(outcome, makeCtx({ job }));
			expect(effects.map((effect) => effect.kind)).toEqual([
				'log_delivery_event',
				...Array.from({ length: notifications }, () => 'notify_convex'),
			]);
			for (const notify of effects.filter((effect) => effect.kind === 'notify_convex')) {
				expect(notify).toMatchObject({
					kind: 'notify_convex',
					event: { messageId: 'msg-001', deliveryDomain: 'member_test' },
				});
				if (notify.kind === 'notify_convex') {
					expect(notify.event.recipient).toBeUndefined();
					expect(notify.event.destinationProvider).toBeUndefined();
					expect(notify.event.primarySendingDomain).toBeUndefined();
				}
			}
		}
	);
});

describe('reduce(deferred)', () => {
	it('produces the canonical 6-effect list plus a defer from the classification', () => {
		const outcome: DispatchOutcome = {
			kind: 'deferred',
			smtpCode: 421,
			error: 'Try again in 120 seconds',
			enhancedCode: undefined,
			classification: {
				category: 'greylisted',
				retryable: true,
				suggestedDelayMs: 120_000,
				countAsBounce: false,
			},
		};

		const { effects, defer } = reduce(outcome, makeCtx());
		expect(effects.map((e) => e.kind)).toEqual([
			'domain_throttle_defer',
			'smtp_response',
			'warming_record',
			'metrics_record',
			'log_delivery_event',
			'notify_convex',
		]);
		expect(defer).toEqual({
			delayMs: 120_000,
			reason: expect.stringContaining('greylisted'),
		});
	});

	it('reports the retryable response to Convex as a MEASUREMENT and nothing else (issue #501)', () => {
		// THE DENOMINATOR of the ramp's gate-2 block clause. This branch used to
		// emit no `notify_convex` at all, so the only category Convex ever saw was a
		// refusal — which, divided by itself, is a 100% block rate on the first one
		// a healthy cell ever collected.
		//
		// It is `smtp.classified` and NOT `bounced`: the message is still in flight
		// and re-enters the queue below, so an event that moved the send status
		// would terminalize a message the receiver merely asked us to retry.
		const outcome: DispatchOutcome = {
			kind: 'deferred',
			smtpCode: 421,
			error: 'Try again in 120 seconds',
			enhancedCode: undefined,
			classification: {
				category: 'greylisted',
				retryable: true,
				suggestedDelayMs: 120_000,
				countAsBounce: false,
			},
		};

		const notified = reduce(outcome, makeCtx()).effects.filter((e) => e.kind === 'notify_convex');
		expect(notified).toHaveLength(1);
		const only = notified[0];
		if (only?.kind !== 'notify_convex') throw new Error('expected a notify_convex effect');
		expect(only.event.event).toBe('smtp.classified');
		expect(only.event.smtpCategory).toBe('greylisted');
		expect(only.event.messageId).toBe(makeCtx().job.messageId);
		// It carries NO cell and NO arm: this service knows neither, and Convex
		// resolves both from the send's assignment row.
		expect(only.event).not.toHaveProperty('cell');
		expect(only.event).not.toHaveProperty('arm');
	});
});

describe('reduce(deferred) — a temporary refusal of our sending identity', () => {
	// A 4xx asks for a retry whatever its text says. The wording sets the category,
	// so the ramp counts the refusal and its cause is the sender, and a long wait,
	// but only the message's age limit ends the message.
	const deferral = (sample: { smtpCode: number; response: string; enhancedCode?: string }) =>
		classifyResult({
			success: false,
			bounceType: 'deferred',
			smtpCode: sample.smtpCode,
			error: sample.response,
			smtpPhase: 'rcpt',
			...(sample.enhancedCode === undefined ? {} : { enhancedCode: sample.enhancedCode }),
		});

	const TEMPORARY_REFUSALS = [
		{
			name: 'a Gmail 421 4.7.0 for a low domain reputation',
			smtpCode: 421,
			response:
				'Our system has detected that this message is suspicious due to the very low reputation of the sending domain. To best protect our users from spam, the message has been blocked.',
			enhancedCode: '4.7.0',
			category: 'content_rejected',
		},
		{
			name: 'a 450 4.7.1 zen.spamhaus.org listing',
			smtpCode: 450,
			response: 'Service unavailable; client host [192.0.2.1] blocked using zen.spamhaus.org',
			enhancedCode: '4.7.1',
			category: 'content_rejected',
		},
		{
			name: 'a 451 spam policy with no enhanced code',
			smtpCode: 451,
			response: 'Message rejected due to spam policy',
			category: 'content_rejected',
		},
		{
			name: 'a 450 4.7.1 HELO rejection',
			smtpCode: 450,
			response: '<mta.example.org>: Helo command rejected: Host not found',
			enhancedCode: '4.7.1',
			category: 'policy_rejected',
		},
		{
			name: 'a United Internet 450 policy refusal',
			smtpCode: 450,
			response: 'Requested mail action not taken\nReject due to policy restrictions.',
			category: 'policy_rejected',
		},
		{
			name: 'a United Internet 421 policy refusal',
			smtpCode: 421,
			response: 'Rejected due to policy violations',
			category: 'policy_rejected',
		},
	] as const;

	it.each(TEMPORARY_REFUSALS)('$name is retried after 30 minutes', (sample) => {
		const outcome = deferral(sample);
		const { effects, defer } = reduce(outcome, makeCtx());
		expect(defer?.delayMs).toBe(30 * 60_000);
		// The retryable effect list: no `bounced` event and no suppression.
		expect(effects.map((e) => (e.kind === 'notify_convex' ? e.event.event : e.kind))).toEqual([
			'domain_throttle_defer',
			'smtp_response',
			'warming_record',
			'metrics_record',
			'log_delivery_event',
			'smtp.classified',
		]);
		const classified = effects.find((e) => e.kind === 'notify_convex');
		if (classified?.kind !== 'notify_convex') throw new Error('expected a classified response');
		expect(classified.event.smtpCategory).toBe(sample.category);
		expect(isBlockCategory(sample.category)).toBe(true);
		// The cause a message carries if it expires on these deferrals.
		expect(dispatchOutcomeCause(outcome)).toBe('sender');
	});

	it('still re-defers a retryable greylist deferral (regression guard)', () => {
		const error = 'Greylisted, try again in 90 seconds';
		const outcome: DispatchOutcome = {
			kind: 'deferred',
			smtpCode: 450,
			error,
			enhancedCode: undefined,
			classification: classifySmtpResponse(450, error, undefined),
		};
		const { defer, effects } = reduce(outcome, makeCtx());
		expect(defer).toBeDefined();
		expect(effects[0]?.kind).toBe('domain_throttle_defer');
	});
});

describe('reduce — a refusal of our sending identity keeps the recipient', () => {
	// A receiver refusing OUR IP, domain, authentication or content says nothing
	// about the address. The attempt still ends and still trains every sender-side
	// signal, but the recipient is not suppressed and Convex is told the bounce is
	// the sender's, so it does not blocklist the address either.
	function rejection(sample: {
		smtpCode: number;
		response: string;
		enhancedCode?: string;
		smtpPhase: EmailJobResult['smtpPhase'];
	}): EmailJobResult {
		return {
			success: false,
			bounceType: sample.smtpCode >= 500 ? 'hard' : 'deferred',
			smtpCode: sample.smtpCode,
			error: sample.response,
			smtpPhase: sample.smtpPhase,
			...(sample.enhancedCode === undefined ? {} : { enhancedCode: sample.enhancedCode }),
		};
	}

	const bouncedEvent = (effects: ReturnType<typeof reduce>['effects']) => {
		const bounce = effects.find((e) => e.kind === 'notify_convex' && e.event.event === 'bounced');
		if (bounce?.kind !== 'notify_convex') throw new Error('expected a bounced notification');
		return bounce.event;
	};

	/** GMX, WEB.DE, mail.com and IONOS send no enhanced status codes. */
	const UNITED_INTERNET_POLICY_554 =
		'Transaction failed\nReject due to policy restrictions.\nFor explanation visit https://postmaster.gmx.net/en/error-messages?ip=192.0.2.1&c=hi';

	const SENDER_REFUSALS = [
		{
			name: '550 5.7.1 Spamhaus blocklisting at RCPT',
			smtpCode: 550,
			response: '550 5.7.1 Service unavailable; client host [203.0.113.10] blocked using Spamhaus',
			enhancedCode: '5.7.1',
			smtpPhase: 'rcpt',
		},
		{
			name: '550 5.7.26 unauthenticated mail after DATA',
			smtpCode: 550,
			response: '550 5.7.26 This mail is unauthenticated, which poses a security risk',
			enhancedCode: '5.7.26',
			smtpPhase: 'data-final',
		},
		{
			name: '554 at the greeting',
			smtpCode: 554,
			response: '554 IP=203.0.113.10 - A problem occurred.',
			smtpPhase: 'greeting',
		},
		{
			name: '550 at MAIL FROM with no enhanced code',
			smtpCode: 550,
			response: '550 Access denied',
			smtpPhase: 'mail',
		},
		{
			name: 'a United Internet policy refusal after DATA',
			smtpCode: 554,
			response: UNITED_INTERNET_POLICY_554,
			smtpPhase: 'data-final',
		},
		{
			name: 'a United Internet policy refusal at RCPT that opens like an unknown mailbox',
			smtpCode: 550,
			response:
				'Requested action not taken: mailbox unavailable\nReject due to policy restrictions.\nFor explanation visit https://postmaster.gmx.net/en/error-messages?ip=192.0.2.1&c=hi',
			smtpPhase: 'rcpt',
		},
		{
			name: 'a United Internet refusal of the sender domain DNS at RCPT',
			smtpCode: 550,
			response:
				'Requested action not taken: mailbox unavailable\nInvalid DNS MX or A/AAAA resource record',
			smtpPhase: 'rcpt',
		},
		{
			name: 'an unclassified 554 after DATA',
			smtpCode: 554,
			response: '554 Transaction failed',
			smtpPhase: 'data-final',
		},
		{
			// RFC 5321's stock 550 text, which it also gives for policy refusals.
			name: 'the stock 550 text after DATA',
			smtpCode: 550,
			response: '550 Requested action not taken: mailbox unavailable',
			smtpPhase: 'data-final',
		},
		{
			name: 'a Microsoft block with no enhanced code at RCPT',
			provider: 'microsoft',
			smtpCode: 550,
			response:
				"Unfortunately, messages from [192.0.2.1] weren't sent. Please contact your Internet service provider since part of their network is on our block list (S3140).",
			smtpPhase: 'rcpt',
		},
		{
			name: 'an SC-001 at RCPT',
			provider: 'microsoft',
			smtpCode: 550,
			response: 'SC-001 Mail rejected by Outlook.com for policy reasons.',
			smtpPhase: 'rcpt',
		},
		{
			name: 'a permanent Yahoo sender refusal with no enhanced code at RCPT',
			provider: 'yahoo',
			smtpCode: 553,
			response: '[TSS09] All messages from 192.0.2.1 will be permanently deferred',
			smtpPhase: 'rcpt',
		},
		{
			name: 'a permanent rate limit with no enhanced code at RCPT',
			smtpCode: 550,
			response: '550 Too many connections from your IP',
			smtpPhase: 'rcpt',
		},
	] as const;

	it.each(SENDER_REFUSALS)('$name: terminal, recipient kept', (sample) => {
		const outcome = classifyResult(
			rejection(sample),
			'provider' in sample ? sample.provider : undefined
		);
		const { effects, defer } = reduce(outcome, makeCtx());
		expect(defer).toBeUndefined();
		expect(effects.some((e) => e.kind === 'suppress_recipient')).toBe(false);
		expect(bouncedEvent(effects)).toMatchObject({ bounceType: 'hard', bounceCause: 'sender' });
		// Every sender-side signal still sees the refusal.
		expect(effects.map((e) => e.kind)).toEqual([
			'circuit_breaker_outcome',
			'smtp_response',
			'domain_throttle_reject',
			'warming_record',
			'metrics_record',
			'log_delivery_event',
			'notify_convex',
			'notify_convex',
			// A refusal at the greeting is every host refusing the connection.
			...(sample.smtpPhase === 'greeting' ? ['domain_failure_record'] : []),
		]);
	});

	it.each([
		SENDER_REFUSALS[0],
		{ ...SENDER_REFUSALS[4], name: 'a United Internet policy refusal' },
	])('counts $name toward the ramp block clause', (sample) => {
		const outcome = classifyResult(rejection(sample));
		const classified = reduce(outcome, makeCtx()).effects.find(
			(e) => e.kind === 'notify_convex' && e.event.event === 'smtp.classified'
		);
		if (classified?.kind !== 'notify_convex') throw new Error('expected a classified response');
		expect(isBlockCategory(classified.event.smtpCategory ?? '')).toBe(true);
	});

	const RECIPIENT_REFUSALS = [
		{
			name: '550 5.1.1 unknown user at RCPT',
			smtpCode: 550,
			response: '550 5.1.1 <user@example.com>: Recipient address rejected: User unknown',
			enhancedCode: '5.1.1',
			smtpPhase: 'rcpt',
		},
		{
			name: '550 5.2.1 disabled mailbox at RCPT',
			smtpCode: 550,
			response: '550 5.2.1 The email account that you tried to reach is disabled',
			enhancedCode: '5.2.1',
			smtpPhase: 'rcpt',
		},
		{
			name: 'an unclassified 550 at RCPT',
			smtpCode: 550,
			response: '550 Requested action not taken',
			smtpPhase: 'rcpt',
		},
		{
			name: 'an unknown user with no enhanced code at RCPT',
			smtpCode: 550,
			response: '550 No such user here',
			smtpPhase: 'rcpt',
		},
		{
			name: 'an unavailable mailbox with no enhanced code at RCPT',
			smtpCode: 550,
			response: '550 mailbox unavailable',
			smtpPhase: 'rcpt',
		},
		{
			name: 'the stock 550 text at RCPT',
			smtpCode: 550,
			response: '550 Requested action not taken: mailbox unavailable',
			smtpPhase: 'rcpt',
		},
		{
			name: 'an unknown user with no enhanced code after DATA',
			smtpCode: 550,
			response: '550 No such user here',
			smtpPhase: 'data-final',
		},
		{
			name: 'a 5.1.1 that also says spam',
			smtpCode: 550,
			response: '550 5.1.1 <spam-trap@example.com>: user unknown',
			enhancedCode: '5.1.1',
			smtpPhase: 'rcpt',
		},
	] as const;

	it.each(RECIPIENT_REFUSALS)('$name: recipient suppressed', (sample) => {
		const { effects } = reduce(classifyResult(rejection(sample)), makeCtx());
		expect(effects.at(-1)).toEqual({
			kind: 'suppress_recipient',
			address: 'user@example.com',
			reason: 'hard_bounce',
		});
		expect(bouncedEvent(effects).bounceCause).toBeUndefined();
	});

	it('keeps a recipient whose server failed to verify the sender', () => {
		const outcome = classifyResult(
			rejection({
				smtpCode: 550,
				response: '550 Sender verify failed: no such user',
				smtpPhase: 'rcpt',
			})
		);
		expect(dispatchOutcomeCause(outcome)).toBe('sender');
	});

	it("a mailbox reported full after DATA stays the recipient's", () => {
		const outcome = classifyResult(
			rejection({ smtpCode: 452, response: '452 Mailbox full', smtpPhase: 'data-final' })
		);
		expect(dispatchOutcomeCause(outcome)).toBe('recipient');
	});

	it('a synthetic Null MX refusal still suppresses the recipient', () => {
		const nullMx: EmailJobResult = {
			success: false,
			error: 'Recipient domain example.com explicitly does not accept email (Null MX)',
			bounceType: 'hard',
			smtpCode: 556,
			enhancedCode: '5.1.10',
		};
		const { effects } = reduce(classifyResult(nullMx), makeCtx());
		expect(effects.at(-1)?.kind).toBe('suppress_recipient');
	});
});

describe('classifySmtpResponse — bounded input', () => {
	it('reads only the start of an overlong reply', () => {
		expect(classifySmtpResponse(550, `${'x'.repeat(10)} spam`).category).toBe('content_rejected');
		expect(classifySmtpResponse(550, `${'x'.repeat(4096)} spam`).category).toBe('unknown');
	});
});

describe('classifySmtpResponse — retry-delay regression guards', () => {
	it("'421 too many connections' → rate_limited with a 900000ms delay", () => {
		const c = classifySmtpResponse(421, '421 too many connections', undefined);
		expect(c.category).toBe('rate_limited');
		expect(c.retryable).toBe(true);
		expect(c.suggestedDelayMs).toBe(900_000);
	});

	it("'450 try again in 90 seconds' → greylisted with a ~90000ms delay", () => {
		const c = classifySmtpResponse(450, '450 try again in 90 seconds', undefined);
		expect(c.category).toBe('greylisted');
		expect(c.retryable).toBe(true);
		expect(c.suggestedDelayMs).toBe(90_000);
	});
});

describe('reduce — every MX host refused the connection at the greeting or EHLO', () => {
	// The MX loop moves on after a greeting or EHLO reply, so a result that
	// still carries one of those phases means every host gave one. The domain
	// refused our connections as a whole, as surely as a refused TCP connect.
	const refusals: ReadonlyArray<readonly [string, EmailJobResult]> = [
		[
			'421 at the greeting',
			{
				success: false,
				bounceType: 'deferred',
				smtpCode: 421,
				smtpPhase: 'greeting',
				error: '421 mx.example.com Service not available, closing transmission channel',
			},
		],
		[
			'554 to EHLO',
			{
				success: false,
				bounceType: 'hard',
				smtpCode: 554,
				smtpPhase: 'ehlo',
				error: '554 5.7.1 mx.example.com does not accept mail from you',
				enhancedCode: '5.7.1',
			},
		],
	];

	it.each(refusals)('%s records one domain connection failure', (_name, result) => {
		const { effects } = reduce(classifyResult(result), makeCtx());
		expect(effects.filter((e) => e.kind === 'domain_failure_record')).toEqual([
			{ kind: 'domain_failure_record', domain: 'example.com', bounceCause: 'sender' },
		]);
	});

	it('a refusal at RCPT TO is about the message and records none', () => {
		const { effects } = reduce(
			classifyResult({
				success: false,
				bounceType: 'deferred',
				smtpCode: 450,
				smtpPhase: 'rcpt',
				error: '450 4.2.1 mailbox temporarily unavailable',
				enhancedCode: '4.2.1',
			}),
			makeCtx()
		);
		expect(effects.some((e) => e.kind === 'domain_failure_record')).toBe(false);
	});
});

describe('reduce — a refusal about one mailbox leaves the provider alone', () => {
	// A full mailbox, or one that receives mail too quickly, says nothing about
	// our IP, our rate or the domain. The message is retried; every other message
	// to the provider keeps its speed.
	const refusal = (
		smtpCode: number,
		error: string,
		enhancedCode?: string,
		smtpPhase: EmailJobResult['smtpPhase'] = 'rcpt'
	): EmailJobResult => ({
		success: false,
		bounceType: 'deferred',
		smtpCode,
		error,
		smtpPhase,
		...(enhancedCode === undefined ? {} : { enhancedCode }),
	});
	const reduceAt = (result: EmailJobResult, provider: DestinationProviderKey) =>
		reduce(
			classifyResult(result, provider),
			makeCtx({
				destination: { ...makeCtx().destination, providerKey: provider, throttleKey: provider },
			})
		);

	const MAILBOX_REFUSALS: ReadonlyArray<readonly [string, EmailJobResult, number]> = [
		[
			'452 4.2.2 full mailbox',
			refusal(452, '452 4.2.2 The recipient is over their storage quota', '4.2.2'),
			3_600_000,
		],
		[
			'450 4.2.1 mailbox receiving too quickly',
			refusal(450, '450 4.2.1 The user is receiving mail too quickly, resend later', '4.2.1'),
			30_000,
		],
		[
			'452 4.2.2 after DATA',
			refusal(452, '452 4.2.2 Mailbox full', '4.2.2', 'data-final'),
			3_600_000,
		],
		['552 5.2.2 full mailbox', refusal(552, '552 5.2.2 Mailbox full', '5.2.2'), 3_600_000],
		[
			'a 4.2.1 whose text reads like a rate limit',
			refusal(450, '450 4.2.1 Too many messages for this user', '4.2.1'),
			900_000,
		],
		[
			'450 4.1.1 unverified address',
			refusal(
				450,
				'450 4.1.1 <user@example.com>: Recipient address rejected: unverified address',
				'4.1.1'
			),
			30_000,
		],
		[
			'450 4.1.2 recipient domain not resolving',
			refusal(
				450,
				'450 4.1.2 <user@example.com>: Recipient address rejected: Domain not found',
				'4.1.2'
			),
			30_000,
		],
	];

	it.each(MAILBOX_REFUSALS)('%s: retried, no provider signal', (_name, result, delayMs) => {
		const { effects, defer } = reduceAt(result, 'gmail');
		expect(effects.map((e) => e.kind)).toEqual([
			'metrics_record',
			'log_delivery_event',
			'notify_convex',
		]);
		// The provider's `deferred` metric can move its mail onto the relay.
		expect(effects[0]).toMatchObject({ outcome: 'error' });
		expect(effects[1]).toMatchObject({ event: { status: 'deferred' } });
		expect(effects[2]).toMatchObject({ event: { event: 'smtp.classified' } });
		expect(defer?.delayMs).toBe(delayMs);
	});

	const PROVIDER_DEFERRALS: ReadonlyArray<readonly [string, EmailJobResult]> = [
		['421 with a mailbox code', refusal(421, '421 4.2.1 Closing connection', '4.2.1')],
		['a mailbox code at MAIL FROM', refusal(452, '452 4.2.2 Over quota', '4.2.2', 'mail')],
		['the generic 4.2.0', refusal(450, '450 4.2.0 Recipient address rejected', '4.2.0')],
		[
			'a sender address that does not resolve',
			refusal(
				450,
				'450 4.1.8 <sender@example.com>: Sender address rejected: Domain not found',
				'4.1.8'
			),
		],
		['the generic 4.1.0', refusal(450, '450 4.1.0 Address rejected', '4.1.0')],
		['421 with an address code', refusal(421, '421 4.1.1 Closing connection', '4.1.1')],
		['an address code at MAIL FROM', refusal(450, '450 4.1.1 Rejected', '4.1.1', 'mail')],
		['a full server disk', refusal(452, '452 4.3.1 Insufficient system storage', '4.3.1')],
		['a sending quota', refusal(450, '450 4.7.1 Sending quota exceeded', '4.7.1')],
		['a quota reply with no enhanced code', refusal(450, '450 Hourly quota exceeded')],
		['greylisting', refusal(451, '451 4.7.1 Greylisted, please try again later', '4.7.1')],
		[
			'a block worded like greylisting',
			refusal(421, '421 4.7.0 Unsolicited mail from your IP. Try again later', '4.7.0'),
		],
	];

	it.each(PROVIDER_DEFERRALS)('%s: still slows the provider down', (_name, result) => {
		const { effects, defer } = reduceAt(result, 'gmail');
		expect(effects.map((e) => e.kind)).toEqual([
			'domain_throttle_defer',
			'smtp_response',
			'warming_record',
			'metrics_record',
			'log_delivery_event',
			'notify_convex',
		]);
		expect(effects[3]).toMatchObject({ outcome: 'deferred' });
		expect(defer).toBeDefined();
	});
});

describe('reduce(soft_bounce)', () => {
	it('keeps a retryable soft bounce provisional until the four-day expiry', () => {
		const outcome: DispatchOutcome = { kind: 'soft_bounce', error: 'Connection refused' };

		const { effects, defer } = reduce(outcome, makeCtx());
		expect(effects.map((e) => e.kind)).toEqual([
			'circuit_breaker_outcome',
			'warming_record',
			'domain_failure_record',
			'metrics_record',
			'log_delivery_event',
		]);
		expect(effects).toContainEqual({
			kind: 'domain_failure_record',
			domain: 'example.com',
			bounceCause: 'recipient',
		});
		expect(defer).toEqual({
			delayMs: 60_000,
			reason: expect.stringContaining('Soft bounce'),
		});
	});

	it('does not emit a premature terminal callback while the soft bounce will retry', () => {
		const outcome: DispatchOutcome = { kind: 'soft_bounce', error: 'Connection refused' };
		const { effects } = reduce(outcome, makeCtx());
		const notify = effects.find((e) => e.kind === 'notify_convex');
		expect(notify).toBeUndefined();
	});
});

describe('reduce — the retry delay escalates with the deferrals one message has spent', () => {
	const ONE_HOUR = 3_600_000;

	/** The defer delay for one message after it has been deferred `remoteDeferrals` times. */
	function deferDelayAfter(
		outcome: DispatchOutcome,
		remoteDeferrals: number,
		ctx: Partial<AttemptCtx> = {}
	): number {
		const job = makeJob(remoteDeferrals === 0 ? {} : { remoteDeferrals });
		const { defer } = reduce(outcome, makeCtx({ ...ctx, job }));
		if (!defer) throw new Error('expected a defer');
		return defer.delayMs;
	}

	function deferredBy(smtpCode: number, response: string): DispatchOutcome {
		return {
			kind: 'deferred',
			smtpCode,
			error: response,
			enhancedCode: undefined,
			classification: classifySmtpResponse(smtpCode, response, undefined),
		};
	}

	const softBounce: DispatchOutcome = { kind: 'soft_bounce', error: 'All MX hosts failed' };

	it('makes the nth soft bounce of one message wait longer than the first, up to an hour', () => {
		const delays = Array.from({ length: 40 }, (_, n) => deferDelayAfter(softBounce, n));

		expect(delays[0]).toBe(60_000);
		expect(delays[5]).toBeGreaterThan(delays[0]!);
		for (let n = 1; n < delays.length; n++) {
			expect(delays[n]).toBeGreaterThanOrEqual(delays[n - 1]!);
		}
		expect(Math.max(...delays)).toBe(ONE_HOUR);
	});

	it('escalates an unclassified 4xx from its 30s floor to an hour', () => {
		const generic = deferredBy(451, '451 4.3.0 Temporary local problem');
		const delays = Array.from({ length: 9 }, (_, n) => deferDelayAfter(generic, n));

		expect(delays).toEqual([
			30_000,
			60_000,
			120_000,
			240_000,
			480_000,
			960_000,
			1_920_000,
			ONE_HOUR,
			ONE_HOUR,
		]);
	});

	it('keeps a greylist delay on the early attempts so greylisting still clears in minutes', () => {
		const greylisted = deferredBy(450, '450 4.7.1 Greylisted, please try again in 300 seconds');

		expect([0, 1, 2, 3].map((n) => deferDelayAfter(greylisted, n))).toEqual([
			300_000, 300_000, 300_000, 300_000,
		]);
		expect(deferDelayAfter(greylisted, 4)).toBe(480_000);
	});

	it('keeps a provider delay above the ladder, and the volume-pressure lengthening, as the floor', () => {
		const rateLimited = deferredBy(421, '421 too many connections');
		expect(deferDelayAfter(rateLimited, 0)).toBe(900_000);
		expect(deferDelayAfter(rateLimited, 3)).toBe(900_000);
		expect(deferDelayAfter(rateLimited, 30)).toBe(ONE_HOUR);

		// Three recent pressure events lengthen the 15-minute floor eightfold, past
		// the ladder's hour, and the ladder never shortens it.
		const pressure = { providerVolumePressure: 3 };
		expect(deferDelayAfter(rateLimited, 0, pressure)).toBe(2 * ONE_HOUR);
		expect(deferDelayAfter(rateLimited, 30, pressure)).toBe(2 * ONE_HOUR);
	});
});

describe('reduce(ambiguous)', () => {
	// W8/I2: the post-DATA ambiguous drop is TERMINAL (no defer, no next-MX) but
	// must NOT be a bounce — the message may have been delivered. The reducer
	// emits neither suppression, a synthetic 5xx smtp_response, nor any
	// reputation penalty (circuit-breaker / throttle-reject / warming-bounce /
	// bounced notify_convex). It DOES notify Convex with a terminal, non-bounce
	// `failed` event so the message row leaves "sending".
	const outcome: DispatchOutcome = {
		kind: 'ambiguous',
		error: 'Ambiguous delivery outcome (phase data-final, no server reply)',
	};

	it('is terminal (defer: undefined) — never requeued', () => {
		const { defer } = reduce(outcome, makeCtx());
		expect(defer).toBeUndefined();
	});

	it('emits a neutral metric + delivery log + a terminal failed notify — no suppression', () => {
		const { effects } = reduce(outcome, makeCtx());
		expect(effects.map((e) => e.kind)).toEqual([
			'metrics_record',
			'log_delivery_event',
			'notify_convex',
		]);
	});

	it('does NOT suppress the recipient', () => {
		const { effects } = reduce(outcome, makeCtx());
		expect(effects.some((e) => e.kind === 'suppress_recipient')).toBe(false);
	});

	it('does NOT fabricate an smtp_response (no reply was received)', () => {
		const { effects } = reduce(outcome, makeCtx());
		expect(effects.some((e) => e.kind === 'smtp_response')).toBe(false);
	});

	it('does NOT penalise reputation (no circuit-breaker bounce, throttle-reject, or warming-bounce)', () => {
		const { effects } = reduce(outcome, makeCtx());
		expect(effects.some((e) => e.kind === 'circuit_breaker_outcome')).toBe(false);
		expect(effects.some((e) => e.kind === 'domain_throttle_reject')).toBe(false);
		expect(effects.some((e) => e.kind === 'warming_record')).toBe(false);
	});

	it('notifies Convex with a terminal `failed` event — NOT `bounced`, and no bounceType', () => {
		const { effects } = reduce(outcome, makeCtx());
		const notify = effects.find((e) => e.kind === 'notify_convex');
		expect(notify).toBeDefined();
		if (notify?.kind === 'notify_convex') {
			expect(notify.event.event).toBe('failed');
			expect(notify.event.event).not.toBe('bounced');
			expect(notify.event.bounceType).toBeUndefined();
			expect(notify.event.messageId).toBe(makeJob().messageId);
			expect(notify.event.organizationId).toBe(makeJob().organizationId);
			expect(notify.event.severity).toBe('warning');
		}
	});

	it('records the metric as a neutral error, not a bounce', () => {
		const { effects } = reduce(outcome, makeCtx());
		const m = effects.find((e) => e.kind === 'metrics_record');
		if (m?.kind === 'metrics_record') {
			expect(m.outcome).toBe('error');
		}
	});

	it('logs a terminal failed event tagged ambiguous_post_data', () => {
		const { effects } = reduce(outcome, makeCtx());
		const log = effects.find((e) => e.kind === 'log_delivery_event');
		if (log?.kind === 'log_delivery_event') {
			expect(log.event.status).toBe('failed');
			expect(log.event.reason).toBe('ambiguous_post_data');
		}
	});
});

describe('reduce — shared invariants', () => {
	it('metrics_record uses job.ipPool (the requested pool), not the resolved pool', () => {
		const job = makeJob({ ipPool: 'campaign' });
		const ctx = makeCtx({ job, pool: 'transactional' });
		const outcome: DispatchOutcome = {
			kind: 'delivered',
			smtpCode: 250,
			smtpResponse: undefined,
			remoteMessageId: undefined,
			enhancedCode: undefined,
		};

		const { effects } = reduce(outcome, ctx);
		const m = effects.find((e) => e.kind === 'metrics_record');
		if (m?.kind === 'metrics_record') {
			// Matches pre-deepening handler at lines 191, 239, 292, 329 — all
			// pass `job.ipPool`, not the resolved pool, to metrics.record.
			expect(m.pool).toBe('campaign');
		}
	});

	it('log_delivery_event uses the resolved pool (matches handler:206, 254, 305, 342)', () => {
		const job = makeJob({ ipPool: 'campaign' });
		const ctx = makeCtx({ job, pool: 'transactional' });
		const outcome: DispatchOutcome = {
			kind: 'delivered',
			smtpCode: 250,
			smtpResponse: undefined,
			remoteMessageId: undefined,
			enhancedCode: undefined,
		};

		const { effects } = reduce(outcome, ctx);
		const log = effects.find((e) => e.kind === 'log_delivery_event');
		if (log?.kind === 'log_delivery_event') {
			expect(log.event.pool).toBe('transactional');
		}
	});
});

describe('reduce — which outcomes report smtp.classified (issue #866)', () => {
	const classification = (smtpCode: number, error: string) =>
		classifySmtpResponse(smtpCode, error, undefined);

	it.each<{ name: string; outcome: DispatchOutcome; classified: boolean }>([
		{
			name: 'hard_bounce',
			outcome: classifyResult(hardBounceResult(BLOCKED_550)),
			classified: true,
		},
		{
			name: 'deferred (greylisted)',
			outcome: {
				kind: 'deferred',
				smtpCode: 450,
				error: 'Greylisted, try again in 90 seconds',
				enhancedCode: undefined,
				classification: classification(450, 'Greylisted, try again in 90 seconds'),
			},
			classified: true,
		},
		{
			name: 'deferred (spam policy)',
			outcome: {
				kind: 'deferred',
				smtpCode: 451,
				error: '451 Message rejected due to spam policy',
				enhancedCode: undefined,
				classification: classification(451, '451 Message rejected due to spam policy'),
			},
			classified: true,
		},
		{
			name: 'delivered',
			outcome: {
				kind: 'delivered',
				smtpCode: 250,
				smtpResponse: 'Queued',
				remoteMessageId: undefined,
				enhancedCode: '2.0.0',
			},
			classified: false,
		},
		{
			name: 'soft_bounce',
			outcome: { kind: 'soft_bounce', error: 'Connection refused' },
			classified: false,
		},
		{
			name: 'ambiguous',
			outcome: { kind: 'ambiguous', error: 'connection dropped after DATA' },
			classified: false,
		},
	])('$name → smtp.classified: $classified', ({ outcome, classified }) => {
		const reports = reduce(outcome, makeCtx()).effects.filter(
			(e) => e.kind === 'notify_convex' && e.event.event === 'smtp.classified'
		);
		expect(reports).toHaveLength(classified ? 1 : 0);
	});

	/** What each attempt of one message reports, its retry state carried along. */
	const reportedAcross = (replies: Array<[code: number, error: string]>, provider?: 'gmail') => {
		let job = makeJob();
		return replies.map(([smtpCode, error]) => {
			const classified = classifySmtpResponse(smtpCode, error, undefined, provider);
			const { effects, defer } = reduce(
				{
					kind: smtpCode >= 500 ? 'hard_bounce' : 'deferred',
					smtpCode,
					error,
					enhancedCode: undefined,
					classification: classified,
				},
				makeCtx({ job })
			);
			if (defer?.refusalReported) job = { ...job, refusalReported: true };
			return effects.flatMap((e) =>
				e.kind === 'notify_convex' && e.event.event === 'smtp.classified'
					? [e.event.smtpCategory]
					: []
			);
		});
	};

	it('reports nothing more about a message once its refusal was reported', () => {
		// The block clause needs 20 responses, fewer than one message collects in a
		// day of retries: a refusal and its later greylisting would halt a cell.
		expect(
			reportedAcross([
				[450, '450 Greylisted, try again in 90 seconds'],
				[450, '450 blocked using zen.spamhaus.org'],
				[450, '450 blocked using zen.spamhaus.org'],
				[450, '450 Greylisted, try again in 90 seconds'],
				[554, '554 Reject due to policy restrictions.'],
			])
		).toEqual([['greylisted'], ['content_rejected'], [], [], []]);
	});

	it('reports a refused IP identity on every attempt', () => {
		const reply: [number, string] = [421, '421 4.7.23 Missing PTR'];
		expect(reportedAcross([reply, reply], 'gmail')).toEqual([
			['gmail_ip_identity'],
			['gmail_ip_identity'],
		]);
	});
});
