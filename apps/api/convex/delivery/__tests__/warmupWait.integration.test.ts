/**
 * Campaign mail that waits at Owlat's own mail server while the server warms up:
 * the campaign report says whether it is spread over the day or waits for the next.
 */
import { convexTest } from 'convex-test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../_generated/api';
import type { Doc } from '../../_generated/dataModel';
import schema from '../../schema';
import {
	createTestCampaign,
	createTestContact,
	createTestEmailSend,
} from '../../__tests__/factories';
import { modules } from '../../__tests__/testModules';

vi.mock('../../lib/sessionOrganization', async () => ({
	...(await vi.importActual('../../lib/sessionOrganization')),
	requireOrgMember: vi.fn().mockResolvedValue({ userId: 'admin-1', role: 'owner' }),
	isActiveOrgMember: vi.fn().mockResolvedValue(true),
}));

const MINUTE = 60_000;
const NOON = Date.UTC(2026, 10, 12, 12, 0);

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(NOON);
});
afterEach(() => {
	vi.useRealTimers();
});

type WarmingIp = Doc<'warmingState'>['ips'][number];

/**
 * Of a cap of 1,000, campaigns get 800. The MTA lets 55 % of that go out by noon
 * (440), and 433 by a quarter of an hour earlier.
 */
const address = (row: Partial<WarmingIp> = {}): WarmingIp => ({
	ip: '192.0.2.10',
	phase: 'ramp',
	currentDay: 6,
	dailyCap: 1_000,
	sentToday: 440,
	bulkSentToday: 440,
	bounceRate: 0,
	deferralRate: 0,
	pool: 'campaign',
	active: true,
	...row,
});

async function reportedHold(
	options: {
		ips?: WarmingIp[];
		syncedAt?: number;
		send?: Partial<Doc<'emailSends'>>;
		campaign?: Partial<Doc<'campaigns'>>;
	} = {}
) {
	const t = convexTest(schema, modules);
	const campaignId = await t.run(async (ctx) => {
		const ips = options.ips ?? [address()];
		await ctx.db.insert('warmingState', {
			phase: 'ramp',
			totalDailyCap: 1_000,
			totalSentToday: 440,
			ipCount: ips.length,
			ips,
			syncedAt: options.syncedAt ?? NOON,
		});
		const id = await ctx.db.insert(
			'campaigns',
			createTestCampaign({ status: 'sending', sentAt: NOON - 60 * MINUTE, ...options.campaign })
		);
		const contactId = await ctx.db.insert('contacts', createTestContact());
		await ctx.db.insert(
			'emailSends',
			createTestEmailSend({
				campaignId: id,
				contactId,
				status: 'queued',
				providerMessageId: 'mta-1',
				...options.send,
			})
		);
		return id;
	});
	return await t.query(api.campaigns.sendHold.getCampaignSendHold, { campaignId });
}

describe('campaign mail at a mail server that is warming up', () => {
	it.each([
		['is at the curve of the day', { bulkSentToday: 440 }],
		['trails the curve by less than one wait', { bulkSentToday: 433 }],
	])('is spread over the day when the address %s', async (_when, row) => {
		expect(await reportedHold({ ips: [address(row)] })).toEqual({
			kind: 'warming',
			reason: 'pace',
		});
	});

	it.each([
		['campaigns have used their part', { sentToday: 800, bulkSentToday: 800 }],
		['all mail together has used the cap', { sentToday: 1_000, bulkSentToday: 300 }],
	])('waits for the next day when %s', async (_when, row) => {
		expect(await reportedHold({ ips: [address(row)] })).toEqual({
			kind: 'warming',
			reason: 'day_used',
		});
	});

	it('waits for the address that has room first', async () => {
		const used = address({ sentToday: 800, bulkSentToday: 800 });
		const paced = address({ ip: '192.0.2.11' });
		expect(await reportedHold({ ips: [used, paced] })).toMatchObject({ reason: 'pace' });
	});

	it('is not named from the counts of the day before', async () => {
		const midnight = Date.UTC(2026, 10, 13);
		vi.setSystemTime(midnight + MINUTE);
		const used = address({ sentToday: 800, bulkSentToday: 800 });
		expect(await reportedHold({ ips: [used], syncedAt: midnight - MINUTE })).toBeNull();
	});

	it.each([
		['the address has room now', { ips: [address({ bulkSentToday: 300 })] }],
		[
			'another address has room',
			{ ips: [address(), address({ ip: '192.0.2.11', bulkSentToday: 0 })] },
		],
		[
			'another address is warmed up',
			{ ips: [address(), address({ ip: '192.0.2.11', phase: 'graduated' })] },
		],
		['the mail server has not reported for a while', { syncedAt: NOON - 31 * MINUTE }],
		['no mail is at the mail server', { send: { providerMessageId: undefined } }],
		['its mail has left', { send: { status: 'sent' as const } }],
		['the campaign is over', { campaign: { status: 'sent' as const } }],
	])('is not named when %s', async (_when, options) => {
		expect(await reportedHold(options)).toBeNull();
	});
});
