import { convexTest } from 'convex-test';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import schema from '../schema';
import { internal } from '../_generated/api';
import { paragraphsEmail, passwordResetEmail } from '../lib/systemEmails';

/**
 * `sendSystemEmail` is the single transport for every system / auth / DOI mail
 * (password reset, invitation, account-deletion, double opt-in, email-change).
 *
 * The MTA branch routes through the shared `sendProviderDispatch` like the
 * resend/ses branches, passing ipPool 'transactional', with no dedicated MTA
 * client. These tests lock the /send/system body (ipPool 'transactional',
 * dkimDomain defaulted to the from-domain, a random messageId, and the RFC 3834
 * `Auto-Submitted: auto-generated` header) so the default self-host keeps its
 * wire format, and confirm the MTA branch runs the provider-health recording
 * path.
 */

const modules = import.meta.glob('../**/*.*s');
const originalFetch = global.fetch;

describe('sendSystemEmail — MTA branch routes through sendProviderDispatch', () => {
	beforeEach(() => {
		vi.stubEnv('EMAIL_PROVIDER', 'mta');
		vi.stubEnv('MTA_API_URL', 'https://mta.test/');
		vi.stubEnv('MTA_API_KEY', 'test-key');
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		global.fetch = originalFetch;
		vi.restoreAllMocks();
	});

	it('POSTs a fixed-scope /send/system body carrying the transactional pool and system identity', async () => {
		const t = convexTest(schema, modules);

		const fetchSpy = vi.fn().mockResolvedValue(
			new Response(JSON.stringify({ success: true, id: 'mta-sys-1' }), {
				status: 200,
				headers: { 'Content-Type': 'application/json' },
			})
		);
		global.fetch = fetchSpy as unknown as typeof fetch;

		const result = await t.action(internal.maintenance.systemMail.sendSystemEmail, {
			to: 'user@example.com',
			from: 'Owlat <noreply@mail.example.com>',
			subject: 'Reset your password',
			content: passwordResetEmail(
				'Ada',
				'https://owlat.example/auth/reset-password?token=t1',
				'en'
			),
		});

		expect(fetchSpy).toHaveBeenCalledTimes(1);
		const url = fetchSpy.mock.calls[0]![0] as string;
		expect(url).toBe('https://mta.test/send/system');

		const body = JSON.parse(fetchSpy.mock.calls[0]![1]!.body as string);
		expect(body.ipPool).toBe('transactional');
		expect(body.organizationId).toBe('system');
		expect(body).not.toHaveProperty('routingLease');
		expect(body.to).toBe('user@example.com');
		expect(body.from).toBe('Owlat <noreply@mail.example.com>');
		expect(body.subject).toBe('Reset your password');
		// Both parts, rendered here from the one content.
		expect(body.html).toContain('href="https://owlat.example/auth/reset-password?token=t1"');
		expect(body.text).toContain('https://owlat.example/auth/reset-password?token=t1');
		expect(body.text).toContain('This link will expire in 1 hour.');
		// dkimDomain defaults to the from-address domain (DMARC alignment).
		expect(body.dkimDomain).toBe('mail.example.com');
		// A random messageId is generated when none is supplied.
		expect(typeof body.messageId).toBe('string');
		expect(body.messageId.length).toBeGreaterThan(0);
		// RFC 3834 §5 anti-loop header.
		expect(body.headers).toMatchObject({ 'Auto-Submitted': 'auto-generated' });
		expect(result).toMatchObject({
			provider: 'mta',
			providerMessageId: 'mta-sys-1',
			attempts: 1,
		});
		expect(result.latencyMs).toBeGreaterThanOrEqual(0);
	});

	it('forwards a caller-stable idempotency key as the MTA message id', async () => {
		const t = convexTest(schema, modules);
		const fetchSpy = vi.fn().mockResolvedValue(
			new Response(JSON.stringify({ success: true, id: 'stable-alert-id' }), {
				status: 200,
				headers: { 'Content-Type': 'application/json' },
			})
		);
		global.fetch = fetchSpy as unknown as typeof fetch;

		await t.action(internal.maintenance.systemMail.sendSystemEmail, {
			to: 'admin@example.com',
			from: 'Owlat <noreply@mail.example.com>',
			subject: 'Deliverability regression',
			content: paragraphsEmail('Deliverability regression', undefined, ['Review the incident.']),
			idempotencyKey: 'stable-alert-id',
		});

		const body = JSON.parse(fetchSpy.mock.calls[0]![1]!.body as string);
		expect(body.messageId).toBe('stable-alert-id');
	});

	// The provider-health recording path is now shared with resend/ses: the MTA
	// system-mail path goes through `sendProviderDispatch`, whose success- and
	// failure-side `recordSendResult` scheduling is covered end-to-end (including
	// the 'mta' provider) by `lib/sendProviders/__tests__/dispatch.integration.test.ts`.
	// The dedicated `sendViaInstanceMta` client used to skip health recording; it
	// no longer exists.

	it('throws a clear error when the MTA send fails', async () => {
		const t = convexTest(schema, modules);

		global.fetch = vi
			.fn()
			.mockResolvedValue(
				new Response('Invalid recipient address', { status: 400 })
			) as unknown as typeof fetch;

		await expect(
			t.action(internal.maintenance.systemMail.sendSystemEmail, {
				to: 'bad',
				from: 'noreply@mail.example.com',
				subject: 's',
				content: paragraphsEmail('s', undefined, ['x']),
			})
		).rejects.toThrow(/System email send failed via mta/);
	});

	it('fail-closed: throws when no transport is configured', async () => {
		vi.stubEnv('EMAIL_PROVIDER', '');
		const t = convexTest(schema, modules);

		await expect(
			t.action(internal.maintenance.systemMail.sendSystemEmail, {
				to: 'user@example.com',
				from: 'noreply@mail.example.com',
				subject: 's',
				content: paragraphsEmail('s', undefined, ['x']),
			})
		).rejects.toThrow(/No system email transport configured/);
	});
});
