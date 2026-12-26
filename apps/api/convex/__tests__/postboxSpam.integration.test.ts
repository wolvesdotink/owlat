/**
 * Spam triage coverage: reportSpam / notSpam move + restamp the verdict, and
 * blockSender creates a high-priority filter for the sender.
 */

import { convexTest } from 'convex-test';
import { beforeEach, describe, it, expect, vi } from 'vitest';
import schema from '../schema';
import { api } from '../_generated/api';
import type { Doc, Id } from '../_generated/dataModel';
import { enableFeatures } from './factories';

const sessionMocks = vi.hoisted(() => ({ role: 'owner' as 'owner' | 'editor' }));

vi.mock('../lib/sessionOrganization', async () => {
	const actual = await vi.importActual('../lib/sessionOrganization');
	const session = async () => ({
		userId: 'test-user',
		role: sessionMocks.role,
		activeOrganizationId: 'test-org',
	});
	return {
		...actual,
		requireOrgMember: vi.fn(session),
		isActiveOrgMember: vi.fn().mockResolvedValue(true),
		getUserIdFromSession: vi.fn().mockResolvedValue('test-user'),
		getMutationContext: vi.fn(session),
		getBetterAuthSessionWithRole: vi.fn(session),
	};
});

beforeEach(() => {
	sessionMocks.role = 'owner';
});

const allModules = import.meta.glob('../**/*.*s');
const modules = Object.fromEntries(
	Object.entries(allModules).filter(
		([path]) =>
			!path.includes('sesActions') &&
			!path.includes('agentSecurity') &&
			!path.includes('agentContext') &&
			!path.includes('agentClassifier') &&
			!path.includes('agentDrafter') &&
			!path.includes('agentRouter') &&
			!path.includes('agent/walker') &&
			!path.includes('agent/steps/index') &&
			!path.includes('agent/steps/shared') &&
			!path.includes('agent/steps/classify') &&
			!path.includes('agent/steps/draft') &&
			!path.includes('knowledgeExtraction') &&
			!path.includes('files/processing') &&
			!path.includes('visualizationAgent') &&
			!path.includes('llmProvider')
	)
);

async function seed(t: ReturnType<typeof convexTest>) {
	let mailboxId!: Id<'mailboxes'>;
	let inboxId!: Id<'mailFolders'>;
	let spamId!: Id<'mailFolders'>;
	let messageId!: Id<'mailMessages'>;
	await t.run(async (ctx) => {
		const now = Date.now();
		mailboxId = await ctx.db.insert('mailboxes', {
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
		const mkFolder = (role: 'inbox' | 'spam') =>
			ctx.db.insert('mailFolders', {
				mailboxId,
				name: role,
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
		inboxId = await mkFolder('inbox');
		spamId = await mkFolder('spam');
		const storageId = await ctx.storage.store(new Blob(['raw']));
		const threadId = await ctx.db.insert('mailThreads', {
			mailboxId,
			normalizedSubject: 's',
			participants: ['spammer@bad.example'],
			messageCount: 1,
			unreadCount: 1,
			hasFlagged: false,
			hasAttachments: false,
			lastMessageAt: now,
			firstMessageAt: now,
			latestSnippet: 's',
			latestFromAddress: 'spammer@bad.example',
			latestSubject: 's',
			folderRoles: ['inbox'],
			labelIds: [],
			createdAt: now,
			updatedAt: now,
		});
		messageId = await ctx.db.insert('mailMessages', {
			mailboxId,
			folderId: inboxId,
			uid: 1,
			modseq: 1,
			rfc822MessageId: '<m@bad.example>',
			threadId,
			fromAddress: 'spammer@bad.example',
			toAddresses: ['me@example.com'],
			ccAddresses: [],
			bccAddresses: [],
			subject: 's',
			normalizedSubject: 's',
			snippet: 's',
			rawStorageId: storageId,
			rawSize: 3,
			attachments: [],
			hasAttachments: false,
			flagSeen: false,
			flagFlagged: false,
			flagAnswered: false,
			flagDraft: false,
			flagDeleted: false,
			customFlags: [],
			labelIds: [],
			receivedAt: now,
			internalDate: now,
			createdAt: now,
			updatedAt: now,
		});
	});
	return { mailboxId, inboxId, spamId, messageId };
}

describe('postbox spam triage', () => {
	it('reportSpam moves to Spam and stamps the verdict; notSpam restores it', async () => {
		const t = convexTest(schema, modules);
		await enableFeatures(t, ['mail.external']);
		const { spamId, inboxId, messageId } = await seed(t);

		// Returns { ok } on success so the bulk-actions composable clears the
		// selection (a void return reads as failure and leaves rows checked).
		// `moved` carries each message's source folder so the client can offer
		// an Undo that moves it back where it came from.
		expect(
			await t.mutation(api.mail.messageActions.reportSpam, { messageIds: [messageId] })
		).toEqual({ ok: true, moved: [{ messageId, sourceFolderId: inboxId }] });
		let msg = await t.run((ctx) => ctx.db.get(messageId));
		expect(msg?.folderId).toBe(spamId);
		expect(msg?.spamVerdict).toBe('spam');

		expect(await t.mutation(api.mail.messageActions.notSpam, { messageIds: [messageId] })).toEqual({
			ok: true,
			moved: [{ messageId, sourceFolderId: spamId }],
		});
		msg = await t.run((ctx) => ctx.db.get(messageId));
		expect(msg?.folderId).toBe(inboxId);
		expect(msg?.spamVerdict).toBe('ham');
	});

	it('blockSender creates a filter for the sender and moves the message to Spam', async () => {
		const t = convexTest(schema, modules);
		await enableFeatures(t, ['mail.external']);
		const { spamId, messageId } = await seed(t);

		await t.mutation(api.mail.messageActions.blockSender, { messageId });

		const filters = await t.run((ctx) => ctx.db.query('mailFilters').collect());
		expect(filters.length).toBe(1);
		expect(filters[0]!.conditions[0]).toMatchObject({
			field: 'from',
			op: 'contains',
			value: 'spammer@bad.example',
		});
		const msg = await t.run((ctx) => ctx.db.get(messageId));
		expect(msg?.folderId).toBe(spamId);
	});
});

describe('never send a sender to Spam', () => {
	const PROVEN = {
		fromAddress: 'news@shop.example',
		dmarcResult: 'pass',
		dkimResult: 'pass',
		dkimSigningDomain: 'shop.example',
		spamVerdict: 'spam' as const,
	};

	async function setup(patch: Partial<Doc<'mailMessages'>> = {}) {
		const t = convexTest(schema, modules);
		await enableFeatures(t, ['mail.external']);
		const seeded = await seed(t);
		const { messageId, spamId } = seeded;
		await t.run((ctx) => ctx.db.patch(messageId, { ...PROVEN, folderId: spamId, ...patch }));
		const filters = () => t.run((ctx) => ctx.db.query('mailFilters').collect());
		const view = () => t.query(api.mail.trustedSenders.forMessage, { messageId });
		const add = (scope: 'address' | 'domain') =>
			t.mutation(api.mail.trustedSenders.add, { messageId, scope });
		return { t, ...seeded, filters, view, add };
	}

	it('writes one filter for the address and says so on the message', async () => {
		const { add, filters, view } = await setup();
		expect(await view()).toEqual({
			address: 'news@shop.example',
			domain: 'shop.example',
			refusal: null,
			trustedAs: null,
			isBlocked: false,
			staysBlocked: { address: false, domain: false },
			hold: null,
		});
		expect(await add('address')).toEqual({
			sender: 'news@shop.example',
			isBlockRemoved: false,
			isStillBlocked: false,
		});
		await add('address');
		expect(await filters()).toMatchObject([
			{
				conditions: [{ field: 'from', op: 'equals', value: 'news@shop.example' }],
				actions: [{ type: 'neverSpam' }],
				isEnabled: true,
			},
		]);
		expect(await view()).toMatchObject({ trustedAs: 'news@shop.example', hold: null });
	});

	it('trusts a whole domain, but not one that everybody shares', async () => {
		const own = await setup();
		expect(await own.add('domain')).toMatchObject({ sender: 'shop.example' });
		expect(await own.view()).toMatchObject({ trustedAs: 'shop.example' });

		const shared = await setup({
			fromAddress: 'someone@gmail.com',
			dkimSigningDomain: 'gmail.com',
		});
		expect(await shared.view()).toMatchObject({ domain: null, refusal: null });
		await expect(shared.add('domain')).rejects.toThrow();
		await shared.add('address');
		expect(await shared.view()).toMatchObject({ trustedAs: 'someone@gmail.com' });
	});

	it.each<[Partial<Doc<'mailMessages'>>, string]>([
		[{ dmarcResult: 'fail' }, 'unproven'],
		[{ dmarcResult: undefined, dkimResult: undefined }, 'unproven'],
		[{ virusVerdict: 'infected' }, 'malware'],
		[{ isAttachmentRefused: true }, 'attachment'],
		[
			{ attachments: [{ filename: 'a.pdf', contentType: 'x', size: 1, partIndex: '2' }] },
			'attachment',
		],
		[{ spamVerdict: 'quarantine' }, 'quarantined'],
		[{ htmlBodyInline: '<a href="https://paypa1.fake.xyz/login">Open</a>' }, 'phishing'],
	])('tells the reader why the message stays: %o', async (patch, hold) => {
		const { view } = await setup(patch);
		expect(await view()).toMatchObject({ hold });
	});

	it('keeps only the last of a block and a trust rule for one address', async () => {
		const { t, messageId, add, filters, view } = await setup();
		await t.mutation(api.mail.messageActions.blockSender, { messageId });
		expect(await view()).toMatchObject({
			isBlocked: true,
			staysBlocked: { address: false, domain: true },
		});
		expect(await add('address')).toMatchObject({ isBlockRemoved: true, isStillBlocked: false });
		expect(await filters()).toMatchObject([{ actions: [{ type: 'neverSpam' }] }]);
		expect(await t.mutation(api.mail.messageActions.blockSender, { messageId })).toEqual({
			isTrustRemoved: true,
		});
		expect(await filters()).toMatchObject([{ actions: [{ type: 'moveToFolder' }] }]);
	});

	it("says that the owner's own filter still files the sender to Spam", async () => {
		const { t, mailboxId, spamId, add, filters, view } = await setup();
		await t.mutation(api.mail.filters.create, {
			mailboxId,
			name: 'Shops',
			conditions: [{ field: 'from', op: 'contains', value: 'shop' }],
			actions: [{ type: 'moveToFolder', folderId: spamId }],
		});
		expect(await view()).toMatchObject({
			isBlocked: true,
			staysBlocked: { address: true, domain: true },
		});
		expect(await add('address')).toMatchObject({ isBlockRemoved: false, isStillBlocked: true });
		expect(await filters()).toHaveLength(2);
	});

	it('names no sender without a complete address', async () => {
		const { add, view } = await setup({ fromAddress: 'mailer-daemon' });
		expect(await view()).toMatchObject({ refusal: 'address' });
		await expect(add('address')).rejects.toThrow();
	});

	it('leaves a trusted domain in place when one of its addresses is blocked', async () => {
		const { t, messageId, add, filters, view } = await setup();
		await add('domain');
		expect(await t.mutation(api.mail.messageActions.blockSender, { messageId })).toEqual({
			isTrustRemoved: false,
		});
		expect(await filters()).toHaveLength(2);
		expect(await view()).toMatchObject({ trustedAs: 'shop.example', isBlocked: true });
	});

	it('drops the remembered spam label of the sender, and the label drops the rule', async () => {
		const { t, messageId, add, filters, view } = await setup();
		const threadId = (await t.run((ctx) => ctx.db.get(messageId)))!.threadId;
		await t.run((ctx) => ctx.db.patch(threadId, { latestFromAddress: PROVEN.fromAddress }));
		await add('address');
		expect(await t.mutation(api.mail.category.recategorize, { threadId, label: 'spam' })).toEqual({
			isTrustRemoved: true,
		});
		expect(await filters()).toHaveLength(0);
		expect(await view()).toMatchObject({ isBlocked: true });
		expect(await add('address')).toMatchObject({ isBlockRemoved: true });
		expect(await view()).toMatchObject({ isBlocked: false });
	});

	it('is refused where the provider decides about spam', async () => {
		const { t, mailboxId, add, view } = await setup();
		await t.run((ctx) => ctx.db.patch(mailboxId, { kind: 'external' }));
		expect(await view()).toMatchObject({ refusal: 'connected' });
		await expect(add('address')).rejects.toThrow(/synced from its provider/);
	});

	it('is left to the owners of a team inbox, while every member may block', async () => {
		const { t, mailboxId, messageId, add, filters, view } = await setup();
		await t.run(async (ctx) => {
			await ctx.db.patch(mailboxId, { scope: 'shared', userId: 'someone-else' });
			await ctx.db.insert('mailboxMembers', {
				mailboxId,
				authUserId: 'test-user',
				role: 'member',
				addedBy: 'someone-else',
				createdAt: 0,
			});
		});
		sessionMocks.role = 'editor';
		expect(await view()).toMatchObject({ refusal: 'owner' });
		await expect(add('address')).rejects.toThrow();
		expect(await filters()).toHaveLength(0);
		await t.mutation(api.mail.messageActions.blockSender, { messageId });
		expect(await filters()).toHaveLength(1);
	});
});
