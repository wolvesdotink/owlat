import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Redis from 'ioredis-mock';
import type RealRedis from 'ioredis';

vi.mock('../../monitoring/logger.js', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { parseMessage, type ParsedMessage } from '@owlat/mail-message';
import {
	tryParseARF,
	reserveComplaint,
	completeComplaint,
	releaseComplaint,
	runComplaintEffect,
	generateDedupKey,
} from '../fblProcessor.js';
import { buildVerpAddress as buildLongVerpAddress } from '@owlat/shared/verp';
import { buildVerpAddress } from '../verp.js';
import {
	FEEDBACK_RECORD_RETENTION_SECONDS,
	MAX_FEEDBACK_TOKEN_ACCEPTANCE_SECONDS,
} from '../signedToken.js';
import { extractReportParts, type ReportPart } from '../reportParts.js';
import { reportPartsOf } from './helpers/reportParts.js';

function createMockParsedMail(overrides: Record<string, unknown> = {}): ParsedMessage {
	return {
		text: '',
		subject: '',
		headers: new Map(),
		attachments: [],
		...overrides,
	} as unknown as ParsedMessage;
}

/** `tryParseARF` with the report parts derived from a fabricated mock. */
function arfOf(parsed: ParsedMessage) {
	return tryParseARF(parsed, reportPartsOf(parsed));
}

describe('tryParseARF', () => {
	it('returns null for non-ARF message', () => {
		const result = arfOf(
			createMockParsedMail({
				text: 'Hello, this is a regular email.',
				headers: new Map([['content-type', 'text/plain']]),
			})
		);

		expect(result).toBeNull();
	});

	it('identifies ARF from content-type containing feedback-report', () => {
		const result = arfOf(
			createMockParsedMail({
				text: 'Some abuse report body',
				headers: new Map([['content-type', 'multipart/report; report-type=feedback-report']]),
			})
		);

		expect(result).not.toBeNull();
		expect(result!.type).toBe('complained');
		expect(result!.bounceType).toBe('hard');
	});

	// PR-13: Gmail and several large ISPs redact the original Message-ID in
	// their FBL but still emit the complained recipient in the machine-readable
	// feedback-report part (RFC 5965 §3.2). Without surfacing that recipient the
	// complaint can only be counted as a metric — it never reaches the
	// blocklist, silently inflating the complaint rate past Gmail's <0.3%.
	it('surfaces the recipient from Original-Rcpt-To when no Message-ID is recoverable', () => {
		const result = arfOf(
			createMockParsedMail({
				headers: new Map([['content-type', 'multipart/report; report-type=feedback-report']]),
				text: 'Feedback-Type: abuse',
				attachments: [
					{
						content: Buffer.from(
							'Feedback-Type: abuse\r\n' +
								'User-Agent: Google-Mail-Feedback/1.0\r\n' +
								'Version: 1\r\n' +
								'Original-Rcpt-To: victim@example.com\r\n'
						),
					},
				],
			})
		);

		expect(result).not.toBeNull();
		expect(result!.originalMessageId).toBeUndefined();
		expect(result!.recipient).toBe('victim@example.com');
		expect(result!.type).toBe('complained');
	});

	it('extracts the recipient from an inline feedback-report body (no attachment)', () => {
		const result = arfOf(
			createMockParsedMail({
				headers: new Map([['content-type', 'text/plain']]),
				text: 'Feedback-Type: abuse\nUser-Agent: FBL/1.0\nOriginal-Rcpt-To: <inline@example.com>',
			})
		);

		expect(result).not.toBeNull();
		expect(result!.recipient).toBe('inline@example.com');
	});

	it('falls back to Removed-Recipient / Original-Recipient (rfc822; prefix stripped)', () => {
		const removed = arfOf(
			createMockParsedMail({
				headers: new Map([['content-type', 'multipart/report; report-type=feedback-report']]),
				text: 'Feedback-Type: abuse',
				attachments: [{ content: Buffer.from('Removed-Recipient: removed@example.com') }],
			})
		);
		expect(removed!.recipient).toBe('removed@example.com');

		const original = arfOf(
			createMockParsedMail({
				headers: new Map([['content-type', 'multipart/report; report-type=feedback-report']]),
				text: 'Feedback-Type: abuse',
				attachments: [{ content: Buffer.from('Original-Recipient: rfc822; rfc@example.com') }],
			})
		);
		expect(original!.recipient).toBe('rfc@example.com');
	});

	it('does not trust campaignId from a Feedback-ID surfaced in the report body', () => {
		const result = arfOf(
			createMockParsedMail({
				text: 'Feedback-Type: abuse\nFeedback-ID: campaign:bodyc4mp41gn0123456789abcdefghij:segment:zz99\nMore',
				headers: new Map([['content-type', 'multipart/report; report-type=feedback-report']]),
			})
		);

		expect(result).not.toBeNull();
		expect(result!.campaignId).toBeUndefined();
	});

	it('identifies source ISP from received headers (microsoft)', () => {
		const result = arfOf(
			createMockParsedMail({
				text: 'Feedback-Type: abuse',
				headers: new Map([
					['content-type', 'multipart/report; report-type=feedback-report'],
					['received', 'from outlook-com.olc.protection.microsoft.com'],
				]),
			})
		);

		expect(result).not.toBeNull();
		expect(result!.message).toContain('microsoft');
	});

	it('identifies source ISP from received headers (google)', () => {
		const result = arfOf(
			createMockParsedMail({
				text: 'Feedback-Type: abuse',
				headers: new Map([
					['content-type', 'multipart/report; report-type=feedback-report'],
					['received', 'from mail-wr1-f41.google.com'],
				]),
			})
		);

		expect(result).not.toBeNull();
		expect(result!.message).toContain('google');
	});
});

// ── PR-14: parse the STRUCTURED message/feedback-report part ─────────────────
//
// A real RFC 5965 ARF report is a multipart/report with three sub-parts: a
// human-readable text/plain, a machine-readable message/feedback-report (the
// authoritative structured fields), and a message/rfc822 copy of the original
// message (which may carry Feedback-ID / X-Owlat-* headers). The processor used
// to substring-scan every part indiscriminately and guess the ISP from Received;
// it now routes by MIME content-type and reads:
//   - Feedback-Type / Original-Rcpt-To / Reported-Domain / Source-IP / Source ISP
//     from the message/feedback-report part.
// Re-attached original-message identifiers are ignored; signed VERP plus the
// persisted outbound record is the only tenant/campaign attribution path.
// These fixtures are real-shaped ISP ARF reports (Comcast / Yahoo / Microsoft)
// parsed through the real MIME parser so the content-type routing is exercised
// end-to-end. See EMAIL_BEST_PRACTICES_AUDIT_2026-06-21.md "PR-14".
describe('tryParseARF — structured feedback-report part (audit PR-14)', () => {
	/** Build a real multipart/report ARF body and parse it like an inbound mail. */
	async function buildArf(opts: {
		feedbackReport: string;
		originalMessage: string;
		humanText?: string;
	}): Promise<{ parsed: ParsedMessage; parts: ReportPart[] }> {
		const human = opts.humanText ?? 'This is an abuse report for a message from your network.';
		const raw = [
			'From: feedbackloop@isp.example',
			'To: fbl@owlat.test',
			'Subject: Spam Feedback Report',
			'MIME-Version: 1.0',
			'Content-Type: multipart/report; report-type=feedback-report; boundary="b=_arf"',
			'',
			'--b=_arf',
			'Content-Type: text/plain; charset="US-ASCII"',
			'',
			human,
			'',
			'--b=_arf',
			'Content-Type: message/feedback-report',
			'',
			opts.feedbackReport,
			'',
			'--b=_arf',
			'Content-Type: message/rfc822',
			'',
			opts.originalMessage,
			'--b=_arf--',
			'',
		].join('\r\n');
		const buf = Buffer.from(raw);
		return { parsed: parseMessage(buf), parts: extractReportParts(buf) };
	}

	// The re-attached original message is still internet-supplied at this trust
	// boundary; even an honestly echoed Feedback-ID is resolved via persisted
	// provenance rather than trusted directly.
	it('does not trust the campaign Feedback-ID from the original-message part', async () => {
		const { parsed, parts } = await buildArf({
			feedbackReport: [
				'Feedback-Type: abuse',
				'User-Agent: Google-Mail-Feedback/1.0',
				'Version: 1',
				'Original-Rcpt-To: clicker@gmail.com',
			].join('\r\n'),
			originalMessage: [
				'From: campaigns@owlat.test',
				'To: clicker@gmail.com',
				'Subject: Spring sale',
				'Message-ID: <sale-1@owlat.test>',
				'Feedback-ID: campaign:jh71d9k2m3n4p5q6r7s8t9v0w1x2y3z4:topic:ab12cd',
			].join('\r\n'),
		});

		const result = tryParseARF(parsed, parts);
		expect(result).not.toBeNull();
		expect(result!.feedbackType).toBe('abuse');
		expect(result!.recipient).toBe('clicker@gmail.com');
		expect(result!.campaignId).toBeUndefined();
	});

	it('does not trust X-Owlat identifiers from the original-message part', async () => {
		const { parsed, parts } = await buildArf({
			feedbackReport: [
				'Feedback-Type: abuse',
				'User-Agent: Yahoo!-Mail-Feedback/2.0',
				'Original-Rcpt-To: y@yahoo.com',
			].join('\r\n'),
			originalMessage: [
				'From: tx@owlat.test',
				'To: y@yahoo.com',
				'Subject: Receipt',
				'X-Owlat-Message-Id: send_abc123',
				'X-Owlat-Org-Id: org-7',
				'Message-ID: <receipt-1@owlat.test>',
			].join('\r\n'),
		});

		const result = tryParseARF(parsed, parts);
		expect(result).not.toBeNull();
		expect(result!.originalMessageId).toBeUndefined();
		expect(result!.organizationId).toBeUndefined();
	});
});

describe('tryParseARF — forged-complaint poisoning (audit PR-03, key configured)', () => {
	const KEY = 'fbl-verp-key-abcdef0123456789';
	const realId = 'send_realMessageId0123456789';
	const RPD = 'bounces.owlat.test';

	beforeEach(() => {
		process.env['BOUNCE_VERP_KEY'] = KEY;
	});

	afterEach(() => {
		delete process.env['BOUNCE_VERP_KEY'];
	});

	it('DOES attribute from a correctly-signed Original-Mail-From VERP token', () => {
		const signedVerp = buildVerpAddress(realId, RPD, KEY);
		const result = arfOf(
			createMockParsedMail({
				text: `Feedback-Type: abuse\nOriginal-Mail-From: ${signedVerp}`,
				headers: new Map([['content-type', 'multipart/report; report-type=feedback-report']]),
			})
		);

		expect(result).not.toBeNull();
		expect(result!.originalMessageId).toBe(realId);
	});
});

describe('tryParseARF: hostile report bytes', () => {
	const KEY = 'fbl-limits-signing-key-32-bytes-long';
	const SCANNED = 64 * 1024;

	/** The longest text each regular expression and signature check reads. */
	function parseMetered(parts: Array<[contentType: string, content: string]>, text = '') {
		const lengths: number[] = [];
		const exec = RegExp.prototype.exec;
		const spy = vi.spyOn(RegExp.prototype, 'exec').mockImplementation(function (
			this: RegExp,
			input: string
		) {
			lengths.push(input.length);
			return exec.call(this, input);
		});
		try {
			const result = tryParseARF(
				createMockParsedMail({
					text,
					headers: new Map([['content-type', 'multipart/report; report-type=feedback-report']]),
				}),
				parts.map(([contentType, content]) => ({ contentType, content: Buffer.from(content) }))
			);
			return { result, longest: Math.max(...lengths) };
		} finally {
			spy.mockRestore();
		}
	}

	beforeEach(() => vi.stubEnv('BOUNCE_VERP_KEY', KEY));
	afterEach(() => vi.unstubAllEnvs());

	it.each([
		['blank lines', '\n'],
		['indented blank lines', ' \n'],
		['opening brackets in a recipient', '<'],
	])('scans only the start of a part full of %s', (_name, unit) => {
		const filler = unit.repeat((2 * SCANNED) / unit.length);
		const { result, longest } = parseMetered([
			['application/octet-stream', `Original-Rcpt-To: ${filler}`],
			['message/feedback-report', 'Feedback-Type: abuse\r\nUser-Agent: Yahoo!-Mail-Feedback/2.0'],
		]);
		expect(result).toMatchObject({ type: 'complained', feedbackType: 'abuse', sourceIsp: 'yahoo' });
		expect(longest).toBeLessThan(SCANNED + 1024);
	});

	it('scans only the start of an inline report', () => {
		const text = `Feedback-Type: abuse\nX-Pad: ${'a'.repeat(2 * SCANNED)}\nReported-Domain: late.example`;
		const { result, longest } = parseMetered([], text);
		expect(result).toMatchObject({ feedbackType: 'abuse', reportedDomain: undefined });
		expect(longest).toBeLessThan(SCANNED + 1024);
	});

	it('still reads an indented Feedback-Type in a mislabeled part', () => {
		const { result } = parseMetered([
			['application/octet-stream', 'Report\r\n  Feedback-Type: abuse\r\nSource-IP: 192.0.2.7'],
		]);
		expect(result).toMatchObject({ sourceIp: '192.0.2.7' });
	});

	it('takes no recipient and no sender longer than an address can be', () => {
		const long = `${'r'.repeat(320)}@example.com`;
		const sender = buildLongVerpAddress('m'.repeat(300), 'bounces.example.com', KEY, Date.now());
		const { result } = parseMetered([
			[
				'message/feedback-report',
				`Feedback-Type: abuse\r\nOriginal-Rcpt-To: <${long}>\r\nOriginal-Mail-From: ${sender}`,
			],
			['message/rfc822', `Return-Path: <${sender}>\r\nSubject: hi\r\n\r\nbody`],
		]);
		expect(result).toMatchObject({ recipient: undefined, originalMessageId: undefined });
	});
});

describe('generateDedupKey', () => {
	it('returns originalMessageId directly when available', () => {
		const key = generateDedupKey(createMockParsedMail({ text: 'Some complaint' }), 'msg-123');
		expect(key).toBe('msg-123');
	});

	it('generates SHA-256 hash when no messageId', () => {
		const key = generateDedupKey(
			createMockParsedMail({
				subject: 'Spam complaint',
				from: { text: 'fbl@isp.com' },
				text: 'Feedback-Type: abuse',
			})
		);

		// Should be a 32-char hex string
		expect(key).toMatch(/^[a-f0-9]{32}$/);
	});

	it('generates deterministic keys for same content', () => {
		const mail = createMockParsedMail({
			subject: 'Complaint',
			from: { text: 'fbl@isp.com' },
			text: 'Feedback-Type: abuse',
		});

		const key1 = generateDedupKey(mail);
		const key2 = generateDedupKey(mail);
		expect(key1).toBe(key2);
	});

	it('generates different keys for different content', () => {
		const key1 = generateDedupKey(createMockParsedMail({ subject: 'Complaint A', text: 'abc' }));
		const key2 = generateDedupKey(createMockParsedMail({ subject: 'Complaint B', text: 'xyz' }));
		expect(key1).not.toBe(key2);
	});
});

describe('complaint deduplication reservations', () => {
	let redis: RealRedis;
	const reserveOwned = (client: RealRedis, dedupKey: string) => reserveComplaint(client, dedupKey);

	beforeEach(() => {
		redis = new Redis() as unknown as RealRedis;
	});

	afterEach(async () => {
		await redis.flushall();
	});

	it('reserves the first occurrence without declaring it completed', async () => {
		const result = await reserveOwned(redis, 'msg-001');
		expect(result.kind).toBe('reserved');
		if (result.kind !== 'reserved') throw new Error('expected reservation');
		expect(await redis.hget(result.reservation.key, 'status')).toBe('reserved');
		expect(await redis.ttl(result.reservation.key)).toBeGreaterThan(14 * 60);
	});

	it('does not ACK a concurrent intake while the first reservation is unresolved', async () => {
		await reserveOwned(redis, 'msg-001');
		await expect(reserveOwned(redis, 'msg-001')).rejects.toThrow(
			'Complaint processing is already in progress'
		);
	});

	it('permits the same feedback to retry after its reservation is released', async () => {
		const first = await reserveOwned(redis, 'msg-retry');
		expect(first.kind).toBe('reserved');
		if (first.kind !== 'reserved') throw new Error('expected reservation');
		await releaseComplaint(redis, first.reservation);
		expect((await reserveOwned(redis, 'msg-retry')).kind).toBe('reserved');
	});

	it('deduplicates only after the owned reservation is completed', async () => {
		const first = await reserveOwned(redis, 'msg-completed');
		if (first.kind !== 'reserved') throw new Error('expected reservation');
		await completeComplaint(redis, first.reservation);
		expect(await redis.hget(first.reservation.key, 'status')).toBe('completed');
		expect(await reserveOwned(redis, 'msg-completed')).toEqual({ kind: 'completed' });
	});

	it('owned-v2 never infers terminal state from the ambiguous legacy value', async () => {
		await redis.set('mta:fbl:dedup:legacy-message', '1', 'EX', 60);
		expect((await reserveOwned(redis, 'legacy-message')).kind).toBe('reserved');
		expect(await redis.get('mta:fbl:dedup:legacy-message')).toBe('1');
		expect(await redis.ttl('mta:fbl:dedup:legacy-message')).toBeGreaterThan(0);
	});

	it('fails closed on a string or unsupported hash in the owned-v2 namespace', async () => {
		const result = await reserveOwned(redis, 'corrupt-versioned-owner');
		if (result.kind !== 'reserved') throw new Error('expected reservation');
		await redis.del(result.reservation.key);
		await redis.set(result.reservation.key, '1');
		await expect(completeComplaint(redis, result.reservation)).rejects.toThrow(
			'Complaint reservation expired before completion'
		);
		await expect(reserveOwned(redis, 'corrupt-versioned-owner')).rejects.toThrow(
			'Owned complaint deduplication contains a legacy value'
		);

		await redis.del(result.reservation.key);
		await redis.hset(result.reservation.key, 'version', '3', 'status', 'completed');
		await expect(reserveOwned(redis, 'corrupt-versioned-owner')).rejects.toThrow(
			'Owned complaint deduplication has an unsupported version'
		);
	});

	it('keeps completed deduplication state past the CFBL token acceptance horizon', async () => {
		const result = await reserveOwned(redis, 'msg-ttl');
		if (result.kind !== 'reserved') throw new Error('expected reservation');
		await completeComplaint(redis, result.reservation);
		const ttl = await redis.ttl(result.reservation.key);
		expect(ttl).toBeGreaterThan(FEEDBACK_RECORD_RETENTION_SECONDS - 5);
		expect(ttl).toBeLessThanOrEqual(FEEDBACK_RECORD_RETENTION_SECONDS);
		// The retention must outlive token validity, or a replay in the gap is
		// counted a second time.
		expect(FEEDBACK_RECORD_RETENTION_SECONDS).toBeGreaterThan(
			MAX_FEEDBACK_TOKEN_ACCEPTANCE_SECONDS
		);
	});

	it('does not let a stale owner release a newer reservation', async () => {
		const first = await reserveOwned(redis, 'msg-owner');
		if (first.kind !== 'reserved') throw new Error('expected reservation');
		await redis.del(first.reservation.key);
		const second = await reserveOwned(redis, 'msg-owner');
		if (second.kind !== 'reserved') throw new Error('expected second reservation');
		await releaseComplaint(redis, first.reservation);
		expect(await redis.hget(second.reservation.key, 'token')).toBe(second.reservation.token);
	});

	it('recognizes completed feedback after the completion response is lost', async () => {
		const first = await reserveOwned(redis, 'msg-completion-response');
		if (first.kind !== 'reserved') throw new Error('expected first reservation');
		const apply = vi.fn().mockResolvedValue(undefined);
		await runComplaintEffect(redis, first.reservation, '0:metric_inc', apply);
		const originalEval = redis.eval.bind(redis);
		const evalSpy = vi.spyOn(redis, 'eval').mockImplementation(async (...args: unknown[]) => {
			const result = await (originalEval as (...inner: unknown[]) => Promise<unknown>)(...args);
			if (String(args[0]).includes("'status', 'completed'")) {
				throw new Error('completion response lost');
			}
			return result;
		});

		await expect(completeComplaint(redis, first.reservation)).rejects.toThrow(
			'Complaint deduplication completion is unavailable'
		);
		evalSpy.mockRestore();
		await releaseComplaint(redis, first.reservation);
		expect(await reserveOwned(redis, 'msg-completion-response')).toEqual({
			kind: 'completed',
		});
		expect(apply).toHaveBeenCalledOnce();
	});
});
