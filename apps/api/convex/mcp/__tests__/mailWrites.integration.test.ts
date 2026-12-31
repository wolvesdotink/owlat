/**
 * What an MCP client may change in Postbox: which targets a write accepts,
 * what runs without asking, what is held back, and how the owner takes it back.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MailAgentScope, MailAgentWriteScope } from '@owlat/shared/mailAgentScopes';
import { api } from '../../_generated/api';
import type { Doc, Id } from '../../_generated/dataModel';
import { enableFeatures } from '../../__tests__/factories';
import { sealBodyAtWrite } from '../../lib/messageBody';
import { seedFolder, seedMailbox, seedMessage } from '../../mail/__tests__/helpers.testlib';
import {
	activity,
	approveShown,
	callTool,
	cardOf,
	drafts,
	last,
	mailbox,
	openHarness,
	pendingRows,
	readWriteClient,
	rpc,
	structured,
	type Harness,
} from './mcpHarness.testlib';

const sessionMock = vi.hoisted(() => ({
	value: { userId: 'user-a', activeOrganizationId: 'org', role: 'editor' } as {
		userId: string;
		activeOrganizationId: string;
		role: 'owner' | 'admin' | 'editor';
	},
}));

vi.mock('../../lib/sessionOrganization', async () => {
	const actual = await vi.importActual<object>('../../lib/sessionOrganization');
	const session = async () => sessionMock.value;
	return {
		...actual,
		getBetterAuthSessionWithRole: vi.fn(session),
		getMutationContext: vi.fn(session),
		requireOrgMember: vi.fn(session),
	};
});

const NOW = Date.UTC(2027, 0, 4, 9);

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(NOW);
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

async function harness(options?: { transactionLimits?: boolean }) {
	const opened = await openHarness(options);
	sessionMock.value = { userId: 'user-a', activeOrganizationId: opened.orgId, role: 'editor' };
	return opened;
}

/** A mailbox with every folder a write may touch. */
async function fullMailbox(t: Harness, orgId: string) {
	const mailboxId = await mailbox(t, orgId, 'user-a', 'a@owlat.test');
	const folders = {} as Record<'archive' | 'trash' | 'spam' | 'sent', Id<'mailFolders'>>;
	for (const role of ['archive', 'trash', 'spam', 'sent'] as const) {
		folders[role] = await seedFolder(t, mailboxId, role);
	}
	return { mailboxId, folders };
}

const ALL_WRITES: MailAgentScope[] = [
	'postbox:read',
	'postbox:organize',
	'postbox:trash',
	'postbox:draft',
	'postbox:send',
];

/** A client that may run the named scopes without asking, in a workspace that allows it. */
async function manager(
	t: Harness,
	mailboxIds: Id<'mailboxes'>[],
	unattendedScopes: MailAgentWriteScope[] = ['postbox:organize', 'postbox:draft'],
	scopes: MailAgentScope[] = ALL_WRITES
) {
	await enableFeatures(t, ['mail.mcpUnattended']);
	return t.mutation(api.mcp.clients.create, {
		label: 'Claude',
		mailboxIds,
		scopes,
		unattendedScopes,
	});
}

function message(t: Harness, id: Id<'mailMessages'>) {
	return t.run(async (ctx) => {
		const row = (await ctx.db.get(id))!;
		return { ...row, role: (await ctx.db.get(row.folderId))?.role };
	});
}

const threadOf = async (t: Harness, id: Id<'mailMessages'>) => (await message(t, id)).threadId;

type Done = {
	status: string;
	operation_id?: Id<'mcpOperations'>;
	changed_threads?: number;
	remaining_thread_ids?: string[];
	draft_id?: Id<'mailDrafts'>;
	version?: number;
	held_back?: { thread_ids: string[]; reason: string; action_id: Id<'mcpPendingActions'> };
};
type Answer = Awaited<ReturnType<typeof callTool>>;
const done = (answer: Answer) => structured(answer) as unknown as Done;
const isError = (answer: Answer) => answer.body.result.isError as boolean;
const runScheduled = (t: Harness) => t.finishAllScheduledFunctions(vi.runAllTimers);

describe('what a write may target', () => {
	it('refuses Trash and Spam as the target of a move, which another permission covers', async () => {
		const { t, orgId } = await harness();
		const { mailboxId, folders } = await fullMailbox(t, orgId);
		const threadId = await threadOf(t, await seedMessage(t, mailboxId, { subject: 'Newsletter' }));
		const { token } = await readWriteClient(t, [mailboxId]);
		for (const folderId of [folders.trash, folders.spam, folders.sent]) {
			const answer = await callTool(t, token, 'move_thread', {
				thread_id: threadId,
				folder_id: folderId,
			});
			expect(isError(answer)).toBe(true);
		}
		expect(await pendingRows(t)).toEqual([]);
	});

	it('refuses to send a draft the member wrote', async () => {
		const { t, orgId } = await harness();
		const { mailboxId } = await fullMailbox(t, orgId);
		const { draftId } = await t.mutation(api.mail.drafts.create, { mailboxId });
		await t.mutation(api.mail.drafts.update, { draftId, toAddresses: ['mia@example.com'] });
		const { token } = await readWriteClient(t, [mailboxId]);
		expect(isError(await callTool(t, token, 'send_draft', { draft_id: draftId }))).toBe(true);
		expect(await pendingRows(t)).toEqual([]);
	});

	it('refuses a batch across two mailboxes and a snooze beyond ninety days', async () => {
		const { t, orgId } = await harness();
		const { mailboxId } = await fullMailbox(t, orgId);
		const side = await mailbox(t, orgId, 'user-a', 'side@owlat.test');
		const here = await threadOf(t, await seedMessage(t, mailboxId, { subject: 'Here' }));
		const there = await threadOf(t, await seedMessage(t, side, { subject: 'There' }));
		const { token } = await readWriteClient(t, [mailboxId, side]);
		expect(
			isError(await callTool(t, token, 'archive_threads', { thread_ids: [here, there] }))
		).toBe(true);
		const snooze = (until: string) =>
			callTool(t, token, 'snooze_threads', { thread_ids: [here], until });
		expect(isError(await snooze('2028-01-01T00:00:00Z'))).toBe(true);
		expect(isError(await snooze('2027-01-04T08:00:00Z'))).toBe(true);
		expect(isError(await snooze('2027-01-05T08:00:00Z'))).toBe(false);
	});
});

describe('writes without asking', () => {
	it('wait for approval until an admin allows them, also for a client set up for it', async () => {
		const { t, orgId } = await harness();
		const { mailboxId } = await fullMailbox(t, orgId);
		await expect(
			t.mutation(api.mcp.clients.create, {
				label: 'Claude',
				mailboxIds: [mailboxId],
				scopes: ALL_WRITES,
				unattendedScopes: ['postbox:organize'],
			})
		).rejects.toThrow(/admin has not allowed/);

		const id = await seedMessage(t, mailboxId, { subject: 'Newsletter' });
		const { token } = await manager(t, [mailboxId]);
		const args = { thread_ids: [await threadOf(t, id)] };
		expect(done(await callTool(t, token, 'archive_threads', args)).status).toBe('done');
		await t.run(async (ctx) => {
			for (const row of [
				await ctx.db.query('instanceSettings').first(),
				await ctx.db.query('featureFlagSettings').first(),
			]) {
				if (!row) continue;
				await ctx.db.patch(row._id, {
					featureFlags: { ...row.featureFlags, 'mail.mcpUnattended': false },
				});
			}
		});
		expect(done(await callTool(t, token, 'unarchive_threads', args)).status).toBe('pending');
		expect((await message(t, id)).role).toBe('archive');
	});

	it('run at once, are logged, and can be undone', async () => {
		const { t, orgId } = await harness();
		const { mailboxId } = await fullMailbox(t, orgId);
		const id = await seedMessage(t, mailboxId, { subject: 'Newsletter' });
		const { clientId, token } = await manager(t, [mailboxId]);
		const answer = done(
			await callTool(t, token, 'archive_threads', { thread_ids: [await threadOf(t, id)] })
		);
		expect(answer).toMatchObject({ status: 'done', changed_threads: 1 });
		expect((await message(t, id)).role).toBe('archive');
		expect(last(await activity(t))).toMatchObject({ tool: 'archive_threads', outcome: 'ok' });

		const [listed] = await t.query(api.mcp.undo.list, { clientId });
		expect(listed).toMatchObject({
			tool: 'archive_threads',
			threadCount: 1,
			at: expect.any(Number),
		});
		expect(await t.mutation(api.mcp.undo.undo, { operationId: listed!._id })).toEqual({
			restored: 1,
			total: 1,
		});
		expect((await message(t, id)).role).toBe('inbox');
	});

	it('undo each kind of change', async () => {
		const { t, orgId } = await harness();
		const { mailboxId } = await fullMailbox(t, orgId);
		const id = await seedMessage(t, mailboxId, { subject: 'Newsletter' });
		const threadId = await threadOf(t, id);
		const labelId = await t.mutation(api.mail.labels.create, { mailboxId, name: 'Later' });
		const { token } = await manager(
			t,
			[mailboxId],
			['postbox:organize', 'postbox:trash', 'postbox:draft']
		);
		const state = async () => {
			const row = await message(t, id);
			const thread = (await t.run((ctx) => ctx.db.get(threadId)))!;
			return {
				role: row.role,
				seen: row.flagSeen,
				starred: row.flagFlagged,
				labels: row.labelIds,
				snoozedUntil: row.snoozedUntil,
				unread: thread.unreadCount,
				threadLabels: thread.labelIds,
				pinned: thread.pinnedAt !== undefined,
				muted: thread.mutedAt !== undefined,
			};
		};
		const before = await state();
		for (const [tool, args, changed] of [
			['mark_threads', { read: !before.seen }, { seen: !before.seen }],
			['star_threads', {}, { starred: true }],
			['label_threads', { label_id: labelId }, { labels: [labelId], threadLabels: [labelId] }],
			[
				'snooze_threads',
				{ until: '2027-01-05T08:00:00Z' },
				{ snoozedUntil: Date.UTC(2027, 0, 5, 8) },
			],
			['pin_threads', {}, { pinned: true }],
			['mute_threads', {}, { muted: true, role: 'archive' }],
			['trash_threads', {}, { role: 'trash' }],
			['report_spam', {}, { role: 'spam' }],
		] as const) {
			const answer = done(await callTool(t, token, tool, { thread_ids: [threadId], ...args }));
			expect(await state(), tool).toMatchObject(changed);
			await t.mutation(api.mcp.undo.undo, { operationId: answer.operation_id! });
			expect(await state(), `${tool} undone`).toEqual(before);
		}
	});

	it('undo only what nobody touched since', async () => {
		const { t, orgId } = await harness();
		const { mailboxId, folders } = await fullMailbox(t, orgId);
		const kept = await seedMessage(t, mailboxId, { subject: 'One' });
		const moved = await seedMessage(t, mailboxId, { subject: 'Two' });
		const { clientId, token } = await manager(t, [mailboxId]);
		const { operation_id: operationId } = done(
			await callTool(t, token, 'archive_threads', {
				thread_ids: [await threadOf(t, kept), await threadOf(t, moved)],
			})
		);
		await t.mutation(api.mail.messageActions.move, {
			messageIds: [moved],
			targetFolderId: folders.trash,
		});
		expect(await t.mutation(api.mcp.undo.undo, { operationId: operationId! })).toEqual({
			restored: 1,
			total: 2,
		});
		expect((await message(t, kept)).role).toBe('inbox');
		expect((await message(t, moved)).role).toBe('trash');
		expect((await t.query(api.mcp.undo.list, { clientId }))[0]).toMatchObject({ isPartial: true });
	});

	it('stop and go back as a whole when the owner undoes everything since a time', async () => {
		const { t, orgId } = await harness();
		const { mailboxId } = await fullMailbox(t, orgId);
		const id = await seedMessage(t, mailboxId, { subject: 'Newsletter' });
		const args = { thread_ids: [await threadOf(t, id)] };
		const { clientId, token } = await manager(t, [mailboxId]);
		await callTool(t, token, 'star_threads', args);
		vi.advanceTimersByTime(1_000);
		await callTool(t, token, 'archive_threads', args);
		await t.mutation(api.mcp.undo.undoSince, { clientId, since: NOW - 1 });
		await runScheduled(t);
		expect(await message(t, id)).toMatchObject({ role: 'inbox', flagFlagged: false });
		expect(isError(await callTool(t, token, 'archive_threads', args))).toBe(true);
	});

	it('hold back a conversation with fresh security mail and run the rest', async () => {
		const { t, orgId } = await harness();
		const { mailboxId } = await fullMailbox(t, orgId);
		const news = await seedMessage(t, mailboxId, { subject: 'Newsletter', receivedAt: NOW });
		const alert = await seedMessage(t, mailboxId, {
			subject: 'Your password was changed',
			receivedAt: NOW,
		});
		const { token } = await manager(t, [mailboxId]);
		const alertThread = await threadOf(t, alert);
		const answer = done(
			await callTool(t, token, 'archive_threads', {
				thread_ids: [await threadOf(t, news), alertThread],
			})
		);
		expect(answer).toMatchObject({ status: 'done', changed_threads: 1 });
		expect(answer.held_back!.thread_ids).toEqual([alertThread]);
		expect((await message(t, news)).role).toBe('archive');
		expect((await message(t, alert)).role).toBe('inbox');
		await approveShown(t, answer.held_back!.action_id);
		expect((await message(t, alert)).role).toBe('archive');
	});

	const CODE_TEXT = 'Your sign-in code is 481920. It expires in 10 minutes.';
	it.each([
		['its text', { textBodyInline: `${'Hi. '.repeat(100)}${CODE_TEXT}` }],
		['its HTML', { htmlBodyInline: `<p>${'Hi. '.repeat(100)}${CODE_TEXT}</p>` }],
		[
			'its HTML beside a text part that says nothing',
			{ textBodyInline: 'Please open this in a browser.', htmlBodyInline: `<p>${CODE_TEXT}</p>` },
		],
	])('hold back security mail that only says what it is in %s', async (_where, body) => {
		const { t, orgId } = await harness();
		const { mailboxId } = await fullMailbox(t, orgId);
		const mail = { subject: 'Hello', snippet: 'Hi.', receivedAt: NOW, ...body };
		const alert = await seedMessage(t, mailboxId, mail);
		const { token } = await manager(t, [mailboxId]);
		const thread_ids = [await threadOf(t, alert)];
		const answer = done(await callTool(t, token, 'archive_threads', { thread_ids }));
		expect(answer.status).toBe('pending');
		expect((await message(t, alert)).role).toBe('inbox');
	});

	it('fit a transaction with a full batch of long sealed mail, and hold back what was not checked', async () => {
		vi.stubEnv('INSTANCE_SECRET', 'test-instance-secret-value-for-aes-256-gcm-kdf');
		const { t, orgId } = await harness({ transactionLimits: true });
		const { mailboxId, folders } = await fullMailbox(t, orgId);
		// Three bytes a character: the longest body that is still stored inline.
		const longest = '\u6625'.repeat(Math.floor((64 * 1024) / 3));
		const sealed = await sealBodyAtWrite(longest);
		const body = { textBodyInline: sealed, htmlBodyInline: sealed };
		/** Five messages with a body in the inbox, and older ones without one in the archive. */
		const longThread = async (
			receivedAt: number,
			archived: number,
			outbound?: Doc<'mailMessages'>['outbound']
		) => {
			const searchBody = longest.slice(0, 8000);
			const first = await seedMessage(t, mailboxId, { subject: 'News', searchBody, receivedAt });
			await t.run(async (ctx) => {
				await ctx.db.patch(first, { outbound });
				await ctx.db.insert('mailMessageBodies', { messageId: first, ...body });
				const { _id, _creationTime, ...row } = (await ctx.db.get(first))!;
				for (let i = 1; i < 5 + archived; i++) {
					const older = { ...row, receivedAt: receivedAt - i, uid: 1 + i };
					if (i >= 5) {
						await ctx.db.insert('mailMessages', { ...older, folderId: folders.archive });
						continue;
					}
					const messageId = await ctx.db.insert('mailMessages', older);
					await ctx.db.insert('mailMessageBodies', { messageId, ...body });
				}
			});
			return threadOf(t, first);
		};
		const fresh: Id<'mailThreads'>[] = [];
		for (let i = 0; i < 23; i++) fresh.push(await longThread(NOW, i < 9 ? 23 : 0));
		const old = await longThread(NOW - 8 * 24 * 60 * 60 * 1000, 0);
		const sent = await longThread(NOW, 0, { state: 'sent', recipients: [] });
		const { token } = await manager(t, [mailboxId]);
		// Moving into the folder that holds the older messages reads those as well.
		const answer = done(
			await callTool(t, token, 'move_threads', {
				thread_ids: [...fresh, old, sent],
				folder_id: folders.archive,
			})
		);
		// Two sealed 64 KiB parts a message: the limit falls into the fourth conversation.
		expect(answer).toMatchObject({ status: 'done', changed_threads: 5 });
		expect(answer.held_back!.thread_ids).toEqual(fresh.slice(3));
		expect(answer.held_back!.reason).toMatch(/more recent text than one call can check/);
	});

	it('stop at the limit for changes without approval', async () => {
		const { t, orgId } = await harness();
		const { mailboxId } = await fullMailbox(t, orgId);
		const threadIds: string[] = [];
		for (let i = 0; i < 25; i++) {
			threadIds.push(await threadOf(t, await seedMessage(t, mailboxId, { subject: `N ${i}` })));
		}
		const { token } = await manager(t, [mailboxId], ['postbox:trash']);
		const trash = () => callTool(t, token, 'trash_threads', { thread_ids: threadIds });
		expect(done(await trash())).toMatchObject({ status: 'done', changed_threads: 25 });
		const refused = await callTool(t, token, 'restore_threads', { thread_ids: threadIds });
		expect(isError(refused)).toBe(true);
		expect(refused.body.result.content[0].text).toMatch(/reached its limit/);
	});

	it('ask in a team inbox the member does not own', async () => {
		const { t, orgId } = await harness();
		const team = await seedMailbox(t, {
			userId: 'user-b',
			organizationId: orgId,
			address: 'team@owlat.test',
			scope: 'shared',
		});
		await seedFolder(t, team, 'inbox');
		await seedFolder(t, team, 'archive');
		const membershipId = await t.run((ctx) =>
			ctx.db.insert('mailboxMembers', {
				mailboxId: team,
				authUserId: 'user-a',
				role: 'member',
				addedBy: 'user-b',
				createdAt: 0,
			})
		);
		const id = await seedMessage(t, team, { subject: 'Order' });
		const args = { thread_ids: [await threadOf(t, id)] };
		const { token } = await manager(t, [team]);
		expect(done(await callTool(t, token, 'star_threads', args)).status).toBe('pending');
		await t.run((ctx) => ctx.db.patch(membershipId, { role: 'owner' }));
		expect(done(await callTool(t, token, 'star_threads', args)).status).toBe('done');
	});
});

describe('long conversations', () => {
	async function longThread(t: Harness, mailboxId: Id<'mailboxes'>, count: number) {
		const first = await seedMessage(t, mailboxId, { subject: 'Long' });
		const threadId = await threadOf(t, first);
		await t.run(async (ctx) => {
			const { _id, _creationTime, ...row } = (await ctx.db.get(first))!;
			for (let i = 1; i < count; i++) {
				await ctx.db.insert('mailMessages', {
					...row,
					receivedAt: row.receivedAt + i,
					uid: row.uid + i,
					rfc822MessageId: `long-${i}@example.com`,
				});
			}
		});
		return threadId;
	}
	const inInbox = (t: Harness, threadId: Id<'mailThreads'>) =>
		t.run(async (ctx) => {
			const rows = await ctx.db
				.query('mailMessages')
				.withIndex('by_thread', (q) => q.eq('threadId', threadId))
				.collect();
			const roles = await Promise.all(
				rows.map(async (row) => (await ctx.db.get(row.folderId))?.role)
			);
			return roles.filter((role) => role === 'inbox').length;
		});

	it('name what one call left, so the next call finishes it', async () => {
		const { t, orgId } = await harness();
		const { mailboxId } = await fullMailbox(t, orgId);
		const threadId = await longThread(t, mailboxId, 130);
		const { token } = await manager(t, [mailboxId]);
		const archive = async () =>
			done(await callTool(t, token, 'archive_threads', { thread_ids: [threadId] }));
		expect((await archive()).remaining_thread_ids).toEqual([threadId]);
		expect(await inInbox(t, threadId)).toBe(30);
		expect((await archive()).remaining_thread_ids).toBeUndefined();
		expect(await inInbox(t, threadId)).toBe(0);
	});

	it('are finished in full once approved', async () => {
		const { t, orgId } = await harness();
		const { mailboxId } = await fullMailbox(t, orgId);
		const threadId = await longThread(t, mailboxId, 230);
		const { token } = await readWriteClient(t, [mailboxId]);
		const asked = structured(await callTool(t, token, 'archive_thread', { thread_id: threadId }));
		await approveShown(t, asked.action_id);
		await runScheduled(t);
		expect(await inInbox(t, threadId)).toBe(0);
	});
});

describe('drafts', () => {
	const content = { to: ['mia@example.com'], subject: 'Terms', body: 'Net 30' };

	it('change only on the version the client read', async () => {
		const { t, orgId } = await harness();
		const { mailboxId } = await fullMailbox(t, orgId);
		const { token } = await manager(t, [mailboxId]);
		const created = done(
			await callTool(t, token, 'create_draft', { mailbox_id: mailboxId, ...content })
		);
		const update = (version: number, body: string) =>
			callTool(t, token, 'update_draft', { draft_id: created.draft_id, version, body });
		const updated = done(await update(created.version!, 'Net 45'));
		expect(updated.status).toBe('done');
		expect(isError(await update(created.version!, 'Net 60'))).toBe(true);
		const read = structured(
			await callTool(t, token, 'read_draft', { draft_id: created.draft_id })
		) as unknown as { body: string; version: number };
		expect(read).toMatchObject({ body: 'Net 45', version: updated.version });
	});

	it('do not look up a recipient’s keys before the owner approves the send', async () => {
		const { t, orgId } = await harness();
		await enableFeatures(t, ['sealedMail']);
		const { mailboxId } = await fullMailbox(t, orgId);
		const { token } = await manager(t, [mailboxId]);
		const { draft_id: draftId } = done(
			await callTool(t, token, 'create_draft', { mailbox_id: mailboxId, ...content })
		);
		const { action_id: actionId } = structured(
			await callTool(t, token, 'send_draft', { draft_id: draftId })
		);
		const lookups = () =>
			t.run(async (ctx) => {
				const jobs = await ctx.db.system.query('_scheduled_functions').collect();
				return jobs.filter((job) => job.name.includes('discoverRecipientKey')).length;
			});
		expect(await lookups()).toBe(0);
		expect(await approveShown(t, actionId)).toMatchObject({ status: 'pending', isChanged: true });
		expect(await lookups()).toBe(1);
		// The owner sees on the card that it goes out unencrypted, and why.
		expect((await cardOf(t, actionId)).details).toMatchObject({ sealing: { isSealed: false } });
		expect(await approveShown(t, actionId)).toEqual({ status: 'approved' });
		expect((await drafts(t))[0]!.state).toBe('pending_send');
	});

	it('go out at the approved time, and not once it has passed', async () => {
		const { t, orgId } = await harness();
		const { mailboxId } = await fullMailbox(t, orgId);
		const { token } = await manager(t, [mailboxId]);
		const ask = async (sendAt: string) => {
			const { draft_id: draftId } = done(
				await callTool(t, token, 'create_draft', { mailbox_id: mailboxId, ...content })
			);
			const { action_id: actionId } = structured(
				await callTool(t, token, 'send_draft', { draft_id: draftId, send_at: sendAt })
			);
			return { draftId: draftId!, actionId };
		};
		const later = await ask('2027-01-05T08:00:00Z');
		expect((await cardOf(t, later.actionId)).details).toMatchObject({
			sendAt: Date.UTC(2027, 0, 5, 8),
			newRecipients: ['mia@example.com'],
		});
		await approveShown(t, later.actionId);
		expect(await t.run((ctx) => ctx.db.get(later.draftId))).toMatchObject({
			state: 'scheduled',
			scheduledSendAt: Date.UTC(2027, 0, 5, 8),
		});
		const soon = await ask('2027-01-04T09:30:00Z');
		vi.setSystemTime(Date.UTC(2027, 0, 4, 10));
		expect((await approveShown(t, soon.actionId)).status).toBe('failed');
		expect((await t.run((ctx) => ctx.db.get(soon.draftId)))!.state).toBe('draft');
	});

	it('ask once for the same send', async () => {
		const { t, orgId } = await harness();
		const { mailboxId } = await fullMailbox(t, orgId);
		const { token } = await manager(t, [mailboxId]);
		const { draft_id: draftId } = done(
			await callTool(t, token, 'create_draft', { mailbox_id: mailboxId, ...content })
		);
		const send = async () =>
			structured(await callTool(t, token, 'send_draft', { draft_id: draftId })).action_id;
		expect(await send()).toBe(await send());
		expect(await pendingRows(t)).toHaveLength(1);
	});
});

describe('changing a connection', () => {
	it('applies to the next call of the same token and cancels what no longer fits', async () => {
		const { t, orgId } = await harness();
		const { mailboxId } = await fullMailbox(t, orgId);
		const id = await seedMessage(t, mailboxId, { subject: 'Newsletter' });
		const args = { thread_ids: [await threadOf(t, id)] };
		const { clientId, token } = await readWriteClient(t, [mailboxId]);
		await callTool(t, token, 'archive_threads', args);
		await t.mutation(api.mcp.clients.update, {
			clientId,
			scopes: ['postbox:read', 'postbox:draft'],
		});
		expect((await pendingRows(t)).map((row) => row.status)).toEqual(['cancelled']);
		expect(isError(await callTool(t, token, 'archive_threads', args))).toBe(true);
		const tools = await rpc(t, token, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
		const names = tools.body.result.tools.map((tool: { name: string }) => tool.name);
		expect(names).toContain('create_draft');
		expect(names).not.toContain('archive_threads');
	});

	it('pauses and resumes one client or all, and leaves waiting actions to the owner', async () => {
		const { t, orgId } = await harness();
		const { mailboxId } = await fullMailbox(t, orgId);
		const id = await seedMessage(t, mailboxId, { subject: 'Newsletter' });
		const { clientId, token } = await readWriteClient(t, [mailboxId]);
		const asked = structured(
			await callTool(t, token, 'archive_threads', { thread_ids: [await threadOf(t, id)] })
		);
		expect(await t.mutation(api.mcp.clients.pauseAll, {})).toEqual({ paused: 1 });
		const refused = await callTool(t, token, 'list_mailboxes');
		expect(refused.body.result.content[0].text).toMatch(/paused/);
		expect(await approveShown(t, asked.action_id)).toEqual({ status: 'approved' });
		await t.mutation(api.mcp.clients.setPaused, { clientId, isPaused: false });
		expect(isError(await callTool(t, token, 'list_mailboxes'))).toBe(false);
	});

	it('stops at its end date until the owner extends it', async () => {
		const { t, orgId } = await harness();
		const { mailboxId } = await fullMailbox(t, orgId);
		const { clientId, token } = await t.mutation(api.mcp.clients.create, {
			label: 'Claude',
			mailboxIds: [mailboxId],
			expiresAt: NOW + 1_000,
		});
		expect((await callTool(t, token, 'list_mailboxes')).status).toBe(200);
		vi.setSystemTime(NOW + 1_000);
		expect((await callTool(t, token, 'list_mailboxes')).status).toBe(401);
		await t.mutation(api.mcp.clients.update, { clientId, expiresAt: null });
		expect((await callTool(t, token, 'list_mailboxes')).status).toBe(200);
	});

	it('is refused to anyone but its owner', async () => {
		const { t, orgId } = await harness();
		const { mailboxId } = await fullMailbox(t, orgId);
		const id = await seedMessage(t, mailboxId, { subject: 'Newsletter' });
		const { clientId, token } = await manager(t, [mailboxId]);
		const { operation_id: operationId } = done(
			await callTool(t, token, 'archive_threads', { thread_ids: [await threadOf(t, id)] })
		);
		sessionMock.value = { userId: 'user-b', activeOrganizationId: orgId, role: 'owner' };
		for (const attempt of [
			() => t.mutation(api.mcp.clients.update, { clientId, label: 'Mine' }),
			() => t.mutation(api.mcp.clients.setPaused, { clientId, isPaused: true }),
			() => t.mutation(api.mcp.undo.undo, { operationId: operationId! }),
			() => t.mutation(api.mcp.undo.undoSince, { clientId, since: 0 }),
			() => t.query(api.mcp.undo.list, { clientId }),
		]) {
			await expect(attempt()).rejects.toThrow(/not found/i);
		}
	});
});
