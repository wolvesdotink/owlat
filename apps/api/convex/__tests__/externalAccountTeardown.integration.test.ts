/**
 * Teardown edges — the states the happy path does not reach.
 *
 * Every case here is one where two pieces of the lifecycle have to agree and
 * previously did not: which disconnected row a purge deletes versus the one the
 * card names, what the cascade is allowed to touch beyond its own mailbox,
 * which soft-deleted mailboxes a reconnect may re-open, and who is allowed to
 * move an account out of `disconnected` (the worker is not). Plus the seed
 * mailbox lifecycle, which shares the same teardown.
 */

import { convexTest, type TestConvex } from 'convex-test';
import { describe, it, expect, vi } from 'vitest';
import schema from '../schema';
import { api, internal } from '../_generated/api';
import type { Id } from '../_generated/dataModel';
import type { MutationCtx } from '../_generated/server';
import { SYNC_STAMP_REFRESH_MS, takeLiveSeedAccounts } from '../mail/external/accountShared';
import { stopExternalAccountSync } from '../mail/external/accountTeardown';
import { savedReplyUploadKey } from '../mail/savedReplyAttachments';
import { MAIL_ARRIVAL_TABLES } from '../lib/tableGroups';
import { seedArrivalRows } from '../mail/arrival/__tests__/arrival.testlib';

const sessionMocks = vi.hoisted(() => ({
	getBetterAuthSessionWithRole: vi.fn(),
}));

vi.mock('../lib/sessionOrganization', async () => {
	const actual = await vi.importActual('../lib/sessionOrganization');
	return {
		...actual,
		requireOrgMember: vi.fn().mockResolvedValue({ userId: 'test-user', role: 'owner' }),
		isActiveOrgMember: vi.fn().mockResolvedValue(true),
		getBetterAuthSessionWithRole: sessionMocks.getBetterAuthSessionWithRole,
		getUserIdFromSession: vi.fn().mockImplementation(async () => {
			const s = await sessionMocks.getBetterAuthSessionWithRole();
			if (!s) throw new Error('Not authenticated');
			return s.userId;
		}),
		getMutationContext: vi.fn().mockImplementation(async () => {
			const s = await sessionMocks.getBetterAuthSessionWithRole();
			if (!s) throw new Error('Not authenticated');
			return { userId: s.userId, role: s.role, activeOrganizationId: s.activeOrganizationId };
		}),
		// The admin floor resolves through the same per-test session. `adminMutation`
		// and `_connectSeedInternal` both call this one, and the real implementation
		// reaches for a BetterAuth identity no convex-test run has.
		requireAdminContext: vi.fn().mockImplementation(async () => {
			const s = await sessionMocks.getBetterAuthSessionWithRole();
			if (!s) throw new Error('Not authenticated');
			return { userId: s.userId, role: s.role, activeOrganizationId: s.activeOrganizationId };
		}),
		requireOrgPermission: vi.fn().mockImplementation(async () => {
			const s = await sessionMocks.getBetterAuthSessionWithRole();
			if (!s) throw new Error('Not authenticated');
			return { userId: s.userId, role: s.role };
		}),
		requireAuthenticatedIdentity: vi.fn().mockImplementation(async () => {
			const s = await sessionMocks.getBetterAuthSessionWithRole();
			if (!s) throw new Error('Not authenticated');
			return { subject: s.userId, issuer: 'test', tokenIdentifier: `test|${s.userId}` };
		}),
	};
});

const allModules = import.meta.glob('../**/*.*s');
const modules = Object.fromEntries(
	Object.entries(allModules).filter(
		([path]) =>
			!path.includes('/sesActions') &&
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

const CREDS = {
	emailAddress: 'me@example.com',
	imapHost: 'imap.example.com',
	imapPort: 993,
	isImapSecure: true,
	smtpHost: 'smtp.example.com',
	smtpPort: 465,
	isSmtpSecure: true,
	imapUsername: 'me@example.com',
	authMethod: 'password' as const,
	secretCiphertext: 'ZmFrZS1jaXBoZXI=',
	secretIv: 'ZmFrZS1pdg==',
	secretAuthTag: 'ZmFrZS10YWc=',
	secretEnvelopeVersion: 1,
};

function setSession(userId: string, role: 'owner' | 'admin' | 'editor' | null, orgId = 'org-1') {
	if (role === null) {
		sessionMocks.getBetterAuthSessionWithRole.mockResolvedValue(null);
		return;
	}
	sessionMocks.getBetterAuthSessionWithRole.mockResolvedValue({
		userId,
		role,
		activeOrganizationId: orgId,
	});
}

async function enableExternal(t: ReturnType<typeof convexTest>) {
	await t.run(async (ctx) => {
		await ctx.db.insert('instanceSettings', {
			featureFlags: { 'mail.external': true },
			createdAt: Date.now(),
		});
	});
}

/**
 * Run the purge and let its cascade finish. `_purgeChunk` is scheduled with
 * `runAfter(0)`, which only fires on a macrotask, so the chain has to be pumped
 * under fake timers — one millisecond per pump, as everywhere else in this suite
 * family.
 */
async function drainPurge(t: ReturnType<typeof convexTest>) {
	vi.useFakeTimers();
	try {
		await t.mutation(api.mail.external.accounts.purge, {});
		await t.finishAllScheduledFunctions(() => vi.advanceTimersByTime(1));
	} finally {
		vi.useRealTimers();
	}
}

/**
 * A connected mailbox with one synced message in it.
 *
 * Typed against THIS schema (the bare `ReturnType<typeof convexTest>` erases it
 * and leaves `ctx.db` holding only the system tables), so the fixture rows below
 * are checked against the real table definitions.
 */
async function connectWithMail(t: TestConvex<typeof schema>) {
	const connected = await t.mutation(internal.mail.external.accounts._connectInternal, CREDS);
	const messageId = await t.run(async (ctx) => {
		const now = Date.now();
		const folder = await ctx.db
			.query('mailFolders')
			.withIndex('by_mailbox', (q) => q.eq('mailboxId', connected.mailboxId))
			.first();
		if (!folder) throw new Error('the connect should have provisioned system folders');
		const threadId = await ctx.db.insert('mailThreads', {
			mailboxId: connected.mailboxId,
			normalizedSubject: 'kept',
			participants: ['me@example.com'],
			messageCount: 1,
			unreadCount: 1,
			hasFlagged: false,
			hasAttachments: false,
			lastMessageAt: now,
			firstMessageAt: now,
			latestSnippet: 'kept',
			latestFromAddress: 'friend@example.com',
			latestSubject: 'Kept',
			folderRoles: ['inbox'],
			labelIds: [],
			createdAt: now,
			updatedAt: now,
		});
		const rawStorageId = await ctx.storage.store(new Blob(['raw eml bytes']));
		return await ctx.db.insert('mailMessages', {
			mailboxId: connected.mailboxId,
			folderId: folder._id,
			uid: 1,
			modseq: 1,
			rfc822MessageId: '<kept@example.com>',
			threadId,
			fromAddress: 'friend@example.com',
			toAddresses: ['me@example.com'],
			ccAddresses: [],
			bccAddresses: [],
			subject: 'Kept',
			normalizedSubject: 'kept',
			snippet: 'kept',
			rawStorageId,
			rawSize: 13,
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
	return { ...connected, messageId };
}

const PERSONAL_ADDRESS = 'me@example.com';

/** A second, unrelated mailbox with its own app password, member and migration. */
async function bystanderMailbox(t: TestConvex<typeof schema>) {
	return await t.run(async (ctx) => {
		const now = Date.now();
		const mailboxId = await ctx.db.insert('mailboxes', {
			userId: 'user-B',
			organizationId: 'org-1',
			address: 'bystander@example.com',
			domain: 'example.com',
			kind: 'hosted',
			status: 'active',
			usedBytes: 0,
			uidValidity: now,
			createdAt: now,
			updatedAt: now,
		});
		const appPasswordId = await ctx.db.insert('mailAppPasswords', {
			mailboxId,
			userId: 'user-B',
			label: 'Thunderbird',
			passwordHash: 'salt:hash',
			passwordPrefix: 'wxyz',
			scopes: ['imap'],
			createdAt: now,
		});
		const memberId = await ctx.db.insert('mailboxMembers', {
			mailboxId,
			authUserId: 'user-B',
			role: 'owner',
			addedBy: 'user-B',
			createdAt: now,
		});
		return { mailboxId, appPasswordId, memberId };
	});
}

describe('which mailbox a purge deletes', () => {
	it('deletes the one the card names, not whichever row is newest', async () => {
		const t = convexTest(schema, modules);
		await enableExternal(t);
		setSession('user-A', 'owner');
		// Disconnect `me@`, connect and disconnect a second address, then reconnect
		// and disconnect `me@` again: two disconnected personal rows, and the one
		// `getForCurrentUser` reports is the one touched last.
		const first = await t.mutation(internal.mail.external.accounts._connectInternal, CREDS);
		await t.mutation(api.mail.external.accounts.disconnect, {});
		const second = await t.mutation(internal.mail.external.accounts._connectInternal, {
			...CREDS,
			emailAddress: 'other@example.com',
			imapUsername: 'other@example.com',
		});
		await t.mutation(api.mail.external.accounts.disconnect, {});
		await t.mutation(internal.mail.external.accounts._connectInternal, CREDS);
		await t.mutation(api.mail.external.accounts.disconnect, {});

		const retained = await t.query(api.mail.external.accounts.getForCurrentUser, {});
		expect(retained.retained?.emailAddress).toBe(PERSONAL_ADDRESS);

		await drainPurge(t);

		const state = await t.run(async (ctx) => ({
			named: await ctx.db.get(first.mailboxId),
			other: await ctx.db.get(second.mailboxId),
		}));
		expect(state.named).toBeNull();
		expect(state.other).not.toBeNull();
	});

	it('refuses to reach the read-only archive a completed move left behind', async () => {
		const t = convexTest(schema, modules);
		await enableExternal(t);
		setSession('user-A', 'owner');
		const moved = await t.mutation(internal.mail.external.accounts._connectInternal, CREDS);
		// The shape `mailboxMove.archive` leaves: account disconnected, mailbox
		// deliberately still ACTIVE so the moved history stays readable.
		await t.run(async (ctx) => {
			const account = await ctx.db.get(moved.externalAccountId);
			if (!account) throw new Error('fixture');
			await stopExternalAccountSync(ctx, account, { now: Date.now(), reason: 'move' });
		});

		await expect(t.mutation(api.mail.external.accounts.purge, {})).rejects.toThrow(/not found/i);
		const archive = await t.run((ctx) => ctx.db.get(moved.mailboxId));
		expect(archive?.status).toBe('active');
	});

	it('leaves the data of every other mailbox alone', async () => {
		const t = convexTest(schema, modules);
		await enableExternal(t);
		setSession('user-A', 'owner');
		await connectWithMail(t);
		const bystander = await bystanderMailbox(t);

		await drainPurge(t);

		const survived = await t.run(async (ctx) => ({
			mailbox: await ctx.db.get(bystander.mailboxId),
			appPassword: await ctx.db.get(bystander.appPasswordId),
			member: await ctx.db.get(bystander.memberId),
		}));
		expect(survived.mailbox).not.toBeNull();
		expect(survived.appPassword).not.toBeNull();
		expect(survived.member).not.toBeNull();
	});
});

describe('what a purge takes with the mailbox', () => {
	it("deletes the threads' catch-up cards and held uploads, and the drafts' ask sessions", async () => {
		const t = convexTest(schema, modules);
		await enableExternal(t);
		setSession('user-A', 'owner');
		const { mailboxId } = await connectWithMail(t);
		const seeded = await t.run(async (ctx) => {
			const now = Date.now();
			// A thread with no message left: the teardown's own thread sweep takes it.
			const threadId = await ctx.db.insert('mailThreads', {
				mailboxId,
				normalizedSubject: 'invoice',
				participants: ['me@example.com'],
				messageCount: 0,
				unreadCount: 0,
				hasFlagged: false,
				hasAttachments: false,
				lastMessageAt: now,
				firstMessageAt: now,
				latestSnippet: '',
				latestFromAddress: 'friend@example.com',
				latestSubject: 'Invoice',
				folderRoles: [],
				labelIds: [],
				createdAt: now,
				updatedAt: now,
			});
			const catchUpId = await ctx.db.insert('threadCatchUps', {
				mailThreadId: threadId,
				mode: 'full',
				sentences: [{ text: 'Jonas asked for the invoice.', sourceMessageIds: [] }],
				asks: [],
				messageCount: 3,
				locale: 'en',
				generatedAt: now,
			});
			const draftId = await ctx.db.insert('mailDrafts', {
				mailboxId,
				toAddresses: ['friend@example.com'],
				ccAddresses: [],
				bccAddresses: [],
				fromAddress: 'me@example.com',
				subject: 'Re: Invoice',
				bodyHtml: '<p>[[attach the invoice]]</p>',
				attachments: [],
				state: 'draft',
				lastEditedAt: now,
				createdAt: now,
			});
			const streamId = await ctx.db.insert('aiDraftStreams', {
				ownerId: 'user-A',
				surface: 'answer',
				status: 'complete',
				text: 'Hi, [[attach the invoice]]',
				createdAt: now,
				updatedAt: now,
			});
			const sessionId = await ctx.db.insert('answerAskSessions', {
				ownerId: 'user-A',
				organizationId: 'org-1',
				target: { kind: 'mailDraft', draftId },
				targetKey: `mailDraft:${draftId}`,
				locale: 'en',
				round: 1,
				status: 'ready',
				questions: [],
				streamId,
				attachedFiles: [],
				createdAt: now,
				updatedAt: now,
			});
			// A Reply Queue answer's upload the thread holds (storage/uploads.ts).
			const heldBlob = await ctx.storage.store(new Blob(['%PDF']));
			const heldReceipt = await ctx.db.insert('storageUploads', {
				userId: 'user-A',
				organizationId: 'org-1',
				status: 'bound',
				storageId: heldBlob,
				resourceKey: `mailThreads:${threadId}`,
			});
			return { catchUpId, sessionId, streamId, heldBlob, heldReceipt };
		});
		await t.mutation(api.mail.external.accounts.disconnect, {});

		await drainPurge(t);

		const left = await t.run(async (ctx) => ({
			catchUp: await ctx.db.get(seeded.catchUpId),
			session: await ctx.db.get(seeded.sessionId),
			stream: await ctx.db.get(seeded.streamId),
			heldReceipt: await ctx.db.get(seeded.heldReceipt),
			heldBlob: await ctx.storage.get(seeded.heldBlob),
		}));
		expect(left).toEqual({
			catchUp: null,
			session: null,
			stream: null,
			heldReceipt: null,
			heldBlob: null,
		});
	});
});

describe('what a purge takes with the mailbox: drafts', () => {
	it('drains more drafts than one transaction can read', async () => {
		const MIB = 1024 * 1024;
		const t = convexTest({ schema, modules, transactionLimits: { bytesRead: 16 * MIB } });
		await enableExternal(t);
		setSession('user-A', 'owner');
		const { mailboxId } = await connectWithMail(t);
		for (let batch = 0; batch < 3; batch++) {
			await t.run(async (ctx) => {
				for (let i = 0; i < 8; i++) {
					await ctx.db.insert('mailDrafts', {
						mailboxId,
						toAddresses: ['friend@example.com'],
						ccAddresses: [],
						bccAddresses: [],
						fromAddress: 'me@example.com',
						subject: 'Long letter',
						bodyHtml: 'x'.repeat(MIB / 2),
						attachments: [],
						state: 'draft',
						lastEditedAt: batch,
						createdAt: batch,
					});
				}
			});
		}

		await drainPurge(t);

		const left = await t.run(async (ctx) => ({
			mailbox: await ctx.db.get(mailboxId),
			draft: await ctx.db.query('mailDrafts').first(),
		}));
		expect(left).toEqual({ mailbox: null, draft: null });
	});
});

describe('what a purge takes with the mailbox: draft files', () => {
	it('deletes the files its drafts own and leaves every file something else holds', async () => {
		const t = convexTest(schema, modules);
		await enableExternal(t);
		setSession('user-A', 'owner');
		const { mailboxId } = await connectWithMail(t);
		const files = await t.run(async (ctx) => {
			const now = Date.now();
			const store = async (name: string, resourceKey?: string) => {
				const storageId = await ctx.storage.store(new Blob([name]));
				if (resourceKey) {
					await ctx.db.insert('storageUploads', {
						userId: 'user-A',
						organizationId: 'org-1',
						status: 'bound',
						storageId,
						resourceKey,
					});
				}
				return storageId;
			};
			const savedReplyId = await ctx.db.insert('mailSnippets', {
				organizationId: 'org-1',
				scope: 'personal',
				ownerUserId: 'user-A',
				name: 'Price list',
				shortcut: 'prices',
				bodyHtml: '<p>Attached.</p>',
				createdAt: now,
				updatedAt: now,
			});
			const draftId = await ctx.db.insert('mailDrafts', {
				mailboxId,
				toAddresses: ['friend@example.com'],
				ccAddresses: [],
				bccAddresses: [],
				fromAddress: 'me@example.com',
				subject: 'Files',
				bodyHtml: '<p>See attached</p>',
				attachments: [],
				state: 'draft',
				lastEditedAt: now,
				createdAt: now,
			});
			const uploaded = await store('uploaded', `mailDrafts:${draftId}`);
			const inline = await store('inline', `mailDrafts:${draftId}`);
			const borrowed = await store('borrowed', `mailSnippets:${savedReplyId}`);
			const heldElsewhere = await store('held elsewhere', 'mailDrafts:another-draft');
			const unowned = await store('no receipt');
			const attached = (storageId: Id<'_storage'>, filename: string) => ({
				storageId,
				filename,
				contentType: 'text/plain',
				size: filename.length,
				isInline: filename === 'inline',
			});
			await ctx.db.patch(draftId, {
				attachments: [
					attached(uploaded, 'uploaded'),
					attached(inline, 'inline'),
					{ ...attached(borrowed, 'borrowed'), savedReplyId },
					attached(heldElsewhere, 'held elsewhere'),
					attached(unowned, 'unowned'),
				],
			});
			return { uploaded, inline, borrowed, heldElsewhere, unowned };
		});

		await drainPurge(t);

		const left = await t.run(async (ctx) => {
			const isStored = async (id: Id<'_storage'>) => (await ctx.db.system.get(id)) !== null;
			return {
				draft: await ctx.db.query('mailDrafts').first(),
				uploaded: await isStored(files.uploaded),
				inline: await isStored(files.inline),
				borrowed: await isStored(files.borrowed),
				heldElsewhere: await isStored(files.heldElsewhere),
				unowned: await isStored(files.unowned),
				receipts: (await ctx.db.query('storageUploads').collect()).map((row) => row.storageId),
			};
		});
		expect(left).toEqual({
			draft: null,
			uploaded: false,
			inline: false,
			borrowed: true,
			heldElsewhere: true,
			unowned: true,
			receipts: [files.borrowed, files.heldElsewhere],
		});
	});

	it('finishes when a file of a draft is already gone from storage', async () => {
		const t = convexTest(schema, modules);
		await enableExternal(t);
		setSession('user-A', 'owner');
		const { mailboxId } = await connectWithMail(t);
		await t.run(async (ctx) => {
			const now = Date.now();
			const storageId = await ctx.storage.store(new Blob(['gone']));
			const draftId = await ctx.db.insert('mailDrafts', {
				mailboxId,
				toAddresses: ['friend@example.com'],
				ccAddresses: [],
				bccAddresses: [],
				fromAddress: 'me@example.com',
				subject: 'Files',
				bodyHtml: '<p>See attached</p>',
				attachments: [
					{ storageId, filename: 'gone.txt', contentType: 'text/plain', size: 4, isInline: false },
				],
				state: 'draft',
				lastEditedAt: now,
				createdAt: now,
			});
			await ctx.db.insert('storageUploads', {
				userId: 'user-A',
				organizationId: 'org-1',
				status: 'bound',
				storageId,
				resourceKey: `mailDrafts:${draftId}`,
			});
			await ctx.storage.delete(storageId);
		});

		await drainPurge(t);

		const left = await t.run(async (ctx) => ({
			mailbox: await ctx.db.get(mailboxId),
			draft: await ctx.db.query('mailDrafts').first(),
		}));
		expect(left).toEqual({ mailbox: null, draft: null });
	});
});

/**
 * One share link of `mailboxId`. Its file's upload receipt names the share, or
 * `resourceKey`; `null` stands for a file without a receipt.
 */
async function insertShare(
	t: TestConvex<typeof schema>,
	share: { mailboxId: Id<'mailboxes'>; userId: string; token: string; resourceKey?: string | null }
) {
	return await t.run(async (ctx) => {
		const now = Date.now();
		const storageId = await ctx.storage.store(new Blob([share.token]));
		const shareId = await ctx.db.insert('mailAttachmentShares', {
			mailboxId: share.mailboxId,
			userId: share.userId,
			storageId,
			filename: 'plan.txt',
			contentType: 'text/plain',
			size: share.token.length,
			token: share.token,
			scope: 'anyone',
			expiresAt: now + 14 * 24 * 60 * 60 * 1000,
			scanVerdict: 'clean',
			downloadCount: 0,
			createdAt: now,
			updatedAt: now,
		});
		if (share.resourceKey !== null) {
			await ctx.db.insert('storageUploads', {
				userId: share.userId,
				organizationId: 'org-1',
				status: 'bound',
				storageId,
				resourceKey: share.resourceKey ?? `mailAttachmentShares:${shareId}`,
			});
		}
		return { shareId, storageId, token: share.token };
	});
}

type ShareFixture = Awaited<ReturnType<typeof insertShare>>;

/** What is left of a share: the row, the file, and what its public link answers. */
async function shareState(t: TestConvex<typeof schema>, share: ShareFixture) {
	const served = await t.mutation(internal.mail.attachmentShares.consumeShareToken, {
		token: share.token,
	});
	return await t.run(async (ctx) => ({
		row: (await ctx.db.get(share.shareId)) !== null,
		file: (await ctx.db.system.get(share.storageId)) !== null,
		served: served !== null,
	}));
}

const GONE = { row: false, file: false, served: false };
const KEPT = { row: true, file: true, served: true };

describe('what a purge takes with the mailbox: share links', () => {
	it('ends every link of a connected mailbox and deletes the files only they hold', async () => {
		const t = convexTest(schema, modules);
		await enableExternal(t);
		setSession('user-A', 'owner');
		const { mailboxId } = await connectWithMail(t);
		const bystander = await bystanderMailbox(t);
		const own = { mailboxId, userId: 'user-A' };
		const link = await insertShare(t, { ...own, token: 'A'.repeat(32) });
		const heldElsewhere = await insertShare(t, {
			...own,
			token: 'B'.repeat(32),
			resourceKey: 'mailDrafts:another-draft',
		});
		const unowned = await insertShare(t, {
			...own,
			token: 'D'.repeat(32),
			resourceKey: null,
		});
		const otherMailbox = await insertShare(t, {
			mailboxId: bystander.mailboxId,
			userId: 'user-B',
			token: 'C'.repeat(32),
		});
		expect(await shareState(t, link)).toEqual(KEPT);

		await drainPurge(t);

		expect(await shareState(t, link)).toEqual(GONE);
		expect(await shareState(t, heldElsewhere)).toEqual({ ...GONE, file: true });
		expect(await shareState(t, unowned)).toEqual({ ...GONE, file: true });
		expect(await shareState(t, otherMailbox)).toEqual(KEPT);
		const receipts = await t.run(async (ctx) =>
			(await ctx.db.query('storageUploads').collect()).map((row) => row.storageId)
		);
		expect(receipts).toEqual([heldElsewhere.storageId, otherMailbox.storageId]);
	});

	it('ends the links every member made from a team inbox', async () => {
		const t = convexTest(schema, modules);
		await enableExternal(t);
		setSession('user-A', 'owner');
		const { mailboxId } = await connectWithMail(t);
		await t.run(async (ctx) => await ctx.db.patch(mailboxId, { scope: 'shared' }));
		const links = [
			await insertShare(t, { mailboxId, userId: 'user-A', token: 'A'.repeat(32) }),
			await insertShare(t, { mailboxId, userId: 'user-B', token: 'B'.repeat(32) }),
		];

		vi.useFakeTimers();
		try {
			await t.mutation(api.mail.external.sharedInbox.purgeShared, { mailboxId });
			await t.finishAllScheduledFunctions(() => vi.advanceTimersByTime(1));
		} finally {
			vi.useRealTimers();
		}

		for (const link of links) expect(await shareState(t, link)).toEqual(GONE);
	});

	it('ends more links than one step deletes', async () => {
		const t = convexTest({ schema, modules, transactionLimits: { documentsWritten: 1000 } });
		await enableExternal(t);
		setSession('user-A', 'owner');
		const { mailboxId } = await connectWithMail(t);
		for (let i = 0; i < 450; i++) {
			await insertShare(t, {
				mailboxId,
				userId: 'user-A',
				token: String(i).padStart(32, '0'),
			});
		}

		await drainPurge(t);

		const left = await t.run(async (ctx) => ({
			mailbox: await ctx.db.get(mailboxId),
			share: await ctx.db.query('mailAttachmentShares').first(),
			receipt: await ctx.db.query('storageUploads').first(),
		}));
		expect(left).toEqual({ mailbox: null, share: null, receipt: null });
	});
});

/** A CardDAV account and two address-book rows of `mailboxId`, one with a picture. */
async function insertAddressBook(t: TestConvex<typeof schema>, mailboxId: Id<'mailboxes'>) {
	return await t.run(async (ctx) => {
		const now = Date.now();
		const accountId = await ctx.db.insert('mailCardDavAccounts', {
			mailboxId,
			serverUrl: 'https://dav.example.com',
			addressBookUrl: 'https://dav.example.com/books/me/',
			username: 'me',
			secretCiphertext: 'c2VhbGVk',
			secretIv: 'aXY=',
			secretAuthTag: 'dGFn',
			secretEnvelopeVersion: 1,
			status: 'ok',
			nextSyncAt: now,
			createdAt: now,
			updatedAt: now,
		});
		const photoStorageId = await ctx.storage.store(new Blob(['photo']));
		const contact = { mailboxId, useCount: 1, lastUsedAt: now, createdAt: now };
		await ctx.db.insert('mailContacts', { ...contact, email: 'ada@example.com', photoStorageId });
		const lostPhotoId = await ctx.storage.store(new Blob(['lost']));
		await ctx.db.insert('mailContacts', {
			...contact,
			email: 'grace@example.com',
			photoStorageId: lostPhotoId,
		});
		await ctx.storage.delete(lostPhotoId);
		return { accountId, photoStorageId };
	});
}

describe('what a disconnected mailbox forgets', () => {
	/** The CardDAV accounts left, and the contacts of `mailboxId`: how many are linked, how many have their picture. */
	async function bookState(t: TestConvex<typeof schema>, mailboxId: Id<'mailboxes'>) {
		return await t.run(async (ctx) => {
			const rows = await ctx.db
				.query('mailContacts')
				.withIndex('by_mailbox_and_email', (q) => q.eq('mailboxId', mailboxId))
				.collect();
			const blobs = await Promise.all(
				rows.map((row) => (row.photoStorageId ? ctx.storage.get(row.photoStorageId) : null))
			);
			return {
				accounts: (await ctx.db.query('mailCardDavAccounts').collect()).map((row) => row._id),
				contacts: rows.map((row) => row.email),
				linked: rows.filter((row) => row.cardDavSource).length,
				pictures: blobs.filter((blob) => blob !== null).length,
			};
		});
	}

	/** An address book whose contacts the account's sync inserted. */
	async function insertSyncedBook(t: TestConvex<typeof schema>, mailboxId: Id<'mailboxes'>) {
		const book = await insertAddressBook(t, mailboxId);
		await t.run(async (ctx) => {
			for (const row of await ctx.db
				.query('mailContacts')
				.withIndex('by_mailbox_and_email', (q) => q.eq('mailboxId', mailboxId))
				.collect()) {
				await ctx.db.patch(row._id, {
					useCount: 0,
					cardDavSource: {
						accountId: book.accountId,
						href: `/books/me/${row.email}.vcf`,
						etag: 'e1',
						isRowCreatedBySync: true,
					},
				});
			}
		});
		return book;
	}

	const CONTACTS = ['ada@example.com', 'grace@example.com'];

	async function settle(t: TestConvex<typeof schema>, act: () => Promise<unknown>) {
		vi.useFakeTimers();
		try {
			await act();
			await t.finishAllScheduledFunctions(() => vi.advanceTimersByTime(1));
		} finally {
			vi.useRealTimers();
		}
	}

	it('the member’s disconnect ends the CardDAV account and keeps the contacts', async () => {
		const t = convexTest(schema, modules);
		await enableExternal(t);
		setSession('user-A', 'owner');
		const { mailboxId } = await connectWithMail(t);
		const bystander = await bystanderMailbox(t);
		await insertSyncedBook(t, mailboxId);
		const other = await insertSyncedBook(t, bystander.mailboxId);

		await settle(t, () => t.mutation(api.mail.external.accounts.disconnect, {}));

		expect(await bookState(t, mailboxId)).toEqual({
			accounts: [other.accountId],
			contacts: CONTACTS,
			linked: 0,
			pictures: 1,
		});
		expect((await bookState(t, bystander.mailboxId)).linked).toBe(2);
	});

	it('an admin’s removal does so too, for a connected and a hosted mailbox', async () => {
		const t = convexTest(schema, modules);
		await enableExternal(t);
		setSession('user-A', 'owner');
		const connected = await connectWithMail(t);
		await t.run(async (ctx) => await ctx.db.patch(connected.mailboxId, { scope: 'shared' }));
		const hosted = await bystanderMailbox(t);
		for (const { mailboxId } of [connected, hosted]) {
			await insertSyncedBook(t, mailboxId);
			await settle(t, () => t.mutation(api.mail.mailbox.identity.remove, { mailboxId }));
			expect(await bookState(t, mailboxId)).toEqual({
				accounts: [],
				contacts: CONTACTS,
				linked: 0,
				pictures: 1,
			});
		}
	});

	it('a completed move, whose mailbox stays readable, keeps the CardDAV account', async () => {
		const t = convexTest(schema, modules);
		await enableExternal(t);
		setSession('user-A', 'owner');
		const { mailboxId, externalAccountId } = await connectWithMail(t);
		const book = await insertSyncedBook(t, mailboxId);
		await t.run(async (ctx) => {
			const account = (await ctx.db.get(externalAccountId))!;
			await stopExternalAccountSync(ctx, account, { now: Date.now(), reason: 'move' });
		});
		expect(await bookState(t, mailboxId)).toEqual({
			accounts: [book.accountId],
			contacts: CONTACTS,
			linked: 2,
			pictures: 1,
		});
	});
});

describe('what a purge takes with the mailbox: address book', () => {
	it('deletes the CardDAV account before anything else, then the contacts and their pictures', async () => {
		const t = convexTest(schema, modules);
		await enableExternal(t);
		setSession('user-A', 'owner');
		const { mailboxId, messageId } = await connectWithMail(t);
		const bystander = await bystanderMailbox(t);
		const own = await insertAddressBook(t, mailboxId);
		const other = await insertAddressBook(t, bystander.mailboxId);

		vi.useFakeTimers();
		try {
			await t.mutation(api.mail.external.accounts.purge, {});
			const atOnce = await t.run(async (ctx) => ({
				account: await ctx.db.get(own.accountId),
				isMailLeft: (await ctx.db.get(messageId)) !== null,
			}));
			expect(atOnce).toEqual({ account: null, isMailLeft: true });
			await t.finishAllScheduledFunctions(() => vi.advanceTimersByTime(1));
		} finally {
			vi.useRealTimers();
		}

		const left = await t.run(async (ctx) => ({
			mailbox: await ctx.db.get(mailboxId),
			accounts: (await ctx.db.query('mailCardDavAccounts').collect()).map((row) => row._id),
			contactsOf: (await ctx.db.query('mailContacts').collect()).map((row) => row.mailboxId),
			photo: await ctx.db.system.get(own.photoStorageId),
			isOtherPhotoLeft: (await ctx.db.system.get(other.photoStorageId)) !== null,
		}));
		expect(left).toEqual({
			mailbox: null,
			accounts: [other.accountId],
			contactsOf: [bystander.mailboxId, bystander.mailboxId],
			photo: null,
			isOtherPhotoLeft: true,
		});
	});
});

/** A stored file with the bound receipt that lets its owner delete it. */
async function storeOwnedFile(ctx: MutationCtx, resourceKey: string) {
	const storageId = await ctx.storage.store(new Blob([resourceKey]));
	const now = Date.now();
	await ctx.db.insert('storageUploads', {
		userId: 'user-A',
		organizationId: 'org-1',
		storageId,
		status: 'bound',
		resourceKey,
		expiresAt: now + 60_000,
	});
	return storageId;
}

describe('what a purge takes with the mailbox: its records', () => {
	it('deletes a saved reply of the mailbox, not one of a member or the organization', async () => {
		const t = convexTest(schema, modules);
		await enableExternal(t);
		setSession('user-A', 'owner');
		const { mailboxId } = await connectWithMail(t);
		const seeded = await t.run(async (ctx) => {
			const now = Date.now();
			const reply = {
				mailboxId,
				name: 'Thanks',
				shortcut: 'thanks',
				bodyHtml: '<p>Thanks</p>',
				createdAt: now,
				updatedAt: now,
			};
			const withFile = async (row: typeof reply & { scope?: 'personal' | 'shared' }) => {
				const id = await ctx.db.insert('mailSnippets', row);
				return { id, file: await storeOwnedFile(ctx, savedReplyUploadKey(id)) };
			};
			return {
				own: await withFile(reply),
				personal: await withFile({ ...reply, scope: 'personal' }),
				shared: await withFile({ ...reply, scope: 'shared' }),
			};
		});

		await drainPurge(t);

		const left = await t.run(async (ctx) => {
			const state = async ({ id, file }: typeof seeded.own) => ({
				row: (await ctx.db.get(id)) !== null,
				file: (await ctx.db.system.get(file)) !== null,
			});
			return {
				own: await state(seeded.own),
				personal: await state(seeded.personal),
				shared: await state(seeded.shared),
			};
		});
		expect(left).toEqual({
			own: { row: false, file: false },
			personal: { row: true, file: true },
			shared: { row: true, file: true },
		});
	});

	it('deletes the imported archives, also one whose file is already gone', async () => {
		const t = convexTest(schema, modules);
		await enableExternal(t);
		setSession('user-A', 'owner');
		const { mailboxId } = await connectWithMail(t);
		const files = await t.run(async (ctx) => {
			const now = Date.now();
			const ids: Id<'_storage'>[] = [];
			for (const name of ['lost', 'held']) {
				const storageId = await storeOwnedFile(ctx, name);
				await ctx.db.insert('mailArchiveImports', {
					mailboxId,
					userId: 'user-A',
					filename: `${name}.zip`,
					status: 'completed',
					storageId,
					format: 'mbox',
					totalBytes: 4,
					cursorBytes: 4,
					messagesImported: 0,
					messagesSkipped: 0,
					labelsCreated: 0,
					startedAt: now,
					updatedAt: now,
				});
				ids.push(storageId);
			}
			await ctx.storage.delete(ids[0]!);
			return ids;
		});

		await drainPurge(t);

		const left = await t.run(async (ctx) => ({
			mailbox: await ctx.db.get(mailboxId),
			job: await ctx.db.query('mailArchiveImports').first(),
			receipt: await ctx.db.query('storageUploads').first(),
			file: await ctx.db.system.get(files[1]!),
		}));
		expect(left).toEqual({ mailbox: null, job: null, receipt: null, file: null });
	});

	it('stops routing an alias, and leaves another mailbox its own', async () => {
		const t = convexTest(schema, modules);
		await enableExternal(t);
		setSession('user-A', 'owner');
		const { mailboxId } = await connectWithMail(t);
		const bystander = await bystanderMailbox(t);
		await t.run(async (ctx) => {
			for (const [alias, targetMailboxId] of [
				['sales@example.com', mailboxId],
				['press@example.com', bystander.mailboxId],
			] as const) {
				await ctx.db.insert('mailAliases', {
					alias,
					targetMailboxId,
					organizationId: 'org-1',
					createdAt: Date.now(),
				});
			}
		});

		await drainPurge(t);

		const left = await t.run(async (ctx) =>
			(await ctx.db.query('mailAliases').collect()).map((row) => row.alias)
		);
		expect(left).toEqual(['press@example.com']);
		const evictions = await t.run(async (ctx) =>
			(await ctx.db.system.query('_scheduled_functions').collect())
				.filter((job) => job.name.includes('removeAliasFromCache'))
				.map((job) => job.args)
		);
		expect(evictions).toEqual([[{ alias: 'sales@example.com' }]]);
	});

	it('deletes more records than one step holds, in bounded steps', async () => {
		const t = convexTest({ schema, modules, transactionLimits: { documentsWritten: 1000 } });
		await enableExternal(t);
		setSession('user-A', 'owner');
		const { mailboxId } = await connectWithMail(t);
		for (let page = 0; page < 3; page++) {
			await t.run(async (ctx) => {
				for (let i = 0; i < 500; i++) {
					await ctx.db.insert('mailVacationLog', {
						mailboxId,
						senderEmail: `sender-${page}-${i}@example.com`,
						repliedAt: Date.now(),
					});
				}
			});
		}

		await drainPurge(t);

		const left = await t.run(async (ctx) => ({
			mailbox: await ctx.db.get(mailboxId),
			log: await ctx.db.query('mailVacationLog').first(),
		}));
		expect(left).toEqual({ mailbox: null, log: null });
	});

	it('deletes the captured files, and keeps the bytes a file of the workspace shares', async () => {
		const t = convexTest(schema, modules);
		await enableExternal(t);
		setSession('user-A', 'owner');
		const { mailboxId } = await connectWithMail(t);
		const bystander = await bystanderMailbox(t);
		const seeded = await t.run(async (ctx) => {
			const now = Date.now();
			const insertFile = async (
				storageId: Id<'_storage'>,
				source: { sourceMailboxId: Id<'mailboxes'> } | { uploadedBy: string }
			) => {
				const isCapture = 'sourceMailboxId' in source;
				return await ctx.db.insert('semanticFiles', {
					// A title a person typed does not keep a capture nobody can open.
					title: 'My contract',
					filename: 'contract.pdf',
					mimeType: 'application/pdf',
					fileSize: 8,
					storageId,
					extractedText: 'The parties agree',
					sourceType: isCapture ? 'email_attachment' : 'upload',
					...(isCapture ? { captureSource: 'mailbox' as const } : {}),
					...source,
					version: 1,
					embedding: [],
					createdAt: now,
					updatedAt: now,
				});
			};
			const store = async () => await ctx.storage.store(new Blob(['contract']));
			const [own, shared, held, copy, other] = [
				await store(),
				await store(),
				await store(),
				await store(),
				await store(),
			];
			await ctx.db.insert('storageUploads', {
				userId: 'user-B',
				organizationId: 'org-1',
				status: 'bound',
				storageId: held,
				resourceKey: 'mailDrafts:another-draft',
			});
			return {
				blobs: { own, shared, held, copy, other },
				captured: [
					await insertFile(own, { sourceMailboxId: mailboxId }),
					await insertFile(shared, { sourceMailboxId: mailboxId }),
					await insertFile(held, { sourceMailboxId: mailboxId }),
				],
				kept: [
					await insertFile(shared, { uploadedBy: 'user-A' }),
					await insertFile(copy, { uploadedBy: 'user-A' }),
					await insertFile(other, { sourceMailboxId: bystander.mailboxId }),
				],
			};
		});

		await drainPurge(t);

		const left = await t.run(async (ctx) => {
			const blobs: Record<string, boolean> = {};
			for (const [name, id] of Object.entries(seeded.blobs)) {
				blobs[name] = (await ctx.db.system.get(id)) !== null;
			}
			return { files: (await ctx.db.query('semanticFiles').collect()).map((f) => f._id), blobs };
		});
		expect(left).toEqual({
			files: seeded.kept,
			blobs: { own: false, shared: true, held: true, copy: true, other: true },
		});
	});

	it('frees the bytes two captured files of the mailbox share', async () => {
		const t = convexTest(schema, modules);
		await enableExternal(t);
		setSession('user-A', 'owner');
		const { mailboxId } = await connectWithMail(t);
		const storageId = await t.run(async (ctx) => {
			const id = await ctx.storage.store(new Blob(['contract']));
			for (let i = 0; i < 2; i++) {
				await ctx.db.insert('semanticFiles', {
					filename: 'contract.pdf',
					mimeType: 'application/pdf',
					fileSize: 8,
					storageId: id,
					sourceType: 'email_attachment',
					captureSource: 'mailbox',
					sourceMailboxId: mailboxId,
					version: 1,
					embedding: [],
					createdAt: 1,
					updatedAt: 1,
				});
			}
			return id;
		});

		await drainPurge(t);

		const left = await t.run(async (ctx) => ({
			file: await ctx.db.query('semanticFiles').first(),
			blob: await ctx.db.system.get(storageId),
		}));
		expect(left).toEqual({ file: null, blob: null });
	});
});

describe('background work that ends after the purge', () => {
	it('writes nothing for a mailbox that is gone', async () => {
		const t = convexTest(schema, modules);
		await enableExternal(t);
		setSession('user-A', 'owner');
		const { mailboxId, messageId } = await connectWithMail(t);
		const threadId = await t.run(async (ctx) => (await ctx.db.get(messageId))!.threadId);
		await drainPurge(t);

		await t.mutation(internal.mail.ai.voiceProfile.saveProfile, {
			mailboxId,
			profile: {
				greetings: ['Hi'],
				signOffs: ['Best'],
				formality: 2,
				brevity: 2,
				languages: ['en'],
				isEmojiUser: false,
				examplePhrasings: [],
			},
			sampleCount: 3,
			sentCount: 3,
		});
		await t.mutation(internal.mail.ai.editLearning.recordEdit, {
			mailboxId,
			contactAddress: 'friend@example.com',
			baselineText: 'Hello,\n\nThank you very much for the detailed message.\n\nBest regards',
			sentText: 'Привет, большое спасибо за подробное письмо!',
		});
		await t.mutation(internal.mail.commitments.applyCommitment, {
			mailboxId,
			threadId,
			messageId,
			direction: 'inbound',
			description: 'Send the contract',
			counterparty: 'friend@example.com',
			source: 'llm',
		});
		await t.mutation(internal.mail.dailyBrief.buildForMailbox, { mailboxId });

		const left = await t.run(async (ctx) => ({
			voice: await ctx.db.query('mailVoiceProfiles').collect(),
			style: await ctx.db.query('mailContactStyleOverrides').collect(),
			commitments: await ctx.db.query('mailCommitments').collect(),
			briefs: await ctx.db.query('mailDailyBriefs').collect(),
		}));
		expect(left).toEqual({ voice: [], style: [], commitments: [], briefs: [] });
	});
});

describe('what a purge takes with the mailbox: read on arrival', () => {
	it('deletes every arrival table’s rows of the mailbox and no other mailbox’s', async () => {
		const t = convexTest(schema, modules);
		await enableExternal(t);
		setSession('user-A', 'owner');
		const { mailboxId, messageId } = await connectWithMail(t);
		const bystander = await bystanderMailbox(t);
		await t.run(async (ctx) => {
			const message = (await ctx.db.get(messageId))!;
			const refs = { mailboxId, threadId: message.threadId, messageId, folderId: message.folderId };
			// More rows than one teardown page (PURGE_CHUNK) across the tables.
			for (let i = 0; i < 30; i++) await seedArrivalRows(ctx, refs);
			// The bystander's rows name a thread of its own: the purged threads'
			// purge jobs take every row of those threads (mailDraftOfferUsage).
			const { _id, _creationTime, ...thread } = (await ctx.db.get(message.threadId))!;
			const bystanderThreadId = await ctx.db.insert('mailThreads', {
				...thread,
				mailboxId: bystander.mailboxId,
			});
			await seedArrivalRows(ctx, {
				...refs,
				mailboxId: bystander.mailboxId,
				threadId: bystanderThreadId,
			});
		});
		await t.mutation(api.mail.external.accounts.disconnect, {});

		await drainPurge(t);

		await t.run(async (ctx) => {
			expect(await ctx.db.get(mailboxId)).toBeNull();
			for (const table of MAIL_ARRIVAL_TABLES) {
				const rows = await ctx.db.query(table).collect();
				expect(
					rows.map((row) => row.mailboxId),
					table
				).toEqual(rows.map(() => bystander.mailboxId));
				expect(rows.length, table).toBeGreaterThan(0);
			}
		});
	});
});

describe('which mailboxes a reconnect may re-open', () => {
	it('will not undo an admin removal', async () => {
		const t = convexTest(schema, modules);
		await enableExternal(t);
		setSession('user-A', 'owner');
		const removed = await t.mutation(internal.mail.external.accounts._connectInternal, CREDS);
		await t.mutation(api.mail.mailbox.identity.remove, { mailboxId: removed.mailboxId });

		// The owner may connect the address again — they just get a fresh mailbox,
		// exactly as they did before re-attach existed.
		const again = await t.mutation(internal.mail.external.accounts._connectInternal, CREDS);
		expect(again.mailboxId).not.toBe(removed.mailboxId);
		const retired = await t.run((ctx) => ctx.db.get(removed.mailboxId));
		expect(retired?.status).toBe('deleted');
		// And the removal took the password with it.
		const retiredAccount = await t.run((ctx) => ctx.db.get(removed.externalAccountId));
		expect(retiredAccount?.secretCiphertext).toBeUndefined();
		expect(retiredAccount?.adminRetiredAt).toBeTypeOf('number');
	});

	it('still lets the owner delete what an admin removal left behind', async () => {
		const t = convexTest(schema, modules);
		await enableExternal(t);
		setSession('user-A', 'owner');
		const { mailboxId, messageId } = await connectWithMail(t);
		await t.mutation(api.mail.mailbox.identity.remove, { mailboxId });

		// The card says so plainly: reconnecting gives a fresh mailbox, and this
		// one's mail is the owner's to delete.
		const view = await t.query(api.mail.external.accounts.getForCurrentUser, {});
		expect(view.retained?.canReattach).toBe(false);

		await drainPurge(t);

		const gone = await t.run(async (ctx) => ({
			mailbox: await ctx.db.get(mailboxId),
			message: await ctx.db.get(messageId),
		}));
		expect(gone.mailbox).toBeNull();
		expect(gone.message).toBeNull();
	});

	it('will not re-open a mailbox a purge is still draining', async () => {
		const t = convexTest(schema, modules);
		await enableExternal(t);
		setSession('user-A', 'owner');
		const purging = await connectWithMail(t);
		// Start the purge but do NOT let the cascade run: this is the window the
		// rows are still there and would otherwise look like kept mail.
		await t.mutation(api.mail.external.accounts.purge, {});

		const view = await t.query(api.mail.external.accounts.getForCurrentUser, {});
		expect(view.configured).toBe(false);
		expect(view.retained).toBeUndefined();

		const again = await t.mutation(internal.mail.external.accounts._connectInternal, CREDS);
		expect(again.mailboxId).not.toBe(purging.mailboxId);
	});

	it('will not re-open a team inbox as a personal mailbox', async () => {
		const t = convexTest(schema, modules);
		await enableExternal(t);
		setSession('user-A', 'owner');
		const shared = await t.mutation(internal.mail.external.sharedInbox._connectSharedInternal, {
			...CREDS,
			memberUserIds: [],
		});
		await t.run(async (ctx) => {
			const account = await ctx.db.get(shared.externalAccountId);
			if (!account) throw new Error('fixture');
			await stopExternalAccountSync(ctx, account, { now: Date.now(), reason: 'member' });
		});

		const personal = await t.mutation(internal.mail.external.accounts._connectInternal, CREDS);

		expect(personal.mailboxId).not.toBe(shared.mailboxId);
		const teamInbox = await t.run((ctx) => ctx.db.get(shared.mailboxId));
		expect(teamInbox?.scope).toBe('shared');
		expect(teamInbox?.status).toBe('deleted');
	});
});

describe('who may move an account out of disconnected', () => {
	it('not the mail-sync worker', async () => {
		const t = convexTest(schema, modules);
		await enableExternal(t);
		setSession('user-A', 'owner');
		const { externalAccountId } = await t.mutation(
			internal.mail.external.accounts._connectInternal,
			CREDS
		);
		await t.mutation(api.mail.external.accounts.disconnect, {});

		// A connection still in its backoff loop reporting on the way down.
		await t.mutation(internal.mail.external.accounts.setSyncStatus, {
			accountId: externalAccountId,
			status: 'error',
			lastError: 'credentials unavailable',
		});

		const account = await t.run((ctx) => ctx.db.get(externalAccountId));
		expect(account?.status).toBe('disconnected');
		// Still reconnectable, which is the point: a resurrected `error` row would
		// trip the one-live-account guard and strand the mailbox for good.
		const again = await t.mutation(internal.mail.external.accounts._connectInternal, CREDS);
		expect(again.externalAccountId).toBe(externalAccountId);
	});
});

describe('archiving a move', () => {
	it('keeps the mailbox readable and lets a running knowledge sweep finish', async () => {
		const t = convexTest(schema, modules);
		await enableExternal(t);
		setSession('user-A', 'owner');
		const { mailboxId, externalAccountId } = await t.mutation(
			internal.mail.external.accounts._connectInternal,
			CREDS
		);
		const migrationId = await t.run(async (ctx) => {
			const now = Date.now();
			return await ctx.db.insert('mailboxMigrations', {
				userId: 'user-A',
				organizationId: 'org-1',
				accountId: externalAccountId,
				mailboxId,
				source: 'imap',
				status: 'indexing',
				isAiIndexingEnabled: true,
				messagesTotal: 10,
				messagesImported: 10,
				messagesIndexed: 4,
				startedAt: now,
				updatedAt: now,
			});
		});

		await t.run(async (ctx) => {
			const account = await ctx.db.get(externalAccountId);
			if (!account) throw new Error('fixture');
			await stopExternalAccountSync(ctx, account, { now: Date.now(), reason: 'move' });
		});

		const after = await t.run(async (ctx) => ({
			mailbox: await ctx.db.get(mailboxId),
			account: await ctx.db.get(externalAccountId),
			migration: await ctx.db.get(migrationId),
		}));
		// The archive stays readable; the sweep is still reading mail that landed.
		expect(after.mailbox?.status).toBe('active');
		expect(after.migration?.status).toBe('indexing');
		// The password still goes, because nothing syncs this account any more.
		expect(after.account?.status).toBe('disconnected');
		expect(after.account?.secretCiphertext).toBeUndefined();
	});
});

describe('the one-shot credential backfill (migration 0041)', () => {
	it('clears passwords left on rows disconnected before the teardown did', async () => {
		const t = convexTest(schema, modules);
		await enableExternal(t);
		setSession('user-A', 'owner');
		const legacy = await t.mutation(internal.mail.external.accounts._connectInternal, CREDS);
		// The pre-teardown shape: disconnected, envelope still on the row.
		await t.run(async (ctx) => {
			await ctx.db.patch(legacy.externalAccountId, { status: 'disconnected' });
			await ctx.db.patch(legacy.mailboxId, { status: 'deleted' });
		});
		setSession('user-B', 'owner');
		const live = await t.mutation(internal.mail.external.accounts._connectInternal, {
			...CREDS,
			emailAddress: 'live@example.com',
			imapUsername: 'live@example.com',
		});

		const result = await t.action(
			internal.migrations['0041_forget_disconnected_credentials'].run,
			{}
		);

		expect(result.cleared).toBe(1);
		const rows = await t.run(async (ctx) => ({
			legacy: await ctx.db.get(legacy.externalAccountId),
			live: await ctx.db.get(live.externalAccountId),
		}));
		expect(rows.legacy?.secretCiphertext).toBeUndefined();
		// A connected account keeps the password it needs to stay connected.
		expect(rows.live?.secretCiphertext).toBe(CREDS.secretCiphertext);

		// Each page stands on its own: a re-run finds the cleared row and leaves it.
		expect(
			await t.action(internal.migrations['0041_forget_disconnected_credentials'].run, {})
		).toEqual({ cleared: 0, alreadyClear: 1 });
	});
});

describe('seed mailboxes', () => {
	/** Connect a deliverability seed as the org admin. */
	async function connectSeed(t: ReturnType<typeof convexTest>, address: string) {
		return await t.mutation(internal.mail.external.accountsSeed._connectSeedInternal, {
			...CREDS,
			emailAddress: address,
			imapUsername: address,
			seedProvider: 'gmail' as const,
		});
	}

	it('frees its slot under the per-org cap and forgets its password', async () => {
		const t = convexTest(schema, modules);
		await enableExternal(t);
		setSession('admin-A', 'owner');
		const first = await connectSeed(t, 'seed-one@example.com');
		await connectSeed(t, 'seed-two@example.com');

		await t.mutation(api.mail.external.accountsSeed.disconnectSeed, {
			accountId: first.externalAccountId,
		});

		const state = await t.run(async (ctx) => ({
			account: await ctx.db.get(first.externalAccountId),
			mailbox: await ctx.db.get(first.mailboxId),
			live: await takeLiveSeedAccounts(ctx.db, 'org-1', 50),
			audit: await ctx.db.query('auditLogs').collect(),
		}));
		expect(state.account?.status).toBe('disconnected');
		expect(state.account?.secretCiphertext).toBeUndefined();
		expect(state.mailbox?.status).toBe('deleted');
		// The cap counts LIVE seeds, so the retired one no longer holds a slot.
		expect(state.live).toHaveLength(1);
		expect(state.audit.map((row) => row.action)).toContain('seed_mailbox.disconnected');
	});

	it('is idempotent, and refuses an account that is not a seed', async () => {
		const t = convexTest(schema, modules);
		await enableExternal(t);
		setSession('admin-A', 'owner');
		const seed = await connectSeed(t, 'seed-one@example.com');
		await t.mutation(api.mail.external.accountsSeed.disconnectSeed, {
			accountId: seed.externalAccountId,
		});
		await expect(
			t.mutation(api.mail.external.accountsSeed.disconnectSeed, {
				accountId: seed.externalAccountId,
			})
		).resolves.toEqual({ ok: true });

		setSession('user-A', 'owner');
		const personal = await t.mutation(internal.mail.external.accounts._connectInternal, CREDS);
		setSession('admin-A', 'owner');
		await expect(
			t.mutation(api.mail.external.accountsSeed.disconnectSeed, {
				accountId: personal.externalAccountId,
			})
		).rejects.toThrow(/seed/i);
	});

	it('refuses a seed belonging to another organization', async () => {
		const t = convexTest(schema, modules);
		await enableExternal(t);
		setSession('admin-A', 'owner');
		const seed = await connectSeed(t, 'seed-one@example.com');

		setSession('admin-B', 'owner', 'org-2');
		await expect(
			t.mutation(api.mail.external.accountsSeed.disconnectSeed, {
				accountId: seed.externalAccountId,
			})
		).rejects.toThrow(/not found|seed mailbox/i);
	});
});

describe('worker status heartbeats', () => {
	it('writes the account row only on news, and the sync stamp once per refresh window', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		try {
			const t = convexTest(schema, modules);
			await enableExternal(t);
			setSession('user-A', 'owner');
			const { externalAccountId } = await t.mutation(
				internal.mail.external.accounts._connectInternal,
				CREDS
			);
			const report = (args: {
				status: 'connected' | 'error' | 'auth_error';
				lastError?: string;
				markSynced?: boolean;
			}) =>
				t.mutation(internal.mail.external.accounts.setSyncStatus, {
					accountId: externalAccountId,
					...args,
				});
			const read = () => t.run((ctx) => ctx.db.get(externalAccountId));

			const t0 = new Date('2026-10-14T12:00:00Z').getTime();
			vi.setSystemTime(t0);
			await report({ status: 'connected', markSynced: true });
			expect((await read())?.lastSyncAt).toBe(t0);

			// A poll a minute later restates the same state: no write at all.
			vi.setSystemTime(t0 + 60_000);
			await report({ status: 'connected', markSynced: true });
			const unchanged = await read();
			expect(unchanged?.lastSyncAt).toBe(t0);
			expect(unchanged?.updatedAt).toBe(t0);

			// Past the refresh window the stamp moves.
			vi.setSystemTime(t0 + SYNC_STAMP_REFRESH_MS);
			await report({ status: 'connected', markSynced: true });
			expect((await read())?.lastSyncAt).toBe(t0 + SYNC_STAMP_REFRESH_MS);

			// An error is news; the same error repeated is not; a different one is.
			const t1 = t0 + SYNC_STAMP_REFRESH_MS + 1_000;
			vi.setSystemTime(t1);
			await report({ status: 'error', lastError: 'timeout' });
			vi.setSystemTime(t1 + 1_000);
			await report({ status: 'error', lastError: 'timeout' });
			expect(await read()).toMatchObject({
				status: 'error',
				lastError: 'timeout',
				lastErrorAt: t1,
			});
			vi.setSystemTime(t1 + 2_000);
			await report({ status: 'error', lastError: 'refused' });
			expect(await read()).toMatchObject({ lastError: 'refused', lastErrorAt: t1 + 2_000 });

			// An auth failure is news even with the same message; repeated, it is not.
			vi.setSystemTime(t1 + 2_500);
			await report({ status: 'auth_error', lastError: 'refused' });
			vi.setSystemTime(t1 + 2_700);
			await report({ status: 'auth_error', lastError: 'refused' });
			expect(await read()).toMatchObject({ status: 'auth_error', lastErrorAt: t1 + 2_500 });

			// Recovering clears the error even within the stamp window.
			vi.setSystemTime(t1 + 3_000);
			await report({ status: 'connected' });
			const recovered = await read();
			expect(recovered?.status).toBe('connected');
			expect(recovered?.lastError).toBeUndefined();
		} finally {
			vi.useRealTimers();
		}
	});
});
