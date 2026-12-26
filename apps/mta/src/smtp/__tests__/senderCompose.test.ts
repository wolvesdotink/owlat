/**
 * Compose + sign phase (smtp/send/compose.ts): the ACTUAL wire bytes handed to
 * sendEnvelope — alternatives, caller headers, the text fallback, sealed raw
 * MIME passed through untouched, Message-ID policy, and the byte-identical
 * retry across MX hosts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Redis from 'ioredis-mock';

// Every sendToMx suite stubs the same seams — transport, pool, MX/DANE/STS
// discovery, DKIM keys, logger — so the mock set is built once in
// helpers/senderHarness.ts and registered here.
const harness = await vi.hoisted(async () => {
	const { createSenderHarness } = await import('./helpers/senderHarness.js');
	return createSenderHarness();
});

vi.mock('../../scaling/ipPool.js', () => harness.ipPoolModule());
vi.mock('@owlat/smtp-client', async (importOriginal) =>
	harness.smtpClientModule(await importOriginal<Record<string, unknown>>())
);
vi.mock('../connectionPool.js', () => harness.connectionPoolModule());
vi.mock('../mxResolver.js', () => harness.mxResolverModule());
vi.mock('../mxAddresses.js', async (importOriginal) =>
	harness.mxAddressesModule(await importOriginal<Record<string, unknown>>())
);
vi.mock('../daneMxResolver.js', () => harness.daneMxResolverModule());
vi.mock('../mtaSts.js', async (importOriginal) =>
	harness.mtaStsModule(await importOriginal<Record<string, unknown>>())
);
vi.mock('../dkim.js', () => harness.dkimModule());
vi.mock('../daneResolver.js', () => harness.daneResolverModule());
vi.mock('../../bounce/verp.js', () => harness.verpModule());
vi.mock('../../queue/groups.js', () => harness.queueGroupsModule());
vi.mock('../../monitoring/logger.js', () => harness.loggerModule());

const {
	connectMock,
	sendEnvelopeMock,
	acquireMock,
	releaseMock,
	evictConnectionMock,
	leaseValidMock,
} = harness;

import { generateKeyPairSync } from 'crypto';
import { parseMessage, signMessageWithKeys } from '@owlat/mail-message';
import { verifyDkim } from '@owlat/mail-auth';
import { sendToMx } from '../sender.js';
import { clearCache, ED25519_FIELDS, setDkimKey } from '../dkimStore.js';
import {
	clearEd25519PublicationCache,
	createEd25519Key,
	ed25519PublicationProbesSettled,
	resolveOptionalEd25519Key,
} from '../dkimEd25519.js';
import { prepareSignedMessage } from '../send/compose.js';
import { putContent, UPLOAD_HOLD_MS } from '../../queue/contentStore.js';
import { dkimEd25519SignaturesTotal } from '../../monitoring/collector.js';
import { DkimSignatureUnavailableError, getDkimOptions, resolveRequiredDkimKey } from '../dkim.js';
import type { MtaConfig } from '../../config.js';
import type { EmailJob } from '../../types.js';
import { verifyUnsubscribeAddress } from '@owlat/shared/verp';
import {
	createConfig,
	createJob,
	installSenderDefaults,
	okReply,
	smtpError,
} from './helpers/senderFixtures.js';

const rsaPair = generateKeyPairSync('rsa', {
	modulusLength: 1024,
	publicKeyEncoding: { type: 'spki', format: 'pem' },
	privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const privateKey = rsaPair.privateKey;

describe('sendToMx message composition', () => {
	let redis: InstanceType<typeof Redis>;
	let config: MtaConfig;

	beforeEach(async () => {
		vi.clearAllMocks();
		redis = new Redis();
		await redis.flushall();
		config = createConfig();
		installSenderDefaults(harness);
	});

	function rawOf(call = 0): string {
		const options = sendEnvelopeMock.mock.calls[call]?.[1] as { data: Buffer } | undefined;
		if (!options) throw new Error(`sendEnvelope was not called ${call + 1} time(s)`);
		return options.data.toString('utf8');
	}
	function headerBlockOf(call = 0): string {
		return rawOf(call).split('\r\n\r\n')[0]!;
	}
	function headerValueOf(call: number, name: string): string | undefined {
		const re = new RegExp(`^${name}:([\\s\\S]*?)(?:\\r?\\n(?![ \\t]))`, 'im');
		const m = re.exec(rawOf(call) + '\r\n');
		return m ? m[1]!.replace(/\r?\n[ \t]+/g, ' ').trim() : undefined;
	}

	it('sends a job queued with an AMP body as the same message without it', async () => {
		const queued = { ...createJob(), amp: '<html amp4email><body>amp</body></html>' };

		await sendToMx(createJob(), config, redis, '10.0.0.1');
		await sendToMx(queued, config, redis, '10.0.0.1');

		const bodyOf = (raw: string) => raw.slice(raw.indexOf('\r\n\r\n'));
		expect(bodyOf(rawOf(1))).toBe(bodyOf(rawOf(0)));
		expect(rawOf(1)).toContain('Content-Type: text/plain');
		expect(rawOf(1)).toContain('Content-Type: text/html');
		expect(rawOf(1)).not.toContain('amp4email');
	});

	it('forwards the campaign List-Unsubscribe headers verbatim (angle brackets, single URL)', async () => {
		const listUnsubscribe = '<https://test.convex.site/unsub/contact-123:1700000000000:sigabc>';
		const job = createJob({
			ipPool: 'campaign',
			headers: {
				'List-Unsubscribe': listUnsubscribe,
				'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
			},
		});

		await sendToMx(job, config, redis, '10.0.0.2');

		expect(headerValueOf(0, 'List-Unsubscribe')).toBe(listUnsubscribe);
		expect(headerValueOf(0, 'List-Unsubscribe-Post')).toBe('List-Unsubscribe=One-Click');
	});

	describe('the mailto unsubscribe target', () => {
		const VERP_KEY = 'mailto-unsubscribe-verp-key-0123456789';
		const https = '<https://test.convex.site/unsub/contact-123:1700000000000:sigabc>';
		const marketing = (overrides: Partial<EmailJob> = {}) =>
			createJob({
				ipPool: 'campaign',
				messageId: 'send_k17abcdefghjkmnpqrstvwxyz0123456',
				headers: {
					'List-Unsubscribe': https,
					'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
				},
				...overrides,
			});

		beforeEach(() => {
			process.env['BOUNCE_VERP_KEY'] = VERP_KEY;
		});
		afterEach(() => {
			delete process.env['BOUNCE_VERP_KEY'];
		});

		it('comes first, signed for this message on the return-path host, and keeps the HTTPS pair', async () => {
			await sendToMx(marketing({ listUnsubscribeMailto: true }), config, redis, '10.0.0.2');

			const value = headerValueOf(0, 'List-Unsubscribe')!;
			const match = /^<mailto:(unsubscribe\+[^>]+@bounces\.owlat\.com)>, (.+)$/.exec(value);
			expect(match?.[2]).toBe(https);
			expect(verifyUnsubscribeAddress(match![1]!, VERP_KEY, Date.now())).toEqual({
				kind: 'valid',
				messageId: 'send_k17abcdefghjkmnpqrstvwxyz0123456',
			});
			expect(headerValueOf(0, 'List-Unsubscribe-Post')).toBe('List-Unsubscribe=One-Click');
		});

		it('is left out when Convex did not ask for it', async () => {
			await sendToMx(marketing(), config, redis, '10.0.0.2');
			expect(headerValueOf(0, 'List-Unsubscribe')).toBe(https);
		});

		it('is left out of a message with no one-click header', async () => {
			await sendToMx(createJob({ listUnsubscribeMailto: true }), config, redis, '10.0.0.2');
			expect(headerValueOf(0, 'List-Unsubscribe')).toBeUndefined();
		});
	});

	it('spreads job.headers onto the wire (RFC 3834 vacation auto-reply stamps)', async () => {
		const headers = {
			'Auto-Submitted': 'auto-replied',
			'X-Auto-Response-Suppress': 'All',
			Precedence: 'auto_reply',
		};

		await sendToMx(createJob({ headers }), config, redis, '10.0.0.1');

		expect(headerValueOf(0, 'Auto-Submitted')).toBe('auto-replied');
		expect(headerValueOf(0, 'X-Auto-Response-Suppress')).toBe('All');
		expect(headerValueOf(0, 'Precedence')).toBe('auto_reply');
		// The MTA's own tracing headers are added alongside, not replaced.
		expect(headerValueOf(0, 'X-Owlat-Message-Id')).toBe('msg-001');
	});

	it('does not show the organization id to the recipient', async () => {
		await sendToMx(createJob({ organizationId: 'org-internal-7' }), config, redis, '10.0.0.1');

		expect(rawOf()).not.toContain('org-internal-7');
	});

	it('always supplies a non-empty text part (falls back to stripped HTML when the job has no text)', async () => {
		const job = createJob({ html: '<p>Hello there</p>', text: undefined });

		await sendToMx(job, config, redis, '10.0.0.1');

		expect(rawOf()).toContain('Hello there');
		expect(rawOf()).toContain('text/plain');
	});

	it('uses the explicit text part when the job provides one', async () => {
		const job = createJob({ html: '<p>HTML body</p>', text: 'Plain text body' });

		await sendToMx(job, config, redis, '10.0.0.1');

		expect(rawOf()).toContain('Plain text body');
	});

	it('hands sealed Postbox PGP/MIME to the client as exact raw bytes', async () => {
		const mime =
			'From: sender@owlat.com\r\nSubject: sealed\r\nContent-Type: multipart/encrypted; protocol="application/pgp-encrypted"\r\n\r\nciphertext';

		await sendToMx(
			createJob({ sealedMimeBase64: Buffer.from(mime).toString('base64') }),
			config,
			redis,
			'10.0.0.1'
		);

		// No DKIM key configured (default) → the sealed bytes go on the wire verbatim.
		expect(rawOf()).toBe(mime);
		// The envelope still carries the VERP return-path.
		const env = sendEnvelopeMock.mock.calls[0]![1] as { from: string; to: string[] };
		expect(env.from).toBe('bounce+encoded@bounces.owlat.com');
		expect(env.to).toEqual(['user@example.com']);
	});

	it('sends an authored message as its author wrote it, under our own headers', async () => {
		// Every part the composer would rewrite or drop: Cc, a cid: image, a file.
		const message = [
			'Message-ID: <authored@owlat.com>',
			'From: Sender <sender@owlat.com>',
			'To: user@example.com, other@example.com',
			'Cc: copied@example.com',
			'Subject: Report',
			'MIME-Version: 1.0',
			'Content-Type: multipart/mixed; boundary="b"',
			'',
			'--b',
			'Content-Type: application/pdf',
			'Content-Disposition: attachment; filename="report.pdf"',
			'',
			'%PDF',
			'--b--',
			'',
		].join('\r\n');
		const contentId = await putContent(redis, Buffer.from(message), ['msg-001'], UPLOAD_HOLD_MS);
		vi.mocked(getDkimOptions).mockResolvedValue({
			domainName: 'owlat.com',
			keySelector: 's1',
			privateKey,
		});

		await sendToMx(createJob({ contentId }), config, redis, '10.0.0.1');

		const raw = rawOf();
		expect(raw).toMatch(/^DKIM-Signature: /);
		expect(raw.endsWith(`X-Owlat-Message-Id: msg-001\r\n${message}`)).toBe(true);
		expect(headerValueOf(0, 'X-Owlat-Message-Id')).toBe('msg-001');
		expect((headerBlockOf(0).match(/^Message-ID:/gim) ?? []).length).toBe(1);
		const env = sendEnvelopeMock.mock.calls[0]![1] as { from: string; to: string[] };
		expect(env).toMatchObject({
			from: 'bounce+encoded@bounces.owlat.com',
			to: ['user@example.com'],
		});
	});

	it('attaches the files kept in the message store', async () => {
		const files = [
			{ filename: 'März.pdf', contentType: 'application/pdf', contentBase64: 'JVBERi0xLjQ=' },
		];
		const contentId = await putContent(
			redis,
			Buffer.from(JSON.stringify(files)),
			['msg-001'],
			UPLOAD_HOLD_MS
		);
		await sendToMx(
			createJob({ storedAttachments: { contentId, count: 1, bytes: 8 } }),
			config,
			redis,
			'10.0.0.1'
		);
		const [attachment] = parseMessage(rawOf()).attachments;
		expect(attachment).toMatchObject({ filename: 'März.pdf', contentType: 'application/pdf' });
		expect(attachment!.content.toString()).toBe('%PDF-1.4');
	});

	it('keeps the threading headers of a composed reply', async () => {
		await sendToMx(
			createJob({
				headers: {
					'In-Reply-To': '<b@example.com>',
					References: '<a@example.com> <b@example.com>',
				},
			}),
			config,
			redis,
			'10.0.0.1'
		);
		expect(headerValueOf(0, 'In-Reply-To')).toBe('<b@example.com>');
		expect(headerValueOf(0, 'References')).toBe('<a@example.com> <b@example.com>');
	});

	it('composes deterministic bytes for the send (From-aligned, VERP envelope)', async () => {
		const result = await sendToMx(createJob(), config, redis, '10.0.0.1');
		expect(result.success).toBe(true);
		expect(sendEnvelopeMock).toHaveBeenCalledTimes(1);
		expect(headerBlockOf(0)).toMatch(/^From: sender@owlat\.com\r?$/m);
		const env = sendEnvelopeMock.mock.calls[0]![1] as { from: string; to: string[] };
		expect(env.from).toBe('bounce+encoded@bounces.owlat.com');
	});

	it('retries the SAME composed+signed bytes across MX hosts (byte-identical — named gate b)', async () => {
		// MX1 fails at a RETRY-SAFE phase (phase 'mail', no reply): the message was
		// not yet transmitted, so the loop advances to MX2. Because the job is
		// composed + signed ONCE up front, MX2 must receive byte-identical bytes.
		sendEnvelopeMock
			.mockRejectedValueOnce(
				smtpError({ phase: 'mail', message: 'connection lost', secured: true })
			)
			.mockResolvedValue({ accepted: [], rejected: [], response: okReply() });

		const result = await sendToMx(
			createJob({ from: 'user@example.com' }),
			config,
			redis,
			'10.0.0.1'
		);

		expect(result.success).toBe(true);
		expect(sendEnvelopeMock).toHaveBeenCalledTimes(2); // MX1 failed, MX2 delivered
		// Byte-for-byte identical wire bytes on both attempts (same Message-ID, same
		// Date, same DKIM-Signature would ride these exact bytes) — no per-MX recompose.
		expect(rawOf(0)).toBe(rawOf(1));
	});

	it('emits Date(+0000)/MIME-Version 1.0/From/non-empty To in the generated message', async () => {
		const result = await sendToMx(
			createJob({ from: 'sender@owlat.com', to: 'user@example.com' }),
			config,
			redis,
			'10.0.0.1'
		);
		expect(result.success).toBe(true);

		const headers = headerBlockOf(0);
		expect(headers).toMatch(/^Date: .+\+0000$/m);
		expect(headers).not.toMatch(/^Date: .+GMT$/m);
		expect(headers).toMatch(/^MIME-Version: 1\.0\r?$/m);
		expect(headers).toMatch(/^From: sender@owlat\.com\r?$/m);
		const toValue = headerValueOf(0, 'To');
		expect(toValue).toBeDefined();
		expect(toValue).toContain('user@example.com');
	});

	it('stamps a From-domain-aligned Message-ID (not the VERP bounce domain)', async () => {
		config = createConfig({ returnPathDomain: 'bounces.example.com' });

		await sendToMx(createJob({ from: 'user@example.com' }), config, redis, '10.0.0.1');

		const messageId = headerValueOf(0, 'Message-ID');
		expect(messageId).toMatch(/^<[^@>]+@example\.com>$/);
		expect(messageId).not.toContain('bounces.example.com');
	});

	it('sets the Message-ID header exactly once', async () => {
		await sendToMx(createJob({ from: 'user@example.com' }), config, redis, '10.0.0.1');

		const count = (headerBlockOf(0).match(/^Message-ID:/gim) ?? []).length;
		expect(count).toBe(1);
	});

	it('generates a distinct Message-ID for each message', async () => {
		await sendToMx(
			createJob({ messageId: 'msg-001', from: 'user@example.com' }),
			config,
			redis,
			'10.0.0.1'
		);
		await sendToMx(
			createJob({ messageId: 'msg-002', from: 'user@example.com' }),
			config,
			redis,
			'10.0.0.1'
		);

		const first = headerValueOf(0, 'Message-ID');
		const second = headerValueOf(1, 'Message-ID');
		expect(first).toBeDefined();
		expect(second).toBeDefined();
		expect(first).not.toBe(second);
	});

	it('respects a caller-supplied Message-ID header (does not override)', async () => {
		const supplied = '<agent-reply-123@example.com>';

		await sendToMx(
			createJob({ from: 'user@example.com', headers: { 'Message-ID': supplied } }),
			config,
			redis,
			'10.0.0.1'
		);

		expect(headerValueOf(0, 'Message-ID')).toBe(supplied);
	});

	describe('a message keeps its identity across queue attempts', () => {
		const FIRST_ENQUEUED_AT = Date.parse('2026-06-21T12:00:00Z');

		afterEach(() => {
			vi.useRealTimers();
			vi.mocked(getDkimOptions).mockResolvedValue(undefined);
		});

		/** One queue attempt of the job, with the clock at `at`. */
		async function attemptAt(at: string, job: EmailJob): Promise<void> {
			vi.useFakeTimers({ toFake: ['Date'] });
			vi.setSystemTime(new Date(at));
			const result = await sendToMx(job, config, redis, '10.0.0.1');
			expect(result.success).toBe(true);
		}

		const multipartJob = (): EmailJob =>
			createJob({
				messageId: 'send_abc123',
				from: 'user@example.com',
				html: '<p>Hello <b>world</b></p>',
				text: 'Hello world',
				firstEnqueuedAt: FIRST_ENQUEUED_AT,
			});

		it('puts the same Message-ID, Date, boundaries and signature on the wire on every attempt', async () => {
			vi.mocked(getDkimOptions).mockResolvedValue({
				domainName: 'example.com',
				keySelector: 's1',
				privateKey,
			});

			await attemptAt('2026-06-21T12:00:05Z', multipartJob());
			await attemptAt('2026-06-23T08:30:00Z', multipartJob());

			expect(headerBlockOf(0)).toMatch(/^DKIM-Signature:/m);
			expect(rawOf(1)).toBe(rawOf(0));
		});

		it('dates the message when it was first enqueued, not when the attempt runs', async () => {
			await attemptAt('2026-06-23T08:30:00Z', multipartJob());

			expect(headerValueOf(0, 'Date')).toBe('Sun, 21 Jun 2026 12:00:00 +0000');
		});

		it('derives the Message-ID from the job id and the From domain', async () => {
			await attemptAt('2026-06-21T12:00:05Z', multipartJob());
			await attemptAt('2026-06-21T12:00:05Z', { ...multipartJob(), messageId: 'send_other' });

			const first = headerValueOf(0, 'Message-ID');
			expect(first).toMatch(/^<[0-9a-f]{32}@example\.com>$/);
			expect(headerValueOf(1, 'Message-ID')).not.toBe(first);
		});

		it('never dates a message in the future', async () => {
			await attemptAt('2026-06-21T11:00:00Z', multipartJob());

			expect(headerValueOf(0, 'Date')).toBe('Sun, 21 Jun 2026 11:00:00 +0000');
		});
	});

	describe('a job that requires a DKIM signature', () => {
		afterEach(() => {
			vi.mocked(getDkimOptions).mockResolvedValue(undefined);
		});

		it('opens no connection and sends nothing when no key resolves', async () => {
			vi.mocked(resolveRequiredDkimKey).mockResolvedValue({ kind: 'unavailable', cause: 'no_key' });

			await expect(
				sendToMx(createJob({ requireDkimSignature: true }), config, redis, '10.0.0.1')
			).rejects.toBeInstanceOf(DkimSignatureUnavailableError);

			expect(acquireMock).not.toHaveBeenCalled();
			expect(sendEnvelopeMock).not.toHaveBeenCalled();
		});

		it('refuses to fall back to unsigned bytes when signing throws', async () => {
			vi.mocked(resolveRequiredDkimKey).mockResolvedValue({
				kind: 'key',
				key: { domainName: 'owlat.com', keySelector: 's1', privateKey: 'not a key' },
			});

			await expect(
				sendToMx(createJob({ requireDkimSignature: true }), config, redis, '10.0.0.1')
			).rejects.toMatchObject({ reason: 'sign_failed', domain: 'owlat.com' });
			expect(sendEnvelopeMock).not.toHaveBeenCalled();
		});

		it('goes out signed with the resolved key', async () => {
			vi.mocked(resolveRequiredDkimKey).mockResolvedValue({
				kind: 'key',
				key: { domainName: 'owlat.com', keySelector: 's1', privateKey },
			});

			const result = await sendToMx(
				createJob({ requireDkimSignature: true }),
				config,
				redis,
				'10.0.0.1'
			);

			expect(result.success).toBe(true);
			expect(headerValueOf(0, 'DKIM-Signature')).toMatch(/d=owlat\.com;.*s=s1;/);
		});

		it('keeps shipping unsigned bytes when signing throws for a job without the requirement', async () => {
			vi.mocked(getDkimOptions).mockResolvedValue({
				domainName: 'owlat.com',
				keySelector: 's1',
				privateKey: 'not a key',
			});

			const result = await sendToMx(createJob(), config, redis, '10.0.0.1');

			expect(result.success).toBe(true);
			expect(headerBlockOf(0)).not.toMatch(/^DKIM-Signature:/m);
		});
	});
	describe('a domain with an Ed25519 key', () => {
		const DOMAIN = 'owlat.com';
		const HASH = `mta:dkim:${DOMAIN}`;
		const rsaRecord = `v=DKIM1; k=rsa; p=${rsaPair.publicKey
			.replace(/-----(BEGIN|END) PUBLIC KEY-----/g, '')
			.replace(/\s/g, '')}`;
		let ed: { selector: string; dnsRecord: string };

		beforeEach(async () => {
			clearCache();
			clearEd25519PublicationCache();
			await setDkimKey(redis, DOMAIN, 's1', privateKey, 'org-1');
			const created = await createEd25519Key(redis, DOMAIN, 'org-1');
			if (created.kind !== 'ok') throw new Error(created.kind);
			ed = created;
			vi.mocked(resolveRequiredDkimKey).mockResolvedValue({
				kind: 'key',
				key: { domainName: DOMAIN, keySelector: 's1', privateKey },
			});
			vi.mocked(getDkimOptions).mockResolvedValue({
				domainName: DOMAIN,
				keySelector: 's1',
				privateKey,
			});
		});

		afterEach(() => {
			vi.mocked(getDkimOptions).mockResolvedValue(undefined);
			vi.mocked(resolveRequiredDkimKey).mockResolvedValue({ kind: 'unavailable', cause: 'no_key' });
			clearCache();
		});

		async function publish(): Promise<void> {
			await redis.hdel(HASH, ED25519_FIELDS.awaitingDnsSince);
			clearCache();
		}

		function signatures(call = 0): string[] {
			return headerBlockOf(call)
				.replace(/\r\n[ \t]+/g, ' ')
				.split('\r\n')
				.filter((line) => line.startsWith('DKIM-Signature:'));
		}

		const resolver = async (name: string): Promise<string[][]> =>
			name === `s1._domainkey.${DOMAIN}`
				? [[rsaRecord]]
				: name === `${ed.selector}._domainkey.${DOMAIN}`
					? [[ed.dnsRecord]]
					: [];

		it('sends with the RSA signature alone while the record is not published', async () => {
			// Prime the negative cache the way a first lookup with no record would.
			await resolveOptionalEd25519Key(redis, DOMAIN, 'org-1', async () => []);
			await ed25519PublicationProbesSettled();

			const result = await sendToMx(
				createJob({ requireDkimSignature: true }),
				config,
				redis,
				'10.0.0.1'
			);

			expect(result.success).toBe(true);
			expect(signatures()).toHaveLength(1);
			expect(signatures()[0]).toMatch(/a=rsa-sha256;.*s=s1;/);
		});

		it('adds the Ed25519 signature below the RSA one once the record is published', async () => {
			await publish();

			const result = await sendToMx(
				createJob({ requireDkimSignature: true }),
				config,
				redis,
				'10.0.0.1'
			);

			expect(result.success).toBe(true);
			const [rsa, second] = signatures();
			expect(rsa).toMatch(/a=rsa-sha256;.*s=s1;/);
			expect(second).toMatch(new RegExp(`a=ed25519-sha256;.*s=${ed.selector};`));
			const verified = await verifyDkim(Buffer.from(rawOf(), 'utf8'), { resolver });
			expect(verified.signatures.map((sig) => sig.verdict)).toEqual(['pass', 'pass']);
		});

		it('writes exactly the bytes of signing with both keys, the same on every attempt', async () => {
			await publish();
			const job = createJob({ firstEnqueuedAt: Date.parse('2026-06-21T12:00:00Z') });

			const first = await prepareSignedMessage(job, config, redis);
			const second = await prepareSignedMessage(job, config, redis);

			expect(second.signedBytes.equals(first.signedBytes)).toBe(true);
			const resolved = await resolveOptionalEd25519Key(redis, DOMAIN, 'org-1');
			if (resolved.kind !== 'key') throw new Error(resolved.kind);
			// Drop the two prepended signature fields to get the unsigned message back.
			const unsigned = Buffer.from(
				first.signedBytes
					.toString('binary')
					.split(/\r\n(?![ \t])/)
					.slice(2)
					.join('\r\n'),
				'binary'
			);
			const expected = signMessageWithKeys(
				unsigned,
				[{ domainName: DOMAIN, keySelector: 's1', privateKey }, resolved.key],
				Date.parse('2026-06-21T12:00:00Z')
			);
			expect(first.signedBytes.equals(expected)).toBe(true);
		});

		it.each([
			[
				'a key that does not open',
				async (r: InstanceType<typeof Redis>) => {
					await r.hset(HASH, { [ED25519_FIELDS.privateKey]: 'mtasealed:v1:garbage' });
				},
				'unreadable',
			],
			[
				'a key for another organization',
				async (r: InstanceType<typeof Redis>) => {
					await r.hset(HASH, { organizationId: 'org-2' });
				},
				'org_mismatch',
			],
		])(
			'sends with the RSA signature and holds nothing for %s',
			async (_name, breakKey, outcome) => {
				await publish();
				await breakKey(redis);
				clearCache();
				const before = (await dkimEd25519SignaturesTotal.get()).values.find(
					(v) => v.labels.outcome === outcome
				)?.value;

				const result = await sendToMx(
					createJob({ requireDkimSignature: true }),
					config,
					redis,
					'10.0.0.1'
				);

				expect(result.success).toBe(true);
				expect(signatures()).toHaveLength(1);
				expect(signatures()[0]).toMatch(/a=rsa-sha256;/);
				const after = (await dkimEd25519SignaturesTotal.get()).values.find(
					(v) => v.labels.outcome === outcome
				)?.value;
				expect(after).toBe((before ?? 0) + 1);
			}
		);
	});
});
