/**
 * The sending limit of a mailbox (`mail/sendingLimit.ts`), through each way mail
 * leaves it: a Postbox send and its dispatch, the allowance the MTA asks for
 * before it accepts an SMTP submission, and forwards and vacation replies.
 */
import { createHmac } from 'node:crypto';
import { convexTest, type TestConvex } from 'convex-test';
import rateLimiterTest from '@convex-dev/rate-limiter/test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { extractOperationError } from '@owlat/shared/operationError';
import schema from '../schema';
import betterAuthSchema from '../betterAuth/schema';
import { api, components, internal } from '../_generated/api';
import type { Id } from '../_generated/dataModel';
import {
	seedFolder,
	seedMailbox,
	seedMessage,
	type MailboxSeed,
} from '../mail/__tests__/helpers.testlib';
import type { SystemEmailContent } from '../lib/systemEmails';
import { betterAuthModules } from './testModules';

vi.mock('../lib/sessionOrganization', async () => {
	const session = { userId: 'user-A', activeOrganizationId: 'org-1', role: 'owner' };
	return {
		...(await vi.importActual('../lib/sessionOrganization')),
		getMutationContext: vi.fn(async () => session),
		requireOrgMember: vi.fn(async () => session),
		getBetterAuthSessionWithRole: vi.fn(async () => session),
		isActiveOrgMember: vi.fn(async () => true),
	};
});

const mailed = vi.hoisted(
	() => [] as Array<{ to: string; subject: string; content: SystemEmailContent }>
);
vi.mock('../maintenance/systemMail', async () => {
	const { internalAction } = await import('../_generated/server');
	return {
		...(await vi.importActual('../maintenance/systemMail')),
		trySendSystemEmail: internalAction(async (_ctx, args) => {
			mailed.push(args as (typeof mailed)[number]);
			return { status: 'accepted' as const };
		}),
	};
});

const modules = import.meta.glob('../**/*.*s');
type Harness = TestConvex<typeof schema>;

const HOUR = 60 * 60 * 1000;
const NOW = Date.UTC(2026, 9, 21, 8, 20);
const NEXT_HOUR = Date.UTC(2026, 9, 21, 9);
const NEXT_DAY = Date.UTC(2026, 9, 22);
const SECRET = 'mta-webhook-secret';

function harness(): Harness {
	const t = convexTest(schema, modules);
	rateLimiterTest.register(t);
	return t;
}

beforeEach(() => {
	// `setTimeout` too, so a scheduled job runs only when a test runs it.
	vi.useFakeTimers({ toFake: ['Date', 'setTimeout'], now: NOW });
	vi.stubEnv('MAILBOX_HOURLY_RECIPIENT_LIMIT', '3');
	vi.stubEnv('MAILBOX_DAILY_RECIPIENT_LIMIT', '5');
	vi.stubEnv('MTA_WEBHOOK_SECRET', SECRET);
	vi.stubEnv('MTA_API_URL', 'https://mta.test');
	vi.stubEnv('MTA_API_KEY', 'key');
	mailed.length = 0;
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

async function mailboxWithSent(t: Harness, seed: MailboxSeed = {}): Promise<Id<'mailboxes'>> {
	const mailboxId = await seedMailbox(t, seed);
	await seedFolder(t, mailboxId, 'sent');
	return mailboxId;
}

const people = (count: number, prefix = 'p') =>
	Array.from({ length: count }, (_, i) => `${prefix}${i}@example.com`);

function draftTo(
	t: Harness,
	mailboxId: Id<'mailboxes'>,
	toAddresses: string[],
	extra: { ccAddresses?: string[]; fromAddress?: string } = {}
): Promise<Id<'mailDrafts'>> {
	return t.run((ctx) =>
		ctx.db.insert('mailDrafts', {
			mailboxId,
			toAddresses,
			ccAddresses: extra.ccAddresses ?? [],
			bccAddresses: [],
			fromAddress: extra.fromAddress ?? 'a@owlat.test',
			subject: 'Offer',
			bodyHtml: '<p>Hi</p>',
			attachments: [],
			state: 'draft',
			lastEditedAt: NOW,
			createdAt: NOW,
		})
	);
}

/** What the dispatch hop commits after the undo window. */
async function commit(t: Harness, draftId: Id<'mailDrafts'>, undoToken: string) {
	const rawStorageId = await t.run((ctx) => ctx.storage.store(new Blob(['raw'])));
	return t.mutation(internal.mail.draftLifecycle.commitSent, {
		draftId,
		expectedUndoToken: undoToken,
		input: {
			to: 'sent',
			at: Date.now(),
			context: {
				rawStorageId,
				rawSize: 3,
				rfc822MessageId: `<${draftId}@owlat.test>`,
				references: [],
				bodyHtml: '<p>Hi</p>',
				attachmentsMeta: [],
			},
		},
	});
}

async function send(t: Harness, mailboxId: Id<'mailboxes'>, to: string[]) {
	const draftId = await draftTo(t, mailboxId, to);
	const { undoToken } = await t.mutation(api.mail.drafts.send, { draftId });
	return commit(t, draftId, undoToken);
}

const charge = (t: Harness, mailboxId: string, recipientCount: number) =>
	t.mutation(internal.mail.sendingLimit.charge, { mailboxId, recipientCount });

const draftRow = (t: Harness, draftId: Id<'mailDrafts'>) => t.run((ctx) => ctx.db.get(draftId));

async function scheduled(t: Harness, name: string) {
	const jobs = await t.run((ctx) => ctx.db.system.query('_scheduled_functions').collect());
	return jobs.filter((job) => job.name.includes(name));
}

/** The operation error a refused Send reaches the composer with. */
async function refusalOf(run: Promise<unknown>) {
	const error: unknown = await run.then(
		() => undefined,
		(e: unknown) => e
	);
	return extractOperationError(error);
}

describe('a Postbox send', () => {
	it('is refused at Send over the limit, says when sending works again, and keeps the draft', async () => {
		const t = harness();
		const mailboxId = await mailboxWithSent(t);
		expect(await send(t, mailboxId, people(3))).toMatchObject({ ok: true });

		const draftId = await draftTo(t, mailboxId, ['ines@example.com']);
		const refusal = await refusalOf(t.mutation(api.mail.drafts.send, { draftId }));
		expect(refusal).toMatchObject({
			category: 'rate_limited',
			data: {
				retryAfter: NEXT_HOUR - NOW,
				sendLimitHit: { window: 'hour', limit: 3, retryAt: NEXT_HOUR },
				messageKey: 'components.postbox.sendLimit.waiting.hour',
				messageParams: { limit: 3, wait: 40 },
			},
		});
		expect(await draftRow(t, draftId)).toMatchObject({
			state: 'draft',
			toAddresses: ['ines@example.com'],
		});

		vi.setSystemTime(NEXT_HOUR);
		await expect(t.mutation(api.mail.drafts.send, { draftId })).resolves.toMatchObject({
			undoToken: expect.any(String),
		});
	});

	it('goes back to Drafts when the limit is used up during the undo window', async () => {
		const t = harness();
		const mailboxId = await mailboxWithSent(t);
		const draftId = await draftTo(t, mailboxId, people(2));
		const { undoToken } = await t.mutation(api.mail.drafts.send, { draftId });
		await charge(t, mailboxId, 2);

		expect(await commit(t, draftId, undoToken)).toMatchObject({
			ok: false,
			reason: 'mailbox_limit',
		});
		const hit = { window: 'hour', limit: 3, retryAt: NEXT_HOUR };
		const row = await draftRow(t, draftId);
		expect(row).toMatchObject({ state: 'draft', sendLimitHit: hit });
		expect(row?.undoToken).toBeUndefined();
		// The refused send counted nothing: one more recipient still fits.
		expect(await charge(t, mailboxId, 1)).toEqual({ ok: true });

		vi.setSystemTime(NEXT_HOUR);
		await t.mutation(api.mail.drafts.send, { draftId });
		expect((await draftRow(t, draftId))?.sendLimitHit).toBeUndefined();
	});

	it('counts each address once, and only when it is sent', async () => {
		const t = harness();
		const mailboxId = await mailboxWithSent(t);
		const draftId = await draftTo(t, mailboxId, ['ines@example.com', 'jo@example.com'], {
			ccAddresses: ['Ines@Example.com'],
		});
		const { undoToken } = await t.mutation(api.mail.drafts.send, { draftId });
		await t.mutation(api.mail.drafts.cancelPendingSend, { undoToken });
		const again = await t.mutation(api.mail.drafts.send, { draftId });
		// The hop of the cancelled send commits nothing and counts nothing.
		expect(await commit(t, draftId, undoToken)).toMatchObject({ reason: 'undo_token_mismatch' });
		expect(await commit(t, draftId, again.undoToken)).toMatchObject({ ok: true });

		expect(await charge(t, mailboxId, 1)).toEqual({ ok: true });
		expect(await charge(t, mailboxId, 1)).toMatchObject({ ok: false, window: 'hour' });
	});

	it('is refused without a time when the message alone has too many recipients', async () => {
		const t = harness();
		const mailboxId = await mailboxWithSent(t);
		const draftId = await draftTo(t, mailboxId, people(4));
		for (const scheduledSendAt of [undefined, NEXT_DAY]) {
			const refusal = await refusalOf(
				t.mutation(api.mail.drafts.send, { draftId, scheduledSendAt })
			);
			expect(refusal).toMatchObject({
				category: 'invalid_input',
				data: { sendLimitHit: { window: 'hour', limit: 3 } },
			});
			expect(refusal?.data).not.toHaveProperty('retryAfter');
		}
		expect(await draftRow(t, draftId)).toMatchObject({ state: 'draft' });
	});

	it('can be scheduled for later while the limit is used up', async () => {
		const t = harness();
		const mailboxId = await mailboxWithSent(t);
		await charge(t, mailboxId, 3);
		const draftId = await draftTo(t, mailboxId, ['ines@example.com']);
		await t.mutation(api.mail.drafts.send, { draftId, scheduledSendAt: NEXT_DAY });
		expect(await draftRow(t, draftId)).toMatchObject({ state: 'scheduled' });
	});

	it('is not limited when it leaves through the owner’s own SMTP server', async () => {
		const t = harness();
		const mailboxId = await mailboxWithSent(t, { kind: 'external' });
		await t.run(async (ctx) => {
			const externalAccountId = await ctx.db.insert('externalMailAccounts', {
				userId: 'user-A',
				organizationId: 'org-1',
				mailboxId,
				imapHost: 'imap.example.com',
				imapPort: 993,
				isImapSecure: true,
				imapUsername: 'a@owlat.test',
				smtpHost: 'smtp.example.com',
				smtpPort: 465,
				isSmtpSecure: true,
				authMethod: 'password',
				status: 'connected',
				createdAt: NOW,
				updatedAt: NOW,
			});
			await ctx.db.patch(mailboxId, { externalAccountId });
		});
		expect(await send(t, mailboxId, people(4))).toMatchObject({ ok: true });
	});

	it.each(['personal', 'shared'] as const)('is limited in a %s mailbox', async (scope) => {
		const t = harness();
		const mailboxId = await mailboxWithSent(t, { scope });
		await charge(t, mailboxId, 3);
		expect(await charge(t, mailboxId, 1)).toMatchObject({ ok: false });
	});
});

describe('the windows and the configured limits', () => {
	it('reports the day when both windows are full, and starts again after it', async () => {
		const t = harness();
		const mailboxId = await mailboxWithSent(t);
		await charge(t, mailboxId, 3);
		vi.setSystemTime(NEXT_HOUR);
		await charge(t, mailboxId, 2);
		expect(await charge(t, mailboxId, 2)).toEqual({
			ok: false,
			window: 'day',
			limit: 5,
			retryAt: NEXT_DAY,
		});
		vi.setSystemTime(NEXT_DAY);
		expect(await charge(t, mailboxId, 2)).toEqual({ ok: true });
	});

	it('applies a changed limit to the next message, and 0 switches a window off', async () => {
		const t = harness();
		const mailboxId = await mailboxWithSent(t);
		await charge(t, mailboxId, 3);
		vi.stubEnv('MAILBOX_HOURLY_RECIPIENT_LIMIT', '4');
		expect(await charge(t, mailboxId, 1)).toEqual({ ok: true });
		vi.stubEnv('MAILBOX_HOURLY_RECIPIENT_LIMIT', '0');
		vi.stubEnv('MAILBOX_DAILY_RECIPIENT_LIMIT', '0');
		expect(await charge(t, mailboxId, 100)).toEqual({ ok: true });
	});

	it('uses the defaults for a value that is not a number of recipients', async () => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		vi.stubEnv('MAILBOX_HOURLY_RECIPIENT_LIMIT', 'many');
		vi.stubEnv('MAILBOX_DAILY_RECIPIENT_LIMIT', '-1');
		const t = harness();
		const mailboxId = await mailboxWithSent(t);
		expect(await charge(t, mailboxId, 500)).toEqual({ ok: true });
		expect(await charge(t, mailboxId, 1)).toMatchObject({ window: 'hour', limit: 500 });
		expect(await charge(t, mailboxId, 2_001)).toMatchObject({ limit: 500 });
	});
});

describe('POST /webhooks/mta-mailbox-allowance', () => {
	async function ask(t: Harness, body: Record<string, unknown>) {
		const text = JSON.stringify(body);
		const timestamp = String(Math.floor(Date.now() / 1000));
		const signature = createHmac('sha256', SECRET).update(`${timestamp}.${text}`).digest('hex');
		const response = await t.fetch('/webhooks/mta-mailbox-allowance', {
			method: 'POST',
			headers: { 'X-MTA-Timestamp': timestamp, 'X-MTA-Signature': signature },
			body: text,
		});
		return { status: response.status, body: (await response.json()) as unknown };
	}

	it('counts submitted mail together with what the mailbox sent from Postbox', async () => {
		const t = harness();
		const mailboxId = await mailboxWithSent(t);
		await send(t, mailboxId, people(2));
		expect(await ask(t, { mailboxId, recipientCount: 1 })).toEqual({
			status: 200,
			body: { allowed: true },
		});
		expect(await ask(t, { mailboxId, recipientCount: 1 })).toEqual({
			status: 200,
			body: { allowed: false, window: 'hour', limit: 3, retryAfterMs: NEXT_HOUR - NOW },
		});
		expect(await ask(t, { mailboxId, recipientCount: 4 })).toMatchObject({
			body: { allowed: false, limit: 3, retryAfterMs: null },
		});
	});

	it('answers for active mailboxes and whole recipients only', async () => {
		const t = harness();
		const suspended = await mailboxWithSent(t, { status: 'suspended' });
		expect((await ask(t, { mailboxId: suspended, recipientCount: 1 })).status).toBe(403);
		expect((await ask(t, { mailboxId: 'nope', recipientCount: 1 })).status).toBe(403);
		const mailboxId = await mailboxWithSent(t, { address: 'b@owlat.test' });
		expect((await ask(t, { mailboxId, recipientCount: 0 })).status).toBe(400);
	});
});

describe('forwards and vacation replies', () => {
	function capturePosts(): string[] {
		const recipients: string[] = [];
		vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
			recipients.push((JSON.parse(String(init?.body)) as { to: string }).to);
			return new Response('{}', { status: 200 });
		});
		return recipients;
	}

	/** A delivered message in a mailbox that answers with a vacation reply. */
	async function delivered(t: Harness, filterForwardTo: string[]) {
		const mailboxId = await mailboxWithSent(t);
		await seedFolder(t, mailboxId, 'inbox');
		const messageId = await seedMessage(t, mailboxId, { fromAddress: 'ines@example.com' });
		await t.run(async (ctx) => {
			await ctx.db.insert('mailVacationResponders', {
				mailboxId,
				isEnabled: true,
				subject: 'Out of office',
				bodyText: 'I am away.',
				replyIntervalDays: 7,
				createdAt: NOW,
				updatedAt: NOW,
			});
			await ctx.db.insert('mailFilters', {
				mailboxId,
				name: 'Forward',
				isEnabled: true,
				priority: 1,
				conditions: [],
				actions: filterForwardTo.map((forwardTo) => ({ type: 'forward' as const, forwardTo })),
				stopProcessing: false,
				createdAt: NOW,
				updatedAt: NOW,
			});
		});
		return {
			mailboxId,
			mailboxAddress: 'a@owlat.test',
			messageId,
			fromAddress: 'ines@example.com',
			returnPath: 'ines@example.com',
			subject: 'Hello',
			headers: {},
			filterForwardTo,
		};
	}

	const replies = (t: Harness) => t.run((ctx) => ctx.db.query('mailVacationLog').collect());

	it('holds the forwards over the limit until the window ends', async () => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		const t = harness();
		const posted = capturePosts();
		const args = await delivered(t, ['one@example.com', 'Two@example.com']);
		await charge(t, args.mailboxId, 2);

		await t.action(internal.mail.deliveryHooks.runPostDelivery, args);
		expect(posted).toEqual(['one@example.com']);
		// The vacation reply is dropped, and the sender's next message may get one.
		expect(await replies(t)).toEqual([]);

		const [held] = await scheduled(t, 'runPostDelivery');
		expect(held?.scheduledTime).toBeGreaterThanOrEqual(NEXT_HOUR);
		expect(held?.scheduledTime).toBeLessThan(NEXT_HOUR + 5 * 60_000);
		vi.setSystemTime(NEXT_HOUR);
		await t.action(internal.mail.deliveryHooks.runPostDelivery, held!.args[0] as typeof args);
		expect(posted).toEqual(['one@example.com', 'Two@example.com']);
	});

	it('tries a forward again when it could not be counted', async () => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		vi.spyOn(console, 'error').mockImplementation(() => {});
		// Without the rate limiter component every charge throws.
		const t = convexTest(schema, modules);
		const posted = capturePosts();
		const args = await delivered(t, ['one@example.com', 'two@example.com']);
		await t.action(internal.mail.deliveryHooks.runPostDelivery, args);
		expect(posted).toEqual([]);
		const [held] = await scheduled(t, 'runPostDelivery');
		expect(held?.args[0]).toMatchObject({
			heldForwards: { targets: ['one@example.com', 'two@example.com'], since: NOW },
		});
	});

	it('gives up on a forward that has waited three days', async () => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		const t = harness();
		const posted = capturePosts();
		const args = await delivered(t, ['one@example.com']);
		await charge(t, args.mailboxId, 3);
		await t.action(internal.mail.deliveryHooks.runPostDelivery, {
			...args,
			heldForwards: { targets: ['one@example.com'], since: NOW - 72 * HOUR },
		});
		expect(posted).toEqual([]);
		expect(await scheduled(t, 'runPostDelivery')).toEqual([]);
	});

	it('counts a vacation reply', async () => {
		const t = harness();
		const posted = capturePosts();
		const args = await delivered(t, []);
		await charge(t, args.mailboxId, 2);
		await t.action(internal.mail.deliveryHooks.runPostDelivery, args);
		expect(posted).toEqual(['ines@example.com']);
		expect(await replies(t)).toHaveLength(1);
		expect(await charge(t, args.mailboxId, 1)).toMatchObject({ ok: false });
	});
});

describe('the notice', () => {
	it('is scheduled once when a mailbox reaches its limit, and again a day later', async () => {
		const t = harness();
		const mailboxId = await mailboxWithSent(t);
		await charge(t, mailboxId, 4); // too many for one message: no notice
		await charge(t, mailboxId, 2);
		expect(await scheduled(t, 'sendingLimitNotice')).toHaveLength(0);
		await charge(t, mailboxId, 1);
		await charge(t, mailboxId, 1);
		await charge(t, mailboxId, 1);
		expect(await scheduled(t, 'sendingLimitNotice')).toHaveLength(1);
		vi.setSystemTime(NOW + 24 * HOUR);
		await charge(t, mailboxId, 3);
		expect(await scheduled(t, 'sendingLimitNotice')).toHaveLength(2);
	});

	it('goes once to the mailbox owner and to every owner and admin', async () => {
		vi.stubEnv('DEFAULT_FROM_DOMAIN', 'mail.example.com');
		const t = harness();
		t.registerComponent('betterAuth', betterAuthSchema, betterAuthModules);
		const create = async (model: string, data: Record<string, unknown>) =>
			(await t.mutation(components.betterAuth.adapter.create, {
				input: { model, data: { createdAt: 1, ...data } },
			} as never)) as { _id: string };
		const org = await create('organization', { name: 'Acme', slug: 'acme' });
		const ids: Record<string, string> = {};
		for (const role of ['owner', 'admin', 'editor', 'member']) {
			const user = await create('user', {
				name: role,
				email: `${role}@example.com`,
				emailVerified: true,
				updatedAt: 1,
			});
			ids[role] = user._id;
			await create('member', {
				organizationId: org._id,
				userId: user._id,
				role: role === 'member' ? 'editor' : role,
			});
		}
		await t.run((ctx) =>
			ctx.db.insert('userProfiles', {
				authUserId: ids['admin']!,
				email: 'admin@example.com',
				locale: 'de',
				createdAt: 1,
				updatedAt: 1,
			})
		);
		const mailboxId = await mailboxWithSent(t, { userId: ids['editor'] });
		await charge(t, mailboxId, 3);
		const [job] = await scheduled(t, 'sendingLimitNotice');
		await t.action(internal.mail.sendingLimitNotice.deliver, job!.args[0] as never);

		expect(mailed.map((mail) => mail.to).sort()).toEqual([
			'admin@example.com',
			'editor@example.com',
			'owner@example.com',
		]);
		expect(mailed.find((mail) => mail.to === 'owner@example.com')).toMatchObject({
			subject: 'Owlat: a@owlat.test has reached its sending limit',
			content: {
				lang: 'en',
				sections: expect.arrayContaining([
					{ kind: 'text', html: expect.stringContaining('21 October 2026 at 09:00 UTC') },
				]),
			},
		});
		expect(mailed.find((mail) => mail.to === 'admin@example.com')).toMatchObject({
			subject: 'Owlat: a@owlat.test hat das Versandlimit erreicht',
			content: { lang: 'de' },
		});
	});
});
