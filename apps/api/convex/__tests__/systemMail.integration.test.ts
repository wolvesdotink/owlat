import { convexTest } from 'convex-test';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import schema from '../schema';
import { components, internal } from '../_generated/api';
import type { MutationCtx } from '../_generated/server';
import type { Id } from '../_generated/dataModel';
import { expectScheduledFailure } from './helpers/scheduledFailures';
import { createTestBlockedEmail, createTestContact } from './factories';
import { newBetterAuthHarness } from './testModules';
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
		expect(body.text).toContain('This link expires 1 hour after it was requested.');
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

/**
 * A mail that carries an expiring link waits for a full mail server instead of
 * being lost, and nobody gets a link that no longer works.
 */
describe('sendLinkEmail — a refused mail is sent later', () => {
	const MINUTE = 60_000;
	const NOW = Date.UTC(2026, 0, 5, 9);
	const mail = {
		to: 'ada@example.com',
		from: 'Owlat <noreply@mail.example.com>',
		subject: 'Reset your password',
		content: passwordResetEmail('Ada', 'https://owlat.example/auth/reset-password?token=t1', 'en'),
		idempotencyKey: 'reset-1',
		expiresAt: NOW + 60 * MINUTE,
	};
	const accepted = () =>
		new Response(JSON.stringify({ success: true, id: 'reset-1' }), {
			status: 200,
			headers: { 'Content-Type': 'application/json' },
		});
	const refused = () => new Response(JSON.stringify({ error: 'Queue is full' }), { status: 429 });

	/** The intake: each request's time and message id, answered by `answer`. */
	let requests: { at: number; messageId: string; deliverBy: number }[];
	let answer: () => Response;

	beforeEach(() => {
		vi.useFakeTimers({ now: NOW });
		vi.setTimerTickMode('nextTimerAsync');
		vi.stubEnv('EMAIL_PROVIDER', 'mta');
		vi.stubEnv('MTA_API_URL', 'https://mta.test/');
		vi.stubEnv('MTA_API_KEY', 'test-key');
		vi.spyOn(console, 'warn').mockImplementation(() => undefined);
		requests = [];
		vi.stubGlobal(
			'fetch',
			vi.fn(async (_url: string, init: RequestInit) => {
				const { messageId, deliverBy } = JSON.parse(init.body as string) as {
					messageId: string;
					deliverBy: number;
				};
				requests.push({ at: Date.now(), messageId, deliverBy });
				return answer();
			})
		);
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	/** The runs of the action that are still to come. */
	const pendingRuns = (t: ReturnType<typeof convexTest>) =>
		t.run(async (ctx) =>
			(await ctx.db.system.query('_scheduled_functions').collect()).filter(
				(job) => job.name.includes('sendLinkEmail') && job.state.kind === 'pending'
			)
		);

	it('sends the same mail once the mail server takes mail again', async () => {
		const t = convexTest(schema, modules);
		answer = () => (Date.now() < NOW + 5 * MINUTE ? refused() : accepted());

		await t.action(internal.maintenance.systemMail.sendLinkEmail, mail);
		expect(await pendingRuns(t)).toHaveLength(1);
		await t.finishAllScheduledFunctions(vi.runAllTimers);

		const taken = requests.filter(({ at }) => at >= NOW + 5 * MINUTE);
		expect(taken).toHaveLength(1);
		expect(new Set(requests.map(({ messageId }) => messageId))).toEqual(new Set(['reset-1']));
		expect(await pendingRuns(t)).toEqual([]);
	});

	it('gives up while the link still works, not after it', async () => {
		const t = convexTest(schema, modules);
		expectScheduledFailure('maintenance/systemMail:sendLinkEmail');
		answer = refused;

		await t.action(internal.maintenance.systemMail.sendLinkEmail, mail);
		await t.finishAllScheduledFunctions(vi.runAllTimers);

		const last = Math.max(...requests.map(({ at }) => at));
		expect(last).toBeGreaterThan(NOW + 30 * MINUTE);
		expect(last).toBeLessThanOrEqual(mail.expiresAt - 9 * MINUTE);
		expect(await pendingRuns(t)).toEqual([]);
	});

	it('sends nothing when a later run starts too late for its link', async () => {
		const t = convexTest(schema, modules);
		answer = accepted;
		await t.action(internal.maintenance.systemMail.sendLinkEmail, {
			...mail,
			expiresAt: NOW + 5 * MINUTE,
			attempt: 3,
		});
		expect(requests).toEqual([]);
	});

	it('tells the mail server to drop the mail before its link expires', async () => {
		const t = convexTest(schema, modules);
		answer = accepted;
		await t.action(internal.maintenance.systemMail.sendLinkEmail, mail);
		// The admin's resend, which reports a refusal instead of trying again.
		const { idempotencyKey: _key, expiresAt: linkExpiresAt, ...resend } = mail;
		await t.action(internal.maintenance.systemMail.sendSystemEmail, { ...resend, linkExpiresAt });
		expect(requests.map(({ deliverBy }) => deliverBy)).toEqual(Array(2).fill(NOW + 50 * MINUTE));
	});

	describe('for an invitation', () => {
		const WEEK = 7 * 24 * 60 * MINUTE;

		/** An invitation whose first mail is refused. */
		async function refusedInvitation() {
			const t = newBetterAuthHarness();
			const { _id: id } = (await t.mutation(components.betterAuth.adapter.create, {
				input: {
					model: 'invitation',
					data: {
						organizationId: 'org-1',
						email: 'ada@example.com',
						role: 'editor',
						status: 'pending',
						expiresAt: NOW + WEEK,
						inviterId: 'user-1',
					},
				},
			} as never)) as { _id: string };
			const throttle = { invitationId: id, organizationId: 'org-1' };
			const stamp = () =>
				t.mutation(internal.auth.invitationResend.enforceResendThrottle, throttle);
			const sentAt = await stamp();
			answer = refused;
			await t.action(internal.maintenance.systemMail.sendLinkEmail, {
				...mail,
				expiresAt: NOW + WEEK,
				invitation: { id, sentAt },
			});
			const settle = () => t.finishAllScheduledFunctions(vi.runAllTimers);
			return { t, id, stamp, settle, refusedPosts: requests.length };
		}

		it('sends it once the mail server takes mail again', async () => {
			const { settle, refusedPosts } = await refusedInvitation();
			answer = accepted;
			await settle();
			expect(requests).toHaveLength(refusedPosts + 1);
		});

		it('waits longer between tries than for a link of one hour', async () => {
			const { settle } = await refusedInvitation();
			expectScheduledFailure('maintenance/systemMail:sendLinkEmail');
			await settle();
			const runs = new Set(requests.map(({ at }) => Math.floor(at / (5 * MINUTE))));
			expect(runs.size).toBeLessThan(60);
			expect(Math.max(...requests.map(({ at }) => at))).toBeGreaterThan(NOW + WEEK / 2);
		});

		const failureOf = (t: ReturnType<typeof newBetterAuthHarness>) =>
			t.run(
				async (ctx) => (await ctx.db.query('invitationResends').first())?.mailErrorCode ?? null
			);

		it('notes a mail that is refused for good at the invitation', async () => {
			const { t, settle } = await refusedInvitation();
			// Refused for now: it is tried again, so there is nothing to tell.
			expect(await failureOf(t)).toBeNull();
			expectScheduledFailure('maintenance/systemMail:sendLinkEmail');
			vi.stubEnv('EMAIL_PROVIDER', '');
			await settle();
			expect(await failureOf(t)).toBe('CONFIGURATION');
		});

		it('notes a mail that is given up on after days of tries', async () => {
			const { t, settle } = await refusedInvitation();
			expectScheduledFailure('maintenance/systemMail:sendLinkEmail');
			await settle();
			expect(await failureOf(t)).toBe('RATE_LIMIT');
		});

		it('does not send it after the invitation was cancelled', async () => {
			const { t, id, settle, refusedPosts } = await refusedInvitation();
			await t.mutation(components.betterAuth.adapter.updateOne, {
				input: {
					model: 'invitation',
					where: [{ field: '_id', value: id }],
					update: { status: 'canceled' },
				},
			} as never);
			answer = accepted;
			await settle();
			expect(requests).toHaveLength(refusedPosts);
		});

		it('leaves it to the newer mail when the invitation was sent again', async () => {
			const { stamp, settle, refusedPosts } = await refusedInvitation();
			vi.setSystemTime(Date.now() + 61_000);
			await stamp();
			answer = accepted;
			await settle();
			expect(requests).toHaveLength(refusedPosts);
		});
	});

	describe('for a double opt-in confirmation', () => {
		/** A pending contact whose confirmation mail is refused at first. */
		async function refusedConfirmation() {
			const t = convexTest(schema, modules);
			const contactId = await t.run((ctx) =>
				ctx.db.insert(
					'contacts',
					createTestContact({
						email: mail.to,
						doiStatus: 'pending',
						doiConfirmationToken: 'doi-1',
						doiTokenExpiresAt: mail.expiresAt,
					})
				)
			);
			answer = refused;
			await t.action(internal.maintenance.systemMail.sendLinkEmail, {
				...mail,
				confirmationToken: 'doi-1',
			});
			const refusedPosts = requests.length;
			/** The mails taken once the mail server takes mail again. */
			const takenLater = async () => {
				answer = accepted;
				await t.finishAllScheduledFunctions(vi.runAllTimers);
				return requests.length - refusedPosts;
			};
			return { t, contactId, takenLater };
		}

		it('sends it once the mail server takes mail again', async () => {
			const { takenLater } = await refusedConfirmation();
			expect(await takenLater()).toBe(1);
		});

		it.each([
			['a resend replaced the link', { doiConfirmationToken: 'doi-2' }],
			['the contact is confirmed', { doiStatus: 'confirmed' }],
			['the contact was deleted', { deletedAt: NOW }],
			['the contact has another address', { email: 'new@example.com' }],
		] as const)('does not send it once %s', async (_, patch) => {
			const { t, contactId, takenLater } = await refusedConfirmation();
			await t.run((ctx) => ctx.db.patch(contactId, patch));
			expect(await takenLater()).toBe(0);
		});

		it('does not send it once the address is suppressed', async () => {
			const { t, takenLater } = await refusedConfirmation();
			await t.run((ctx) =>
				ctx.db.insert(
					'blockedEmails',
					createTestBlockedEmail({ email: mail.to, reason: 'complained' })
				)
			);
			expect(await takenLater()).toBe(0);
		});

		/** When the refused mail's link was issued. */
		const ISSUED = mail.expiresAt - 7 * 24 * 60 * MINUTE;

		/** A signup through a form of its own, on the refused mail's link. */
		async function addSignup(
			ctx: MutationCtx,
			contactId: Id<'contacts'>,
			form: { isActive: boolean; turnedOffAt?: number },
			times = { submittedAt: ISSUED, confirmationEmailSentAt: ISSUED }
		) {
			const formEndpointId = await ctx.db.insert('formEndpoints', {
				name: 'Signup',
				fields: [{ key: 'email', label: 'Email', type: 'email', required: true }],
				...form,
				createdAt: NOW,
				updatedAt: NOW,
			});
			await ctx.db.insert('formSubmissions', {
				formEndpointId,
				contactId,
				data: {},
				status: 'pending_confirmation',
				confirmationToken: 'doi-1',
				...times,
			});
		}

		it('does not send it once its form was turned off', async () => {
			const { t, contactId, takenLater } = await refusedConfirmation();
			await t.run((ctx) => addSignup(ctx, contactId, { isActive: false }));
			expect(await takenLater()).toBe(0);
		});

		it('sends it while another form still waits for the same link', async () => {
			const { t, contactId, takenLater } = await refusedConfirmation();
			await t.run(async (ctx) => {
				await addSignup(ctx, contactId, { isActive: true });
				await addSignup(ctx, contactId, { isActive: false });
			});
			expect(await takenLater()).toBe(1);
		});

		it('does not send it for another form whose signup got its own mail under an earlier link', async () => {
			const { t, contactId, takenLater } = await refusedConfirmation();
			await t.run(async (ctx) => {
				await addSignup(
					ctx,
					contactId,
					{ isActive: true },
					{ submittedAt: ISSUED - 1, confirmationEmailSentAt: ISSUED - 1 }
				);
				await addSignup(ctx, contactId, { isActive: false });
			});
			expect(await takenLater()).toBe(0);
		});

		it('does not send it once its form was turned off and on again', async () => {
			const { t, contactId, takenLater } = await refusedConfirmation();
			await t.run((ctx) => addSignup(ctx, contactId, { isActive: true, turnedOffAt: ISSUED + 1 }));
			expect(await takenLater()).toBe(0);
		});

		it('sends a resent link while any form of the signups it carried over is on', async () => {
			const { t, contactId, takenLater } = await refusedConfirmation();
			await t.run(async (ctx) => {
				await addSignup(
					ctx,
					contactId,
					{ isActive: true },
					{ submittedAt: ISSUED - 2, confirmationEmailSentAt: ISSUED - 2 }
				);
				// Its own mail was still waiting at the resend.
				await addSignup(
					ctx,
					contactId,
					{ isActive: false },
					{ submittedAt: ISSUED - 1, confirmationEmailSentAt: ISSUED + MINUTE }
				);
				// Signed up after the resend.
				await addSignup(
					ctx,
					contactId,
					{ isActive: false },
					{ submittedAt: ISSUED + 1, confirmationEmailSentAt: ISSUED + 1 }
				);
			});
			expect(await takenLater()).toBe(1);
		});

		it('does not send it for a signup whose own waiting mail was dropped before', async () => {
			const { t, contactId, takenLater } = await refusedConfirmation();
			await t.run(async (ctx) => {
				await addSignup(
					ctx,
					contactId,
					{ isActive: true, turnedOffAt: ISSUED - 1 },
					{ submittedAt: ISSUED - 2, confirmationEmailSentAt: ISSUED + MINUTE }
				);
				await addSignup(ctx, contactId, { isActive: false });
			});
			expect(await takenLater()).toBe(0);
		});

		it('sends a resent link although the form was off for a while before the resend', async () => {
			const { t, contactId, takenLater } = await refusedConfirmation();
			// The first mail was still waiting when the form was turned off.
			await t.run((ctx) =>
				addSignup(
					ctx,
					contactId,
					{ isActive: true, turnedOffAt: ISSUED - 1 },
					{ submittedAt: ISSUED - 2, confirmationEmailSentAt: ISSUED + MINUTE }
				)
			);
			expect(await takenLater()).toBe(1);
		});
	});

	it('does not repeat a mail that was refused for good', async () => {
		const t = convexTest(schema, modules);
		answer = () => new Response('Invalid recipient address', { status: 400 });
		await expect(t.action(internal.maintenance.systemMail.sendLinkEmail, mail)).rejects.toThrow(
			/System email send failed via mta/
		);
		expect(await pendingRuns(t)).toEqual([]);
	});
});
