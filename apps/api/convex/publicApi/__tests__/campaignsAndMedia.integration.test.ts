/** `/api/v1/campaigns` and `/api/v1/media` through the real router and key gate. */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as sessionOrganization from '../../lib/sessionOrganization';
import type { Id } from '../../_generated/dataModel';
import { createTestTopic, enableFeatures } from '../../__tests__/factories';
import { image, refusal, request, seedKey, setupTest, success, type T } from './helpers.testlib';

const CAMPAIGN_SCOPES = ['campaigns:read', 'campaigns:write'];
const MEDIA_SCOPES = ['media:read', 'media:write', 'templates:write'];

/** The smallest file whose first bytes are a PNG's. */
const PNG = btoa(String.fromCharCode(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13));

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['setTimeout'] });
	vi.spyOn(sessionOrganization, 'getSingletonOrganizationId').mockResolvedValue('org');
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

async function campaignTest() {
	const t = setupTest();
	await enableFeatures(t, ['campaigns']);
	await t.run((ctx) =>
		ctx.db.insert('campaignSenders', {
			email: 'news@example.com',
			isEnabled: true,
			isDefault: true,
			createdBy: 'user',
			createdAt: 1,
			updatedAt: 1,
		})
	);
	const topicId = await t.run((ctx) => ctx.db.insert('topics', createTestTopic() as never));
	return { t, topicId, ...(await seedKey(t, CAMPAIGN_SCOPES)) };
}

describe('campaigns', () => {
	it('drafts, reads, changes, clears and deletes a campaign', async () => {
		const { t, key, topicId } = await campaignTest();
		const created = await request(t, key, 'POST', '/api/v1/campaigns', {
			name: 'Spring sale',
			subject: 'Our spring sale',
			fromEmail: 'news@example.com',
			audience: { kind: 'topic', topicId },
		});
		const campaign = await success('createCampaign', created);
		expect(campaign).toMatchObject({
			status: 'draft',
			fromEmail: 'news@example.com',
			audience: { kind: 'topic', topicId },
			scheduledAt: null,
		});
		const path = `/api/v1/campaigns/${campaign.id}`;
		expect(await success('getCampaign', await request(t, key, 'GET', path))).toEqual(campaign);

		const changed = await success(
			'updateCampaign',
			await request(t, key, 'PUT', path, { subject: null, replyTo: 'help@example.com' })
		);
		expect(changed).toMatchObject({
			name: 'Spring sale',
			subject: null,
			replyTo: 'help@example.com',
			fromEmail: 'news@example.com',
		});

		expect(changed.pause).toBeNull();
		expect(changed.restCancelled).toBeNull();
		await t.run((ctx) =>
			ctx.db.patch(campaign.id as Id<'campaigns'>, {
				status: 'sending',
				sendPause: { reason: 'complaints', pausedAt: Date.UTC(2027, 0, 4), sent: 1000, count: 5 },
			})
		);
		expect(await success('getCampaign', await request(t, key, 'GET', path))).toMatchObject({
			status: 'sending',
			pause: { reason: 'complaints', pausedAt: '2027-01-04T00:00:00.000Z', sent: 1000, count: 5 },
		});
		await t.run((ctx) =>
			ctx.db.patch(campaign.id as Id<'campaigns'>, {
				status: 'sent',
				sendPause: undefined,
				statsCancelled: 40,
				sendCancel: {
					cancelledAt: Date.UTC(2027, 0, 5),
					cancelledBy: 'test-user',
					unreached: 960,
				},
			})
		);
		expect(await success('getCampaign', await request(t, key, 'GET', path))).toMatchObject({
			status: 'sent',
			pause: null,
			restCancelled: { cancelledAt: '2027-01-05T00:00:00.000Z', notSent: 1000 },
		});
		await t.run((ctx) =>
			ctx.db.patch(campaign.id as Id<'campaigns'>, { status: 'draft', sendCancel: undefined })
		);

		await success('deleteCampaign', await request(t, key, 'DELETE', path));
		const list = await request(t, key, 'GET', '/api/v1/campaigns');
		expect(await success('listCampaigns', list)).toEqual([]);
	});

	it('takes back the body of a read, ignoring the fields a write does not have', async () => {
		const { t, key, topicId } = await campaignTest();
		const created = await request(t, key, 'POST', '/api/v1/campaigns', {
			name: 'Spring sale',
			audience: { kind: 'topic', topicId, note: 'x' },
			unknown: 1,
		});
		const campaign = await success('createCampaign', created);
		const path = `/api/v1/campaigns/${campaign.id}`;
		const written = await success('updateCampaign', await request(t, key, 'PUT', path, campaign));
		expect({ ...written, updatedAt: campaign.updatedAt }).toEqual(campaign);
	});

	it('refuses a sender the workspace does not allow, and stores nothing', async () => {
		const { t, key } = await campaignTest();
		const res = await request(t, key, 'POST', '/api/v1/campaigns', {
			name: 'Spoof',
			fromEmail: 'ceo@example.org',
		});
		await refusal('createCampaign', res, 403, 'sender_not_allowed');
		expect(await t.run((ctx) => ctx.db.query('campaigns').collect())).toEqual([]);
	});

	it('names an audience or template that does not exist', async () => {
		const { t, key } = await campaignTest();
		for (const [field, body] of [
			['audience.topicId', { audience: { kind: 'topic', topicId: 'nope' } }],
			['audience.segmentId', { audience: { kind: 'segment', segmentId: 'nope' } }],
			['templateId', { templateId: 'nope' }],
		] as const) {
			const res = await request(t, key, 'POST', '/api/v1/campaigns', { name: 'A', ...body });
			expect(res.status).toBe(400);
			expect((await res.json()).error.data.field).toBe(field);
		}
	});

	it.each(['scheduled', 'sending', 'sent'] as const)(
		'leaves a %s campaign alone',
		async (status) => {
			const { t, key } = await campaignTest();
			const { id } = await success(
				'createCampaign',
				await request(t, key, 'POST', '/api/v1/campaigns', { name: 'Live' })
			);
			await t.run((ctx) => ctx.db.patch(id as Id<'campaigns'>, { status }));
			const path = `/api/v1/campaigns/${id}`;
			await refusal(
				'updateCampaign',
				await request(t, key, 'PUT', path, { name: 'Changed' }),
				422,
				'campaign_not_draft'
			);
			await refusal(
				'deleteCampaign',
				await request(t, key, 'DELETE', path),
				422,
				'campaign_not_draft'
			);
			const row = await t.run((ctx) => ctx.db.get(id as Id<'campaigns'>));
			expect(row).toMatchObject({ name: 'Live', status });
		}
	);

	it('answers feature_disabled while campaigns are off', async () => {
		const t = setupTest();
		await enableFeatures(t, []);
		await t.run(async (ctx) => {
			const settings = await ctx.db.query('instanceSettings').first();
			if (settings) await ctx.db.patch(settings._id, { featureFlags: { campaigns: false } });
		});
		const { key } = await seedKey(t, CAMPAIGN_SCOPES);
		const res = await request(t, key, 'GET', '/api/v1/campaigns');
		await refusal('listCampaigns', res, 403, 'feature_disabled');
	});
});

const upload = (t: T, key: string, body: Record<string, unknown> = {}) =>
	request(t, key, 'POST', '/api/v1/media', {
		filename: 'hero.png',
		contentType: 'image/png',
		contentBase64: PNG,
		...body,
	});

const blobs = (t: T) => t.run((ctx) => ctx.db.system.query('_storage').collect());

describe('media', () => {
	it('uploads an image, lists it and deletes it with its bytes', async () => {
		const t = setupTest();
		const { key } = await seedKey(t, MEDIA_SCOPES);
		const asset = await success('uploadMedia', await upload(t, key, { alt: 'A hero' }));
		expect(asset).toMatchObject({ filename: 'hero.png', size: 12, alt: 'A hero' });
		const list = await success('listMedia', await request(t, key, 'GET', '/api/v1/media'));
		expect(list).toEqual([asset]);
		await success('deleteMedia', await request(t, key, 'DELETE', `/api/v1/media/${asset.id}`));
		expect(await blobs(t)).toEqual([]);
	});

	it.each([
		['bytes of another type', { contentBase64: btoa('<script>alert(1)</script>') }],
		['text that is not base64', { contentBase64: 'not base64!' }],
		['a name of another type', { filename: 'hero.exe' }],
		['a name with a path', { filename: '../hero.png' }],
	])('refuses %s and stores nothing', async (_what, body) => {
		const t = setupTest();
		const { key } = await seedKey(t, MEDIA_SCOPES);
		await refusal('uploadMedia', await upload(t, key, body), 400, 'invalid_image');
		expect(await blobs(t)).toEqual([]);
	});

	it('refuses to delete an image a template shows by its address', async () => {
		const t = setupTest();
		const { key } = await seedKey(t, MEDIA_SCOPES);
		const asset = await success('uploadMedia', await upload(t, key));
		await success(
			'createTemplate',
			await request(t, key, 'POST', '/api/v1/templates', {
				name: 'With picture',
				blocks: [image('hero', asset.url)],
			})
		);
		const res = await request(t, key, 'DELETE', `/api/v1/media/${asset.id}`);
		await refusal('deleteMedia', res, 422, 'media_in_use');
	});

	it('neither lists nor deletes a chat attachment', async () => {
		const t = setupTest();
		const { key } = await seedKey(t, MEDIA_SCOPES);
		const asset = await success('uploadMedia', await upload(t, key));
		await t.run((ctx) =>
			ctx.db.patch(asset.id as Id<'mediaAssets'>, { tags: ['chat-attachment'] })
		);
		const list = await request(t, key, 'GET', '/api/v1/media');
		expect(await success('listMedia', list)).toEqual([]);
		expect((await request(t, key, 'DELETE', `/api/v1/media/${asset.id}`)).status).toBe(404);
	});
});
