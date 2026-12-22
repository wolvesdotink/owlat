/**
 * Sealed Mail A4 — sender-impersonation heuristics persisted at ingest.
 *
 * `deliverToMailbox` now computes two heuristics the content scanner cannot see
 * — is this the first message from this address into the mailbox, and does the
 * From domain look like a KNOWN contact's — and stores them on
 * `mailMessages.senderHeuristics` for the reader's sender badge. This asserts:
 * first-time-sender true on a fresh address and false once a prior message
 * exists, a lookalike-of-contact hit is persisted with the resembled domain,
 * and a homoglyph From domain sets isFromDomainSpoofed.
 */

import rateLimiterTest from '@convex-dev/rate-limiter/test';
import { convexTest } from 'convex-test';
import { describe, it, expect, vi } from 'vitest';
import schema from '../../schema';
import { internal } from '../../_generated/api';
import type { DatabaseWriter } from '../../_generated/server';
import type { Id } from '../../_generated/dataModel';
import { modules } from '../../__tests__/testModulesWithoutNodeActions';
import { applyContactEdit } from '../../contacts/contactEdit';
import { CONTACT_WINDOW } from '../../contacts/domainDirectory';
import { resolveContact } from '../../contacts/resolution';
import { softDeleteContact } from '../../lib/contactMutations';
import { computeSenderHeuristics } from '../senderHeuristics';

async function insertMailbox(ctx: { db: DatabaseWriter }): Promise<Id<'mailboxes'>> {
	const now = Date.now();
	return ctx.db.insert('mailboxes', {
		userId: 'test-user',
		organizationId: 'test-org',
		address: 'me@example.com',
		domain: 'example.com',
		status: 'active',
		usedBytes: 0,
		uidValidity: now,
		createdAt: now,
		updatedAt: now,
	});
}

async function insertFolder(
	ctx: { db: DatabaseWriter },
	mailboxId: Id<'mailboxes'>,
	name: string,
	role: 'inbox' | 'spam'
): Promise<Id<'mailFolders'>> {
	const now = Date.now();
	return ctx.db.insert('mailFolders', {
		mailboxId,
		name,
		role,
		uidValidity: now,
		uidNext: 1,
		highestModseq: 1,
		totalCount: 0,
		unseenCount: 0,
		subscribed: true,
		createdAt: now,
		updatedAt: now,
	});
}

async function insertContact(ctx: { db: DatabaseWriter }, email: string): Promise<void> {
	const now = Date.now();
	await ctx.db.insert('contacts', {
		email,
		source: 'api',
		doiStatus: 'not_required',
		createdAt: now,
		updatedAt: now,
	});
}

async function setupMailbox(t: ReturnType<typeof convexTest>): Promise<Id<'_storage'>> {
	let rawStorageId!: Id<'_storage'>;
	await t.run(async (ctx) => {
		const mailboxId = await insertMailbox(ctx);
		await insertFolder(ctx, mailboxId, 'INBOX', 'inbox');
		await insertFolder(ctx, mailboxId, 'Spam', 'spam');
		rawStorageId = await ctx.storage.store(new Blob(['x']));
	});
	return rawStorageId;
}

const baseArgs = (
	rawStorageId: Id<'_storage'>,
	overrides: { from: string; subject: string; messageId: string }
) => ({
	rawStorageId,
	rawSize: 1,
	recipientAddress: 'me@example.com',
	to: ['me@example.com'],
	cc: [],
	bcc: [],
	textBodyInline: 'hi',
	snippet: 'hi',
	receivedAt: Date.now(),
	attachments: [],
	...overrides,
});

describe('mail.delivery.deliverToMailbox — sender heuristics (Sealed Mail A4)', () => {
	it('flags a first-time sender', async () => {
		const t = convexTest(schema, modules);
		rateLimiterTest.register(t);
		const rawStorageId = await setupMailbox(t);

		const result = await t.mutation(
			internal.mail.delivery.deliverToMailbox,
			baseArgs(rawStorageId, {
				from: 'Alice <alice@newsender.example>',
				subject: 'First contact',
				messageId: '<first-1@newsender.example>',
			})
		);
		expect('messageId' in result).toBe(true);
		if (!('messageId' in result)) return;

		await t.run(async (ctx: { db: DatabaseWriter }) => {
			const msg = await ctx.db.get(result.messageId);
			expect(msg?.senderHeuristics?.isFirstTimeSender).toBe(true);
		});
	});

	it('does NOT flag first-time on a second message from the same address', async () => {
		const t = convexTest(schema, modules);
		rateLimiterTest.register(t);
		const rawStorageId = await setupMailbox(t);

		await t.mutation(
			internal.mail.delivery.deliverToMailbox,
			baseArgs(rawStorageId, {
				from: 'Bob <bob@known.example>',
				subject: 'Msg one',
				messageId: '<known-1@known.example>',
			})
		);
		const second = await t.mutation(
			internal.mail.delivery.deliverToMailbox,
			baseArgs(rawStorageId, {
				from: 'Bob <bob@known.example>',
				subject: 'Msg two',
				messageId: '<known-2@known.example>',
			})
		);
		expect('messageId' in second).toBe(true);
		if (!('messageId' in second)) return;

		await t.run(async (ctx: { db: DatabaseWriter }) => {
			const msg = await ctx.db.get(second.messageId);
			// Not a first-time sender — and with no other signal firing, the whole
			// object is dropped rather than stored with stray fields.
			expect(msg?.senderHeuristics).toBeUndefined();
		});
	});

	it('persists a lookalike-of-known-contact hit with the resembled domain', async () => {
		const t = convexTest(schema, modules);
		rateLimiterTest.register(t);
		const rawStorageId = await setupMailbox(t);
		await t.run(async (ctx) => {
			await insertContact(ctx, 'billing@paypal.com');
		});

		// paypa1.com — digit '1' for letter 'l', one edit from paypal.com.
		const result = await t.mutation(
			internal.mail.delivery.deliverToMailbox,
			baseArgs(rawStorageId, {
				from: 'Billing <billing@paypa1.com>',
				subject: 'Your invoice',
				messageId: '<look-1@paypa1.com>',
			})
		);
		expect('messageId' in result).toBe(true);
		if (!('messageId' in result)) return;

		await t.run(async (ctx: { db: DatabaseWriter }) => {
			const msg = await ctx.db.get(result.messageId);
			expect(msg?.senderHeuristics?.lookalikeOfContactDomain).toBe('paypal.com');
		});
	});

	it('does NOT flag a lookalike when the sender matches a contact domain exactly', async () => {
		const t = convexTest(schema, modules);
		rateLimiterTest.register(t);
		const rawStorageId = await setupMailbox(t);
		await t.run(async (ctx) => {
			await insertContact(ctx, 'billing@paypal.com');
		});

		const result = await t.mutation(
			internal.mail.delivery.deliverToMailbox,
			baseArgs(rawStorageId, {
				from: 'Billing <billing@paypal.com>',
				subject: 'Real invoice',
				messageId: '<real-1@paypal.com>',
			})
		);
		expect('messageId' in result).toBe(true);
		if (!('messageId' in result)) return;

		await t.run(async (ctx: { db: DatabaseWriter }) => {
			const msg = await ctx.db.get(result.messageId);
			expect(msg?.senderHeuristics?.lookalikeOfContactDomain).toBeUndefined();
		});
	});

	it('sets isFromDomainSpoofed for a homoglyph From domain', async () => {
		const t = convexTest(schema, modules);
		rateLimiterTest.register(t);
		const rawStorageId = await setupMailbox(t);

		// paypаl.com — Cyrillic а (U+0430) mimicking Latin a.
		const spoofed = `paypаl.com`;
		const result = await t.mutation(
			internal.mail.delivery.deliverToMailbox,
			baseArgs(rawStorageId, {
				from: `Support <support@${spoofed}>`,
				subject: 'Account notice',
				messageId: '<spoof-1@example.invalid>',
			})
		);
		expect('messageId' in result).toBe(true);
		if (!('messageId' in result)) return;

		await t.run(async (ctx: { db: DatabaseWriter }) => {
			const msg = await ctx.db.get(result.messageId);
			expect(msg?.senderHeuristics?.isFromDomainSpoofed).toBe(true);
		});
	});
});

describe('the contact domains a delivery compares the sender with', () => {
	type T = ReturnType<typeof convexTest>;

	async function heuristicsFor(t: T, fromAddress: string) {
		return await t.run(async (ctx) => {
			const mailbox = (await ctx.db.query('mailboxes').first())!;
			const before = await ctx.meta.getTransactionMetrics();
			const heuristics = await computeSenderHeuristics(ctx, { mailbox, fromAddress });
			const after = await ctx.meta.getTransactionMetrics();
			return {
				lookalike: heuristics?.lookalikeOfContactDomain,
				documentsRead: after.documentsRead.used - before.documentsRead.used,
			};
		});
	}

	async function addContact(t: T, email: string): Promise<Id<'contacts'>> {
		return await t.run(async (ctx) => {
			const { contactId } = await resolveContact(ctx, {
				channel: 'email',
				identifier: email,
				source: 'api',
				mode: 'strict',
			});
			return contactId;
		});
	}

	async function setup(contacts: number): Promise<T> {
		const t = convexTest(schema, modules);
		rateLimiterTest.register(t);
		await setupMailbox(t);
		await t.run(async (ctx) => {
			for (let i = 0; i < contacts; i++) await insertContact(ctx, `p${i}@customer-${i}.example`);
			await insertContact(ctx, 'billing@paypal.com');
		});
		return t;
	}

	it('reads the contacts once, then one row per delivery', async () => {
		const t = await setup(300);
		const first = await heuristicsFor(t, 'billing@paypa1.com');
		expect(first.lookalike).toBe('paypal.com');
		expect(first.documentsRead).toBeGreaterThanOrEqual(301);

		const second = await heuristicsFor(t, 'billing@paypa1.com');
		expect(second.lookalike).toBe('paypal.com');
		expect(second.documentsRead).toBeLessThanOrEqual(2);
	});

	it('knows a contact added after the domains were stored', async () => {
		const t = await setup(3);
		expect((await heuristicsFor(t, 'hi@g1thub.com')).lookalike).toBeUndefined();
		await addContact(t, 'dev@github.com');
		const next = await heuristicsFor(t, 'hi@g1thub.com');
		expect(next.lookalike).toBe('github.com');
		expect(next.documentsRead).toBeLessThanOrEqual(2);
	});

	it('forgets the domain of a deleted contact and of a changed address', async () => {
		const t = await setup(3);
		const github = await addContact(t, 'dev@github.com');
		const stripe = await addContact(t, 'ops@stripe.com');
		expect((await heuristicsFor(t, 'hi@g1thub.com')).lookalike).toBe('github.com');

		await t.run((ctx) => softDeleteContact(ctx, github, 'user-A'));
		expect((await heuristicsFor(t, 'hi@g1thub.com')).lookalike).toBeUndefined();

		expect((await heuristicsFor(t, 'hi@str1pe.com')).lookalike).toBe('stripe.com');
		await t.run((ctx) =>
			applyContactEdit(ctx, stripe, { email: 'ops@acme-corp.com' }, { actorUserId: 'user-A' })
		);
		expect((await heuristicsFor(t, 'hi@str1pe.com')).lookalike).toBeUndefined();
		expect((await heuristicsFor(t, 'hi@acme-c0rp.com')).lookalike).toBe('acme-corp.com');
	});

	it('covers the oldest live contacts only, and refills when one of them goes', async () => {
		// One contact short of the window.
		const t = await setup(CONTACT_WINDOW - 2);
		const oldest = await t.run(async (ctx) => (await ctx.db.query('contacts').first())!._id);
		await heuristicsFor(t, 'x@unrelated.example');
		await addContact(t, 'dev@github.com');
		await addContact(t, 'ops@stripe.com');
		expect((await heuristicsFor(t, 'hi@g1thub.com')).lookalike).toBe('github.com');
		expect((await heuristicsFor(t, 'hi@str1pe.com')).lookalike).toBeUndefined();

		// A contact past the window does not touch the stored domains.
		const later = await addContact(t, 'ops@shopify.com');
		await t.run((ctx) => softDeleteContact(ctx, later, 'user-A'));
		expect((await heuristicsFor(t, 'hi@g1thub.com')).documentsRead).toBeLessThanOrEqual(2);

		await t.run((ctx) => softDeleteContact(ctx, oldest, 'user-A'));
		expect((await heuristicsFor(t, 'hi@str1pe.com')).lookalike).toBe('stripe.com');
	});

	it('scans again once the stored domains are a day old', async () => {
		vi.useFakeTimers();
		try {
			const t = await setup(3);
			await heuristicsFor(t, 'hi@g1thub.com');
			// A writer without the hooks, as in a rolled-back release.
			await t.run((ctx) => insertContact(ctx, 'dev@github.com'));
			expect((await heuristicsFor(t, 'hi@g1thub.com')).lookalike).toBeUndefined();
			vi.setSystemTime(Date.now() + 24 * 60 * 60 * 1000);
			expect((await heuristicsFor(t, 'hi@g1thub.com')).lookalike).toBe('github.com');
		} finally {
			vi.useRealTimers();
		}
	});
});
