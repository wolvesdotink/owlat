import { describe, it, expect } from 'vitest';
import { smtpSendProvider, smtpReplyCodeToErrorCode, classifySmtpError } from '../index';
import { EmailErrorCode, isRetryableErrorCode } from '../../types';

describe('smtpReplyCodeToErrorCode — SMTP reply code taxonomy (RFC 5321 §4.2)', () => {
	const cases: Array<[number, string, EmailErrorCode]> = [
		// 4xx — transient, retryable server errors.
		[421, 'Service not available', EmailErrorCode.SERVER_ERROR],
		[450, 'Requested mail action not taken: mailbox unavailable', EmailErrorCode.SERVER_ERROR],
		[451, 'Requested action aborted: local error', EmailErrorCode.SERVER_ERROR],
		[452, 'Insufficient system storage', EmailErrorCode.SERVER_ERROR],
		// 4xx that names a rate limit → RATE_LIMIT (still retryable).
		[421, '4.7.0 Too many messages, slow down', EmailErrorCode.RATE_LIMIT],
		[450, 'rate limit exceeded for this sender', EmailErrorCode.RATE_LIMIT],
		// The wordings SES answers a throttle and a used-up quota with.
		[454, 'Throttling failure: Daily message quota exceeded.', EmailErrorCode.RATE_LIMIT],
		[454, 'Daily message quota exceeded', EmailErrorCode.RATE_LIMIT],
		[454, 'Maximum sending rate exceeded.', EmailErrorCode.RATE_LIMIT],
		[451, '4.7.0 Daily sending quota exceeded', EmailErrorCode.RATE_LIMIT],
		// Limits the relay answers with at login or later, without the word "sending".
		[451, 'Authentication failed: Maximum credits exceeded', EmailErrorCode.RATE_LIMIT],
		[454, '4.7.0 Too many login attempts, please try again later.', EmailErrorCode.RATE_LIMIT],
		[432, '4.3.2 Concurrent connections limit exceeded.', EmailErrorCode.RATE_LIMIT],
		[450, '4.2.1 Peak SMTP relay limit exceeded for customer.', EmailErrorCode.RATE_LIMIT],
		// The relay's own fault, which is what this reply code means at login.
		[454, '4.7.0 Temporary authentication failure', EmailErrorCode.SERVER_ERROR],
		// A full mailbox is about one recipient, not about the relay account.
		[452, '4.2.2 Mailbox quota exceeded', EmailErrorCode.SERVER_ERROR],
		// The account's own quota under a permanent code. It frees up by itself.
		[550, '5.4.5 Daily user sending limit exceeded.', EmailErrorCode.RATE_LIMIT],
		[550, '5.4.5 Daily user sending quota exceeded.', EmailErrorCode.RATE_LIMIT],
		[550, '5.4.5 Daily SMTP relay limit exceeded for user.', EmailErrorCode.RATE_LIMIT],
		[
			550,
			'5.7.1 Daily SMTP relay sending limit exceeded for this customer.',
			EmailErrorCode.RATE_LIMIT,
		],
		[554, '5.9.3 Sending quota exceeded.', EmailErrorCode.RATE_LIMIT],
		[554, '5.2.2 Submission quota exceeded', EmailErrorCode.RATE_LIMIT],
		[
			550,
			"5.1.90 Your message can't be sent because you've reached your daily limit for message recipients",
			EmailErrorCode.RATE_LIMIT,
		],
		[
			550,
			"5.7.233 Your message can't be sent because your tenant exceeded its daily limit for sending email to external recipients",
			EmailErrorCode.RATE_LIMIT,
		],
		// Permanent refusals that name a limit or a quota of something else.
		[552, '5.2.2 Mailbox quota exceeded', EmailErrorCode.CONTENT_REJECTED],
		[550, '5.2.2 The recipient is over quota', EmailErrorCode.INVALID_RECIPIENT],
		[552, '5.3.4 Message size limit exceeded', EmailErrorCode.CONTENT_REJECTED],
		[550, '5.5.3 Too many recipients', EmailErrorCode.INVALID_RECIPIENT],
		[550, '5.4.5 Undeliverable', EmailErrorCode.INVALID_RECIPIENT],
		// A paused account, under the code of a refused message.
		[554, 'Message rejected: Sending paused for this account.', EmailErrorCode.ACCOUNT_PAUSED],
		// The relay does not know the sender, under the codes of a bad recipient.
		[
			554,
			'Message rejected: Email address is not verified. The following identities failed the check in region EU-WEST-1: news@example.com',
			EmailErrorCode.INVALID_SENDER,
		],
		[
			550,
			'The from address does not match a verified Sender Identity. Mail cannot be sent until this error is resolved.',
			EmailErrorCode.INVALID_SENDER,
		],
		[553, '5.7.1 Sender address rejected: not owned by user api', EmailErrorCode.INVALID_SENDER],
		[550, '5.2.1 This account is suspended', EmailErrorCode.INVALID_RECIPIENT],
		// 5xx — permanent.
		[530, '5.7.0 Authentication required', EmailErrorCode.AUTH_FAILED],
		[535, '5.7.8 Authentication credentials invalid', EmailErrorCode.AUTH_FAILED],
		[550, '5.1.1 Recipient address rejected: User unknown', EmailErrorCode.INVALID_RECIPIENT],
		[551, 'User not local', EmailErrorCode.INVALID_RECIPIENT],
		[553, 'Mailbox name not allowed', EmailErrorCode.INVALID_RECIPIENT],
		[552, 'Message size exceeds fixed maximum', EmailErrorCode.CONTENT_REJECTED],
		[554, '5.7.1 Message rejected as spam', EmailErrorCode.CONTENT_REJECTED],
		// Unmapped 5xx falls back to a content reject rather than retrying.
		[556, 'Domain does not accept mail', EmailErrorCode.CONTENT_REJECTED],
	];

	it('reads the answer to RCPT as one about the recipient', () => {
		const message = '5.7.1 Sender address rejected: not owned by user api';
		expect(smtpReplyCodeToErrorCode(553, message, 'mail')).toBe(EmailErrorCode.INVALID_SENDER);
		expect(smtpReplyCodeToErrorCode(553, message, 'rcpt')).toBe(EmailErrorCode.INVALID_RECIPIENT);
	});

	it.each(cases)('reply code %i (%s) → %s', (code, message, expected) => {
		expect(smtpReplyCodeToErrorCode(code, message)).toBe(expected);
	});

	it('returns undefined for a non-reply-code (2xx/3xx) so the caller parses text', () => {
		expect(smtpReplyCodeToErrorCode(250, 'OK')).toBeUndefined();
		expect(smtpReplyCodeToErrorCode(354, 'Start mail input')).toBeUndefined();
	});
});

describe('smtpSendProvider.categorizeError — string codes + reply text', () => {
	const provider = smtpSendProvider;

	it('maps the numeric reply code when present (authoritative)', () => {
		expect(provider.categorizeError('EMESSAGE: rejected', 550)).toBe(
			EmailErrorCode.INVALID_RECIPIENT
		);
		expect(provider.categorizeError('anything', 452)).toBe(EmailErrorCode.SERVER_ERROR);
	});

	it('classifies auth failures from the string code', () => {
		expect(provider.categorizeError('EAUTH: Invalid login: 535 auth failed')).toBe(
			EmailErrorCode.AUTH_FAILED
		);
	});

	it('classifies connection failures as retryable server errors', () => {
		expect(provider.categorizeError('ECONNREFUSED: connect ECONNREFUSED 10.0.0.1:587')).toBe(
			EmailErrorCode.SERVER_ERROR
		);
		expect(provider.categorizeError('ESOCKET: Greeting never received')).toBe(
			EmailErrorCode.SERVER_ERROR
		);
	});

	it('classifies rate-limit wording without a reply code', () => {
		expect(provider.categorizeError('EENVELOPE: too many messages this hour')).toBe(
			EmailErrorCode.RATE_LIMIT
		);
	});

	it('classifies envelope/recipient problems', () => {
		expect(provider.categorizeError('EENVELOPE: No recipients defined')).toBe(
			EmailErrorCode.INVALID_RECIPIENT
		);
	});

	it('classifies content rejection', () => {
		expect(provider.categorizeError('EMESSAGE: message content flagged as spam')).toBe(
			EmailErrorCode.CONTENT_REJECTED
		);
	});

	it('defaults to UNKNOWN for empty / unrecognized input', () => {
		expect(provider.categorizeError('')).toBe(EmailErrorCode.UNKNOWN);
		expect(provider.categorizeError('something inscrutable')).toBe(EmailErrorCode.UNKNOWN);
	});
});

describe('classifySmtpError — structured (phase + reply code) catch-side classification', () => {
	type Input = Parameters<typeof classifySmtpError>[0];

	// Case-by-case successors to the pre-refactor old-library-shaped table. Each
	// row asserts the SAME EmailErrorCode the old string/command classifier
	// produced, now driven off the structured SmtpError discriminants (phase +
	// replyCode) with zero message-text sniffing. The decision table — and above
	// all the double-delivery boundary — is provably unchanged.
	const cases: Array<[string, Input, EmailErrorCode]> = [
		// (old: 421/DATA "timeout exceeded" → SERVER_ERROR). A definitive 4xx reply
		// is the server's verdict — the message was NOT accepted, so there is no
		// double-delivery ambiguity. The reply code is authoritative even at
		// data-final, giving a retryable SERVER_ERROR, never AMBIGUOUS_TIMEOUT.
		[
			'421 reply at data-final is a retryable server error, not ambiguous',
			{ phase: 'data-final', replyCode: 421, message: '4.4.2 Error: timeout exceeded' },
			EmailErrorCode.SERVER_ERROR,
		],
		// (old: withTimeout sentinel, no reply → AMBIGUOUS). A data-final failure
		// with no reply is the genuinely ambiguous region — the 250 may be lost.
		[
			'data-final failure with no reply code is AMBIGUOUS_TIMEOUT',
			{ phase: 'data-final', message: 'SMTP relay send timed out' },
			EmailErrorCode.AMBIGUOUS_TIMEOUT,
		],
		// (old: socket ETIMEDOUT, no reply → AMBIGUOUS). A read timeout awaiting the
		// message acknowledgement is ambiguous for the same reason.
		[
			'data-final read timeout with no reply code is AMBIGUOUS_TIMEOUT',
			{ phase: 'data-final', message: 'Connection timed out' },
			EmailErrorCode.AMBIGUOUS_TIMEOUT,
		],
		// (old: CONN ETIMEDOUT → SERVER_ERROR). A connect-phase failure never
		// reached the wire, so it is always retryable — even a connect timeout.
		// The structured phase now tells connect-timeout from data-timeout apart,
		// so a connect timeout is correctly retryable rather than lumped ambiguous.
		[
			'connect-phase timeout is a retryable server error',
			{ phase: 'connect', message: 'Connection timeout' },
			EmailErrorCode.SERVER_ERROR,
		],
		// (old: CONN "Greeting never received" → SERVER_ERROR).
		[
			'greeting-phase failure is a retryable server error',
			{ phase: 'greeting', message: 'greeting never received' },
			EmailErrorCode.SERVER_ERROR,
		],
		// (old: DATA connection loss → AMBIGUOUS). A drop during DATA may mean the
		// final dot was sent and the 250 lost — the ambiguous, never-retried region.
		[
			'data-phase connection loss is AMBIGUOUS_TIMEOUT (final dot may be on the wire)',
			{ phase: 'data', message: 'Connection closed unexpectedly' },
			EmailErrorCode.AMBIGUOUS_TIMEOUT,
		],
		// (old: DATA socket hang up → AMBIGUOUS).
		[
			'data-final socket hang up is AMBIGUOUS_TIMEOUT',
			{ phase: 'data-final', message: 'socket hang up' },
			EmailErrorCode.AMBIGUOUS_TIMEOUT,
		],
		// (old: RCPT connection loss → SERVER_ERROR). Pre-DATA drops leave the
		// server with an incomplete transaction it discards, so they stay retryable.
		[
			'rcpt-phase failure stays a retryable server error',
			{ phase: 'rcpt', message: 'Connection closed unexpectedly' },
			EmailErrorCode.SERVER_ERROR,
		],
		// (old: MAIL connection loss → SERVER_ERROR).
		[
			'mail-phase failure stays a retryable server error',
			{ phase: 'mail', message: 'Connection closed' },
			EmailErrorCode.SERVER_ERROR,
		],
		// Newly-distinguishable pre-DATA phases the string classifier could not
		// name — both pre-acceptance, so retryable server errors.
		[
			'ehlo-phase failure is a retryable server error',
			{ phase: 'ehlo', message: 'EHLO rejected' },
			EmailErrorCode.SERVER_ERROR,
		],
		[
			'starttls-phase failure is a retryable server error',
			{ phase: 'starttls', message: 'STARTTLS not offered' },
			EmailErrorCode.SERVER_ERROR,
		],
		// An AUTH rejection with no reply code is a credential/handshake problem.
		[
			'auth-phase failure with no reply code is AUTH_FAILED',
			{ phase: 'auth', message: 'authentication refused' },
			EmailErrorCode.AUTH_FAILED,
		],
		// (old: 550/RCPT reply → INVALID_RECIPIENT). Reply-code path still
		// authoritative through the classifier.
		[
			'550 reply → permanent INVALID_RECIPIENT',
			{ phase: 'rcpt', replyCode: 550, message: '5.1.1 User unknown' },
			EmailErrorCode.INVALID_RECIPIENT,
		],
		// (old: 535 reply → AUTH_FAILED).
		[
			'535 reply → permanent AUTH_FAILED',
			{ phase: 'auth', replyCode: 535, message: '5.7.8 auth failed' },
			EmailErrorCode.AUTH_FAILED,
		],
	];

	it.each(cases)('%s', (_name, input, expected) => {
		expect(classifySmtpError(input)).toBe(expected);
	});

	// X3 — SMTPUTF8 / EAI fail-closed. A client-side refusal (no reply code) whose
	// `clientRefusal` discriminant is `smtputf8-unavailable` maps to its own
	// distinct, non-retryable code rather than the phase-`mail` SERVER_ERROR default.
	it('a phase-mail SMTPUTF8 client refusal is a distinct, non-retryable code', () => {
		const code = classifySmtpError({
			phase: 'mail',
			message: 'server does not advertise SMTPUTF8',
			clientRefusal: 'smtputf8-unavailable',
		});
		expect(code).toBe(EmailErrorCode.SMTPUTF8_UNSUPPORTED);
		expect(isRetryableErrorCode(code)).toBe(false);
	});
});
