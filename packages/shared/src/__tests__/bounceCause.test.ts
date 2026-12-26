import { describe, expect, it } from 'vitest';
import {
	readSmtpReply,
	relayBounceCause,
	reportedRefusalCause,
	smtpRefusalCause,
	smtpReplyEnhancedCode,
} from '../bounceCause';

describe('the party an enhanced code names', () => {
	it.each([
		['5.1.1', 'recipient'],
		['5.2.2', 'recipient'],
		['5.1.7', 'sender'],
		['5.7.1', 'sender'],
		['4.7.26', 'sender'],
		['5.7.13', 'recipient'],
	] as const)('%s names the %s, whatever the relay left open', (status, cause) => {
		expect(relayBounceCause('address-failed', { status })).toBe(cause);
		expect(relayBounceCause('unattributed', { status })).toBe(cause);
	});

	it.each(['5.0.0', '4.4.7', 'not-a-code'])('%s names nobody', (status) => {
		expect(relayBounceCause('address-failed', { status })).toBe('recipient');
		expect(relayBounceCause('unattributed', { status })).toBe('sender');
	});
});

describe('smtpReplyEnhancedCode', () => {
	it.each([
		['smtp; 550 5.1.1 user unknown', '5.1.1'],
		['smtp;554 5.7.1 blocked', '5.7.1'],
		['550-5.7.26 unauthenticated', '5.7.26'],
		['452 4.2.2 over quota', '4.2.2'],
		['smtp; 550 user unknown', undefined],
		// A code in the prose, not after the reply code, is not read.
		['Your message to x was rejected (see 5.7.1)', undefined],
		['X-Postfix; unknown user', undefined],
	])('%s → %s', (diagnostic, code) => {
		expect(smtpReplyEnhancedCode(diagnostic)).toBe(code);
	});
});

describe('readSmtpReply', () => {
	it.each([
		['smtp; 550 5.1.1 user unknown', { code: 550, enhancedCode: '5.1.1' }],
		['SMTP;554-Transaction failed\n554-Reject due to policy', { code: 554 }],
		['421 4.7.0 try later', { code: 421, enhancedCode: '4.7.0' }],
	])('%j', (diagnostic, reply) => {
		expect(readSmtpReply(diagnostic)).toMatchObject(reply);
	});

	it.each(['X-Postfix; 550 5.7.1 rejected', 'mail rejected with 550 5.7.1', '', undefined])(
		'%j is no reply of the remote server',
		(diagnostic) => {
			expect(readSmtpReply(diagnostic)).toBeUndefined();
		}
	);
});

describe('the code that decides a reported refusal', () => {
	const cause = (status: string | undefined, diagnostic: string) =>
		reportedRefusalCause(status, readSmtpReply(diagnostic));

	it('keeps a specific Status', () => {
		expect(cause('5.1.1', 'smtp; 550 5.7.1 blocked')).toBe('recipient');
	});

	it('reads the remote reply behind a generic or absent Status', () => {
		expect(cause('5.0.0', 'smtp; 554 5.7.1 no reason given')).toBe('sender');
		expect(cause('5.0.0', 'smtp; 550 user unknown')).toBe('recipient');
		expect(cause(undefined, 'smtp; 550 5.1.1 blocked by policy')).toBe('recipient');
	});
});

describe('relayBounceCause', () => {
	it("keeps the relay's own verdict on a named party", () => {
		expect(relayBounceCause('sender', { status: '5.1.1' })).toBe('sender');
		expect(relayBounceCause('recipient', { status: '5.7.1' })).toBe('recipient');
	});

	it('lets a code that names a party decide the rest', () => {
		expect(relayBounceCause('address-failed', { status: '5.7.1' })).toBe('sender');
		expect(relayBounceCause('unattributed', { status: '4.2.2' })).toBe('recipient');
		// The code outranks the wording around it.
		expect(
			relayBounceCause('address-failed', { diagnostic: 'smtp; 550 5.1.1 spamhaus: no such user' })
		).toBe('recipient');
	});

	it('blames the address only when the relay reported it failed', () => {
		expect(relayBounceCause('address-failed', { status: '5.0.0' })).toBe('recipient');
		expect(relayBounceCause('unattributed', {})).toBe('sender');
	});

	it.each([
		'smtp; 554-Transaction failed\n554-Reject due to policy restrictions.',
		'smtp; 550 IP address is block listed',
		'smtp; 550 Part of their network is on our block list (S3140).',
		'smtp; 554 Service refused, blocked using zen.spamhaus.org',
		'554 Too many connections from your host',
		'smtp; 554 Reject due to policy restrictions, please try again later',
		'smtp; 550 Sender verify failed: no such user',
		'smtp; 550 Authentication required',
	])('a refusal without a code is judged by its wording: %j', (diagnostic) => {
		expect(relayBounceCause('address-failed', { status: '5.0.0', diagnostic })).toBe('sender');
	});

	it.each([
		'smtp; 550 No such user here',
		'smtp; 550 Requested action not taken: mailbox unavailable',
		'smtp; 552 Mailbox full',
		// A filter's name is no verdict when the reply says who it is about.
		'smtp; 550 No such user here (mx1.spamfilter.example.net)',
		'smtp; 550 <info@example.com>: user unknown, protected by Barracuda',
		'X-Postfix; mail rejected due to policy restrictions',
	])('wording that does not refuse us leaves the address failed: %j', (diagnostic) => {
		expect(relayBounceCause('address-failed', { status: '5.0.0', diagnostic })).toBe('recipient');
	});

	it('wording never turns an unattributed bounce against the address', () => {
		expect(relayBounceCause('unattributed', { diagnostic: 'smtp; 550 No such user here' })).toBe(
			'sender'
		);
	});
});

describe('smtpRefusalCause', () => {
	it.each(['auth_required', 'gmail_tls_required'] as const)(
		'blames us for %s at RCPT TO without an enhanced code',
		(category) => {
			expect(
				smtpRefusalCause({
					stage: undefined,
					enhancedCode: undefined,
					classification: { category },
				})
			).toBe('sender');
		}
	);
});
