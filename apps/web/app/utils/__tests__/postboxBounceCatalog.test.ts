/**
 * The plain-language bounce catalog (plan idea 2).
 *
 * Two properties matter and neither is cosmetic:
 *
 *  1. FAULT ATTRIBUTION IS HONEST. The red row tells someone whether they broke
 *     something. Telling a user their setup is at fault when a stranger's
 *     mailbox is simply full is the worst failure this module can have, so the
 *     real receiver responses (the same shapes the MTA's classifier suite pins
 *     to their categories) are asserted attribution by attribution.
 *  2. THE CATALOG IS TOTAL. Every category the shipped classifier can emit has
 *     an entry, so a category that reaches the strip can never render blank.
 *
 * The copy itself is asserted through a real catalog lookup — a key that never
 * made it into `en.json` would otherwise pass silently as its own key text.
 */
import { describe, it, expect } from 'vitest';
import { type SmtpFailureCategory } from '@owlat/shared/smtpBlockCategories';

import {
	BOUNCE_CATALOG,
	bounceCause,
	bounceFaultKey,
	explainBounce,
	type BounceCause,
} from '../postboxBounceCatalog';
import { createTestI18n } from '~/__tests__/i18n';

const { t, te } = createTestI18n().global;

describe('bounceCause — the classic personal-mail bounces', () => {
	it('classifies from a bare errorCode when there is no wire text', () => {
		expect(bounceCause({ errorCode: '5.1.1' })).toBe('mailbox_unknown');
	});

	it('falls back to the wording when no enhanced code is present at all', () => {
		expect(bounceCause({ bounceMessage: '550 sorry, no such user here' })).toBe('mailbox_unknown');
		expect(bounceCause({ bounceMessage: '550 message size exceeds maximum permitted' })).toBe(
			'message_too_large'
		);
	});

	it('admits it does not know rather than inventing a diagnosis', () => {
		expect(bounceCause({})).toBe('unknown');
		expect(bounceCause({ bounceMessage: '550 5.5.0 Requested action not taken' })).toBe('unknown');
	});
});

describe('bounceCause — 5.7.1 is split by wording, not by the number', () => {
	// Receivers use 5.7.1 for both "your message looks like spam" and "your
	// sending identity is not authorised", and those two lead a user to opposite
	// next actions. Getting this split wrong is the whole reason the module reads
	// the wording on this code.
	it('reads a DMARC rejection as the sender setup', () => {
		const cause = bounceCause({
			bounceMessage:
				"550 5.7.1 Unauthenticated email from acme.example is not accepted due to domain's DMARC policy.",
		});
		expect(cause).toBe('policy_rejected');
		expect(BOUNCE_CATALOG[cause].fault).toBe('your-setup');
	});

	it('reads a spam rejection as the receiving side', () => {
		const cause = bounceCause({
			bounceMessage:
				'550-5.7.1 [203.0.113.10] Our system has detected that this message is likely unsolicited mail. To reduce the amount of spam sent to Gmail, this message has been blocked.',
		});
		expect(cause).toBe('content_rejected');
		expect(BOUNCE_CATALOG[cause].fault).toBe('their-mailbox');
	});
});

describe('bounceCause — a missing PTR record', () => {
	// The domain's SPF, DKIM and DMARC records are fine; the server's IP is not.
	it.each([
		'550 5.7.25 [203.0.113.10] The IP address sending this message does not have a PTR record setup, or the corresponding forward DNS entry does not point to the sending IP.',
		'server rejected data-final with 550: The IP address sending this message does not have a PTR\nrecord setup',
		'550 5.7.1 Client host rejected: cannot find your reverse hostname, [203.0.113.10]',
		'450 4.7.1 Reverse DNS failure for 203.0.113.10',
		'554 Bad DNS PTR resource record.',
	])('%j', (bounceMessage) => {
		const explanation = explainBounce({ bounceMessage });
		expect(explanation.cause).toBe('gmail_ip_identity');
		expect(explanation.action).toBe('shared.bounceCatalog.reverseDns.action');
	});

	it.each([
		['451 4.7.1 Reverse DNS lookup timed out, please try again later', 'greylisted'],
		['451 4.7.1 Greylisted, reverse DNS check pending', 'greylisted'],
		['450 4.7.25 Temporary reverse DNS failure', 'temporary_failure'],
	])('is not claimed while the check is still open: %j', (bounceMessage, cause) => {
		expect(explainBounce({ bounceMessage })).toMatchObject({ cause, isRetryable: true });
	});

	it('is claimed by a permanent refusal however the check failed', () => {
		expect(bounceCause({ bounceMessage: '550 5.7.1 Reverse DNS lookup failed' })).toBe(
			'gmail_ip_identity'
		);
	});

	it('keeps an SPF failure an SPF failure', () => {
		expect(
			bounceCause({ bounceMessage: '550 5.7.23 SPF fail for sender domain example.com' })
		).toBe('policy_rejected');
	});
});

describe('bounceCause — a block of the sending server', () => {
	// Neither rewriting the message nor finishing SPF, DKIM and DMARC lifts it.
	it.each([
		"550 5.7.1 Unfortunately, messages from [203.0.113.10] weren't sent. Please contact your Internet service provider since part of their network is on our block list (S3140).",
		"550 5.7.1 Unfortunately, messages from [203.0.113.10] weren't sent. Please contact your Internet service provider since part of their network is on our\nblock list (S3150).",
		'550 5.7.606 Access denied, banned sending IP [203.0.113.10]',
		'550 5.7.1 Service unavailable, Client host [203.0.113.10] blocked using zen.spamhaus.org',
		'451 4.7.1 Client host [203.0.113.10] blocked using zen.spamhaus.org',
		'554 IP address is block listed.',
	])('%j', (bounceMessage) => {
		const explanation = explainBounce({ bounceMessage });
		expect(explanation.cause).toBe('sender_blocked');
		expect(explanation.fault).toBe('your-setup');
		expect(explanation.isRetryable).toBe(false);
	});

	it('blames the message, not the server, for a link on a block list', () => {
		expect(bounceCause({ bounceMessage: '554 5.7.1 Blacklisted URL in message' })).toBe(
			'content_rejected'
		);
		expect(bounceCause({ bounceMessage: '550 5.7.1 [BL21] URL Blacklisted' })).toBe(
			'content_rejected'
		);
	});

	it('leaves an unknown user alone when the reply mentions a block list', () => {
		expect(
			bounceCause({ bounceMessage: '550 5.1.1 User unknown, see example.com/blocklist' })
		).toBe('mailbox_unknown');
	});

	it('leaves greylisting alone when the reply mentions a block list', () => {
		expect(bounceCause({ bounceMessage: '451 4.7.1 Greylisted, you are not on a blocklist' })).toBe(
			'greylisted'
		);
	});
});

/**
 * Real 4xx/5xx response shapes receivers send, each with its classified
 * category and whether that category is a refusal (a ramp hard stop).
 */
const SMTP_BLOCK_MESSAGE_SAMPLES: readonly {
	readonly response: string;
	readonly enhancedCode?: string;
	readonly category: SmtpFailureCategory;
	readonly isBlock: boolean;
}[] = [
	{
		response:
			'550-5.7.1 [203.0.113.10] Our system has detected that this message is likely unsolicited mail. To reduce the amount of spam sent to Gmail, this message has been blocked.',
		enhancedCode: '5.7.1',
		category: 'content_rejected',
		isBlock: true,
	},
	{
		response:
			'550 5.7.1 Service unavailable, Client host [203.0.113.10] blocked using Spamhaus; To request removal from this list see https://www.spamhaus.org/query/ip/203.0.113.10',
		enhancedCode: '5.7.1',
		category: 'content_rejected',
		isBlock: true,
	},
	{
		response: '550 5.7.23 Sender address rejected: SPF fail for sender domain example.com',
		enhancedCode: '5.7.23',
		category: 'policy_rejected',
		isBlock: true,
	},
	{
		response:
			'550 5.7.25 [203.0.113.10] The IP address sending this message does not have a PTR record setup, or the corresponding forward DNS entry does not point to the sending IP.',
		enhancedCode: '5.7.25',
		category: 'policy_rejected',
		isBlock: true,
	},
	{
		response:
			'421-4.7.23 The IP address sending this message does not have a PTR record setup, or the 421-4.7.23 corresponding forward DNS entry does not point to the sending IP.',
		enhancedCode: '4.7.23',
		category: 'gmail_ip_identity',
		isBlock: true,
	},
	// ---- rate pressure, deliberately NOT blocks ----
	{
		response:
			'421-4.7.28 Our system has detected an unusual rate of unsolicited mail originating from your IP address.',
		enhancedCode: '4.7.28',
		category: 'gmail_rate_limited',
		isBlock: false,
	},
	{
		response: '421 4.7.0 [TS03] All messages from 203.0.113.10 will be permanently deferred',
		category: 'yahoo_ts03',
		isBlock: false,
	},
	{
		response: '451 4.3.2 The maximum number of concurrent connections has exceeded a limit',
		enhancedCode: '4.3.2',
		category: 'microsoft_resource_throttle',
		isBlock: false,
	},
	{
		response: '451 4.7.1 Greylisting in effect, please try again later',
		category: 'greylisted',
		isBlock: false,
	},
	{
		response: '452 4.2.2 The email account that you tried to reach is over quota',
		enhancedCode: '4.2.2',
		category: 'mailbox_full',
		isBlock: false,
	},
];

describe('fault attribution over real receiver responses', () => {
	// Real 4xx/5xx shapes, not invented strings: the MTA's classifier suite pins
	// the same responses to the same categories. Running the catalog over them is
	// what keeps the words a user reads tied to the responses receivers send.
	it.each(SMTP_BLOCK_MESSAGE_SAMPLES.map((s) => [s.category, s] as const))(
		'attributes the %s sample without blaming the wrong party',
		(_category, sample) => {
			const explanation = explainBounce({
				bounceMessage: sample.response,
				errorCode: sample.enhancedCode,
			});
			// A BLOCK is the receiver refusing our sending identity or our content —
			// never a "wait and it will fix itself" line.
			if (sample.isBlock) {
				// A refusal never reads as "wait and it will sort itself out", and
				// never offers a resend that would be refused identically.
				expect(explanation.fault).not.toBe('temporary');
				expect(explanation.isRetryable).toBe(false);
			} else {
				// The non-block samples are rate pressure and one over-quota mailbox:
				// receiver-side conditions. None of them is the user's setup, so none
				// may send them off to change DNS records that are fine.
				expect(explanation.fault).not.toBe('your-setup');
				expect(explanation.isRetryable).toBe(true);
			}
		}
	);

	it('never sends a user to fix their own setup over someone else’s full mailbox', () => {
		const explanation = explainBounce({
			bounceMessage: '452 4.2.2 The email account that you tried to reach is over quota',
		});
		expect(explanation.fault).toBe('their-mailbox');
		expect(explanation.cause).toBe('mailbox_full');
	});
});

describe('the catalog is total and every line resolves', () => {
	it.each(Object.keys(BOUNCE_CATALOG) as BounceCause[])('%s resolves to real copy', (cause) => {
		const entry = BOUNCE_CATALOG[cause];
		const summary = typeof entry.summary === 'string' ? entry.summary : entry.summary.key;
		expect(te(summary)).toBe(true);
		expect(t(summary)).not.toBe(summary);
		if (entry.action) {
			const action = typeof entry.action === 'string' ? entry.action : entry.action.key;
			expect(te(action)).toBe(true);
			expect(t(action)).not.toBe(action);
		}
	});

	it.each(['your-setup', 'their-mailbox', 'temporary'] as const)(
		'the %s attribution has a rendered label',
		(fault) => {
			expect(te(bounceFaultKey(fault))).toBe(true);
		}
	);
});
