/**
 * The "Outgoing mail" list: one status or all, both send tables, for owners and
 * admins only, without previews, erased rows or stored data variables.
 */

import { describe, expect, it } from 'vitest';
import { api } from '../../_generated/api';
import { createTestEmailSend, createTestTransactionalEmail } from '../../__tests__/factories';
import {
	ADMIN,
	EDITOR,
	as,
	authzHarness,
	type Harness,
	type Seed,
} from '../../__tests__/queryAuthzFixtures';
import { OUTGOING_COUNT_CAP, OUTGOING_SCAN_CAP } from '../outgoing';

const NOW = 1_800_000_000_000;
const firstPage = { numItems: 25, cursor: null };

async function insertCampaignSend(t: Harness, seed: Seed, fields: Record<string, unknown>) {
	return await t.run((ctx) =>
		ctx.db.insert(
			'emailSends',
			createTestEmailSend({
				campaignId: seed.campaignId,
				contactId: seed.contactId,
				contactEmail: 'reader@example.com',
				...fields,
			})
		)
	);
}

async function insertSingleSend(t: Harness, fields: Record<string, unknown>) {
	return await t.run((ctx) =>
		ctx.db.insert('transactionalSends', {
			email: 'customer@example.com',
			status: 'queued',
			...fields,
		} as never)
	);
}

describe('listOutgoing', () => {
	it('lists campaign mail that has not left, with what it waits for', async () => {
		const { t, seed } = await authzHarness();
		const waiting = await insertCampaignSend(t, seed, {
			status: 'queued',
			firstAttemptAt: NOW,
			waiting: { reason: 'no_sending_ip', since: NOW, nextAttemptAt: NOW + 60_000 },
		});
		await insertCampaignSend(t, seed, { status: 'sent' });
		await insertCampaignSend(t, seed, { status: 'queued', deletedAt: NOW });

		const admin = as(t, seed, ADMIN);
		const queued = await admin.query(api.delivery.outgoing.listOutgoing, {
			source: 'campaign',
			status: 'queued',
			paginationOpts: firstPage,
		});
		expect(queued.page).toHaveLength(1);
		expect(queued.page[0]).toMatchObject({
			id: waiting,
			kind: 'campaign',
			recipient: 'reader@example.com',
			state: { stage: 'waiting', waiting: { reason: 'no_sending_ip' } },
			target: { kind: 'campaign', campaignId: seed.campaignId },
		});
		const all = await admin.query(api.delivery.outgoing.listOutgoing, {
			source: 'campaign',
			paginationOpts: firstPage,
		});
		expect(all.page.map((row) => row.state.stage)).toEqual(['sent', 'waiting']);
	});

	it('links a single email to what sent it and never returns its data variables', async () => {
		const { t, seed } = await authzHarness();
		const { transactionalEmailId, threadId, inboundMessageId } = await t.run(async (ctx) => {
			const emailId = await ctx.db.insert('transactionalEmails', createTestTransactionalEmail());
			const thread = await ctx.db.insert('conversationThreads', {
				subject: 'Refund',
				normalizedSubject: 'refund',
				contactIdentifier: 'customer@example.com',
				status: 'open',
				messageCount: 1,
				firstMessageAt: NOW,
				lastMessageAt: NOW,
				createdAt: NOW,
			});
			const message = await ctx.db.insert('inboundMessages', {
				messageId: '<refund@example.com>',
				from: 'customer@example.com',
				to: 'support@example.com',
				subject: 'Refund',
				threadId: thread,
				processingStatus: 'received',
				receivedAt: NOW,
			} as never);
			return { transactionalEmailId: emailId, threadId: thread, inboundMessageId: message };
		});
		await insertSingleSend(t, {
			kind: 'transactional',
			transactionalEmailId,
			dataVariables: { resetToken: 'secret-token' },
		});
		await insertSingleSend(t, { kind: 'automation', automationId: seed.automationId });
		await insertSingleSend(t, { kind: 'agent_reply', inboundMessageId, subject: 'Re: Refund' });
		await insertSingleSend(t, { kind: 'test' });

		const { page } = await as(t, seed, ADMIN).query(api.delivery.outgoing.listOutgoing, {
			source: 'single',
			paginationOpts: firstPage,
		});
		expect(page.map((row) => row.target)).toEqual([
			{ kind: 'inbox', threadId },
			{ kind: 'automation', automationId: seed.automationId },
			{ kind: 'transactional', transactionalEmailId },
		]);
		expect(JSON.stringify(page)).not.toContain('secret-token');
	});

	it('is refused to an editor', async () => {
		const { t, seed } = await authzHarness();
		const editor = as(t, seed, EDITOR);
		await expect(
			editor.query(api.delivery.outgoing.listOutgoing, {
				source: 'campaign',
				paginationOpts: firstPage,
			})
		).rejects.toThrow();
		await expect(
			editor.query(api.delivery.outgoing.outgoingSummary, { source: 'campaign' })
		).rejects.toThrow();
	});
});

describe('outgoingSummary', () => {
	it('counts each state and says when it stopped counting', async () => {
		const { t, seed } = await authzHarness();
		await t.run(async (ctx) => {
			for (let i = 0; i < OUTGOING_COUNT_CAP + 5; i += 1) {
				await ctx.db.insert('transactionalSends', {
					kind: 'automation',
					automationId: seed.automationId,
					email: 'customer@example.com',
					status: 'queued',
				});
			}
		});
		await insertSingleSend(t, { kind: 'automation', status: 'failed' });
		await insertSingleSend(t, { kind: 'test', status: 'failed' });

		expect(
			await as(t, seed, ADMIN).query(api.delivery.outgoing.outgoingSummary, { source: 'single' })
		).toEqual({
			queued: { count: OUTGOING_COUNT_CAP - 1, isCapped: true },
			failed: { count: 1, isCapped: false },
			bounced: { count: 0, isCapped: false },
		});
	});

	async function insertMany(t: Harness, kinds: readonly ('agent_reply' | 'test')[]) {
		await t.run(async (ctx) => {
			for (const kind of kinds) {
				await ctx.db.insert('transactionalSends', {
					kind,
					email: 'customer@example.com',
					status: 'queued',
				} as never);
			}
		});
	}

	it('does not claim more emails for a preview behind the last one it counts', async () => {
		const { t, seed } = await authzHarness();
		const real = Array.from({ length: OUTGOING_COUNT_CAP - 1 }, () => 'agent_reply' as const);
		await insertMany(t, ['test', ...real]);
		const summary = await as(t, seed, ADMIN).query(api.delivery.outgoing.outgoingSummary, {
			source: 'single',
		});
		expect(summary.queued).toEqual({ count: OUTGOING_COUNT_CAP - 1, isCapped: false });
	});

	it('stops reading when most rows are previews', async () => {
		const { t, seed } = await authzHarness();
		// The real one is the oldest, behind more previews than one count reads.
		await insertMany(t, [
			'agent_reply',
			...Array.from({ length: OUTGOING_SCAN_CAP }, () => 'test' as const),
		]);
		const summary = await as(t, seed, ADMIN).query(api.delivery.outgoing.outgoingSummary, {
			source: 'single',
		});
		expect(summary.queued).toEqual({ count: 0, isCapped: true });
	});
});
