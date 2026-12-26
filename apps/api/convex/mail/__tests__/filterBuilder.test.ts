/**
 * Filter-builder upgrades (idea 39) — the match-any grouping, the reorder that
 * makes `priority` reachable, the dry-run preview, and the retroactive run over
 * existing mail.
 *
 * The load-bearing properties: `matchType` absent still means AND (no existing
 * filter changes meaning), the preview runs the SAME predicate delivery does,
 * and the retroactive sweep refuses to forward/delete anything.
 */

import { convexTest, type TestConvex } from 'convex-test';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import schema from '../../schema';
import type { Doc, Id } from '../../_generated/dataModel';
import { api, internal } from '../../_generated/api';
import { filterConditionsMatch, type EvalMessage } from '../filters';
import { observingDb } from '../../__tests__/indexRecorder.testlib';
import { hasRetroactiveActions, runBatch } from '../filterRun';
import { modules, seedMailbox, seedFolder, seedMessage } from './helpers.testlib';

const sessionMocks = vi.hoisted(() => ({
	userId: 'user-A',
	role: 'owner' as 'owner' | 'admin' | 'editor',
}));

vi.mock('../../lib/sessionOrganization', async () => {
	const actual = await vi.importActual('../../lib/sessionOrganization');
	return {
		...actual,
		requireOrgMember: vi.fn(async () => ({
			userId: sessionMocks.userId,
			role: sessionMocks.role,
		})),
		isActiveOrgMember: vi.fn().mockResolvedValue(true),
		getMutationContext: vi.fn(async () => ({
			userId: sessionMocks.userId,
			role: sessionMocks.role,
		})),
		getBetterAuthSessionWithRole: vi.fn(async () => ({
			userId: sessionMocks.userId,
			role: sessionMocks.role,
			activeOrganizationId: 'org-1',
		})),
	};
});

beforeEach(() => {
	sessionMocks.userId = 'user-A';
	sessionMocks.role = 'owner';
});

afterEach(() => {
	vi.useRealTimers();
});

async function drainScheduler(t: TestConvex<typeof schema>): Promise<void> {
	vi.useFakeTimers();
	try {
		await t.finishAllScheduledFunctions(vi.runAllTimers);
	} finally {
		vi.useRealTimers();
	}
}

const MESSAGE: EvalMessage = {
	from: 'ines@brightpath.example',
	to: ['me@owlat.test'],
	cc: [],
	subject: 'Invoice 4471',
	bodyText: 'the invoice is attached',
	size: 2048,
	hasAttachment: true,
};

/** A message whose text went to a (legacy, unsealed) blob, with a snippet that tells nothing. */
async function seedLongMessage(
	t: TestConvex<typeof schema>,
	mailboxId: Id<'mailboxes'>,
	text: string
): Promise<Id<'mailMessages'>> {
	const id = await seedMessage(t, mailboxId, { subject: 'Long', snippet: 'News' });
	await t.run(async (ctx) =>
		ctx.db.patch(id, { textBodyStorageId: await ctx.storage.store(new Blob([text])) })
	);
	return id;
}

const FROM_INES = { field: 'from' as const, op: 'contains' as const, value: 'ines' };
const SUBJECT_QUOTE = { field: 'subject' as const, op: 'contains' as const, value: 'quote' };

describe('filterConditionsMatch', () => {
	it('AND-s by default, so an existing filter keeps its meaning', () => {
		expect(filterConditionsMatch({ conditions: [FROM_INES, SUBJECT_QUOTE] }, MESSAGE)).toBe(false);
		expect(
			filterConditionsMatch({ conditions: [FROM_INES, SUBJECT_QUOTE], matchType: 'all' }, MESSAGE)
		).toBe(false);
	});

	it('OR-s under match-any', () => {
		expect(
			filterConditionsMatch({ conditions: [FROM_INES, SUBJECT_QUOTE], matchType: 'any' }, MESSAGE)
		).toBe(true);
	});

	it('matches nothing on an empty group, under either mode', () => {
		// Under `any`, an empty group would otherwise vacuously match every
		// message in the mailbox.
		expect(filterConditionsMatch({ conditions: [], matchType: 'any' }, MESSAGE)).toBe(false);
		expect(filterConditionsMatch({ conditions: [] }, MESSAGE)).toBe(false);
	});
});

describe('hasRetroactiveActions', () => {
	it('is false for a rule that only forwards or deletes', () => {
		expect(hasRetroactiveActions({ actions: [{ type: 'forward', forwardTo: 'x@y.z' }] })).toBe(
			false
		);
		expect(hasRetroactiveActions({ actions: [{ type: 'discard' }] })).toBe(false);
	});

	it('is true as soon as one safe action is present', () => {
		expect(hasRetroactiveActions({ actions: [{ type: 'delete' }, { type: 'markRead' }] })).toBe(
			true
		);
	});
});

describe('mail.filters matchType round trip', () => {
	it('stores `any` and clears it back to absent on `all`', async () => {
		const t = convexTest(schema, modules);
		const mailboxId = await seedMailbox(t);
		const filterId = await t.mutation(api.mail.filters.create, {
			mailboxId,
			name: 'Either',
			conditions: [FROM_INES, SUBJECT_QUOTE],
			actions: [{ type: 'markRead' }],
			matchType: 'any',
		});
		let list = await t.query(api.mail.filters.list, { mailboxId });
		expect(list[0]?.matchType).toBe('any');

		// Absent is the pre-toggle meaning, so toggling back must not leave a
		// stored `'all'` behind.
		await t.mutation(api.mail.filters.update, { filterId, matchType: 'all' });
		list = await t.query(api.mail.filters.list, { mailboxId });
		expect(list[0]?.matchType).toBeUndefined();
	});
});

describe('mail.filters.reorder', () => {
	it('rewrites priority in the order given', async () => {
		const t = convexTest(schema, modules);
		const mailboxId = await seedMailbox(t);
		const ids: Id<'mailFilters'>[] = [];
		for (const name of ['a', 'b', 'c']) {
			ids.push(
				await t.mutation(api.mail.filters.create, {
					mailboxId,
					name,
					conditions: [FROM_INES],
					actions: [{ type: 'markRead' }],
				})
			);
		}
		await t.mutation(api.mail.filters.reorder, {
			mailboxId,
			filterIds: [ids[2]!, ids[0]!, ids[1]!],
		});
		const list = await t.query(api.mail.filters.list, { mailboxId });
		// `list` reads the by_mailbox_and_priority index, so the run order IS the
		// list order — that is the whole point of making priority writable.
		expect(list.map((f) => f.name)).toEqual(['c', 'a', 'b']);
		expect(list.map((f) => f.priority)).toEqual([100, 200, 300]);
	});

	it('refuses a non-owner', async () => {
		const t = convexTest(schema, modules);
		const mailboxId = await seedMailbox(t, { userId: 'user-A' });
		sessionMocks.userId = 'user-B';
		sessionMocks.role = 'editor';
		await expect(
			t.mutation(api.mail.filters.reorder, { mailboxId, filterIds: [] })
		).rejects.toThrow();
	});
});

describe('mail.filters.preview', () => {
	it('reports the matches and the honest scan size', async () => {
		const t = convexTest(schema, modules);
		const mailboxId = await seedMailbox(t);
		await seedFolder(t, mailboxId);
		await seedMessage(t, mailboxId, { subject: 'Invoice 4471', fromAddress: 'ines@bp.example' });
		await seedMessage(t, mailboxId, { subject: 'Lunch?', fromAddress: 'mei@example.com' });

		const res = await t.query(api.mail.filters.preview, {
			mailboxId,
			conditions: [{ field: 'subject', op: 'contains', value: 'invoice' }],
		});
		expect(res.matches.map((m) => m.subject)).toEqual(['Invoice 4471']);
		expect(res.matchCount).toBe(1);
		expect(res.scanned).toBe(2);
	});

	it('previews the draft grouping, not just the saved one', async () => {
		const t = convexTest(schema, modules);
		const mailboxId = await seedMailbox(t);
		await seedFolder(t, mailboxId);
		await seedMessage(t, mailboxId, { subject: 'Invoice 4471', fromAddress: 'ines@bp.example' });
		await seedMessage(t, mailboxId, { subject: 'Lunch?', fromAddress: 'mei@example.com' });

		const conditions = [
			{ field: 'subject' as const, op: 'contains' as const, value: 'invoice' },
			{ field: 'from' as const, op: 'contains' as const, value: 'mei' },
		];
		expect((await t.query(api.mail.filters.preview, { mailboxId, conditions })).matchCount).toBe(0);
		expect(
			(await t.query(api.mail.filters.preview, { mailboxId, conditions, matchType: 'any' }))
				.matchCount
		).toBe(2);
	});

	it('looks at mail in Spam only for a filter that brings it back', async () => {
		const t = convexTest(schema, modules);
		const mailboxId = await seedMailbox(t);
		await seedFolder(t, mailboxId);
		await seedFolder(t, mailboxId, 'spam');
		await seedMessage(t, mailboxId, { subject: 'Invoice 4471' });
		await seedMessage(t, mailboxId, { subject: 'Invoice scam', role: 'spam' });

		const args = {
			mailboxId,
			conditions: [{ field: 'subject' as const, op: 'contains' as const, value: 'invoice' }],
		};
		const preview = await t.query(api.mail.filters.preview, args);
		expect(preview).toMatchObject({ matchCount: 1, scanned: 1 });
		expect(preview.matches.map((m) => m.subject)).toEqual(['Invoice 4471']);
		expect(
			await t.query(api.mail.filters.preview, { ...args, isSpamIncluded: true })
		).toMatchObject({ matchCount: 2, scanned: 2 });
	});

	it('leaves out mail whose long body it cannot read', async () => {
		const t = convexTest(schema, modules);
		const mailboxId = await seedMailbox(t);
		await seedFolder(t, mailboxId);
		await seedMessage(t, mailboxId, { subject: 'Short', textBodyInline: 'hello' });
		await seedLongMessage(t, mailboxId, 'the invoice');

		const preview = (op: 'contains' | 'notContains') =>
			t.query(api.mail.filters.preview, {
				mailboxId,
				conditions: [{ field: 'body', op, value: 'invoice' }],
			});
		expect(await preview('contains')).toMatchObject({ matchCount: 0, scanned: 1 });
		expect(await preview('notContains')).toMatchObject({ matchCount: 1, scanned: 1 });
	});

	it.each(['contains', 'notContains'] as const)(
		'says it cannot check a header, for "%s"',
		async (op) => {
			const t = convexTest(schema, modules);
			const mailboxId = await seedMailbox(t);
			await seedFolder(t, mailboxId);
			await seedMessage(t, mailboxId, { subject: 'News' });
			const preview = await t.query(api.mail.filters.preview, {
				mailboxId,
				conditions: [{ field: 'header', headerName: 'List-Id', op, value: 'news' }],
			});
			expect(preview).toMatchObject({ matchCount: 0, scanned: 0, undecidedCount: 1 });
		}
	);

	it('returns nothing for a mailbox the caller cannot read', async () => {
		const t = convexTest(schema, modules);
		const mailboxId = await seedMailbox(t, { userId: 'user-A' });
		sessionMocks.userId = 'user-B';
		sessionMocks.role = 'editor';
		const res = await t.query(api.mail.filters.preview, {
			mailboxId,
			conditions: [FROM_INES],
		});
		expect(res).toEqual({ matches: [], scanned: 0, matchCount: 0, undecidedCount: 0 });
	});
});

describe('mail.filterRun', () => {
	it.each(['present', 'missing', 'behind'] as const)(
		'advances the modseq when the folder is %s and leaves a repeated run unchanged',
		async (folderState) => {
			const t = convexTest(schema, modules);
			const mailboxId = await seedMailbox(t);
			const folderId = await seedFolder(t, mailboxId);
			const messageId = await seedMessage(t, mailboxId, { subject: 'Invoice' });
			await t.run(async (ctx) => {
				await ctx.db.patch(messageId, { modseq: 7 });
				if (folderState === 'missing') await ctx.db.delete(folderId);
				else
					await ctx.db.patch(folderId, {
						highestModseq: folderState === 'behind' ? 3 : 10,
					});
			});
			const filterId = await t.mutation(api.mail.filters.create, {
				mailboxId,
				name: 'Read invoices',
				conditions: [{ field: 'subject', op: 'contains', value: 'Invoice' }],
				actions: [{ type: 'markRead' }, { type: 'markFlagged' }],
			});
			const expectedModseq = folderState === 'present' ? 11 : 8;
			for (let run = 0; run < 2; run++) {
				await t.mutation(api.mail.filterRun.start, { filterId });
				await drainScheduler(t);
				await t.run(async (ctx) => {
					expect(await ctx.db.get(messageId)).toMatchObject({
						flagSeen: true,
						flagFlagged: true,
						modseq: expectedModseq,
					});
					if (folderState !== 'missing') {
						expect((await ctx.db.get(folderId))?.highestModseq).toBe(expectedModseq);
					}
				});
			}
		}
	);

	it('applies the safe actions to the backlog and reports progress', async () => {
		const t = convexTest(schema, modules);
		const mailboxId = await seedMailbox(t);
		await seedFolder(t, mailboxId);
		await seedFolder(t, mailboxId, 'archive');
		const labelId = await t.mutation(api.mail.labels.create, { mailboxId, name: 'Invoices' });
		const hit = await seedMessage(t, mailboxId, {
			subject: 'Invoice 4471',
			fromAddress: 'ines@bp.example',
		});
		const missId = await seedMessage(t, mailboxId, { subject: 'Lunch?' });

		const filterId = await t.mutation(api.mail.filters.create, {
			mailboxId,
			name: 'File invoices',
			conditions: [{ field: 'subject', op: 'contains', value: 'invoice' }],
			actions: [{ type: 'addLabel', labelId }, { type: 'markRead' }],
		});

		await t.mutation(api.mail.filterRun.start, { filterId });
		await drainScheduler(t);

		const job = await t.query(api.mail.filterRun.status, { filterId });
		expect(job?.status).toBe('completed');
		expect(job?.scannedCount).toBe(2);
		expect(job?.matchedCount).toBe(1);

		await t.run(async (ctx) => {
			const matched = (await ctx.db.get(hit))!;
			expect(matched.labelIds).toEqual([labelId]);
			expect(matched.flagSeen).toBe(true);
			const untouched = (await ctx.db.get(missId))!;
			expect(untouched.labelIds).toEqual([]);
			expect(untouched.flagSeen).toBe(false);
		});
	});

	it('leaves the folder’s unseen count alone for snoozed mail it marks read', async () => {
		const t = convexTest(schema, modules);
		const mailboxId = await seedMailbox(t);
		const inboxId = await seedFolder(t, mailboxId);
		const plainHit = await seedMessage(t, mailboxId, { subject: 'Invoice 4471' });
		const snoozedHit = await seedMessage(t, mailboxId, { subject: 'Invoice 4472' });
		await seedMessage(t, mailboxId, { subject: 'Lunch?' });
		await seedMessage(t, mailboxId, { subject: 'Standup' });

		await t.run(async (ctx) => {
			await ctx.db.patch(snoozedHit, { snoozedUntil: Date.now() + 60 * 60 * 1000 });
			// The truth for four unread rows, one of them snoozed: `unseenCount`
			// counts unread AND not-snoozed.
			await ctx.db.patch(inboxId, { unseenCount: 3 });
		});

		const filterId = await t.mutation(api.mail.filters.create, {
			mailboxId,
			name: 'File invoices',
			conditions: [{ field: 'subject', op: 'contains', value: 'invoice' }],
			actions: [{ type: 'markRead' }],
		});

		await t.mutation(api.mail.filterRun.start, { filterId });
		await drainScheduler(t);

		await t.run(async (ctx) => {
			expect((await ctx.db.get(plainHit))!.flagSeen).toBe(true);
			expect((await ctx.db.get(snoozedHit))!.flagSeen).toBe(true);
			// Exactly one decrement: the snoozed row was never in the count, so
			// reading it must not shrink the badge below the mail it still stands for.
			expect((await ctx.db.get(inboxId))!.unseenCount).toBe(2);
		});
	});

	it('settles a folder and a conversation once per page, however many messages match', async () => {
		const t = convexTest(schema, modules);
		const mailboxId = await seedMailbox(t);
		const inboxId = await seedFolder(t, mailboxId);
		const labelId = await t.mutation(api.mail.labels.create, { mailboxId, name: 'Invoices' });
		const ids: Id<'mailMessages'>[] = [];
		for (let i = 0; i < 20; i++) {
			ids.push(await seedMessage(t, mailboxId, { subject: `Invoice ${i}` }));
		}
		const threadId = await t.run(async (ctx) => {
			const { threadId } = (await ctx.db.get(ids[0]!))!;
			for (const id of ids) await ctx.db.patch(id, { threadId });
			await ctx.db.patch(inboxId, { unseenCount: 20 });
			return threadId;
		});
		const filterId = await t.mutation(api.mail.filters.create, {
			mailboxId,
			name: 'File invoices',
			conditions: [{ field: 'subject', op: 'contains', value: 'invoice' }],
			actions: [{ type: 'addLabel', labelId }, { type: 'markRead' }],
		});
		// Keeps the scheduled run from doing the page before the observed one does.
		vi.useFakeTimers();
		await t.mutation(api.mail.filterRun.start, { filterId });

		const writes = new Map<string, number>();
		const handler = runBatch as unknown as {
			_handler: (ctx: unknown, args: object) => Promise<unknown>;
		};
		await t.run((ctx) =>
			handler._handler(
				{
					...ctx,
					db: observingDb(ctx.db, {
						onRead: () => {},
						onWrite: (id) => writes.set(id, (writes.get(id) ?? 0) + 1),
					}),
				},
				{ filterId }
			)
		);

		expect(writes.get(inboxId)).toBe(1);
		expect(writes.get(threadId)).toBe(1);
		await t.run(async (ctx) => {
			const rows = await Promise.all(ids.map((id) => ctx.db.get(id)));
			expect(rows.every((row) => row!.flagSeen && row!.labelIds.includes(labelId))).toBe(true);
			// Every change still has a modseq of its own, for IMAP clients.
			expect(new Set(rows.map((row) => row!.modseq)).size).toBe(20);
			const folder = (await ctx.db.get(inboxId))!;
			expect(folder.unseenCount).toBe(0);
			expect(folder.highestModseq).toBe(Math.max(...rows.map((row) => row!.modseq)));
			expect((await ctx.db.get(threadId))!.labelIds).toEqual([labelId]);
		});
		await drainScheduler(t);
	});

	it('never forwards, deletes or discards retroactively', async () => {
		const t = convexTest(schema, modules);
		const mailboxId = await seedMailbox(t);
		await seedFolder(t, mailboxId);
		const messageId = await seedMessage(t, mailboxId, { subject: 'Invoice 4471' });
		const filterId = await t.mutation(api.mail.filters.create, {
			mailboxId,
			name: 'Drop invoices',
			conditions: [{ field: 'subject', op: 'contains', value: 'invoice' }],
			actions: [{ type: 'discard' }, { type: 'forward', forwardTo: 'someone@example.com' }],
		});

		await t.mutation(api.mail.filterRun.start, { filterId });
		await drainScheduler(t);

		// The rule matched — the message is still exactly where it was.
		expect((await t.query(api.mail.filterRun.status, { filterId }))?.matchedCount).toBe(1);
		await t.run(async (ctx) => {
			expect(await ctx.db.get(messageId)).not.toBeNull();
		});
	});

	it('is idempotent across a re-run', async () => {
		const t = convexTest(schema, modules);
		const mailboxId = await seedMailbox(t);
		await seedFolder(t, mailboxId);
		const labelId = await t.mutation(api.mail.labels.create, { mailboxId, name: 'Invoices' });
		const messageId = await seedMessage(t, mailboxId, { subject: 'Invoice 4471' });
		const filterId = await t.mutation(api.mail.filters.create, {
			mailboxId,
			name: 'File invoices',
			conditions: [{ field: 'subject', op: 'contains', value: 'invoice' }],
			actions: [{ type: 'addLabel', labelId }],
		});

		await t.mutation(api.mail.filterRun.start, { filterId });
		await drainScheduler(t);
		await t.mutation(api.mail.filterRun.start, { filterId });
		await drainScheduler(t);

		await t.run(async (ctx) => {
			// One label, not two: the second sweep must not double what the first did.
			expect((await ctx.db.get(messageId))!.labelIds).toEqual([labelId]);
		});
	});

	it('moves matching mail into the rule’s target folder', async () => {
		const t = convexTest(schema, modules);
		const mailboxId = await seedMailbox(t);
		await seedFolder(t, mailboxId);
		const archiveId = await seedFolder(t, mailboxId, 'archive');
		const messageId = await seedMessage(t, mailboxId, { subject: 'Invoice 4471' });
		const filterId = await t.mutation(api.mail.filters.create, {
			mailboxId,
			name: 'Archive invoices',
			conditions: [{ field: 'subject', op: 'contains', value: 'invoice' }],
			actions: [{ type: 'moveToFolder', folderId: archiveId }],
		});

		await t.mutation(api.mail.filterRun.start, { filterId });
		await drainScheduler(t);

		await t.run(async (ctx) => {
			expect((await ctx.db.get(messageId))!.folderId).toBe(archiveId);
			// The shared move helper keeps both folders' counters honest.
			expect((await ctx.db.get(archiveId))!.totalCount).toBe(1);
		});
	});

	it.each(['personal', 'shared'] as const)(
		'leaves mail in Spam untouched in a %s mailbox',
		async (scope) => {
			const t = convexTest(schema, modules);
			const mailboxId = await seedMailbox(t, { scope });
			await seedFolder(t, mailboxId);
			const spamId = await seedFolder(t, mailboxId, 'spam');
			const archiveId = await seedFolder(t, mailboxId, 'archive');
			const hit = await seedMessage(t, mailboxId, { subject: 'Invoice 4471' });
			const spam = await seedMessage(t, mailboxId, { subject: 'Invoice overdue' });
			await t.run((ctx) => ctx.db.patch(spam, { folderId: spamId }));

			const filterId = await t.mutation(api.mail.filters.create, {
				mailboxId,
				name: 'File invoices',
				conditions: [{ field: 'subject', op: 'contains', value: 'Invoice' }],
				actions: [{ type: 'moveToFolder', folderId: archiveId }, { type: 'markRead' }],
			});
			await t.mutation(api.mail.filterRun.start, { filterId });
			await drainScheduler(t);

			const job = await t.query(api.mail.filterRun.status, { filterId });
			expect(job).toMatchObject({ status: 'completed', scannedCount: 2, matchedCount: 1 });
			await t.run(async (ctx) => {
				expect(await ctx.db.get(hit)).toMatchObject({ folderId: archiveId, flagSeen: true });
				expect(await ctx.db.get(spam)).toMatchObject({ folderId: spamId, flagSeen: false });
			});
		}
	);

	it('drops the run job when the filter is deleted', async () => {
		const t = convexTest(schema, modules);
		const mailboxId = await seedMailbox(t);
		await seedFolder(t, mailboxId);
		const filterId = await t.mutation(api.mail.filters.create, {
			mailboxId,
			name: 'x',
			conditions: [FROM_INES],
			actions: [{ type: 'markRead' }],
		});
		await t.mutation(api.mail.filterRun.start, { filterId });
		await drainScheduler(t);
		await t.mutation(api.mail.filters.remove, { filterId });

		await t.run(async (ctx) => {
			const jobs = await ctx.db.query('mailFilterRunJobs').collect();
			expect(jobs).toHaveLength(0);
		});
	});

	it('refuses a non-owner', async () => {
		const t = convexTest(schema, modules);
		const mailboxId = await seedMailbox(t, { userId: 'user-A' });
		const filterId = await t.mutation(api.mail.filters.create, {
			mailboxId,
			name: 'x',
			conditions: [FROM_INES],
			actions: [{ type: 'markRead' }],
		});
		sessionMocks.userId = 'user-B';
		sessionMocks.role = 'editor';
		await expect(t.mutation(api.mail.filterRun.start, { filterId })).rejects.toThrow();
	});
});

/** The page, the action and the page again, without the eleven-minute fallback. */
async function runToEnd(t: TestConvex<typeof schema>, filterId: Id<'mailFilters'>) {
	vi.useFakeTimers();
	await t.mutation(api.mail.filterRun.start, { filterId });
	for (const _step of ['page', 'action', 'page']) {
		vi.advanceTimersByTime(1);
		await t.finishInProgressScheduledFunctions();
	}
	vi.clearAllTimers();
}

describe('running a header filter over existing mail', () => {
	it.each(['contains', 'notContains'] as const)('reads the headers for "%s"', async (op) => {
		const t = convexTest(schema, modules);
		const mailboxId = await seedMailbox(t);
		await seedFolder(t, mailboxId);
		const seed = async (raw: string) => {
			const id = await seedMessage(t, mailboxId, {});
			await t.run(async (ctx) =>
				ctx.db.patch(id, { rawStorageId: await ctx.storage.store(new Blob([raw])) })
			);
			return id;
		};
		const news = await seed('List-Id: <news.example.com>\r\n\r\nhello');
		const other = await seed('Subject: Hi\r\n\r\nList-Id: news');
		const unreadable = await seed('List-Id: <news.example.com>\r\n\r\n');
		await t.run(async (ctx) => ctx.storage.delete((await ctx.db.get(unreadable))!.rawStorageId));
		const filterId = await t.mutation(api.mail.filters.create, {
			mailboxId,
			name: 'news',
			conditions: [{ field: 'header', headerName: 'List-Id', op, value: 'news' }],
			actions: [{ type: 'markFlagged' }],
		});
		await runToEnd(t, filterId);
		const flagged = await t.run(async (ctx) =>
			(await ctx.db.query('mailMessages').collect()).filter((m) => m.flagFlagged).map((m) => m._id)
		);
		expect(flagged).toEqual([op === 'contains' ? news : other]);
		expect(await t.query(api.mail.filterRun.status, { filterId })).toMatchObject({
			status: 'completed',
			scannedCount: 3,
		});
	});
});

describe('running a body filter over mail with long bodies', () => {
	async function setup(op: 'contains' | 'notContains') {
		const t = convexTest(schema, modules);
		const mailboxId = await seedMailbox(t);
		await seedFolder(t, mailboxId);
		const short = await seedMessage(t, mailboxId, { textBodyInline: 'the invoice' });
		const long = await seedLongMessage(t, mailboxId, 'the invoice');
		const other = await seedLongMessage(t, mailboxId, 'a poem');
		const filterId = await t.mutation(api.mail.filters.create, {
			mailboxId,
			name: 'invoices',
			conditions: [{ field: 'body', op, value: 'invoice' }],
			actions: [{ type: 'markFlagged' }],
		});
		const flagged = () =>
			t.run(async (ctx) => {
				const rows = await ctx.db.query('mailMessages').collect();
				return rows.filter((m) => m.flagFlagged).map((m) => m._id);
			});
		const job = () => t.query(api.mail.filterRun.status, { filterId });
		return { t, filterId, short, long, other, flagged, job };
	}

	it.each(['contains', 'notContains'] as const)('reads them for "%s"', async (op) => {
		const { t, filterId, short, long, other, flagged, job } = await setup(op);
		await runToEnd(t, filterId);
		const wanted = op === 'contains' ? [short, long] : [other];
		expect(await flagged()).toEqual(wanted);
		expect(await job()).toMatchObject({
			status: 'completed',
			scannedCount: 3,
			matchedCount: wanted.length,
		});
	});

	it('does not take a hit in the snippet for one in the body', async () => {
		const { t, filterId, short, other, flagged } = await setup('contains');
		await t.run(async (ctx) => {
			await ctx.db.patch(other, { snippet: 'refund' });
			await ctx.db.patch(short, { snippet: 'refund' });
			await ctx.db.patch(filterId, {
				conditions: [{ field: 'body', op: 'matches', value: '\\brefund\\b' }],
			});
		});
		await runToEnd(t, filterId);
		expect(await flagged()).toEqual([]);
	});

	it('goes on past a body that cannot be read', async () => {
		const { t, filterId, long, other, flagged, job } = await setup('notContains');
		await t.run(async (ctx) => {
			await ctx.storage.delete((await ctx.db.get(long))!.textBodyStorageId!);
		});
		await runToEnd(t, filterId);
		expect(await flagged()).toEqual([other]);
		expect(await job()).toMatchObject({ status: 'completed', matchedCount: 1 });
	});

	it('reads a message that joined the page after the answers', async () => {
		const { t, filterId, short, long, other, flagged, job } = await setup('contains');
		vi.useFakeTimers();
		await t.mutation(api.mail.filterRun.start, { filterId });
		const { startedAt } = (await job())!;
		const [filter] = await t.run((ctx) => ctx.db.query('mailFilters').collect());
		await t.mutation(internal.mail.filterRun.runBatch, {
			filterId,
			longBodies: {
				startedAt,
				cursor: null,
				filterUpdatedAt: filter!.updatedAt,
				read: [other],
				matched: [],
			},
		});
		expect(await flagged()).toEqual([]);
		for (const _step of ['action', 'page']) {
			vi.advanceTimersByTime(1);
			await t.finishInProgressScheduledFunctions();
		}
		expect(await flagged()).toEqual([short, long]);
		vi.clearAllTimers();
	});

	it('finishes the page without them when the action never answers', async () => {
		vi.useFakeTimers();
		const { t, filterId, short, long, other, flagged, job } = await setup('contains');
		await t.mutation(api.mail.filterRun.start, { filterId });
		await t.mutation(internal.mail.filterRun.runBatch, { filterId });
		const { startedAt } = (await job())!;
		const [filter] = await t.run((ctx) => ctx.db.query('mailFilters').collect());
		const answer = {
			startedAt,
			cursor: null,
			filterUpdatedAt: filter!.updatedAt,
			read: [long, other],
			matched: [],
		};
		const waiting = await t.run((ctx) => ctx.db.system.query('_scheduled_functions').collect());
		expect(waiting.map((scheduled) => scheduled.args[0])).toContainEqual({
			filterId,
			longBodies: answer,
		});
		expect(await flagged()).toEqual([]);
		await t.mutation(internal.mail.filterRun.runBatch, { filterId, longBodies: answer });
		expect(await flagged()).toEqual([short]);
		expect(await job()).toMatchObject({ status: 'completed' });
		vi.clearAllTimers();
	});

	it('takes no answers of another run or of the filter before an edit', async () => {
		vi.useFakeTimers();
		const { t, filterId, long, flagged, job } = await setup('contains');
		await t.mutation(api.mail.filterRun.start, { filterId });
		const { startedAt } = (await job())!;
		const [filter] = await t.run((ctx) => ctx.db.query('mailFilters').collect());
		const answer = {
			startedAt,
			cursor: null,
			filterUpdatedAt: filter!.updatedAt,
			read: [long],
			matched: [long],
		};
		for (const stale of [
			{ ...answer, startedAt: startedAt - 1 },
			{ ...answer, filterUpdatedAt: filter!.updatedAt - 1 },
		]) {
			await t.mutation(internal.mail.filterRun.runBatch, { filterId, longBodies: stale });
			expect(await flagged()).toEqual([]);
			expect(await job()).toMatchObject({ status: 'running', scannedCount: 0 });
		}
		vi.clearAllTimers();
	});
});

describe('running a never-spam filter over existing mail', () => {
	const PROVEN = {
		spamVerdict: 'spam' as const,
		dmarcResult: 'pass',
		dkimResult: 'pass',
		dkimSigningDomain: 'shop.example',
	};

	async function seedSpam(t: TestConvex<typeof schema>) {
		const mailboxId = await seedMailbox(t);
		const inboxId = await seedFolder(t, mailboxId);
		const spamId = await seedFolder(t, mailboxId, 'spam');
		const add = async (patch: Partial<Doc<'mailMessages'>>, fromAddress = 'news@shop.example') => {
			const id = await seedMessage(t, mailboxId, { subject: 'Offer', fromAddress, role: 'spam' });
			await t.run((ctx) => ctx.db.patch(id, { ...PROVEN, ...patch }));
			return id;
		};
		const run = async () => {
			const filterId = await t.mutation(api.mail.filters.create, {
				mailboxId,
				name: 'shop',
				conditions: [{ field: 'from', op: 'domainIs', value: 'shop.example' }],
				actions: [{ type: 'neverSpam' }],
			});
			await t.mutation(api.mail.filterRun.start, { filterId });
			await drainScheduler(t);
		};
		const read = (id: Id<'mailMessages'>) => t.run(async (ctx) => (await ctx.db.get(id))!);
		return { mailboxId, inboxId, spamId, add, run, read };
	}

	it('brings back what it would have let through, and nothing else', async () => {
		const t = convexTest(schema, modules);
		const { inboxId, spamId, add, run, read } = await seedSpam(t);
		const wanted = await add({});
		const held = [
			await add({ dmarcResult: 'fail' }),
			await add({ dkimSigningDomain: 'evil.example' }),
			await add({ virusVerdict: 'infected' }),
			await add({ spamVerdict: 'quarantine' }),
			await add({ isAttachmentRefused: true }),
			await add({}, 'news@notshop.example'),
		];
		await run();
		expect(await read(wanted)).toMatchObject({ folderId: inboxId, spamVerdict: 'ham' });
		for (const id of held) expect((await read(id)).folderId).toBe(spamId);
	});

	it('leaves the mail of a blocked address in Spam', async () => {
		const t = convexTest(schema, modules);
		const { mailboxId, spamId, add, run, read } = await seedSpam(t);
		const blocked = await add({});
		await t.mutation(api.mail.filters.create, {
			mailboxId,
			name: 'block',
			conditions: [{ field: 'from', op: 'contains', value: 'news@shop.example' }],
			actions: [{ type: 'moveToFolder', folderId: spamId }],
		});
		await run();
		expect((await read(blocked)).folderId).toBe(spamId);
	});
});
