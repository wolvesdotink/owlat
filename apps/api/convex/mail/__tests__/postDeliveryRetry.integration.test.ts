/**
 * Automatic forwards and vacation replies while the MTA is busy, restarting or
 * unreachable: they wait and go out later under the same id, and a forward that
 * never went out leaves a notice in the mailbox.
 */
import type { FunctionArgs } from 'convex/server';
import type { TestConvex } from 'convex-test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseMessage } from '@owlat/mail-message';
import type schema from '../../schema';
import { readSealedBlobBytes } from '../../lib/sealedBlob';
import { internal } from '../../_generated/api';
import type { Doc, Id } from '../../_generated/dataModel';
import type { ActionCtx } from '../../_generated/server';
import { dispatchInboundEvent } from '../../webhooks/dispatcher';
import type { InboundEvent } from '../../webhooks/types';
import { sendForwards } from '../forwardDelivery';
import type { MtaSendRequest } from '@owlat/mta-protocol/send';
import {
	liveMailTest,
	seedFolder,
	seedMailbox,
	seedMessage,
	type MailboxSeed,
} from './helpers.testlib';

type Harness = TestConvex<typeof schema>;
type Answer = number | 'unreachable';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 9, 21, 8, 20);

/** Posts the MTA got, and how it answers each address (200 unless listed). */
let posts: MtaSendRequest[];
let answers: Record<string, Answer>;
/** The ids the MTA took: a second post under one of them is not sent again. */
let taken: Map<string, string>;

beforeEach(() => {
	// `setTimeout` too, so a scheduled job runs only when a test runs it.
	vi.useFakeTimers({ toFake: ['Date', 'setTimeout'], now: NOW });
	vi.stubEnv('MTA_API_URL', 'https://mta.test');
	vi.stubEnv('MTA_API_KEY', 'key');
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	vi.spyOn(console, 'error').mockImplementation(() => {});
	posts = [];
	answers = {};
	taken = new Map();
	vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
		const post = JSON.parse(String(init?.body)) as MtaSendRequest;
		posts.push(post);
		const answer = answers[post.to] ?? 200;
		if (answer === 'unreachable') throw new TypeError('fetch failed');
		if (answer === 200) taken.set(post.messageId, post.to);
		return new Response(JSON.stringify({ error: 'the MTA says no' }), { status: answer });
	});
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

async function delivered(t: Harness, seed: MailboxSeed = {}, forwardTo: string[] = []) {
	const mailboxId = await seedMailbox(t, seed);
	for (const role of ['inbox', 'spam', 'trash'] as const) await seedFolder(t, mailboxId, role);
	const messageId = await seedMessage(t, mailboxId, { fromAddress: 'ines@example.com' });
	await t.run(async (ctx) => {
		for (const address of forwardTo) {
			await ctx.db.insert('mailForwarding', {
				mailboxId,
				forwardTo: address,
				keepLocalCopy: true,
				isEnabled: true,
				createdAt: NOW,
				updatedAt: NOW,
			});
		}
	});
	return {
		mailboxId,
		mailboxAddress: 'a@owlat.test',
		messageId,
		fromAddress: 'ines@example.com',
		returnPath: 'ines@example.com',
		subject: 'Hello <b>',
		bodyText: 'Hi there',
		headers: {},
	};
}

async function enableResponder(t: Harness, mailboxId: Id<'mailboxes'>, endAt?: number) {
	return t.run((ctx) =>
		ctx.db.insert('mailVacationResponders', {
			mailboxId,
			isEnabled: true,
			subject: 'Out of office',
			bodyText: 'I am away.',
			replyIntervalDays: 7,
			endAt,
			createdAt: NOW,
			updatedAt: NOW,
		})
	);
}

const hook = internal.mail.deliveryHooks.runPostDelivery;
type HookArgs = FunctionArgs<typeof hook>;

/** Runs the scheduled hook jobs in order of their time, with the clock set to it. */
function jobs(t: Harness) {
	const done = new Set<string>();
	const pending = async () => {
		const all = await t.run((ctx) => ctx.db.system.query('_scheduled_functions').collect());
		return all
			.filter((job) => job.name.includes('runPostDelivery') && !done.has(job._id))
			.sort((a, b) => a.scheduledTime - b.scheduledTime);
	};
	const runNext = async (): Promise<boolean> => {
		const [job] = await pending();
		if (!job) return false;
		done.add(job._id);
		vi.setSystemTime(Math.max(Date.now(), job.scheduledTime));
		await t.action(hook, job.args[0] as HookArgs);
		return true;
	};
	return { pending, runNext };
}

const sentTo = () => posts.map((post) => post.to);
const vacationLog = (t: Harness) => t.run((ctx) => ctx.db.query('mailVacationLog').collect());

/** What the mailbox holds besides the forwarded message, with its text. */
async function notices(t: Harness): Promise<Array<Doc<'mailMessages'> & { role?: string }>> {
	return t.run(async (ctx) => {
		const rows = await ctx.db.query('mailMessages').collect();
		return Promise.all(
			rows
				.filter((row) => row.fromAddress !== 'ines@example.com')
				.map(async (row) => ({ ...row, role: (await ctx.db.get(row.folderId))?.role }))
		);
	});
}

describe('a forward the MTA did not take', () => {
	it.each<Answer>([429, 503, 500, 409, 'unreachable'])(
		'is tried again under the same id after %s, and only to that target',
		async (answer) => {
			const t = liveMailTest();
			const args = await delivered(t, {}, ['one@example.com', 'two@example.com']);
			answers['two@example.com'] = answer;
			const queue = jobs(t);
			await t.action(hook, args);
			expect(sentTo()).toEqual(['one@example.com', 'two@example.com']);

			expect((await queue.pending()).map((job) => job.scheduledTime)).toEqual([NOW + 30_000]);
			answers = {};
			await queue.runNext();
			expect(sentTo()).toEqual(['one@example.com', 'two@example.com', 'two@example.com']);
			expect(posts[2]!.messageId).toBe(posts[1]!.messageId);
			expect(posts[0]!.messageId).not.toBe(posts[1]!.messageId);
			// The loop marks are on the late copy too.
			expect(posts[2]!.headers).toMatchObject({
				'Auto-Submitted': 'auto-forwarded',
				'X-Owlat-Forwarded': 'a@owlat.test',
			});
			expect(posts[2]).toEqual(posts[1]);
			expect(await queue.pending()).toEqual([]);
			expect(await notices(t)).toEqual([]);
		}
	);

	it('is counted once against the sending limit, however often it is tried', async () => {
		vi.stubEnv('MAILBOX_HOURLY_RECIPIENT_LIMIT', '2');
		const t = liveMailTest();
		const args = await delivered(t, {}, ['one@example.com']);
		answers['one@example.com'] = 503;
		const queue = jobs(t);
		await t.action(hook, args);
		await queue.runNext();
		await queue.runNext();
		expect(posts).toHaveLength(3);
		const charge = () =>
			t.mutation(internal.mail.sendingLimit.charge, {
				mailboxId: args.mailboxId,
				recipientCount: 1,
			});
		expect(await charge()).toEqual({ ok: true });
		expect(await charge()).toMatchObject({ ok: false });
	});

	it('waits for the MTA apart from the forwards the sending limit holds back', async () => {
		vi.stubEnv('MAILBOX_HOURLY_RECIPIENT_LIMIT', '1');
		const t = liveMailTest();
		const args = await delivered(t, {}, ['one@example.com', 'two@example.com']);
		answers['one@example.com'] = 429;
		const queue = jobs(t);
		await t.action(hook, args);
		expect(sentTo()).toEqual(['one@example.com']);
		answers = {};
		await queue.runNext();
		expect(sentTo()).toEqual(['one@example.com', 'one@example.com']);
		expect(Date.now()).toBe(NOW + 30_000);
		await queue.runNext();
		expect(sentTo()).toEqual(['one@example.com', 'one@example.com', 'two@example.com']);
		expect(Date.now()).toBeGreaterThanOrEqual(Date.UTC(2026, 9, 21, 9));
		expect(await queue.pending()).toEqual([]);
	});

	it.each<
		[
			string,
			(ctx: {
				t: Harness;
				mailboxId: Id<'mailboxes'>;
				messageId: Id<'mailMessages'>;
			}) => Promise<void>,
		]
	>([
		[
			'forwarding was switched off',
			({ t }) =>
				t.run(async (ctx) => {
					for (const rule of await ctx.db.query('mailForwarding').collect()) {
						await ctx.db.patch(rule._id, { isEnabled: false });
					}
				}),
		],
		[
			'the rule got another target',
			({ t }) =>
				t.run(async (ctx) => {
					for (const rule of await ctx.db.query('mailForwarding').collect()) {
						await ctx.db.patch(rule._id, { forwardTo: 'new@example.com' });
					}
				}),
		],
		[
			'the mailbox was suspended',
			({ t, mailboxId }) => t.run((ctx) => ctx.db.patch(mailboxId, { status: 'suspended' })),
		],
		['the mailbox is gone', ({ t, mailboxId }) => t.run((ctx) => ctx.db.delete(mailboxId))],
		['the message was deleted', ({ t, messageId }) => t.run((ctx) => ctx.db.delete(messageId))],
		[
			'the message was marked as spam',
			({ t, messageId }) =>
				t.run(async (ctx) => {
					const spam = (await ctx.db.query('mailFolders').collect()).find((f) => f.role === 'spam');
					await ctx.db.patch(messageId, { folderId: spam!._id });
				}),
		],
	])('is not sent when %s in the meantime', async (_why, change) => {
		const t = liveMailTest();
		const args = await delivered(t, {}, ['one@example.com']);
		answers['one@example.com'] = 503;
		const queue = jobs(t);
		await t.action(hook, args);
		answers = {};
		await change({ t, ...args });
		await queue.runNext();
		expect(posts).toHaveLength(1);
		expect(await queue.pending()).toEqual([]);
		expect(await notices(t)).toEqual([]);
	});

	it('follows the filter that asked for it', async () => {
		const t = liveMailTest();
		const args = {
			...(await delivered(t)),
			filterForwardTo: ['Kept@example.com', 'off@example.com'],
		};
		answers = { 'Kept@example.com': 503, 'off@example.com': 503 };
		await t.run(async (ctx) => {
			for (const forwardTo of args.filterForwardTo) {
				await ctx.db.insert('mailFilters', {
					mailboxId: args.mailboxId,
					name: forwardTo,
					isEnabled: forwardTo !== 'off@example.com',
					priority: 1,
					conditions: [],
					actions: [{ type: 'forward', forwardTo }],
					stopProcessing: false,
					createdAt: NOW,
					updatedAt: NOW,
				});
			}
		});
		const queue = jobs(t);
		await t.action(hook, args);
		answers = {};
		await queue.runNext();
		expect(sentTo()).toEqual(['Kept@example.com', 'off@example.com', 'Kept@example.com']);
	});
});

describe('a forward that finally fails', () => {
	it.each(['personal', 'shared'] as const)(
		'stops after three days and leaves a notice in a %s mailbox',
		async (scope) => {
			const t = liveMailTest();
			const args = await delivered(t, { scope }, ['one@example.com', 'two@example.com']);
			answers['one@example.com'] = 'unreachable';
			const queue = jobs(t);
			await t.action(hook, args);
			while (await queue.runNext());

			expect(Date.now()).toBeGreaterThan(NOW + 3 * DAY - HOUR);
			// The MTA remembers the id of a post it took for four days.
			expect(Date.now()).toBeLessThan(NOW + 4 * DAY);
			expect(new Set(posts.map((post) => post.messageId)).size).toBe(2);
			const [notice, ...others] = await notices(t);
			expect(others).toEqual([]);
			expect(notice).toMatchObject({
				role: 'inbox',
				flagSeen: false,
				subject: 'Not forwarded to one@example.com',
			});
			expect(notice!.snippet).toContain('Hello <b>');
			// Filed, not delivered: nothing forwards the notice itself.
			expect(sentTo().filter((to) => to === 'two@example.com')).toHaveLength(1);
		}
	);

	it('gives up at once on a refusal, in the language of the owner', async () => {
		const t = liveMailTest();
		const args = await delivered(t, {}, ['one@example.com']);
		await t.run((ctx) =>
			ctx.db.insert('userProfiles', {
				authUserId: 'user-A',
				email: 'a@example.com',
				locale: 'de',
				createdAt: NOW,
				updatedAt: NOW,
			})
		);
		answers['one@example.com'] = 400;
		await t.action(hook, args);
		expect(await jobs(t).pending()).toEqual([]);
		const [notice, ...others] = await notices(t);
		expect(others).toEqual([]);
		expect(notice!.subject).toBe('Nicht weitergeleitet an one@example.com');
		const text = await t.run(async (ctx) => {
			const bytes = await readSealedBlobBytes(ctx.storage, notice!.rawStorageId);
			return parseMessage(Buffer.from(bytes!)).text;
		});
		expect(text).toContain('Der Mailserver hat sie abgelehnt: the MTA says no');
	});

	it('leaves one notice a day for each address', async () => {
		const t = liveMailTest();
		const args = await delivered(t, {}, ['one@example.com', 'two@example.com']);
		answers = { 'one@example.com': 400, 'two@example.com': 400 };
		await t.action(hook, args);
		await t.action(hook, args);
		expect(await notices(t)).toHaveLength(2);
		vi.setSystemTime(NOW + DAY);
		await t.action(hook, args);
		expect(await notices(t)).toHaveLength(4);
	});

	it('leaves a notice when the sending limit held it for three days', async () => {
		vi.stubEnv('MAILBOX_HOURLY_RECIPIENT_LIMIT', '1');
		const t = liveMailTest();
		const args = await delivered(t, {}, ['one@example.com']);
		await t.mutation(internal.mail.sendingLimit.charge, {
			mailboxId: args.mailboxId,
			recipientCount: 1,
		});
		await t.action(hook, {
			...args,
			heldForwards: { targets: ['one@example.com'], since: NOW - 3 * DAY },
		});
		expect(posts).toEqual([]);
		expect(await notices(t)).toHaveLength(1);
	});
});

type Failure = Extract<InboundEvent, { kind: 'email.bounced' | 'email.failed' }>;
type Report<E> = E extends unknown ? Omit<E, 'providerMessageId' | 'at'> : never;
const bounceReport = internal.mail.forwardBounce.report;
/** The MTA reports `failure` for a message it took, the first forward unless named. */
const report = (
	t: Harness,
	failure: Report<Failure>,
	providerMessageId = posts[0]!.messageId
): Promise<unknown> =>
	dispatchInboundEvent(
		{
			runAction: (ref: typeof bounceReport, args: FunctionArgs<typeof bounceReport>) =>
				t.action(ref, args),
		} as unknown as ActionCtx,
		{ ...failure, providerMessageId, at: Date.now() } as Failure
	);
const text = async (t: Harness, notice: Doc<'mailMessages'>) =>
	t.run(async (ctx) => {
		const bytes = await readSealedBlobBytes(ctx.storage, notice.rawStorageId);
		return parseMessage(Buffer.from(bytes!)).text;
	});
const hardBounce = {
	kind: 'email.bounced',
	bounceType: 'hard',
	bounceMessage: '550 5.1.1\r\n no such user',
} as const;

describe('a forward the MTA took', () => {
	it.each(['personal', 'shared'] as const)(
		'and that bounces later leaves one notice in a %s mailbox',
		async (scope) => {
			const t = liveMailTest();
			const args = await delivered(t, { scope }, ['One@example.com', 'two@example.com']);
			await t.action(hook, args);
			await report(t, hardBounce);
			await report(t, hardBounce);
			const [notice, ...others] = await notices(t);
			expect(others).toEqual([]);
			expect(notice).toMatchObject({
				role: 'inbox',
				subject: 'Not forwarded to One@example.com',
			});
			expect(await text(t, notice!)).toContain('It could not be delivered: 550 5.1.1 no such user');
			expect(posts).toHaveLength(2);
		}
	);

	it('and that a filter asked for leaves a notice too', async () => {
		const t = liveMailTest();
		const args = { ...(await delivered(t)), filterForwardTo: ['kept@example.com'] };
		await t.run((ctx) =>
			ctx.db.insert('mailFilters', {
				mailboxId: args.mailboxId,
				name: 'forward',
				isEnabled: true,
				priority: 1,
				conditions: [],
				actions: [{ type: 'forward', forwardTo: 'kept@example.com' }],
				stopProcessing: false,
				createdAt: NOW,
				updatedAt: NOW,
			})
		);
		await t.action(hook, args);
		await report(t, {
			kind: 'email.failed',
			errorCode: 'RECIPIENT_SUPPRESSED',
			errorMessage: 'Recipient suppressed by MTA policy',
		});
		const [notice] = await notices(t);
		expect(await text(t, notice!)).toContain('This address refused earlier mail');
	});

	it('is not called lost when the connection broke at the end', async () => {
		const t = liveMailTest();
		await t.action(hook, await delivered(t, {}, ['one@example.com']));
		await report(t, {
			kind: 'email.failed',
			errorCode: 'ambiguous_post_data',
			errorMessage: 'reset',
		});
		const [notice] = await notices(t);
		expect(notice!.subject).toBe('Perhaps not forwarded to one@example.com');
		expect(await text(t, notice!)).toContain('This is what the mail system reported: reset');
	});

	it('is called lost when the other side gave up over a temporary problem', async () => {
		const t = liveMailTest();
		await t.action(hook, await delivered(t, {}, ['one@example.com']));
		await report(t, { kind: 'email.bounced', bounceType: 'soft', bounceMessage: '4.4.7' });
		const [notice] = await notices(t);
		expect(notice!.subject).toBe('Not forwarded to one@example.com');
		expect(await text(t, notice!)).toContain('It could not be delivered: 4.4.7');
	});

	it.each(['message', 'rule'] as const)('leaves no notice when its %s is gone', async (gone) => {
		const t = liveMailTest();
		const args = await delivered(t, {}, ['one@example.com']);
		await t.action(hook, args);
		await t.run(async (ctx) => {
			const rule = await ctx.db.query('mailForwarding').first();
			await ctx.db.delete(gone === 'message' ? args.messageId : rule!._id);
		});
		await report(t, hardBounce);
		expect(await notices(t)).toEqual([]);
	});
});

describe('mail sent from a mail app', () => {
	const submittedId = (mailboxId: string) => `pb-smtp-${mailboxId}-${'0123456789abcdef'.repeat(4)}`;
	const recipient = 'Pia@example.net';

	it.each(['personal', 'shared'] as const)(
		'leaves one notice in a %s mailbox when it does not arrive',
		async (scope) => {
			const t = liveMailTest();
			const { mailboxId } = await delivered(t, { scope });
			for (const again of [1, 2]) {
				await report(t, { ...hardBounce, recipient }, submittedId(mailboxId));
				expect(await notices(t), `report ${again}`).toHaveLength(1);
			}
			const [notice] = await notices(t);
			expect(notice).toMatchObject({
				role: 'inbox',
				flagSeen: false,
				subject: `Not delivered to ${recipient}`,
			});
			expect(await text(t, notice!)).toContain('It could not be delivered: 550 5.1.1 no such user');
		}
	);

	it('says so when it may have arrived, and when the address refused earlier mail', async () => {
		const t = liveMailTest();
		const { mailboxId } = await delivered(t);
		const id = submittedId(mailboxId);
		const failed = { kind: 'email.failed', errorMessage: 'reset' } as const;
		await report(t, { ...failed, errorCode: 'ambiguous_post_data', recipient }, id);
		await report(t, { ...failed, errorCode: 'RECIPIENT_SUPPRESSED', recipient: 'b@c.example' }, id);
		const subjects = (await notices(t)).map((notice) => notice.subject);
		expect(subjects.sort()).toEqual([
			'Not delivered to b@c.example',
			`Perhaps not delivered to ${recipient}`,
		]);
	});

	it('is told apart from a forward to the same address on the same day', async () => {
		const t = liveMailTest();
		const args = await delivered(t, {}, [recipient]);
		await t.action(hook, args);
		await report(t, hardBounce);
		await report(t, { ...hardBounce, recipient }, submittedId(args.mailboxId));
		expect(await notices(t)).toHaveLength(2);
	});

	it.each([
		[
			'the mailbox is gone',
			async (t: Harness, id: Id<'mailboxes'>) => t.run((ctx) => ctx.db.delete(id)),
		],
		['the recipient is not known', async () => {}],
	])('leaves no notice when %s', async (why, change) => {
		const t = liveMailTest();
		const { mailboxId } = await delivered(t);
		await change(t, mailboxId);
		await report(
			t,
			{ ...hardBounce, ...(why.includes('recipient') ? {} : { recipient }) },
			submittedId(mailboxId)
		);
		expect(await notices(t)).toEqual([]);
	});
});

describe('a forward that could not be prepared', () => {
	it('waits while no mail server is configured, on the first try and later', async () => {
		const t = liveMailTest();
		const args = await delivered(t, {}, ['one@example.com']);
		const queue = jobs(t);
		vi.stubEnv('MTA_API_KEY', '');
		await t.action(hook, args);
		await queue.runNext();
		expect(posts).toEqual([]);
		vi.stubEnv('MTA_API_KEY', 'key');
		await queue.runNext();
		expect(sentTo()).toEqual(['one@example.com']);
		expect(await queue.pending()).toEqual([]);
	});

	it.each([
		['on the first try', undefined],
		['on a later one', { targets: ['one@example.com'], since: NOW - HOUR, attempt: 3 }],
		['on the third day', { targets: ['one@example.com'], since: NOW - 70 * HOUR, attempt: 9 }],
	])('is tried again when the database does not answer %s', async (_when, heldForwards) => {
		const t = liveMailTest();
		const args = await delivered(t, {}, ['one@example.com']);
		const [waiting, ...others] = await sendForwards(
			{
				runQuery: () => Promise.reject(new Error('the database does not answer')),
			} as unknown as ActionCtx,
			{ baseUrl: 'https://mta.test', apiKey: 'key' },
			{ ...args, heldForwards },
			async () => false
		);
		expect(others).toEqual([]);
		expect(waiting!.runAt).toBeGreaterThanOrEqual(NOW + 60_000);
		expect(waiting!.heldForwards).toEqual({ since: NOW, ...heldForwards });
		expect(posts).toEqual([]);

		await t.action(hook, { ...args, heldForwards: waiting!.heldForwards });
		expect(sentTo()).toEqual(['one@example.com']);
	});

	it('is given up after three days', async () => {
		const t = liveMailTest();
		const args = await delivered(t, {}, ['one@example.com']);
		const waiting = await sendForwards(
			{
				runQuery: () => Promise.reject(new Error('the database does not answer')),
			} as unknown as ActionCtx,
			null,
			{ ...args, heldForwards: { targets: ['one@example.com'], since: NOW - 3 * DAY } },
			async () => false
		);
		expect(waiting).toEqual([]);
	});
});

describe('a vacation reply the MTA did not take', () => {
	it.each<Answer>([429, 503, 500, 'unreachable'])(
		'goes out later under the same id after %s, once',
		async (answer) => {
			const t = liveMailTest();
			const args = await delivered(t);
			await enableResponder(t, args.mailboxId);
			answers['ines@example.com'] = answer;
			const queue = jobs(t);
			await t.action(hook, args);
			answers = {};
			await queue.runNext();
			expect(posts).toHaveLength(2);
			expect(posts[1]).toEqual(posts[0]);
			expect(posts[1]!.headers).toMatchObject({ 'Auto-Submitted': 'auto-replied' });
			expect(await queue.pending()).toEqual([]);
			expect(await vacationLog(t)).toHaveLength(1);
		}
	);

	it('gives up after about an hour and leaves the period unused', async () => {
		const t = liveMailTest();
		const args = await delivered(t);
		await enableResponder(t, args.mailboxId);
		answers['ines@example.com'] = 503;
		const queue = jobs(t);
		await t.action(hook, args);
		while (await queue.runNext());
		expect(posts).toHaveLength(8);
		expect(Date.now() - NOW).toBeLessThan(1.1 * HOUR);
		expect(await vacationLog(t)).toEqual([]);

		answers = {};
		await t.action(hook, args);
		expect(taken.size).toBe(1);
	});

	it('is the only reply while it waits, though the sender writes again', async () => {
		const t = liveMailTest();
		const args = await delivered(t);
		await enableResponder(t, args.mailboxId);
		// The MTA may hold a copy of an unanswered post.
		answers['ines@example.com'] = 'unreachable';
		const queue = jobs(t);
		await t.action(hook, args);
		answers = {};
		const messageId = await seedMessage(t, args.mailboxId, { fromAddress: 'ines@example.com' });
		await t.action(hook, { ...args, messageId });
		await queue.runNext();
		expect(posts).toHaveLength(2);
		expect(new Set(posts.map((post) => post.messageId)).size).toBe(1);
	});

	it('is one reply for two messages that arrive at the same moment', async () => {
		const t = liveMailTest();
		const args = await delivered(t);
		await enableResponder(t, args.mailboxId);
		const messageId = await seedMessage(t, args.mailboxId, { fromAddress: 'ines@example.com' });
		await Promise.all([t.action(hook, args), t.action(hook, { ...args, messageId })]);
		expect(posts).toHaveLength(1);
	});

	it.each<
		[
			string,
			(ctx: {
				t: Harness;
				mailboxId: Id<'mailboxes'>;
				messageId: Id<'mailMessages'>;
			}) => Promise<void>,
		]
	>([
		[
			'the responder was switched off',
			({ t }) =>
				t.run(async (ctx) => {
					const responder = await ctx.db.query('mailVacationResponders').first();
					await ctx.db.patch(responder!._id, { isEnabled: false });
				}),
		],
		[
			'the vacation ended',
			({ t }) =>
				t.run(async (ctx) => {
					const responder = await ctx.db.query('mailVacationResponders').first();
					await ctx.db.patch(responder!._id, { endAt: NOW + 1_000 });
				}),
		],
		[
			'the mailbox was suspended',
			({ t, mailboxId }) => t.run((ctx) => ctx.db.patch(mailboxId, { status: 'suspended' })),
		],
		['the message was deleted', ({ t, messageId }) => t.run((ctx) => ctx.db.delete(messageId))],
	])('is not sent when %s in the meantime', async (_why, change) => {
		const t = liveMailTest();
		const args = await delivered(t);
		await enableResponder(t, args.mailboxId);
		answers['ines@example.com'] = 503;
		const queue = jobs(t);
		await t.action(hook, args);
		answers = {};
		await change({ t, ...args });
		await queue.runNext();
		expect(posts).toHaveLength(1);
		expect(await queue.pending()).toEqual([]);
		expect(await vacationLog(t)).toEqual([]);
	});

	it('leaves the period unused when it is refused', async () => {
		const t = liveMailTest();
		const args = await delivered(t);
		await enableResponder(t, args.mailboxId);
		answers['ines@example.com'] = 400;
		await t.action(hook, args);
		expect(await jobs(t).pending()).toEqual([]);
		expect(await vacationLog(t)).toEqual([]);
	});

	it('does not repeat a forward that already went out', async () => {
		const t = liveMailTest();
		const args = await delivered(t, {}, ['one@example.com']);
		await enableResponder(t, args.mailboxId);
		answers['ines@example.com'] = 503;
		const queue = jobs(t);
		await t.action(hook, args);
		answers = {};
		await queue.runNext();
		expect(sentTo()).toEqual(['one@example.com', 'ines@example.com', 'ines@example.com']);
	});
});
