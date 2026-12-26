/**
 * MX / bounce listener policy hooks — SPF gate, inbound-TLS gate, RCPT gate.
 *
 * The port-25 listener runs on the in-house `@owlat/smtp-listener` (replacing
 * `smtp-server`). Its policy lives in exported hook factories on `server.ts`, so
 * these tests exercise the REAL `buildOnMailFrom` / `buildOnRcptTo` closures
 * directly (no socket), asserting the structured {@link SmtpReply} each returns —
 * `undefined` accepts, a `>= 400` reply rejects.
 *
 * Covered:
 *   - RFC 7208 §2.4: a NULL reverse-path authenticates the HELO identity.
 *   - An SPF hard fail is decided after DATA, together with DKIM, DMARC and ARC.
 *   - The dynamic inbound-TLS gate rejects a plaintext transaction.
 *   - The RCPT gate accepts the TLS-RPT rua system route and refuses an unrouted
 *     recipient `550`, and refuses an over-quota mailbox with the structured
 *     `552 5.2.2` (the sanctioned correction of the pre-cutover `550 552 5.2.2`).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import RedisMock from 'ioredis-mock';
import type * as MailAuthModule from '@owlat/mail-auth';

vi.mock('../../monitoring/logger.js', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// Spy on the SPF checker so we can both observe whether it ran and steer its
// verdict. `checkSpf` lives in `@owlat/mail-auth` (Own-the-Inbound A1); only it
// is overridden — the rest keep their real (here-unused) implementations.
vi.mock('@owlat/mail-auth', async (importOriginal) => {
	const actual = await importOriginal<typeof MailAuthModule>();
	return { ...actual, checkSpf: vi.fn() };
});

// What a message that passed the SPF decision is handed to.
vi.mock('../attemptProcessor.js', () => ({ processBounceAttempt: vi.fn(async () => undefined) }));

// Personal-mailbox lookup is a Redis cache read; stub it so each test steers the
// RCPT path. `findRoute` itself stays real (the TLS-RPT system route lives there).
vi.mock('../../inbound/mailboxResolver.js', () => ({
	findMailboxRoute: vi.fn(async () => null),
}));

vi.mock('../../inbound/inboundTlsPolicy.js', () => ({
	isInboundTlsRequired: vi.fn(async () => true),
	inboundTlsRequiredReply: () => ({
		code: 550,
		enhanced: '5.7.10',
		text: 'Encryption needed: this server requires STARTTLS for inbound delivery',
	}),
}));

import type Redis from 'ioredis';
import type { SmtpAddress, SmtpSession, SmtpReply } from '@owlat/smtp-listener';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { signMessage } from '@owlat/mail-message';
import { buildOnData, buildOnMailFrom, buildOnRcptTo } from '../server.js';
import { processBounceAttempt } from '../attemptProcessor.js';
import { toThrowingTxtResolver } from '../inboundAuthResolver.js';
import { checkSpf } from '@owlat/mail-auth';
import { findMailboxRoute } from '../../inbound/mailboxResolver.js';
import { isInboundTlsRequired } from '../../inbound/inboundTlsPolicy.js';
import type { MtaConfig } from '../../config.js';
import type { InboundAuthResolvers } from '../inboundAuthResolver.js';
import { createDeliverabilityProbeToken } from '@owlat/shared/deliverabilityProbeToken';

/** Minimal MtaConfig — only the fields the hooks read. */
function makeConfig(overrides: Partial<MtaConfig> = {}): MtaConfig {
	return {
		ehloHostname: 'mx.owlat.test',
		inboundSpfEnabled: true,
		bounceMaxClients: 100,
		bounceMaxConnectionsPerIp: 10,
		bounceTarpitEnabled: false,
		bounceTarpitDelayMs: 0,
		returnPathDomain: 'bounces.owlat.test',
		webhookSecret: 'mta-test-secret',
		...overrides,
	} as unknown as MtaConfig;
}

const fakeRedis = { get: async () => null } as unknown as Redis;
const authResolvers = {
	spf: {},
	dkim: {},
	dmarcTxt: {},
	arc: {},
} as unknown as InboundAuthResolvers;

/** A minimal listener session carrying the fields the hooks consult. */
function makeSession(secure = true): SmtpSession<unknown, { spfResult?: string }> {
	return {
		id: 't-1',
		remoteAddress: '203.0.113.10',
		remotePort: 12345,
		localAddress: '198.51.100.1',
		localPort: 25,
		secure,
		authenticated: false,
		esmtp: true,
		clientHostname: 'sender.example.com',
		rcptTo: [],
		state: undefined,
	} as unknown as SmtpSession<unknown, { spfResult?: string }>;
}

function addr(address: string): SmtpAddress {
	return { address, params: {} };
}

/** Run `onMailFrom` and resolve with the reply it returned (or undefined). */
async function runMailFrom(
	config: MtaConfig,
	envelopeFrom: string,
	secure = true
): Promise<SmtpReply | void> {
	const onMailFrom = buildOnMailFrom(config, fakeRedis, authResolvers);
	// `BounceSession`/`BounceTransaction` aren't exported; borrow the handler's own
	// parameter type so the test session matches the (non-public) transaction shape.
	return onMailFrom(addr(envelopeFrom), makeSession(secure) as Parameters<typeof onMailFrom>[1]);
}

describe('bounce onMailFrom inbound TLS gate', () => {
	beforeEach(() => {
		vi.mocked(isInboundTlsRequired).mockReset().mockResolvedValue(true);
	});

	it('rejects plaintext before accepting the SMTP transaction', async () => {
		const reply = await runMailFrom(
			makeConfig({ inboundSpfEnabled: false }),
			'sender@example.com',
			false
		);
		expect(reply?.code).toBe(550);
		expect(reply?.enhanced).toBe('5.7.10');
		expect(String(reply?.text)).toContain('Encryption needed');
	});

	it('accepts a TLS-upgraded transaction when the policy is enabled', async () => {
		const reply = await runMailFrom(makeConfig({ inboundSpfEnabled: false }), 'sender@example.com');
		expect(reply).toBeUndefined();
	});

	it('accepts plaintext only after the policy is explicitly disabled', async () => {
		vi.mocked(isInboundTlsRequired).mockResolvedValue(false);
		const reply = await runMailFrom(
			makeConfig({ inboundSpfEnabled: false }),
			'sender@example.com',
			false
		);
		expect(reply).toBeUndefined();
	});
});

describe('bounce onMailFrom SPF gate (PR-74)', () => {
	beforeEach(() => {
		vi.mocked(checkSpf).mockReset();
		vi.mocked(isInboundTlsRequired).mockReset().mockResolvedValue(true);
	});

	it('authenticates the HELO identity for an empty MAIL FROM (null sender)', async () => {
		vi.mocked(checkSpf).mockResolvedValue({ result: 'pass' });
		const reply = await runMailFrom(makeConfig(), '');
		expect(reply).toBeUndefined();
		expect(checkSpf).toHaveBeenCalledWith(
			'203.0.113.10',
			'',
			'sender.example.com',
			authResolvers.spf
		);
	});

	it('leaves an SPF fail to the decision after DATA', async () => {
		vi.mocked(checkSpf).mockResolvedValue({ result: 'fail', explanation: 'not authorized' });
		expect(await runMailFrom(makeConfig(), 'sender@example.com')).toBeUndefined();
		expect(await runMailFrom(makeConfig(), '<>')).toBeUndefined();
		expect(checkSpf).toHaveBeenCalledTimes(2);
	});

	it('accepts a non-empty MAIL FROM that SPF-passes', async () => {
		vi.mocked(checkSpf).mockResolvedValue({ result: 'pass' });
		const reply = await runMailFrom(makeConfig(), 'legit@sender.example.com');
		expect(checkSpf).toHaveBeenCalledTimes(1);
		expect(reply).toBeUndefined();
	});

	it('skips SPF entirely (even for a real sender) when inboundSpfEnabled is false', async () => {
		const reply = await runMailFrom(
			makeConfig({ inboundSpfEnabled: false }),
			'whoever@anywhere.test'
		);
		expect(reply).toBeUndefined();
		expect(checkSpf).not.toHaveBeenCalled();
	});
});

// ─── SPF hard fail, decided after DATA ────────────────────────────────────────

describe('an SPF hard fail after DATA', () => {
	const AUTHOR = 'author.example';
	const { publicKey, privateKey } = generateKeyPairSync('rsa', {
		modulusLength: 2048,
		publicKeyEncoding: { type: 'spki', format: 'der' },
		privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
	});
	const keyRecord = `v=DKIM1; k=rsa; p=${publicKey.toString('base64')}`;
	const dkimKeys = {
		[`s1._domainkey.${AUTHOR}`]: keyRecord,
		's1._domainkey.forwarder.example': keyRecord,
	};
	const sign = (raw: Buffer, domainName: string) =>
		signMessage(raw, { domainName, keySelector: 's1', privateKey });
	const plain = Buffer.from(
		`From: Alice <alice@${AUTHOR}>\r\nTo: me@owlat.test\r\nSubject: Hi\r\n` +
			`Message-ID: <1@${AUTHOR}>\r\n\r\nHello\r\n`
	);
	const arcDir = new URL('../../../../../fixtures/sealed-mail/arc/', import.meta.url);
	const arcKeys = JSON.parse(readFileSync(new URL('keys.json', arcDir), 'utf8')) as Record<
		string,
		string
	>;
	const arcMail = (name: string) => readFileSync(new URL(`${name}.eml`, arcDir));

	/** One MAIL FROM + DATA pass; `dns` holds TXT records, an Error means SERVFAIL. */
	async function receive(
		message: Buffer,
		dns: Record<string, string | Error> = {},
		rcptTo = 'me@owlat.test'
	): Promise<SmtpReply | undefined> {
		const txt = async (name: string): Promise<string[][]> => {
			const record = dns[name];
			if (record instanceof Error) throw record;
			return record === undefined ? [] : [[record]];
		};
		const resolvers = { spf: {}, dkim: txt, dmarcTxt: txt, arc: toThrowingTxtResolver(txt) };
		const config = makeConfig({
			inboundDkimEnabled: true,
			inboundDmarcEnabled: true,
			inboundArcEnabled: true,
		});
		const session = makeSession() as unknown as Parameters<ReturnType<typeof buildOnData>>[1];
		const envelope = addr(`alice@${AUTHOR}`);
		const refused = await buildOnMailFrom(
			config,
			fakeRedis,
			resolvers as unknown as InboundAuthResolvers
		)(envelope, session);
		if (refused) return refused;
		session.mailFrom = envelope;
		session.rcptTo.push(addr(rcptTo));
		return (
			(await buildOnData(
				config,
				fakeRedis,
				resolvers as unknown as InboundAuthResolvers
			)(message, session)) ?? undefined
		);
	}
	const dmarc = (policy: string) => ({ [`_dmarc.${AUTHOR}`]: `v=DMARC1; p=${policy}` });
	const handedOn = () => vi.mocked(processBounceAttempt).mock.calls[0]?.[2];

	beforeEach(() => {
		vi.mocked(checkSpf).mockReset().mockResolvedValue({ result: 'fail' });
		vi.mocked(processBounceAttempt).mockClear();
		vi.mocked(isInboundTlsRequired).mockReset().mockResolvedValue(false);
		vi.mocked(findMailboxRoute)
			.mockReset()
			.mockResolvedValue({ organizationId: 'org_1', usedBytes: 0 } as never);
	});

	it.each([
		['a DMARC reject policy', dmarc('reject'), 'pass'],
		['no DMARC record', {}, 'none'],
	])('is outweighed by an aligned DKIM signature with %s', async (_case, records, result) => {
		const reply = await receive(sign(plain, AUTHOR), { ...dkimKeys, ...records });
		expect(reply).toBeUndefined();
		expect(handedOn()).toMatchObject({
			spfResult: 'fail',
			dkimResult: 'pass',
			dmarcResult: result,
			dkimSigningDomain: AUTHOR,
		});
	});

	it("reports the author's signature when the forwarder signed on top", async () => {
		const reply = await receive(sign(sign(plain, AUTHOR), 'forwarder.example'), dkimKeys);
		expect(reply).toBeUndefined();
		expect(handedOn()?.dkimSigningDomain).toBe(AUTHOR);
	});

	it.each([
		['no DMARC record', {}],
		['a DMARC policy of none', dmarc('none')],
		['a DMARC policy of quarantine', dmarc('quarantine')],
		['a DMARC policy of reject', dmarc('reject')],
		['a DMARC lookup that fails', { [`_dmarc.${AUTHOR}`]: new Error('SERVFAIL') }],
	])('refuses mail without DKIM and with %s', async (_case, records) => {
		const reply = await receive(plain, records);
		expect(reply).toMatchObject({ code: 550, enhanced: '5.7.23' });
		expect(processBounceAttempt).not.toHaveBeenCalled();
	});

	it("is not outweighed by a signature of somebody else's domain", async () => {
		const reply = await receive(sign(plain, 'forwarder.example'), dkimKeys);
		expect(reply?.code).toBe(550);
	});

	it('is not outweighed by an aligned signature that strict DMARC alignment rejects', async () => {
		const subdomain = `news.${AUTHOR}`;
		const reply = await receive(sign(plain, subdomain), {
			[`s1._domainkey.${subdomain}`]: keyRecord,
			[`_dmarc.${AUTHOR}`]: 'v=DMARC1; p=none; adkim=s',
		});
		expect(reply?.code).toBe(550);
	});

	it("asks for a retry while the author's DKIM key cannot be looked up", async () => {
		const reply = await receive(sign(plain, AUTHOR), {
			[`s1._domainkey.${AUTHOR}`]: Object.assign(new Error('SERVFAIL'), { code: 'ESERVFAIL' }),
		});
		expect(reply).toMatchObject({ code: 451, enhanced: '4.7.5' });
		expect(processBounceAttempt).not.toHaveBeenCalled();
	});

	it('hands a mailbox message with an attesting ARC chain on for the trust decision', async () => {
		expect(await receive(arcMail('valid-rescue'), arcKeys)).toBeUndefined();
		expect(handedOn()).toMatchObject({
			spfResult: 'fail',
			arcCv: 'pass',
			arcSealerDomain: 'lists.sourceforge.net',
			arcAttestsOriginalPass: true,
		});
	});

	it.each(['broken-ams', 'dmarc-fail-spf-pass'])(
		'refuses an ARC chain that proves nothing: %s',
		async (name) => {
			expect((await receive(arcMail(name), arcKeys))?.code).toBe(550);
		}
	);

	it('refuses an ARC-sealed message for an address that is not a mailbox', async () => {
		vi.mocked(findMailboxRoute).mockResolvedValue(null);
		expect((await receive(arcMail('valid-rescue'), arcKeys))?.code).toBe(550);
	});
});

// ─── RCPT gate — TLS-RPT rua system route + quota ─────────────────────────────

/** Run `onRcptTo` and resolve with the reply it returned (or undefined). */
async function runRcptTo(
	config: MtaConfig,
	rcptTo: string,
	session = makeSession()
): Promise<SmtpReply | void> {
	const onRcptTo = buildOnRcptTo(config, fakeRedis);
	return onRcptTo(addr(rcptTo), session as Parameters<typeof onRcptTo>[1]);
}

describe('bounce onRcptTo — authenticated deliverability probe', () => {
	const config = makeConfig();
	const token = createDeliverabilityProbeToken(config.webhookSecret, Date.now() + 15 * 60_000);
	const probe = `deliverability-probe+${token}@${config.returnPathDomain}`;

	it('accepts a valid probe as the only recipient and rejects a forged MAC', async () => {
		const session = makeSession();
		expect(await runRcptTo(config, probe, session)).toBeUndefined();
		expect(session.transaction).toMatchObject({ deliverabilityProbeToken: token });
		const forgedToken = `${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}`;
		const forged = `deliverability-probe+${forgedToken}@${config.returnPathDomain}`;
		expect((await runRcptTo(config, forged))?.code).toBe(550);
	});

	it('rejects an expired probe before mailbox or route work', async () => {
		vi.mocked(findMailboxRoute).mockClear();
		const expired = createDeliverabilityProbeToken(config.webhookSecret, Date.now() - 1_000);
		const reply = await runRcptTo(
			config,
			`deliverability-probe+${expired}@${config.returnPathDomain}`
		);
		expect(reply?.code).toBe(550);
		expect(findMailboxRoute).not.toHaveBeenCalled();
	});

	it('rejects a normal recipient after an accepted probe', async () => {
		const session = makeSession();
		session.rcptTo.push(addr(probe));
		const reply = await runRcptTo(config, 'user@example.test', session);
		expect(reply?.code).toBe(550);
		expect(reply?.enhanced).toBe('5.5.3');
	});

	it('rejects a probe after a normal recipient', async () => {
		const session = makeSession();
		session.rcptTo.push(addr('user@example.test'));
		const reply = await runRcptTo(config, probe, session);
		expect(reply?.code).toBe(550);
		expect(reply?.enhanced).toBe('5.5.3');
	});
});

describe('bounce onRcptTo — TLS-RPT rua system route', () => {
	const RUA = 'tls-reports@owlat.test';
	const tlsRptConfig = makeConfig({
		tlsRptRua: `mailto:${RUA}`,
		convexSiteUrl: 'https://acme.convex.site',
		webhookSecret: 'mta-test-secret',
	});

	beforeEach(() => {
		vi.mocked(findMailboxRoute).mockReset().mockResolvedValue(null);
	});

	it('accepts RCPT TO the configured rua address (delivers to the system webhook)', async () => {
		const reply = await runRcptTo(tlsRptConfig, RUA);
		expect(reply).toBeUndefined();
	});

	it('still rejects an unrelated, unrouted recipient with "Mailbox not found"', async () => {
		const reply = await runRcptTo(tlsRptConfig, 'nobody@nowhere.test');
		expect(reply?.code).toBe(550);
		expect(String(reply?.text)).toMatch(/Mailbox not found/i);
	});
});

describe('bounce onRcptTo — postmaster and abuse on the hosts we send as', () => {
	const config = makeConfig({
		ehloHostnames: { '198.51.100.7': 'mx2.owlat.test' },
		convexSiteUrl: 'https://acme.convex.site',
	});

	beforeEach(() => {
		vi.mocked(findMailboxRoute).mockReset().mockResolvedValue(null);
	});

	it.each([
		'postmaster@bounces.owlat.test',
		'abuse@bounces.owlat.test',
		'Postmaster@MX.owlat.test',
		'abuse@mx.owlat.test',
		'postmaster@mx2.owlat.test',
	])('accepts %s', async (rcpt) => {
		expect(await runRcptTo(config, rcpt)).toBeUndefined();
	});

	it.each([
		'nobody@bounces.owlat.test',
		'webmaster@mx.owlat.test',
		'postmaster@customer.example',
		'abuse@sub.bounces.owlat.test',
	])('still refuses %s with 550', async (rcpt) => {
		const reply = await runRcptTo(config, rcpt);
		expect(reply?.code).toBe(550);
	});

	it('lets a real mailbox of that name keep its own quota answer', async () => {
		vi.mocked(findMailboxRoute).mockResolvedValue({
			organizationId: 'org_1',
			quotaBytes: 100,
			usedBytes: 100,
		} as never);
		expect((await runRcptTo(config, 'postmaster@bounces.owlat.test'))?.code).toBe(552);
	});

	it("honours an operator's exact reject route for the address", async () => {
		const redis = {
			get: async (key: string) =>
				key === 'mta:inbound-routes:bounces.owlat.test:abuse'
					? JSON.stringify({
							id: 'r',
							domain: 'bounces.owlat.test',
							address: 'abuse',
							mode: 'reject',
						})
					: null,
		} as unknown as Redis;
		const onRcptTo = buildOnRcptTo(config, redis);
		const reply = await onRcptTo(
			addr('abuse@bounces.owlat.test'),
			makeSession() as Parameters<typeof onRcptTo>[1]
		);
		expect((reply as SmtpReply | undefined)?.code).toBe(550);
	});
});

describe('bounce onRcptTo — mailbox quota (structured 552 5.2.2, sanctioned)', () => {
	beforeEach(() => {
		vi.mocked(findMailboxRoute).mockReset();
	});

	it('refuses an over-quota mailbox with 552 5.2.2 (was the malformed 550 552 5.2.2)', async () => {
		vi.mocked(findMailboxRoute).mockResolvedValue({
			organizationId: 'org_1',
			recipientAddress: 'full@org.example',
			quotaBytes: 100,
			usedBytes: 100,
		} as never);
		const reply = await runRcptTo(makeConfig(), 'full@org.example');
		expect(reply?.code).toBe(552);
		expect(reply?.enhanced).toBe('5.2.2');
		expect(String(reply?.text)).toMatch(/quota/i);
	});

	it('accepts a mailbox under quota', async () => {
		vi.mocked(findMailboxRoute).mockResolvedValue({
			organizationId: 'org_1',
			recipientAddress: 'ok@org.example',
			quotaBytes: 1000,
			usedBytes: 10,
		} as never);
		const reply = await runRcptTo(makeConfig(), 'ok@org.example');
		expect(reply).toBeUndefined();
	});

	it('always accepts a VERP bounce+ recipient without a mailbox/route lookup', async () => {
		const spy = vi.mocked(findMailboxRoute).mockResolvedValue(null);
		const reply = await runRcptTo(makeConfig(), 'bounce+abc@bounces.owlat.test');
		expect(reply).toBeUndefined();
		expect(spy).not.toHaveBeenCalled();
	});

	it('defers with 451 (not a permanent 550) when the mailbox lookup faults transiently', async () => {
		// A Redis blip is transient: a permanent 550 would turn re-queueable inbound
		// mail into a hard bounce. The remote MTA must be told to retry (4xx).
		vi.mocked(findMailboxRoute).mockRejectedValue(new Error('redis unavailable'));
		const reply = await runRcptTo(makeConfig(), 'someone@org.example');
		expect(reply?.code).toBe(451);
		expect(reply?.enhanced).toBe('4.3.0');
		expect(reply?.code).not.toBe(550);
	});
});

describe('bounce onRcptTo — bounce+ and fbl+ only on the hosts we answer for', () => {
	const config = makeConfig({ ehloHostnames: { '198.51.100.7': 'mx2.owlat.test' } });

	async function rcpt(redis: Redis, address: string) {
		const onRcptTo = buildOnRcptTo(config, redis);
		const recipient = addr(address);
		const reply = await onRcptTo(recipient, makeSession() as Parameters<typeof onRcptTo>[1]);
		return { reply: reply as SmtpReply | undefined, recipient };
	}

	beforeEach(() => {
		vi.mocked(findMailboxRoute).mockReset().mockResolvedValue(null);
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it.each([
		'bounce+abc@foreign.example',
		'fbl+abc@foreign.example',
		'bounce+abc',
		'unsubscribe+abc@foreign.example',
	])('refuses %s as relaying', async (address) => {
		const { reply } = await rcpt(new RedisMock() as unknown as Redis, address);
		expect(reply).toMatchObject({ code: 550, enhanced: '5.7.1' });
	});

	it.each([
		'bounce+abc@bounces.owlat.test',
		'fbl+abc@MX2.owlat.test.',
		'bounce+abc@mx.owlat.test',
		'unsubscribe+abc@bounces.owlat.test',
	])('accepts %s on the return-path domain or an EHLO name', async (address) => {
		const { reply } = await rcpt(new RedisMock() as unknown as Redis, address);
		expect(reply).toBeUndefined();
	});

	it('accepts a per-domain return-path host, including one registered after a miss', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(1_000_000);
		const redis = new RedisMock() as unknown as Redis;
		await redis.hset('mta:dkim:example.com', { selector: 's1', returnPathHost: 'rp.example.com' });
		await redis.set('mta:dkim:signing-held', '1');
		expect((await rcpt(redis, 'bounce+abc@rp.example.com')).reply).toBeUndefined();

		expect((await rcpt(redis, 'fbl+abc@rp.example.net')).reply?.code).toBe(550);
		await redis.hset('mta:dkim:example.net', { selector: 's1', returnPathHost: 'rp.example.net' });
		vi.setSystemTime(1_000_000 + 5_000);
		expect((await rcpt(redis, 'fbl+abc@rp.example.net')).reply).toBeUndefined();
	});

	it.each(['postmaster', 'Postmaster'])(
		'accepts a bare %s as the return-path domain postmaster',
		async (address) => {
			const { reply, recipient } = await rcpt(new RedisMock() as unknown as Redis, address);
			expect(reply).toBeUndefined();
			expect(recipient.address).toBe('postmaster@bounces.owlat.test');
		}
	);
});
