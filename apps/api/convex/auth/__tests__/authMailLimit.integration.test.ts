import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, components } from '../../_generated/api';
import { createAuthOptions } from '../auth';
import { authRouteHarness, type SentEmail } from './authRouteHarness';

/**
 * The limits on auth mail a stranger can trigger, driven through the instance
 * the `/api/auth/*` route serves (`authRouteHarness`).
 */

const sent = vi.hoisted(() => [] as SentEmail[]);

vi.mock('../../lib/sessionOrganization', async (importOriginal) => {
	const session = { userId: 'admin-user', role: 'owner', activeOrganizationId: 'org-1' };
	return {
		...(await importOriginal<Record<string, unknown>>()),
		getBetterAuthSessionWithRole: vi.fn(async () => session),
		requireOrgMember: vi.fn(async () => session),
		requireOrgPermission: vi.fn(async () => session),
	};
});

// The admin resend builds its own auth instance inside an action, so its mail
// is recorded at the transport.
vi.mock('../../lib/sendProviders/dispatch', () => ({
	sendProviderDispatch: vi.fn(async (_ctx: unknown, _transport: unknown, message: SentEmail) => {
		sent.push(message);
		return { result: { success: true, id: 'm-1' }, providerType: 'mta', latencyMs: 1, attempts: 1 };
	}),
}));

const MINUTE = 60_000;
const SECRET = 'proxy-shared-secret';

beforeEach(() => {
	sent.length = 0;
	// BetterAuth pads the anonymous verification resend to a minimum response
	// time with a timer; each one fires as soon as it is due next.
	vi.useFakeTimers({ toFake: ['Date', 'setTimeout'], now: Date.UTC(2026, 0, 5, 9) });
	vi.setTimerTickMode('nextTimerAsync');
	vi.stubEnv('OWLAT_DEV_MODE', 'true');
	vi.stubEnv('SITE_URL', 'https://owlat.example');
	vi.stubEnv('DEFAULT_FROM_DOMAIN', 'owlat.example');
	vi.stubEnv('CONVEX_SITE_URL', 'https://api.owlat.example');
	vi.stubEnv('EMAIL_PROVIDER', 'mta');
	vi.stubEnv('MTA_API_URL', 'https://mta.owlat.example');
	vi.stubEnv('MTA_API_KEY', 'test-key');
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

const harness = () => authRouteHarness(sent);

const requestReset = (h: ReturnType<typeof harness>, email: string, headers = {}) =>
	h.post('/request-password-reset', { email }, headers);
const requestVerification = (h: ReturnType<typeof harness>, email: string) =>
	h.post('/send-verification-email', { email });

/** Everything a stranger can observe of a request: the answer, and what it waited for. */
const observe = async (
	h: ReturnType<typeof harness>,
	request: typeof requestReset | typeof requestVerification,
	email: string
) => ({ ...(await request(h, email)), waitedFor: [...h.waitedFor] });

const resetToken = (mail: SentEmail) =>
	decodeURIComponent(/reset-password\?token=([^"&]+)/.exec(JSON.stringify(mail))![1]!);

describe('auth mail per recipient', () => {
	it('holds the fourth reset mail back, whatever the spelling of the address', async () => {
		const h = harness();
		await h.createAccount('ada@owlat.example');

		for (const email of [
			'ada@owlat.example',
			'ADA@owlat.example',
			'Ada@Owlat.Example',
			'ada@OWLAT.example',
			'ada@owlat.example',
		]) {
			await requestReset(h, email);
		}

		expect(sent.map((mail) => mail.to)).toEqual(Array(3).fill('ada@owlat.example'));
	});

	it('answers the same for a held mail, a sent mail and an unknown address', async () => {
		const h = harness();
		await h.createAccount('ada@owlat.example');

		for (const request of [requestReset, requestVerification]) {
			const unknown = await observe(h, request, 'nobody@owlat.example');
			const known = [];
			for (let i = 0; i < 5; i += 1) known.push(await observe(h, request, 'ada@owlat.example'));
			expect(unknown.status).toBe(200);
			expect(known).toEqual(Array(5).fill(unknown));
		}
		expect(sent).toHaveLength(6);
	});

	it.each([
		[
			'the transport gives up on the mail',
			(h: ReturnType<typeof harness>) => {
				h.transport.refusal = new Error('System email send failed');
			},
		],
		['no sender is configured', () => vi.stubEnv('DEFAULT_FROM_DOMAIN', '')],
	])('answers the same for a known and an unknown address when %s', async (_title, configure) => {
		const h = harness();
		configure(h);
		await h.createAccount('ada@owlat.example');

		const answers = async (email: string) => [
			await observe(h, requestReset, email),
			await observe(h, requestVerification, email),
		];
		const unknown = await answers('nobody@owlat.example');
		expect(unknown.map(({ status }) => status)).toEqual([200, 200]);
		expect(await answers('ada@owlat.example')).toEqual(unknown);
		expect(sent).toEqual([]);
		// The verification mail that was given up on is a failed function in the backend's log.
		expect(h.failures).toHaveLength(1);
	});

	it.each([null, false, 0])('looks no account up for a callbackURL of %s', async (callbackURL) => {
		const h = harness();
		h.transport.refusal = new Error('System email send failed');
		await h.createAccount('ada@owlat.example');
		const send = (email: string) => h.post('/send-verification-email', { email, callbackURL });

		expect(await send('ada@owlat.example')).toEqual(await send('nobody@owlat.example'));
		expect(h.waitedFor).toEqual([]);
	});

	it('sends again after half an hour, and the held-back owner still has a link that works', async () => {
		const h = harness();
		await h.createAccount('ada@owlat.example');
		for (let i = 0; i < 4; i += 1) await requestReset(h, 'ada@owlat.example');
		expect(sent).toHaveLength(3);

		vi.setSystemTime(Date.now() + 29 * MINUTE);
		await requestReset(h, 'ada@owlat.example');
		expect(sent).toHaveLength(3);
		const reset = await h.post('/reset-password', {
			token: resetToken(sent[0]!),
			newPassword: 'a-brand-new-password',
		});
		expect(reset.status).toBe(200);

		vi.setSystemTime(Date.now() + 2 * MINUTE);
		await requestReset(h, 'ada@owlat.example');
		expect(sent).toHaveLength(4);
	});

	it('sends each link with its own key and the time it stops working', async () => {
		const h = harness();
		await h.createAccount('ada@owlat.example');
		await requestReset(h, 'ada@owlat.example');
		await requestReset(h, 'ada@owlat.example');
		await requestVerification(h, 'ada@owlat.example');

		for (const mail of sent) {
			expect(mail).toMatchObject({
				idempotencyKey: expect.any(String),
				expiresAt: expect.any(Number),
			});
		}
		expect(new Set(sent.map((mail) => mail.idempotencyKey)).size).toBe(3);
		const reset = await h.post('/reset-password', {
			token: resetToken(sent[0]!),
			newPassword: 'a-brand-new-password',
		});
		expect(reset.status).toBe(200);

		vi.setSystemTime(sent[1]!.expiresAt! + 1);
		const expired = await h.post('/reset-password', {
			token: resetToken(sent[1]!),
			newPassword: 'another-new-password',
		});
		expect(expired.status).toBe(400);
	});

	it('counts each address and each kind of mail on its own', async () => {
		const h = harness();
		await h.createAccount('ada@owlat.example');
		await h.createAccount('grace@owlat.example');
		for (let i = 0; i < 4; i += 1) await requestVerification(h, 'ada@owlat.example');
		expect(sent).toHaveLength(3);

		await requestReset(h, 'ada@owlat.example');
		await requestVerification(h, 'grace@owlat.example');
		expect(sent.slice(3).map((mail) => [mail.to, mail.subject.split(' — ')[0]])).toEqual([
			['ada@owlat.example', 'Reset your password'],
			['grace@owlat.example', 'Confirm your email address'],
		]);
	});

	it('limits both mails of an email change', async () => {
		const h = harness();
		const options = createAuthOptions(h.ctx);
		const claims = btoa(JSON.stringify({ email: 'ada@owlat.example', updateTo: 'x' }));
		for (let i = 0; i < 5; i += 1) {
			await options.user.changeEmail.sendChangeEmailConfirmation({
				user: { id: 'user-1', email: 'ada@owlat.example' },
				newEmail: 'new@owlat.example',
				url: 'https://owlat.example/verify-email?token=t',
			});
			await options.emailVerification.sendVerificationEmail({
				user: { id: 'user-1', email: 'new@owlat.example' },
				url: 'https://owlat.example/verify-email?token=t',
				token: `header.${claims}.signature`,
			});
		}
		await h.runScheduled();
		expect(sent.map((mail) => mail.to).sort()).toEqual([
			...Array(3).fill('ada@owlat.example'),
			...Array(3).fill('new@owlat.example'),
		]);

		// Changes aimed at an address never spend what its own account may be sent.
		await h.createAccount('new@owlat.example');
		await requestVerification(h, 'new@owlat.example');
		expect(sent).toHaveLength(7);
	});
});

describe('auth mail within a session', () => {
	const PASSWORD = 'correct-horse-battery';
	const SEND = 'maintenance/systemMail:sendLinkEmail';

	it.each(['cookie', 'better-auth-cookie'])(
		'tells the owner, known by the %s header, whether their confirmation mail went out',
		async (header) => {
			const h = harness();
			await h.createAccount('ada@owlat.example', PASSWORD);
			const { cookie } = await h.post('/sign-in/email', {
				email: 'ada@owlat.example',
				password: PASSWORD,
			});
			const resend = () =>
				h.post('/send-verification-email', { email: 'ada@owlat.example' }, { [header]: cookie });

			expect((await resend()).status).toBe(200);
			expect(sent.map((mail) => mail.to)).toEqual(['ada@owlat.example']);
			h.transport.refusal = new Error('System email send failed');
			expect((await resend()).status).toBe(500);
		}
	);

	it.each<Record<string, string>>([{ 'expo-origin': 'x' }, { authorization: 'Bearer x' }])(
		'serves a session only its own address, also with %o',
		async (extra) => {
			const h = harness();
			await h.createAccount('ada@owlat.example', PASSWORD);
			await h.createAccount('grace@owlat.example');
			const { cookie } = await h.post('/sign-in/email', {
				email: 'ada@owlat.example',
				password: PASSWORD,
			});
			const ask = async (email: string) => {
				const headers = { 'better-auth-cookie': cookie, ...extra };
				const answer = await h.post('/send-verification-email', { email }, headers);
				return { ...answer, waitedFor: [...h.waitedFor] };
			};
			const known = await ask('grace@owlat.example');
			expect(known.status).toBe(400);
			expect(known).toEqual(await ask('nobody@owlat.example'));
			expect(sent).toEqual([]);
		}
	);

	it('does not wait for the mail of an email change, which a taken address never gets', async () => {
		const h = harness();
		await h.createAccount('ada@owlat.example', PASSWORD);
		await h.createAccount('grace@owlat.example');
		const { cookie } = await h.post('/sign-in/email', {
			email: 'ada@owlat.example',
			password: PASSWORD,
		});
		const change = (newEmail: string) => h.post('/change-email', { newEmail }, { cookie });

		const taken = await change('grace@owlat.example');
		expect(sent).toEqual([]);
		const free = await change('new@owlat.example');
		expect(sent.map((mail) => mail.to)).toEqual(['new@owlat.example']);
		expect(free).toMatchObject({ status: taken.status, body: taken.body });
		expect(h.waitedFor).toContain(`schedule ${SEND}`);
		expect(h.waitedFor).not.toContain(SEND);
	});
});

describe('the language of auth mail', () => {
	const GERMAN_BROWSER = { 'accept-language': 'de-DE,de;q=0.9,en;q=0.8' };

	it("follows the account's saved language, whatever the request says", async () => {
		const h = harness();
		const authUserId = await h.createAccount('ada@owlat.example');
		await h.t.run((ctx) =>
			ctx.db.insert('userProfiles', {
				authUserId,
				email: 'ada@owlat.example',
				locale: 'de',
				createdAt: 0,
				updatedAt: 0,
			})
		);

		await requestReset(h, 'ada@owlat.example', { 'accept-language': 'en-US' });
		await requestVerification(h, 'ada@owlat.example');
		expect(sent.map((mail) => mail.subject)).toEqual([
			'Passwort zurücksetzen — Owlat',
			'Bestätige deine E-Mail-Adresse — Owlat',
		]);
	});

	it('follows the page or the browser for an account that never picked one', async () => {
		const h = harness();
		await h.createAccount('ada@owlat.example');

		await requestReset(h, 'ada@owlat.example', GERMAN_BROWSER);
		await requestReset(h, 'ada@owlat.example', { ...GERMAN_BROWSER, cookie: 'owlat-locale=en' });
		await requestReset(h, 'ada@owlat.example');
		expect(sent.map((mail) => mail.subject)).toEqual([
			'Passwort zurücksetzen — Owlat',
			'Reset your password — Owlat',
			'Reset your password — Owlat',
		]);
	});

	it('asks a new account to confirm its address in the language it signed up in', async () => {
		const h = harness();
		const signUp = await h.post(
			'/sign-up/email',
			{ email: 'ada@owlat.example', password: 'correct-horse-battery', name: 'Ada' },
			GERMAN_BROWSER
		);
		expect(signUp.status).toBe(200);
		expect(sent.map((mail) => mail.subject)).toEqual(['Bestätige deine E-Mail-Adresse — Owlat']);
	});
});

describe('an admin resending a verification mail', () => {
	const resend = (h: ReturnType<typeof harness>, userId: string) =>
		h.t.action(api.auth.emailVerificationAdmin.resendMemberVerificationEmail, { userId });

	it('is not blocked by what strangers requested, and is told when its own limit is reached', async () => {
		const h = harness();
		const userId = await h.createAccount('ada@owlat.example');
		await h.t.mutation(components.betterAuth.adapter.create, {
			input: {
				model: 'member',
				data: { organizationId: 'org-1', userId, role: 'editor', createdAt: Date.now() },
			},
		} as never);
		for (let i = 0; i < 4; i += 1) await requestVerification(h, 'ada@owlat.example');
		expect(sent).toHaveLength(3);

		for (let i = 0; i < 3; i += 1) {
			expect(await resend(h, userId)).toEqual({ sent: true, email: 'ada@owlat.example' });
		}
		expect(sent).toHaveLength(6);

		await expect(resend(h, userId)).rejects.toMatchObject({ data: { category: 'rate_limited' } });
		expect(sent).toHaveLength(6);
		const resends = await h.t.run(async (ctx) =>
			(await ctx.db.query('auditLogs').collect()).filter(
				(row) => row.action === 'team_member.verification_resent'
			)
		);
		expect(resends).toHaveLength(3);
	});
});

describe('auth mail requests per client address', () => {
	const from = (ip: string) => ({ 'x-real-ip': ip, 'x-owlat-proxy-secret': SECRET });

	it('refuses the fourth request within a minute from one client, before any account lookup', async () => {
		vi.stubEnv('RATE_LIMIT_TRUSTED_PROXY', 'xrealip');
		vi.stubEnv('RATE_LIMIT_PROXY_SECRET', SECRET);
		const h = harness();
		await h.createAccount('ada@owlat.example');
		for (let i = 0; i < 3; i += 1) {
			const { status } = await requestReset(h, `nobody-${i}@owlat.example`, from('203.0.113.7'));
			expect(status).toBe(200);
		}

		const known = await requestReset(h, 'ada@owlat.example', from('203.0.113.7'));
		const unknown = await requestReset(h, 'nobody@owlat.example', from('203.0.113.7'));
		expect(known.status).toBe(429);
		expect(unknown).toEqual(known);
		expect(sent).toHaveLength(0);

		expect((await requestReset(h, 'ada@owlat.example', from('203.0.113.8'))).status).toBe(200);
		vi.setSystemTime(Date.now() + MINUTE);
		expect((await requestReset(h, 'ada@owlat.example', from('203.0.113.7'))).status).toBe(200);
	});

	it.each([
		['no trusted proxy is configured', '', { 'x-forwarded-for': '203.0.113.7' }],
		[
			'the web app forwards its own reverse proxy as the peer',
			'xforwarded',
			{ 'x-forwarded-for': '172.18.0.5' },
		],
		['that reverse proxy connects over IPv6 loopback', 'xforwarded', { 'x-forwarded-for': '::1' }],
		[
			'that reverse proxy has a unique-local address',
			'xforwarded',
			{ 'x-forwarded-for': 'fd00::5' },
		],
	])('never refuses everyone at once when %s', async (_title, mode, headers) => {
		vi.stubEnv('RATE_LIMIT_TRUSTED_PROXY', mode);
		const h = harness();
		await h.createAccount('ada@owlat.example');
		for (let i = 0; i < 10; i += 1) await requestReset(h, `nobody-${i}@owlat.example`, headers);

		expect((await requestReset(h, 'ada@owlat.example', headers)).status).toBe(200);
		expect(sent).toHaveLength(1);
	});
});
