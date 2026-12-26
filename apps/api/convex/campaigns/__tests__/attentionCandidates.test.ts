/**
 * `campaigns.organization.listAttentionCandidates` — the org-wide scan that
 * feeds the command center's "Needs attention" pill. It must return exactly the
 * campaigns in the four transient candidate statuses (scheduled / sending /
 * cancelled / pending_review) and never the high-volume browse states
 * (draft / sent), and it must project each row down to the light field set the
 * client classifier reads (no archived HTML over the live subscription).
 * The cancelled bucket is time-bounded: `cancelled` is terminal, so only the
 * stops touched inside the last 30 days are candidates (plan C10).
 */

import { convexTest } from 'convex-test';
import { describe, it, expect, vi } from 'vitest';
import schema from '../../schema';
import { api } from '../../_generated/api';
import { createTestCampaign, enableFeatures } from '../../__tests__/factories';
import { CANCELLED_ATTENTION_WINDOW_MS } from '../organization';

vi.mock('../../lib/sessionOrganization', async () => {
	const actual = await vi.importActual('../../lib/sessionOrganization');
	return {
		...actual,
		requireOrgMember: vi.fn().mockResolvedValue({ userId: 'test-user', role: 'owner' }),
		isActiveOrgMember: vi.fn().mockResolvedValue(true),
		getUserIdFromSession: vi.fn().mockResolvedValue('test-user'),
		getMutationContext: vi.fn().mockResolvedValue({ userId: 'test-user', role: 'owner' }),
	};
});

// Vite canonicalizes glob keys for files in this subtree: a sibling at
// convex/campaigns/X is keyed as '../X' rather than '../../campaigns/X'.
// convex-test computes its lookup prefix from '../../_generated/...', so the
// canonicalized keys would never match. Re-prefix the canonicalized half.
const allModules = import.meta.glob('../../**/*.*s');
const modules = Object.fromEntries(
	Object.entries(allModules).map(([key, val]) => {
		if (key.startsWith('../') && !key.startsWith('../../')) {
			return ['../../campaigns/' + key.slice(3), val];
		}
		return [key, val];
	})
);

describe('campaigns.organization.listAttentionCandidates', () => {
	it('returns exactly the four candidate statuses and excludes draft/sent', async () => {
		const t = convexTest(schema, modules);
		await enableFeatures(t, ['campaigns']);

		await t.run(async (ctx) => {
			for (const status of [
				'draft',
				'scheduled',
				'sending',
				'sent',
				'cancelled',
				'pending_review',
			] as const) {
				await ctx.db.insert(
					'campaigns',
					createTestCampaign({ name: `${status} campaign`, status })
				);
			}
		});

		const candidates = await t.query(api.campaigns.organization.listAttentionCandidates, {});

		const statuses = candidates.map((c) => c.status).sort();
		expect(statuses).toEqual(['cancelled', 'pending_review', 'scheduled', 'sending']);
		expect(statuses).not.toContain('draft');
		expect(statuses).not.toContain('sent');
	});

	it('projects each row to the light field set (no archived HTML payload)', async () => {
		const t = convexTest(schema, modules);
		await enableFeatures(t, ['campaigns']);

		await t.run(async (ctx) => {
			await ctx.db.insert(
				'campaigns',
				createTestCampaign({
					name: 'Heavy cancelled',
					status: 'cancelled',
					archiveHtmlContent: '<html>a very large archived body</html>',
					// Every OPTIONAL projected field is populated: Convex strips
					// `undefined` fields from returned rows, so the exact-shape
					// assertion below can only observe all 19 keys when the stored
					// row defines all 19. Fixed values keep the test deterministic.
					scheduledAt: 1_700_000_000_000,
					sentAt: 1_700_000_100_000,
					abTestStatus: 'winner_selected' as const,
					abWinner: 'A' as const,
					contentBlockReason: 'flagged during pre-send content scan',
					sendPause: { reason: 'complaints', pausedAt: 1, sent: 1000, count: 5 } as const,
					sendCancel: { cancelledAt: 1, cancelledBy: 'user_1' },
					abVariantBSent: 10,
					abVariantBOpened: 4,
				})
			);
		});

		const candidates = await t.query(api.campaigns.organization.listAttentionCandidates, {});
		expect(candidates).toHaveLength(1);
		const row = candidates[0]!;
		expect(row.name).toBe('Heavy cancelled');
		// Exact-shape assertion: the row carries precisely the projected field
		// set — no more (so no heavy `archiveHtmlContent` / `audience` /
		// `abTestConfig` payload crosses the wire) and no less. Any leaked or
		// dropped field fails here, unlike a handful of `in` checks that pass
		// vacuously when the factory omits the field to begin with.
		const expectedProjectedFields = [
			'_id',
			'name',
			'subject',
			'status',
			'scheduledAt',
			'sentAt',
			'isABTest',
			'abTestStatus',
			'abWinner',
			'contentBlockReason',
			'sendPause',
			'sendCancel',
			'updatedAt',
			'statsSent',
			'statsDelivered',
			'statsOpened',
			'statsClicked',
			'abVariantBSent',
			'abVariantBOpened',
		];
		expect(Object.keys(row).sort()).toEqual([...expectedProjectedFields].sort());
	});

	it('only returns cancelled campaigns touched inside the 30-day window', async () => {
		const t = convexTest(schema, modules);
		await enableFeatures(t, ['campaigns']);
		const DAY = 24 * 60 * 60 * 1000;
		const now = Date.now();

		await t.run(async (ctx) => {
			for (const [name, status, ageDays] of [
				['recent stop', 'cancelled', 2],
				['old stop', 'cancelled', 45],
				// The window is the cancelled bucket's alone: an old review hold or
				// a long-scheduled send still needs a human.
				['old review', 'pending_review', 45],
				['old schedule', 'scheduled', 45],
			] as const) {
				await ctx.db.insert(
					'campaigns',
					createTestCampaign({ name, status, updatedAt: now - ageDays * DAY })
				);
			}
		});

		const candidates = await t.query(api.campaigns.organization.listAttentionCandidates, {});
		expect(candidates.map((c) => c.name).sort()).toEqual([
			'old review',
			'old schedule',
			'recent stop',
		]);
		expect(CANCELLED_ATTENTION_WINDOW_MS).toBe(30 * DAY);
	});

	// A scheduled start the start gate gave up on puts the campaign back to
	// draft with the reason stored on it. That draft is waiting on a person,
	// so it is a candidate; an ordinary draft is not, and neither is one in
	// Recently deleted.
	it('returns a draft whose scheduled start was refused, with the stored refusal', async () => {
		const t = convexTest(schema, modules);
		await enableFeatures(t, ['campaigns']);
		const refusal = {
			reason: 'mail_server_not_ready',
			messageKey: 'shared.campaignRefusal.mailServerNotReady',
			message: 'The mail server cannot deliver.',
			scheduledAt: 1_700_000_000_000,
			refusedAt: 1_700_000_600_000,
		};

		await t.run(async (ctx) => {
			await ctx.db.insert(
				'campaigns',
				createTestCampaign({ name: 'plain draft', status: 'draft' })
			);
			await ctx.db.insert(
				'campaigns',
				createTestCampaign({ name: 'refused draft', status: 'draft', startRefusal: refusal })
			);
			await ctx.db.insert(
				'campaigns',
				createTestCampaign({
					name: 'deleted refused draft',
					status: 'draft',
					startRefusal: refusal,
					deletedAt: 1_700_000_700_000,
				})
			);
		});

		const candidates = await t.query(api.campaigns.organization.listAttentionCandidates, {});
		expect(candidates).toEqual([
			expect.objectContaining({ name: 'refused draft', status: 'draft', startRefusal: refusal }),
		]);
	});

	it('returns an empty list when nothing sits in a candidate status', async () => {
		const t = convexTest(schema, modules);
		await enableFeatures(t, ['campaigns']);

		await t.run(async (ctx) => {
			await ctx.db.insert('campaigns', createTestCampaign({ status: 'draft' }));
			await ctx.db.insert('campaigns', createTestCampaign({ status: 'sent' }));
		});

		const candidates = await t.query(api.campaigns.organization.listAttentionCandidates, {});
		expect(candidates).toEqual([]);
	});
});
