import { convexTest } from 'convex-test';
import { describe, it, expect, vi } from 'vitest';
import schema from '../schema';
import { api } from '../_generated/api';
import { requireOrgPermission } from '../lib/sessionOrganization';
import { auditLogListQuery, listActiveAuditUsers } from '../auditActions/logs';
import type { QueryCtx } from '../_generated/server';
import { countingDb, recordingDb, type IndexSeek, type SourceReads } from './indexRecorder.testlib';

/**
 * Read-path coverage for the audit-log operator surface
 * (auditActions/logs.list / get / getStats / getActiveUsers). The write path (the
 * recordAuditLog chokepoint) is exercised across ~22 integration suites, but
 * these four permission-gated queries — ordering, filtering, cursor pagination,
 * the userProfile join, and the organization:manage gate — had no direct test.
 */

vi.mock('../lib/sessionOrganization', async () => {
	const actual = await vi.importActual('../lib/sessionOrganization');
	return {
		...actual,
		requireOrgMember: vi.fn().mockResolvedValue({ userId: 'admin-1', role: 'owner' }),
		isActiveOrgMember: vi.fn().mockResolvedValue(true),
		getUserIdFromSession: vi.fn().mockResolvedValue('admin-1'),
		getMutationContext: vi.fn().mockResolvedValue({ userId: 'admin-1', role: 'owner' }),
		requireOrgPermission: vi.fn().mockResolvedValue({ userId: 'admin-1', role: 'owner' }),
		getBetterAuthSessionWithRole: vi.fn().mockResolvedValue({
			userId: 'admin-1',
			activeOrganizationId: 'tenant-a',
			role: 'owner',
		}),
	};
});

const modules = import.meta.glob('../**/*.*s');

const BASE = 1_700_000_000_000;

/** Seed audit rows + a userProfile for the actor. Returns the actor id. */
async function seed(t: ReturnType<typeof convexTest>) {
	return await t.run(async (ctx) => {
		await ctx.db.insert('userProfiles', {
			authUserId: 'admin-1',
			email: 'admin@example.com',
			name: 'Admin One',
			createdAt: BASE,
			updatedAt: BASE,
		});
		// Three rows, ascending createdAt; mixed action/resource.
		await ctx.db.insert('auditLogs', {
			userId: 'admin-1',
			action: 'campaign.created',
			resource: 'campaign',
			createdAt: BASE + 1000,
		});
		await ctx.db.insert('auditLogs', {
			userId: 'admin-1',
			action: 'campaign.sent',
			resource: 'campaign',
			createdAt: BASE + 2000,
		});
		await ctx.db.insert('auditLogs', {
			userId: 'other-user',
			action: 'settings.updated',
			resource: 'settings',
			createdAt: BASE + 3000,
		});
	});
}

describe('auditActions/logs.list', () => {
	it('returns rows newest-first and joins the actor profile', async () => {
		const t = convexTest(schema, modules);
		await seed(t);

		const res = await t.query(api.auditActions.logs.list, {});
		expect(res.logs).toHaveLength(3);
		expect(res.logs[0]!.action).toBe('settings.updated'); // newest
		expect(res.logs[2]!.action).toBe('campaign.created'); // oldest
		const adminRow = res.logs.find((l) => l.userId === 'admin-1');
		expect(adminRow!.userProfile?.name).toBe('Admin One');
		// A row whose actor has no profile joins to null, not a throw.
		const otherRow = res.logs.find((l) => l.userId === 'other-user');
		expect(otherRow!.userProfile).toBeNull();
	});

	it('filters by action, resource, and userId', async () => {
		const t = convexTest(schema, modules);
		await seed(t);

		expect(
			(await t.query(api.auditActions.logs.list, { action: 'campaign.sent' })).logs
		).toHaveLength(1);
		expect((await t.query(api.auditActions.logs.list, { resource: 'settings' })).logs).toHaveLength(
			1
		);
		expect((await t.query(api.auditActions.logs.list, { userId: 'admin-1' })).logs).toHaveLength(2);
	});

	it('filters by date range', async () => {
		const t = convexTest(schema, modules);
		await seed(t);

		const res = await t.query(api.auditActions.logs.list, {
			startDate: BASE + 1500,
			endDate: BASE + 2500,
		});
		expect(res.logs).toHaveLength(1);
		expect(res.logs[0]!.action).toBe('campaign.sent');
	});

	it('paginates via an opaque cursor', async () => {
		const t = convexTest(schema, modules);
		await seed(t);

		const first = await t.query(api.auditActions.logs.list, { limit: 2 });
		expect(first.logs).toHaveLength(2);
		expect(first.hasMore).toBe(true);
		expect(first.nextCursor).toBeTruthy();

		const second = await t.query(api.auditActions.logs.list, {
			limit: 2,
			cursor: first.nextCursor!,
		});
		expect(second.logs).toHaveLength(1);
		expect(second.hasMore).toBe(false);
		expect(second.nextCursor).toBeNull();
	});

	it('filters validated plugin attribution inside the active tenant and clamps page size', async () => {
		const t = convexTest(schema, modules);
		await seed(t);
		await t.run(async (ctx) => {
			for (const [organizationId, pluginId] of [
				['tenant-a', 'alpha'],
				['tenant-a', 'beta'],
				['tenant-b', 'alpha'],
			] as const) {
				await ctx.db.insert('auditLogs', {
					userId: 'admin-1',
					organizationId,
					pluginId,
					action: 'plugin.action_completed',
					resource: 'plugin',
					createdAt: BASE + 4000,
				});
			}
			for (let index = 0; index < 110; index++) {
				await ctx.db.insert('auditLogs', {
					userId: 'admin-1',
					organizationId: 'tenant-a',
					pluginId: 'alpha',
					action: 'plugin.action_completed',
					resource: 'plugin',
					createdAt: BASE + 5000 + index,
				});
			}
		});
		const result = await t.query(api.auditActions.logs.list, { pluginId: 'alpha', limit: 10_000 });
		expect(result.logs).toHaveLength(100);
		expect(
			result.logs.every((row) => row.organizationId === 'tenant-a' && row.pluginId === 'alpha')
		).toBe(true);
		await expect(t.query(api.auditActions.logs.list, { pluginId: '../secret' })).rejects.toThrow();
	});

	it('combines a userId or action filter with the date window and the other filters', async () => {
		const t = convexTest(schema, modules);
		await seed(t);

		const byUserInWindow = await t.query(api.auditActions.logs.list, {
			userId: 'admin-1',
			startDate: BASE + 1500,
		});
		expect(byUserInWindow.logs.map((l) => l.action)).toEqual(['campaign.sent']);

		const byActionInWindow = await t.query(api.auditActions.logs.list, {
			action: 'campaign.created',
			endDate: BASE + 500,
		});
		expect(byActionInWindow.logs).toEqual([]);

		const byBoth = await t.query(api.auditActions.logs.list, {
			userId: 'admin-1',
			action: 'campaign.created',
			resource: 'campaign',
		});
		expect(byBoth.logs.map((l) => l.createdAt)).toEqual([BASE + 1000]);

		// A row another tenant attributed stays out of the unfiltered-by-plugin paths.
		await t.run(async (ctx) => {
			await ctx.db.insert('auditLogs', {
				userId: 'admin-1',
				organizationId: 'tenant-b',
				action: 'campaign.sent',
				resource: 'campaign',
				createdAt: BASE + 2100,
			});
		});
		const tenantScoped = await t.query(api.auditActions.logs.list, { userId: 'admin-1' });
		expect(tenantScoped.logs.map((l) => l.createdAt)).toEqual([BASE + 2000, BASE + 1000]);
	});

	it('rejects a caller without organization:manage', async () => {
		const t = convexTest(schema, modules);
		await seed(t);
		vi.mocked(requireOrgPermission).mockRejectedValueOnce(new Error('forbidden'));
		await expect(t.query(api.auditActions.logs.list, {})).rejects.toThrow('forbidden');
	});
});

describe('auditActions/logs.getStats', () => {
	it('totals counts by action and resource within the range', async () => {
		const t = convexTest(schema, modules);
		await seed(t);

		const stats = await t.query(api.auditActions.logs.getStats, {
			startDate: BASE,
			endDate: BASE + 10_000,
		});
		expect(stats.total).toBe(3);
		expect(stats.byResource).toEqual({ campaign: 2, settings: 1 });
		expect(stats.byAction['campaign.created']).toBe(1);
		expect(stats.byAction['campaign.sent']).toBe(1);
		expect(stats.byAction['settings.updated']).toBe(1);
	});

	it('seeks only the active tenant plus legacy singleton rows', async () => {
		const t = convexTest(schema, modules);
		await t.run(async (ctx) => {
			for (const organizationId of ['tenant-a', 'tenant-b', undefined] as const) {
				await ctx.db.insert('auditLogs', {
					userId: 'admin-1',
					organizationId,
					action: 'settings.updated',
					resource: 'settings',
					createdAt: BASE,
				});
			}
		});

		const stats = await t.query(api.auditActions.logs.getStats, {
			startDate: BASE - 1,
			endDate: BASE + 1,
		});
		expect(stats.total).toBe(2);
	});
});

describe('auditActions/logs.getActiveUsers', () => {
	it('returns distinct actors that have a profile, paired with authUserId', async () => {
		const t = convexTest(schema, modules);
		// Seed recent rows so they fall inside the 90-day window.
		await t.run(async (ctx) => {
			await ctx.db.insert('userProfiles', {
				authUserId: 'admin-1',
				email: 'admin@example.com',
				name: 'Admin One',
				createdAt: Date.now(),
				updatedAt: Date.now(),
			});
			await ctx.db.insert('auditLogs', {
				userId: 'admin-1',
				action: 'campaign.created',
				resource: 'campaign',
				createdAt: Date.now(),
			});
			await ctx.db.insert('auditLogs', {
				userId: 'admin-1',
				action: 'campaign.sent',
				resource: 'campaign',
				createdAt: Date.now(),
			});
			// Actor without a profile — excluded from the dropdown list.
			await ctx.db.insert('auditLogs', {
				userId: 'ghost-user',
				action: 'settings.updated',
				resource: 'settings',
				createdAt: Date.now(),
			});
		});

		const users = await t.query(api.auditActions.logs.getActiveUsers, {});
		expect(users).toHaveLength(1);
		expect(users[0]!.authUserId).toBe('admin-1');
		expect(users[0]!.email).toBe('admin@example.com');
	});

	it('reads one entry per member, however long the log is, newest member first', async () => {
		const t = convexTest(schema, modules);
		const now = Date.now();
		await t.run(async (ctx) => {
			for (const authUserId of ['quiet', 'busy', 'stale', 'elsewhere']) {
				await ctx.db.insert('userProfiles', {
					authUserId,
					email: `${authUserId}@example.com`,
					name: authUserId,
					createdAt: now,
					updatedAt: now,
				});
			}
			const log = (userId: string, createdAt: number, organizationId = 'tenant-a') =>
				ctx.db.insert('auditLogs', {
					userId,
					organizationId,
					action: 'settings.updated',
					resource: 'settings',
					createdAt,
				});
			for (let i = 0; i < 200; i++) await log('busy', now - i);
			await log('quiet', now - 5_000);
			await log('stale', now - 200 * 24 * 60 * 60 * 1000);
			await log('elsewhere', now, 'tenant-b');
		});

		const reads: SourceReads = new Map();
		const users = await t.run((ctx) =>
			listActiveAuditUsers({ ...ctx, db: countingDb(ctx.db, reads) } as unknown as QueryCtx)
		);

		expect(users.map((user) => user.authUserId)).toEqual(['busy', 'quiet']);
		expect(reads.get('auditLogs:by_user_and_created_at')).toBe(2);
		expect([...reads.keys()].filter((source) => source.startsWith('auditLogs'))).toHaveLength(1);
	});
});

describe('auditLogListQuery index seeks (plan C10)', () => {
	async function seeksFor(
		args: Parameters<typeof auditLogListQuery>[1],
		pluginId?: string
	): Promise<{ seeks: IndexSeek[]; createdAts: number[] }> {
		const t = convexTest(schema, modules);
		await seed(t);
		return await t.run(async (ctx) => {
			const seeks: IndexSeek[] = [];
			const rows = await auditLogListQuery(
				{ db: recordingDb(ctx.db, seeks) },
				args,
				'tenant-a',
				pluginId
			).collect();
			return { seeks, createdAts: rows.map((row) => row.createdAt) };
		});
	}

	it('puts the date window in the createdAt range when nothing else is filtered', async () => {
		const { seeks, createdAts } = await seeksFor({ startDate: BASE + 1500, endDate: BASE + 2500 });
		expect(seeks).toEqual([
			{
				table: 'auditLogs',
				index: 'by_created_at',
				range: [
					['gte', 'createdAt', BASE + 1500],
					['lte', 'createdAt', BASE + 2500],
				],
			},
		]);
		expect(createdAts).toEqual([BASE + 2000]);
	});

	it('seeks the actor index for a userId filter, even alongside an action', async () => {
		const { seeks, createdAts } = await seeksFor({
			userId: 'admin-1',
			action: 'campaign.sent',
			startDate: BASE,
		});
		expect(seeks.map((s) => s.index)).toEqual(['by_user_and_created_at']);
		expect(seeks[0]!.range).toEqual([
			['eq', 'userId', 'admin-1'],
			['gte', 'createdAt', BASE],
			['lte', 'createdAt', Number.MAX_SAFE_INTEGER],
		]);
		expect(createdAts).toEqual([BASE + 2000]);
	});

	it('seeks the action index for an action filter', async () => {
		const { seeks, createdAts } = await seeksFor({ action: 'settings.updated' });
		expect(seeks.map((s) => s.index)).toEqual(['by_action_and_created_at']);
		expect(seeks[0]!.range[0]).toEqual(['eq', 'action', 'settings.updated']);
		expect(createdAts).toEqual([BASE + 3000]);
	});

	it('keeps the date window in the plugin index range', async () => {
		const { seeks } = await seeksFor({ endDate: BASE + 10 }, 'alpha');
		expect(seeks).toEqual([
			{
				table: 'auditLogs',
				index: 'by_organization_id_and_plugin_id_and_created_at',
				range: [
					['eq', 'organizationId', 'tenant-a'],
					['eq', 'pluginId', 'alpha'],
					['gte', 'createdAt', Number.MIN_SAFE_INTEGER],
					['lte', 'createdAt', BASE + 10],
				],
			},
		]);
	});
});
