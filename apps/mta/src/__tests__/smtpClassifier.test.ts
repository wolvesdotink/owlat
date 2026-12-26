import { describe, it, expect } from 'vitest';
import { parseReply } from '@owlat/smtp-client';
import { classifySmtpResponse } from '@owlat/shared/smtpClassifier';

/** The longest wait a receiver can ask for: one hour. */
const MAX_GREYLIST_DELAY_MS = 60 * 60 * 1000;

describe('Enhanced SMTP response classifier', () => {
	describe('provider feedback signatures', () => {
		it.each([
			['gmail', '421 4.7.28 Gmail rate limited', '4.7.28', 'gmail_rate_limited', 1_800_000],
			['gmail', '421 4.7.23 Missing PTR', '4.7.23', 'gmail_ip_identity', 3_600_000],
			['gmail', '421 4.7.29 TLS required', '4.7.29', 'gmail_tls_required', 2_700_000],
			['yahoo', '421 TS03 temporarily deferred', undefined, 'yahoo_ts03', 1_800_000],
			['yahoo', '421 TSS04 temporarily deferred', undefined, 'yahoo_tss04', 3_600_000],
			[
				'microsoft',
				'451 4.3.2 temporary system problem',
				'4.3.2',
				'microsoft_resource_throttle',
				1_200_000,
			],
		] as const)(
			'classifies %s with a tuned delay and dashboard annotation',
			(provider, response, enhanced, category, delay) => {
				const result = classifySmtpResponse(421, response, enhanced, provider);
				expect(result.category).toBe(category);
				expect(result.suggestedDelayMs).toBe(delay);
				expect(result.annotation).toBeTruthy();
			}
		);

		it.each([
			['gmail', '421 4.7.28 Gmail rate limited', '4.7.28'],
			['yahoo', '421 TS03 temporarily deferred', undefined],
			['microsoft', '451 4.3.2 temporary system problem', '4.3.2'],
		] as const)(
			'does not apply a %s signature to an unknown or different provider',
			(provider, response, enhanced) => {
				expect(classifySmtpResponse(421, response, enhanced, 'other').category).not.toContain(
					provider
				);
				const differentProvider = provider === 'gmail' ? 'yahoo' : 'gmail';
				expect(
					classifySmtpResponse(421, response, enhanced, differentProvider).category
				).not.toContain(provider);
			}
		);

		// Replies as smtp-client passes them on: codes stripped, wrapped lines joined
		// with a newline, the enhanced code separate.
		const FIRST_WAIT_30_MIN = 30 * 60_000;
		const FIRST_WAIT_60_MIN = 60 * 60_000;
		it.each([
			[
				'yahoo',
				'server rejected mail with 421: [TSS05] Messages from 192.0.2.1 temporarily deferred due to unexpected volume or user complaints - 4.16.55.1; see https://postmaster.yahooinc.com/error-codes',
				'4.7.0',
				'rate_limited',
				FIRST_WAIT_60_MIN,
			],
			[
				'yahoo',
				'server rejected mail with 421: [TS02] Messages from 192.0.2.1 temporarily deferred due to user complaints - 4.16.56.1; see https://postmaster.yahooinc.com/error-codes',
				'4.7.0',
				'rate_limited',
				FIRST_WAIT_60_MIN,
			],
			[
				'microsoft',
				'server rejected data-final with 451: Server busy. Please try again later from [192.0.2.1]. (S77719)',
				'4.7.500',
				'rate_limited',
				FIRST_WAIT_30_MIN,
			],
			[
				'microsoft',
				'server rejected mail with 451: The mail server [192.0.2.1] has been temporarily rate limited due to IP reputation. For e-mail delivery information, see https://aka.ms/postmaster (S775)',
				'4.7.650',
				'rate_limited',
				FIRST_WAIT_30_MIN,
			],
			[
				'microsoft',
				'server rejected rcpt with 451: Access denied, please try again later',
				'4.7.850',
				'rate_limited',
				FIRST_WAIT_30_MIN,
			],
			[
				'microsoft',
				'server rejected mail with 421: RP-001 The mail server IP connecting to Outlook.com server has exceeded the rate limit allowed.',
				undefined,
				'rate_limited',
				FIRST_WAIT_30_MIN,
			],
			[
				'gmail',
				'server rejected data-final with 421: This message is suspicious due to the very low\nreputation of the sending IP address. To protect our users from\nspam, email sent from your IP address has been temporarily rate\nlimited.',
				'4.7.0',
				'gmail_rate_limited',
				FIRST_WAIT_30_MIN,
			],
			[
				'gmail',
				'server rejected data-final with 421: This message is suspicious due to the very low reputation of\nthe sending domain. To best protect our users from spam, the\nmessage has been blocked.',
				'4.7.0',
				'policy_rejected',
				FIRST_WAIT_30_MIN,
			],
			[
				'gmail',
				'server rejected data-final with 421: Gmail has detected an unusual rate of unsolicited email originating\nfrom your DKIM domain example.com. To protect our users from spam,\nemail sent from your domain has been temporarily rate limited.',
				'4.7.28',
				'gmail_rate_limited',
				FIRST_WAIT_30_MIN,
			],
		] as const)('%s: %s', (provider, response, enhanced, category, delay) => {
			const result = classifySmtpResponse(421, response, enhanced, provider);
			expect(result).toMatchObject({
				category,
				retryable: true,
				suggestedDelayMs: delay,
				countAsBounce: false,
			});
			expect(result.annotation).toBeTruthy();
		});

		it.each([
			[
				'microsoft',
				"server rejected mail with 550: Unfortunately, messages from [192.0.2.1] weren't sent. Please contact your Internet service provider since part of their network is on our block list (S3140).",
				'5.7.1',
			],
			[
				'microsoft',
				"server rejected mail with 550: Unfortunately, messages from [192.0.2.1] weren't sent. Please contact your Internet service provider since part of\ntheir network is on our block\nlist (S3150).",
				'5.7.1',
			],
			[
				'microsoft',
				'server rejected rcpt with 550: Access denied, banned sending IP [192.0.2.1]',
				'5.7.606',
			],
			['microsoft', 'server rejected rcpt with 550: Access denied, banned sender', '5.7.511'],
			[
				'microsoft',
				'server rejected mail with 550: SC-001 Mail rejected by Outlook.com for policy reasons.',
				undefined,
			],
			[
				'microsoft',
				'server rejected mail with 550: OU-002 Mail rejected by Outlook.com for policy reasons.',
				undefined,
			],
			[
				'gmail',
				'server rejected data-final with 550: This message is likely suspicious due to the very low\nreputation of the sending IP address. To best protect our users\nfrom spam, the message has been blocked.',
				'5.7.1',
			],
			[
				'yahoo',
				'server rejected mail with 553: [TSS09] All messages from 192.0.2.1 will be permanently deferred; Retrying will NOT succeed.',
				'5.7.2',
			],
		] as const)('%s, a final block: %s', (provider, response, enhanced) => {
			expect(classifySmtpResponse(550, response, enhanced, provider)).toMatchObject({
				category: 'policy_rejected',
				retryable: false,
				countAsBounce: true,
			});
		});

		// Google's documented texts, wrapped as smtp-client passes them on.
		it.each([
			[
				'4.7.24',
				'The SPF record of the sending domain has one or more suspicious entries. To protect our users from spam, email sent from your IP address has been temporarily rate limited.',
				'policy_rejected',
				FIRST_WAIT_60_MIN,
			],
			[
				'4.7.26',
				'This email has been rate limited because it is unauthenticated. Gmail requires all senders\nto authenticate with either SPF or DKIM.',
				'policy_rejected',
				FIRST_WAIT_60_MIN,
			],
			[
				'4.7.27',
				"Your email has been rate limited because SPF authentication didn't pass for this message.",
				'policy_rejected',
				FIRST_WAIT_60_MIN,
			],
			[
				'4.7.30',
				"Your email has been rate limited because DKIM authentication didn't pass for this message.",
				'policy_rejected',
				FIRST_WAIT_60_MIN,
			],
			[
				'4.7.32',
				"Your email has been rate limited because the From: header (RFC5322) in this message isn't aligned with either the authenticated SPF or DKIM organizational domain.",
				'policy_rejected',
				FIRST_WAIT_60_MIN,
			],
			[
				'4.7.40',
				"Your email has been rate limited because the sending domain doesn't have a DMARC record, or the DMARC record doesn't specify a DMARC policy.",
				'policy_rejected',
				FIRST_WAIT_60_MIN,
			],
			[
				'4.7.0',
				'The IP address sending this message does not have a PTR\nrecord, or the corresponding forward DNS entry does not point to the sending IP. To protect our users from spam, email sent from your IP address has been temporarily rate limited.',
				'gmail_ip_identity',
				FIRST_WAIT_60_MIN,
			],
		] as const)('gmail %s, a setup problem of ours: %s', (enhanced, text, category, delay) => {
			const result = classifySmtpResponse(
				421,
				`server rejected data-final with 421: ${text}`,
				enhanced,
				'gmail'
			);
			expect(result).toMatchObject({ category, retryable: true, suggestedDelayMs: delay });
			expect(result.annotation).toMatch(/SPF, DKIM and DMARC|PTR/);
		});

		it.each([
			['5.7.24', 'policy_rejected'],
			['5.7.25', 'gmail_ip_identity'],
			['5.7.26', 'policy_rejected'],
			['5.7.27', 'policy_rejected'],
			['5.7.30', 'policy_rejected'],
			['5.7.32', 'policy_rejected'],
			['5.7.40', 'policy_rejected'],
		] as const)(
			'gmail %s names authentication as the cause of a final refusal',
			(code, category) => {
				const result = classifySmtpResponse(
					550,
					'server rejected data-final with 550: This message was blocked.',
					code,
					'gmail'
				);
				expect(result).toMatchObject({ category, retryable: false, countAsBounce: true });
				expect(result.annotation).toMatch(/SPF, DKIM and DMARC|PTR/);
			}
		);

		it('reads a wrapped reply off the wire', () => {
			const reply = parseReply(
				[
					'421-4.7.0 This message is suspicious due to the very low',
					'421-4.7.0 reputation of the sending IP address. To protect our users from',
					'421 4.7.0 spam, email sent from your IP address has been temporarily rate limited.',
				].join('\r\n')
			);
			expect(
				classifySmtpResponse(reply.code, reply.text, reply.enhancedCode, 'gmail').category
			).toBe('gmail_rate_limited');
		});

		it('reads a Microsoft block code only where the reply puts it', () => {
			expect(
				classifySmtpResponse(
					550,
					'server rejected rcpt with 550: No such user (mx.sc-001.example.com)',
					undefined,
					'microsoft'
				)
			).toMatchObject({ category: 'unknown', recipientUnknown: true });
		});

		it('prefers the parsed enhanced code when response text conflicts', () => {
			const result = classifySmtpResponse(421, '421 4.7.28 rate limit text', '4.7.23', 'gmail');
			expect(result.category).toBe('gmail_ip_identity');
		});
	});
	describe('greylisting detection', () => {
		it('should detect greylisting responses', () => {
			const result = classifySmtpResponse(
				450,
				'450 4.7.1 Greylisted, please try again in 120 seconds'
			);
			expect(result.category).toBe('greylisted');
			expect(result.retryable).toBe(true);
			expect(result.countAsBounce).toBe(false);
		});

		it.each([
			[
				'450 4.2.0 <user@example.com>: Recipient address rejected: Greylisted, see http://postgrey.schweikert.ch/help/example.com.html',
			],
			['451 4.7.1 Greylisted, not blocked. Please try again later'],
			['451 4.7.1 mx-antispam.example.net: please try again later'],
			['451 4.7.1 Temporary DNSBL lookup failure, please try again later'],
			// The check has not finished, so there is no verdict to wait out.
			['451 4.7.1 SPF check failed: temporary DNS error, please try again later'],
			['451 4.7.1 Reverse DNS lookup timed out, please try again later'],
			['450 4.7.1 Sender address rejected: not yet known here, please try again later'],
		])('retries early: %s', (response) => {
			expect(classifySmtpResponse(450, response)).toMatchObject({
				category: 'greylisted',
				suggestedDelayMs: 120_000,
			});
		});

		it.each([
			[
				'450 4.7.1 Client host [192.0.2.1] blocked using zen.spamhaus.org; try again later',
				'content_rejected',
			],
			['421 4.7.0 Unsolicited mail from your IP. Try again later', 'policy_rejected'],
			[
				'421 Your IP address has been\ntemporarily blocked. Please try again\nlater',
				'policy_rejected',
			],
			['451 192.0.2.1 is on our block list, try again in 5 minutes', 'policy_rejected'],
			['421 Reverse DNS failure: Try again later', 'policy_rejected'],
			['450 4.7.1 192.0.2.1 has no PTR\nrecord, please try again later', 'policy_rejected'],
			['451 4.7.1 SPF check failed for example.com, please try again later', 'policy_rejected'],
			['421 Reject due to policy restrictions. Try again later', 'policy_rejected'],
		])('is not fooled by a block that asks for a retry: %s', (response, category) => {
			expect(classifySmtpResponse(421, response)).toEqual({
				category,
				retryable: true,
				suggestedDelayMs: 30 * 60_000,
				countAsBounce: false,
			});
		});

		it('should extract delay from greylisting response', () => {
			const result = classifySmtpResponse(450, '450 Greylisted, try again in 300 seconds');
			expect(result.category).toBe('greylisted');
			expect(result.suggestedDelayMs).toBe(300_000);
		});

		it('should extract delay in minutes', () => {
			const result = classifySmtpResponse(450, '450 Temporarily deferred, try again in 5 minutes');
			expect(result.category).toBe('greylisted');
			expect(result.suggestedDelayMs).toBe(300_000);
		});

		it('should use default delay when no time specified', () => {
			const result = classifySmtpResponse(450, '450 Temporarily rejected');
			expect(result.category).toBe('greylisted');
			expect(result.suggestedDelayMs).toBe(120_000);
		});

		// ── The one delay in this MTA a stranger gets to name ──
		// A remote MX that asks for a wait longer than the message's own
		// four-day lifetime does not buy itself a 694-day defer: it parks a
		// payload in a `noeviction` Redis and wakes past its defer-handoff
		// receipt's TTL, where `promoteDeferredHandoff` throws and the message
		// dead-letters with the Convex Send still `queued`.

		it('clamps a hostile minute count to the greylist ceiling', () => {
			const result = classifySmtpResponse(450, '450 4.7.1 Greylisted, try again in 999999 minutes');
			expect(result.category).toBe('greylisted');
			expect(result.suggestedDelayMs).toBe(MAX_GREYLIST_DELAY_MS);
		});

		it('clamps a hostile second count to the greylist ceiling', () => {
			const result = classifySmtpResponse(450, '450 Greylisted, try again in 99999999 seconds');
			expect(result.suggestedDelayMs).toBe(MAX_GREYLIST_DELAY_MS);
		});

		it('clamps a digit run that overflows to Infinity', () => {
			// Unclamped this reached `pressureAdjustedDelayMs` as `Infinity` and
			// came back out as `0` — an immediate re-enqueue, not a long wait.
			const result = classifySmtpResponse(
				450,
				`450 Greylisted, try again in ${'9'.repeat(400)} minutes`
			);
			expect(Number.isFinite(result.suggestedDelayMs)).toBe(true);
			expect(result.suggestedDelayMs).toBe(MAX_GREYLIST_DELAY_MS);
		});

		it('names the clamp in an annotation rather than applying it silently', () => {
			const result = classifySmtpResponse(450, '450 4.7.1 Greylisted, try again in 999999 minutes');
			expect(result.annotation).toContain('999999 minutes');
			expect(result.annotation).toContain('60-minute greylist ceiling');
		});

		it('leaves an interval inside the ceiling untouched and unannotated', () => {
			const result = classifySmtpResponse(450, '450 Greylisted, try again in 60 minutes');
			expect(result.suggestedDelayMs).toBe(MAX_GREYLIST_DELAY_MS);
			expect(result.annotation).toBeUndefined();
		});
	});

	describe('rate limiting detection', () => {
		it('should detect "too many connections"', () => {
			const result = classifySmtpResponse(421, '421 4.7.0 Too many connections from your IP');
			expect(result.category).toBe('rate_limited');
			expect(result.retryable).toBe(true);
			expect(result.suggestedDelayMs).toBe(900_000);
		});

		it.each([
			['421 Too many connections, try again later', 900_000],
			['421 4.7.0 Too many concurrent SMTP\nconnections; please try again later.', 900_000],
			['421 Too many\nconnections, try again later', 900_000],
			['450 Message rate exceeded, please try again in 30 seconds', 900_000],
			['450 Too many messages, try again in 40 minutes', 2_400_000],
		])('is not read as greylisting when it asks to try again: %s', (response, delay) => {
			expect(classifySmtpResponse(421, response)).toEqual({
				category: 'rate_limited',
				retryable: true,
				suggestedDelayMs: delay,
				countAsBounce: false,
			});
		});

		it('still reports a clamped interval', () => {
			const result = classifySmtpResponse(
				421,
				'421 Too many connections, try again in 999 minutes'
			);
			expect(result).toMatchObject({
				category: 'rate_limited',
				suggestedDelayMs: MAX_GREYLIST_DELAY_MS,
			});
			expect(result.annotation).toContain('999 minutes');
		});

		it('leaves a reply that names greylisting alone', () => {
			expect(
				classifySmtpResponse(450, '450 Greylisted: too many connections, try again later').category
			).toBe('greylisted');
		});

		it('should detect "rate limit exceeded"', () => {
			const result = classifySmtpResponse(421, '421 Rate limit exceeded, slow down');
			expect(result.category).toBe('rate_limited');
		});

		it('should detect throttling', () => {
			const result = classifySmtpResponse(421, '421 Connection throttled');
			expect(result.category).toBe('rate_limited');
		});
	});

	describe('content rejection detection', () => {
		it('should detect spam rejection', () => {
			const result = classifySmtpResponse(550, '550 Message rejected as spam');
			expect(result.category).toBe('content_rejected');
			expect(result.retryable).toBe(false);
			expect(result.countAsBounce).toBe(true);
		});

		it('should detect phishing rejection', () => {
			const result = classifySmtpResponse(550, '550 Suspected phishing content');
			expect(result.category).toBe('content_rejected');
		});

		it('should detect URL blocklist rejection', () => {
			const result = classifySmtpResponse(550, '550 URL blacklisted by SURBL');
			expect(result.category).toBe('content_rejected');
		});
	});

	describe('policy rejection detection', () => {
		it('should detect SPF failure', () => {
			const result = classifySmtpResponse(550, '550 5.7.1 SPF fail - sender not authorized');
			expect(result.category).toBe('policy_rejected');
			expect(result.retryable).toBe(false);
		});

		it('should detect DMARC failure', () => {
			const result = classifySmtpResponse(550, '550 5.7.1 DMARC fail - message rejected');
			expect(result.category).toBe('policy_rejected');
		});

		it('should detect reverse DNS rejection', () => {
			const result = classifySmtpResponse(550, '550 5.7.1 Reverse DNS lookup failure');
			expect(result.category).toBe('policy_rejected');
		});

		it.each([
			"550 Unfortunately, messages from [192.0.2.1] weren't sent. Please contact your Internet service provider since part of\ntheir network is on our block\nlist (S3140).",
			'554 Your IP address 192.0.2.1 has been blocked',
			'554 Message refused because of the poor reputation of 192.0.2.1',
		])('reads a block of our IP or domain from any receiver: %s', (response) => {
			expect(classifySmtpResponse(550, response)).toMatchObject({
				category: 'policy_rejected',
				retryable: false,
			});
		});

		it('should detect PTR record rejection', () => {
			const result = classifySmtpResponse(550, '550 No PTR record found for your IP');
			expect(result.category).toBe('policy_rejected');
		});
	});

	describe('a 4xx is retried whatever its text says', () => {
		it.each([
			['421 This message is spam', 'content_rejected'],
			['450 Client host blocked using zen.spamhaus.org', 'content_rejected'],
			['450 Sender address rejected: Domain not found', 'policy_rejected'],
			['450 Reject due to policy restrictions.', 'policy_rejected'],
		])('%s → %s, retried after 30 minutes', (response, category) => {
			expect(classifySmtpResponse(Number(response.slice(0, 3)), response)).toEqual({
				category,
				retryable: true,
				suggestedDelayMs: 30 * 60_000,
				countAsBounce: false,
			});
		});
	});

	describe('mailbox full detection', () => {
		it('should detect mailbox full with 5.2.2', () => {
			const result = classifySmtpResponse(552, '552 5.2.2 Mailbox full', '5.2.2');
			expect(result.category).toBe('mailbox_full');
			expect(result.retryable).toBe(true);
			expect(result.countAsBounce).toBe(false);
		});

		it('should detect "over quota"', () => {
			const result = classifySmtpResponse(452, '452 4.2.2 Over quota');
			expect(result.category).toBe('mailbox_full');
			expect(result.retryable).toBe(true);
		});

		it('should detect "insufficient storage"', () => {
			const result = classifySmtpResponse(452, '452 Insufficient storage');
			expect(result.category).toBe('mailbox_full');
		});
	});

	describe('authentication required', () => {
		it('should detect STARTTLS required', () => {
			const result = classifySmtpResponse(530, '530 STARTTLS required');
			expect(result.category).toBe('auth_required');
			expect(result.retryable).toBe(true);
		});

		it('should detect authentication required', () => {
			const result = classifySmtpResponse(530, '530 Authentication required');
			expect(result.category).toBe('auth_required');
		});
	});

	describe('fallback behavior', () => {
		it('should classify unknown 5xx as non-retryable', () => {
			const result = classifySmtpResponse(550, '550 Something went wrong');
			expect(result.category).toBe('unknown');
			expect(result.retryable).toBe(false);
			expect(result.countAsBounce).toBe(true);
		});

		it('should classify unknown 4xx as retryable', () => {
			const result = classifySmtpResponse(450, '450 Something temporarily wrong');
			expect(result.category).toBe('unknown');
			expect(result.retryable).toBe(true);
			expect(result.suggestedDelayMs).toBe(30_000);
		});

		it('should classify connection errors as network errors', () => {
			const result = classifySmtpResponse(undefined, 'ECONNREFUSED');
			expect(result.category).toBe('network_error');
			expect(result.retryable).toBe(true);
		});
	});
});
