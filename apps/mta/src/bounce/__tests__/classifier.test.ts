import { describe, expect, it, vi } from 'vitest';
import { classifyBounce } from '../classifier.js';

vi.mock('../../monitoring/logger.js', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

describe('classifyBounce', () => {
	describe('ARF complaints', () => {
		it('detects feedback-report as complaint', () => {
			const result = classifyBounce('This is a feedback-report from the ISP');
			expect(result.type).toBe('complained');
			expect(result.bounceType).toBe('hard');
		});

		it('detects feedback-type: abuse as complaint', () => {
			const result = classifyBounce('feedback-type: abuse\nreported-domain: example.com');
			expect(result.type).toBe('complained');
			expect(result.bounceType).toBe('hard');
		});
	});

	describe('enhanced status codes', () => {
		it('classifies 5.1.1 as hard bounce', () => {
			const result = classifyBounce('550 5.1.1 User not found');
			expect(result.bounceType).toBe('hard');
			expect(result.diagnosticCode).toBeDefined();
		});

		it('classifies 5.2.2 (mailbox full) as soft bounce', () => {
			const result = classifyBounce('552 5.2.2 Mailbox full');
			expect(result.bounceType).toBe('soft');
		});

		it('classifies 5.7.1 as hard bounce', () => {
			const result = classifyBounce('550 5.7.1 Message rejected');
			expect(result.bounceType).toBe('hard');
		});

		it('classifies 4.2.1 as soft bounce', () => {
			const result = classifyBounce('450 4.2.1 Mailbox temporarily unavailable');
			expect(result.bounceType).toBe('soft');
		});
	});

	describe('structured RFC 3464 DSN fields (§2.3)', () => {
		// A minimal standards DSN whose only enhanced code lives in the
		// machine-readable message/delivery-status part — the human-readable text
		// carries no code. The free-text regex alone would default this to soft.
		it('classifies a Status: 5.1.1 + Action: failed delivery-status part as hard', () => {
			const deliveryStatus = [
				'Reporting-MTA: dns; mx.example.com',
				'',
				'Final-Recipient: rfc822; user@example.com',
				'Action: failed',
				'Status: 5.1.1',
			].join('\n');
			// No enhanced code in the human-readable prose.
			const body = `Your message could not be delivered.\n${deliveryStatus}`;

			const result = classifyBounce(body);
			expect(result.bounceType).toBe('hard');
			expect(result.diagnosticCode).toBe('5.1.1');
		});

		it('classifies a Status: 4.2.1 delivery-status part as soft', () => {
			const deliveryStatus = [
				'Reporting-MTA: dns; mx.example.com',
				'',
				'Final-Recipient: rfc822; user@example.com',
				'Action: delayed',
				'Status: 4.2.1',
			].join('\n');
			const body = `Your message is delayed.\n${deliveryStatus}`;

			const result = classifyBounce(body);
			expect(result.bounceType).toBe('soft');
			expect(result.diagnosticCode).toBe('4.2.1');
		});

		it('treats the structured Status: field over a stray number elsewhere in the body', () => {
			// Prose mentions a "5.1.1" lookalike that is part of an unrelated id,
			// but the authoritative Status: field is a temporary 4.x code.
			const deliveryStatus = [
				'Final-Recipient: rfc822; user@example.com',
				'Action: delayed',
				'Status: 4.7.1',
			].join('\n');
			const body = `Reference 4.5.1.1 in queue.\n${deliveryStatus}`;

			const result = classifyBounce(body);
			expect(result.bounceType).toBe('soft');
			expect(result.diagnosticCode).toBe('4.7.1');
		});

		it('treats an explicit Action: failed with no Status: code as hard', () => {
			const deliveryStatus = [
				'Final-Recipient: rfc822; user@example.com',
				'Action: failed',
				'Diagnostic-Code: smtp; 550 Requested action not taken',
			].join('\n');
			const body = `Delivery problem.\n${deliveryStatus}`;

			const result = classifyBounce(body);
			expect(result.bounceType).toBe('hard');
		});
	});

	describe('pattern matching', () => {
		it('detects "user unknown" as hard bounce', () => {
			const result = classifyBounce('user unknown at this domain');
			expect(result.bounceType).toBe('hard');
		});

		it('detects "mailbox full" as soft bounce', () => {
			const result = classifyBounce('mailbox full, try again later');
			expect(result.bounceType).toBe('soft');
		});

		it('detects "greylisted" as soft bounce', () => {
			const result = classifyBounce('Message greylisted, please retry');
			expect(result.bounceType).toBe('soft');
		});

		it('when both hard and soft patterns are present, soft wins', () => {
			const result = classifyBounce('user unknown but also mailbox full');
			expect(result.bounceType).toBe('soft');
		});
	});

	// ── PR-72 regression-lock: RFC 3463 enhanced-status-code class mapping ──
	//
	// Locks the class→disposition table classifyByEnhancedCode encodes:
	//   5.1.1 → hard (address)        5.2.2 → soft (mailbox-full exception)
	//   5.7.1 → hard (policy)         4.2.x → soft (transient class-4)
	//   class 2 (success codes)       → falls through (no 4/5 branch) → default soft
	// A standards DSN may carry only the machine-readable `Status:` code, so each
	// case is asserted both inline-in-prose AND in a structured delivery-status
	// part. If a future edit drops the 5.2.2 exception or routes class-4 to hard,
	// these fail. See EMAIL_BEST_PRACTICES_AUDIT_2026-06-21.md "PR-72".
	describe('RFC 3463 class mapping table (PR-72 regression-lock)', () => {
		const cases: ReadonlyArray<{ code: string; bounceType: 'hard' | 'soft' }> = [
			{ code: '5.1.1', bounceType: 'hard' }, // permanent address
			{ code: '5.2.2', bounceType: 'soft' }, // mailbox full — soft despite 5xx
			{ code: '5.7.1', bounceType: 'hard' }, // permanent policy/security
			{ code: '4.2.0', bounceType: 'soft' }, // transient class-4
			{ code: '4.2.2', bounceType: 'soft' }, // transient class-4
		];

		it.each(cases)('inline prose code $code → $bounceType', ({ code, bounceType }) => {
			const result = classifyBounce(`Delivery status ${code} reported`);
			expect(result.bounceType).toBe(bounceType);
			expect(result.type).toBe('bounced');
		});

		it.each(cases)('structured Status: $code → $bounceType', ({ code, bounceType }) => {
			const deliveryStatus = [
				'Final-Recipient: rfc822; user@example.com',
				`Action: ${code.startsWith('4') ? 'delayed' : 'failed'}`,
				`Status: ${code}`,
			].join('\n');
			const result = classifyBounce(`Report.\n${deliveryStatus}`);
			expect(result.bounceType).toBe(bounceType);
			expect(result.diagnosticCode).toBe(code);
		});

		it('a class-2 (success) enhanced code falls through to the soft default', () => {
			// classifyByEnhancedCode has no class-2 branch, so a 2.x.x code is not a
			// classification — the engine falls through to the free-text heuristic,
			// which has no matching pattern and defaults to soft (never auto-hard).
			const result = classifyBounce('250 2.0.0 message accepted');
			expect(result.type).toBe('bounced');
			expect(result.bounceType).toBe('soft');
		});

		it('a structured Status: 2.x.x part also falls through to soft (class-2 not permanent)', () => {
			const deliveryStatus = [
				'Final-Recipient: rfc822; user@example.com',
				'Action: relayed',
				'Status: 2.1.5',
			].join('\n');
			const result = classifyBounce(`Relayed.\n${deliveryStatus}`);
			expect(result.bounceType).toBe('soft');
		});
	});

	describe('who the refusal is about', () => {
		// A DSN's 5.7.x / 4.7.x code is a security or policy verdict on OUR
		// sending identity. It still ends the send, but the address is fine, so the
		// classification names the sender and Convex keeps the recipient.
		const dsn = (status: string, diagnostic: string) =>
			[
				'Final-Recipient: rfc822; user@example.com',
				`Action: ${status.startsWith('4') ? 'delayed' : 'failed'}`,
				`Status: ${status}`,
				`Diagnostic-Code: smtp; ${diagnostic}`,
			].join('\n');

		it.each([
			{
				status: '5.7.1',
				diagnostic: '550 5.7.1 Client host blocked using Spamhaus',
				bounceType: 'hard',
			},
			{
				status: '5.7.26',
				diagnostic: '550 5.7.26 This mail is unauthenticated',
				bounceType: 'hard',
			},
			{
				status: '5.1.8',
				diagnostic: "553 5.1.8 Sender's domain does not exist",
				bounceType: 'hard',
			},
			{ status: '4.7.1', diagnostic: '451 4.7.1 Service unavailable', bounceType: 'soft' },
		] as const)(
			"Status: $status is the sender's ($bounceType)",
			({ status, diagnostic, bounceType }) => {
				const result = classifyBounce(`Report.\n${dsn(status, diagnostic)}`);
				expect(result.bounceType).toBe(bounceType);
				expect(result.bounceCause).toBe('sender');
			}
		);

		it("an inline 5.7.1 in prose is the sender's too", () => {
			const result = classifyBounce('550 5.7.1 Message rejected');
			expect(result.bounceType).toBe('hard');
			expect(result.bounceCause).toBe('sender');
		});

		// A reporting MTA that only knows the reply class writes `Status: 5.0.0`
		// and keeps the remote server's reply, enhanced code included, in the
		// `smtp`-typed Diagnostic-Code (RFC 3464 §2.3.6).
		it.each([
			{ status: '5.0.0', diagnostic: '550 5.7.1 Client host blocked using Spamhaus' },
			{ status: '5.0.0', diagnostic: '550-5.7.26 This mail is unauthenticated' },
			{ status: '4.0.0', diagnostic: '451 4.7.1 Try again later' },
		])(
			"Status: $status with a sender code in Diagnostic-Code ($diagnostic) is the sender's",
			({ status, diagnostic }) => {
				const result = classifyBounce(`Report.\n${dsn(status, diagnostic)}`);
				expect(result.bounceType).toBe(status.startsWith('5') ? 'hard' : 'soft');
				expect(result.bounceCause).toBe('sender');
				expect(result.diagnosticCode).toBe(status);
			}
		);

		it('a folded smtp Diagnostic-Code still yields its enhanced code', () => {
			const result = classifyBounce(
				[
					'Final-Recipient: rfc822; user@example.com',
					'Action: failed',
					'Status: 5.0.0',
					'Diagnostic-Code: smtp;',
					' 550 5.7.1 Service unavailable; client host blocked',
				].join('\n')
			);
			expect(result.bounceCause).toBe('sender');
		});

		// GMX, WEB.DE, mail.com and IONOS send no enhanced codes, so the reporting
		// MTA has only a status that names nobody, or none at all.
		it.each(['5.0.0', '5.5.0', undefined])(
			"a United Internet policy refusal under Status: %s is the sender's",
			(status) => {
				const result = classifyBounce(
					[
						'Final-Recipient: rfc822; user@example.com',
						'Action: failed',
						...(status === undefined ? [] : [`Status: ${status}`]),
						'Diagnostic-Code: smtp; 554-Transaction failed 554-Reject due to policy',
						'    restrictions. 554 For explanation visit',
						'    https://postmaster.gmx.net/en/error-messages?ip=192.0.2.1&c=hi',
					].join('\n')
				);
				expect(result.bounceType).toBe('hard');
				expect(result.bounceCause).toBe('sender');
			}
		);

		it.each([
			{
				status: '5.0.0',
				diagnostic:
					'554-gmx.net (mxgmx104) Nemesis ESMTP Service not available 554-No SMTP service 554-IP address is block listed.',
			},
			{ status: '4.4.7', diagnostic: '450 Reject due to policy restrictions.' },
		])(
			"a United Internet refusal under Status: $status ($diagnostic) is the sender's",
			({ status, diagnostic }) => {
				expect(classifyBounce(`Report.\n${dsn(status, diagnostic)}`).bounceCause).toBe('sender');
			}
		);

		it('a non-smtp Diagnostic-Code never decides the cause', () => {
			const result = classifyBounce(
				[
					'Final-Recipient: rfc822; user@example.com',
					'Action: failed',
					'Status: 5.0.0',
					'Diagnostic-Code: X-Postfix; 550 5.7.1 rejected by local policy',
				].join('\n')
			);
			expect(result.bounceCause).toBeUndefined();
		});

		it.each([
			{ status: '5.1.1', diagnostic: '550 5.1.1 User unknown' },
			{ status: '5.2.1', diagnostic: '550 5.2.1 Mailbox disabled' },
			{ status: '5.7.13', diagnostic: '525 5.7.13 User account disabled' },
			{ status: '5.0.0', diagnostic: '550 Requested action not taken' },
			{ status: '5.0.0', diagnostic: '550 No such user here' },
			{ status: '5.0.0', diagnostic: '550 Requested action not taken: mailbox unavailable' },
			{ status: '5.0.0', diagnostic: '550 5.1.1 User unknown' },
			// A specific Status is authoritative; only a generic X.0.0 defers.
			{ status: '5.1.1', diagnostic: '550 5.7.1 Relaying denied' },
		])('Status: $status stays a recipient bounce', ({ status, diagnostic }) => {
			const result = classifyBounce(`Report.\n${dsn(status, diagnostic)}`);
			expect(result.bounceType).toBe('hard');
			expect(result.bounceCause).toBeUndefined();
		});
	});

	describe('a report without the RFC 3464 fields', () => {
		const copy = [
			'--- Below this line is a copy of the message.',
			'',
			'Received: from mail.example.org',
			'Subject: Our new spam policy',
			'',
			'We rebuilt our reputation. Read why 554 Reject due to policy restrictions is gone.',
		];
		const qmail = (...reply: string[]) =>
			[
				'Hi. This is the qmail-send program at relay.example.net.',
				"I'm afraid I wasn't able to deliver your message to the following addresses.",
				'',
				'<user@example.com>:',
				'192.0.2.25 does not like recipient.',
				...reply,
				'Giving up on 192.0.2.25.',
				'',
				...copy,
			].join('\n');
		const exim = (...reply: string[]) =>
			[
				'A message that you sent could not be delivered to one or more of its recipients.',
				'',
				'  user@example.com',
				'    host mx.example.com [192.0.2.25]',
				'    SMTP error from remote mail server after RCPT TO:<user@example.com>:',
				...reply.map((line) => `    ${line}`),
				'',
				'------ This is a copy of your message, including all the headers. ------',
				...copy,
			].join('\n');

		it.each([
			[
				'qmail, GMX',
				qmail(
					'Remote host said: 554-Transaction failed',
					'554-Reject due to policy restrictions.',
					'554 For explanation visit https://postmaster.gmx.net/en/error-messages'
				),
			],
			['exim, GMX', exim('554-Transaction failed', '554-Reject due to policy restrictions.')],
			[
				'exim, Microsoft without a code',
				exim('550 Part of their network is on our block list (S3140).'),
			],
			['one line', 'host mx.example.com[192.0.2.25] said: 550 IP address is block listed'],
			[
				'old Exim, one line per reply line',
				'host mx.example.com [192.0.2.25]: 554-Reject due to policy restrictions.\n554 For explanation visit https://postmaster.gmx.net',
			],
			[
				'sendmail transcript',
				'   ----- Transcript of session follows -----\n>>> DATA\n<<< 554 Reject due to policy restrictions\n554 5.0.0 Service unavailable',
			],
			[
				'a banner above the reply',
				'--- Undelivered mail returned to sender ---\nSubject: Delivery failed\n\n554 Reject due to policy restrictions',
			],
			['no reply code', 'Your message was rejected due to policy violations.'],
			['a code that names nobody', exim('554 5.3.0 Rejected, blocked using zen.spamhaus.org')],
		])("a refusal of our identity is the sender's (%s)", (_name, body) => {
			expect(classifyBounce(body).bounceCause).toBe('sender');
		});

		it.each([
			['qmail', qmail('Remote host said: 550 No such user here')],
			['exim', exim('550 Requested action not taken: mailbox unavailable')],
			['old Exim', 'host mx.spamfilter.example [192.0.2.1]: 550 No such user'],
			['no reply', 'Mail system at antispam.example\n\nSorry, no such user here.'],
			['a code', exim('550 5.1.1 User unknown, see our spam policy')],
		])('an unknown user stays a recipient bounce, whatever the copy says (%s)', (_name, body) => {
			const result = classifyBounce(body);
			expect(result.bounceType).toBe('hard');
			expect(result.bounceCause).toBeUndefined();
		});
	});

	describe('defaults and edge cases', () => {
		it('defaults to soft bounce when no patterns match', () => {
			const result = classifyBounce('some generic error occurred');
			expect(result.bounceType).toBe('soft');
		});

		it('truncates messages longer than 500 characters', () => {
			const longBody = 'x'.repeat(600);
			const result = classifyBounce(longBody);
			expect(result.message).toBeDefined();
			expect(result.message!.length).toBeLessThanOrEqual(503); // 500 + '...'
			expect(result.message!.endsWith('...')).toBe(true);
		});

		it('uses subject for pattern detection', () => {
			const result = classifyBounce('no useful content here', 'user unknown');
			expect(result.bounceType).toBe('hard');
		});
	});
});
