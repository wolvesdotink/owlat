/**
 * Mail that waits for a relay: the send completion records what for and since
 * when, and the delivery page and a campaign's report show it while it lasts.
 */
import { convexTest, type TestConvex } from 'convex-test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkId } from '@convex-dev/workpool';
import { api, internal } from '../../_generated/api';
import type { Id } from '../../_generated/dataModel';
import schema from '../../schema';
import {
	createTestCampaign,
	createTestContact,
	createTestEmailSend,
	createTestTransactionalEmail,
} from '../../__tests__/factories';
import { modules } from '../../__tests__/testModules';
import type { DeliveryHold } from '../workerOutcome';

vi.mock('../../lib/sessionOrganization', async () => ({
	...(await vi.importActual('../../lib/sessionOrganization')),
	requireOrgMember: vi.fn().mockResolvedValue({ userId: 'admin-1', role: 'owner' }),
	isActiveOrgMember: vi.fn().mockResolvedValue(true),
	requireOrgPermission: vi.fn().mockResolvedValue({ userId: 'admin-1', role: 'owner' }),
}));

const NOW = Date.UTC(2026, 10, 12, 9, 0);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(NOW);
});
afterEach(() => {
	vi.useRealTimers();
});

type Harness = TestConvex<typeof schema>;

async function setup(sentAt = NOW - HOUR) {
	const t = convexTest(schema, modules);
	const ids = await t.run(async (ctx) => {
		const campaignId = await ctx.db.insert(
			'campaigns',
			createTestCampaign({ status: 'sending', sentAt })
		);
		const contactId = await ctx.db.insert('contacts', createTestContact());
		const sendId = await ctx.db.insert(
			'emailSends',
			createTestEmailSend({
				campaignId,
				contactId,
				status: 'queued',
				providerMessageId: undefined,
			})
		);
		const transactionalEmailId = await ctx.db.insert(
			'transactionalEmails',
			createTestTransactionalEmail()
		);
		const receiptId = await ctx.db.insert('transactionalSends', {
			kind: 'transactional',
			transactionalEmailId,
			email: 'receipt@example.com',
			status: 'queued',
			queuedAt: NOW,
		});
		return { campaignId, sendId, receiptId };
	});
	return { t, ...ids };
}

/** The worker answers that this Send waits. */
async function hold(
	t: Harness,
	send:
		| { kind: 'campaign'; id: Id<'emailSends'> }
		| { kind: 'transactional'; id: Id<'transactionalSends'> },
	waitsFor: DeliveryHold,
	options: { retryAfterMs?: number; startedAt?: number; providerType?: string } = {}
) {
	const { retryAfterMs = HOUR, startedAt = Date.now(), providerType = 'ses' } = options;
	await t.mutation(internal.delivery.sendCompletion.completeSend, {
		workId: 'work-1' as WorkId,
		result: {
			kind: 'success',
			returnValue: {
				kind: 'deferred',
				deferralOrigin: 'local',
				hold: waitsFor,
				...(waitsFor.startsWith('relay_') ? { providerType } : {}),
				retryAfterMs,
				envelopeInput: {
					kind: 'transactional',
					to: 'recipient@example.com',
					from: 'sender@example.com',
					emailPurpose: 'transactional',
					template: { subject: 'Subject', htmlContent: '<p>Body</p>' },
				},
				retryState: { attempt: 1, startedAt, idempotencyKey: `send_${send.id}` },
			},
		},
		context: { sendRef: send },
	});
}

const summaryWaits = async (t: Harness) =>
	(await t.query(api.delivery.status.getTransportSummary, {})).relayWaits;
const campaignHold = (t: Harness, campaignId: Id<'campaigns'>) =>
	t.query(api.campaigns.sendHold.getCampaignSendHold, { campaignId });

describe('mail held for a relay', () => {
	it.each([
		{ waitsFor: 'relay_quota_used' as const, reason: 'quota' },
		{ waitsFor: 'relay_throttled' as const, reason: 'rate' },
		{ waitsFor: 'relay_unavailable' as const, reason: 'unavailable' },
		{ waitsFor: 'relay_account_paused' as const, reason: 'paused' },
	])('names what a $waitsFor Send waits for, and since when', async ({ waitsFor, reason }) => {
		const { t, campaignId, sendId } = await setup();
		await hold(t, { kind: 'campaign', id: sendId }, waitsFor);

		const wait = {
			provider: 'Amazon SES',
			reason,
			since: NOW,
			expiresAt: NOW + HOUR + 5 * MINUTE,
		};
		expect(await summaryWaits(t)).toEqual({ campaign: [wait], transactional: [] });
		expect(await campaignHold(t, campaignId)).toEqual({ kind: 'waiting', ...wait });
	});

	it('records nothing for a wait that is not about a relay', async () => {
		const { t, campaignId, sendId } = await setup();
		await hold(t, { kind: 'campaign', id: sendId }, 'mta_busy');
		expect(await summaryWaits(t)).toEqual({ campaign: [], transactional: [] });
		expect(await campaignHold(t, campaignId)).toBeNull();
	});

	it('keeps the start while mail goes on waiting, and starts over after a gap', async () => {
		const { t, sendId } = await setup();
		const send = { kind: 'campaign', id: sendId } as const;
		await hold(t, send, 'relay_quota_used');
		vi.setSystemTime(NOW + HOUR + MINUTE);
		await hold(t, send, 'relay_quota_used');
		expect((await summaryWaits(t)).campaign).toMatchObject([
			{ since: NOW, expiresAt: NOW + 2 * HOUR + 6 * MINUTE },
		]);

		vi.setSystemTime(NOW + 5 * HOUR);
		expect((await summaryWaits(t)).campaign).toEqual([]);
		await hold(t, send, 'relay_throttled', { retryAfterMs: MINUTE });
		expect((await summaryWaits(t)).campaign).toMatchObject([
			{ reason: 'rate', since: NOW + 5 * HOUR, expiresAt: NOW + 5 * HOUR + 6 * MINUTE },
		]);
	});

	it.each(['relay_throttled', 'relay_unavailable'] as const)(
		'still names the quota when a Send is held for less time as %s',
		async (shorter) => {
			const { t, sendId } = await setup();
			const send = { kind: 'campaign', id: sendId } as const;
			await hold(t, send, 'relay_quota_used');
			await hold(t, send, shorter, { retryAfterMs: MINUTE });
			expect((await summaryWaits(t)).campaign).toMatchObject([
				{ reason: 'quota', expiresAt: NOW + HOUR + 5 * MINUTE },
			]);
		}
	);

	it('names the rate once the quota is free again and the backlog goes out slowly', async () => {
		const { t, sendId } = await setup();
		const send = { kind: 'campaign', id: sendId } as const;
		await hold(t, send, 'relay_quota_used');
		vi.setSystemTime(NOW + HOUR + MINUTE);
		await hold(t, send, 'relay_throttled', { retryAfterMs: 10 * MINUTE });
		expect((await summaryWaits(t)).campaign).toMatchObject([
			{ reason: 'rate', since: NOW, expiresAt: NOW + HOUR + 16 * MINUTE },
		]);
	});

	it('writes one row however many Sends are held', async () => {
		const { t, sendId } = await setup();
		for (let i = 0; i < 5; i++) {
			await hold(t, { kind: 'campaign', id: sendId }, 'relay_quota_used');
		}
		expect(await t.run((ctx) => ctx.db.query('relayWaits').collect())).toHaveLength(1);
	});

	it('tells transactional mail and campaigns apart', async () => {
		const { t, campaignId, receiptId } = await setup();
		await hold(t, { kind: 'transactional', id: receiptId }, 'relay_quota_used');
		const waits = await summaryWaits(t);
		expect(waits.campaign).toEqual([]);
		expect(waits.transactional).toMatchObject([{ provider: 'Amazon SES', reason: 'quota' }]);
		expect(await campaignHold(t, campaignId)).toBeNull();
	});
});

describe('a campaign beside a relay wait', () => {
	it('waits no longer than it has been sending', async () => {
		const { t, campaignId, sendId } = await setup(NOW + 10 * MINUTE);
		await hold(t, { kind: 'campaign', id: sendId }, 'relay_quota_used');
		expect(await campaignHold(t, campaignId)).toMatchObject({ since: NOW + 10 * MINUTE });
	});

	it('shows nothing once its own mail has left', async () => {
		const { t, campaignId, sendId } = await setup();
		await hold(t, { kind: 'campaign', id: sendId }, 'relay_quota_used');
		await t.run((ctx) => ctx.db.patch(sendId, { status: 'sent', providerMessageId: 'm-1' }));
		expect(await campaignHold(t, campaignId)).toBeNull();
	});

	it('shows a pause first, because the mail would not leave without a resume', async () => {
		const { t, campaignId, sendId } = await setup();
		await hold(t, { kind: 'campaign', id: sendId }, 'relay_quota_used');
		await t.run((ctx) =>
			ctx.db.patch(campaignId, {
				sendPause: { reason: 'manual', pausedAt: NOW, sent: 0, count: 0 },
			})
		);
		expect(await campaignHold(t, campaignId)).toMatchObject({ kind: 'paused' });
	});
});
