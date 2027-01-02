import { convexTest, type TestConvex } from 'convex-test';
import type { FunctionReturnType } from 'convex/server';
import { describe, it, expect, vi } from 'vitest';
import schema from '../schema';
import { api } from '../_generated/api';
import { createTestContact } from './factories';
import type { Doc, Id } from '../_generated/dataModel';

vi.mock('../lib/sessionOrganization', async () => {
	const actual = await vi.importActual('../lib/sessionOrganization');
	return {
		...actual,
		requireOrgMember: vi.fn().mockResolvedValue({ userId: 'test-user', role: 'owner' }),
		isActiveOrgMember: vi.fn().mockResolvedValue(true),
		getUserIdFromSession: vi.fn().mockResolvedValue('test-user'),
		getMutationContext: vi.fn().mockResolvedValue({ userId: 'test-user', role: 'owner' }),
		requireOrgPermission: vi.fn().mockResolvedValue({ userId: 'test-user', role: 'owner' }),
		requireAuthenticatedIdentity: vi.fn().mockResolvedValue({
			subject: 'test-user',
			issuer: 'test',
			tokenIdentifier: 'test|test-user',
		}),
	};
});

const modules = import.meta.glob('../**/*.*s');

/** The most elements Convex accepts in one array. `convex-test` does not enforce it. */
const CONVEX_ARRAY_LIMIT = 8_192;

async function insertContacts(
	t: TestConvex<typeof schema>,
	count: number,
	overrides: Partial<Doc<'contacts'>> = {}
): Promise<Id<'contacts'>[]> {
	return await t.run(async (ctx) => {
		const ids: Id<'contacts'>[] = [];
		for (let i = 0; i < count; i++) {
			const email = `c${i}@example.com`;
			ids.push(
				await ctx.db.insert(
					'contacts',
					createTestContact({
						email,
						searchableText: `${email} reader`,
						createdAt: i,
						...overrides,
					})
				)
			);
		}
		return ids;
	});
}

// ============ listAllIdsByOrganization ============

describe('contactsOrganization.listAllIdsByOrganization', () => {
	it('should return all contact IDs', async () => {
		const t = convexTest(schema, modules);
		let id1: Id<'contacts'>;
		let id2: Id<'contacts'>;

		await t.run(async (ctx) => {
			id1 = await ctx.db.insert(
				'contacts',
				createTestContact({
					email: 'ids1@example.com',
				})
			);
			id2 = await ctx.db.insert(
				'contacts',
				createTestContact({
					email: 'ids2@example.com',
				})
			);
		});

		const result = await t.query(api.contacts.organization.listAllIdsByOrganization, {});

		expect(result.ids).toHaveLength(2);
		expect(result.ids).toContain(id1!);
		expect(result.ids).toContain(id2!);
		expect(result.truncated).toBe(false);
	});

	it('stays within one Convex array and says that more contacts match', async () => {
		const t = convexTest(schema, modules);
		await insertContacts(t, CONVEX_ARRAY_LIMIT + 1);

		const result = await t.query(api.contacts.organization.listAllIdsByOrganization, {});

		expect(result.ids).toHaveLength(CONVEX_ARRAY_LIMIT);
		expect(result.truncated).toBe(true);
	});
});

// ============ listExportPage ============

/** Follow the export's cursor to the end. */
async function exportAll(t: TestConvex<typeof schema>, search?: string) {
	const emails: string[] = [];
	let pages = 0;
	let cursor: string | null = null;
	for (;;) {
		const result: FunctionReturnType<typeof api.contacts.organization.listExportPage> =
			await t.query(api.contacts.organization.listExportPage, {
				search,
				paginationOpts: { numItems: 500, cursor },
			});
		pages += 1;
		emails.push(...result.page.map((contact) => contact.email ?? ''));
		if (result.isDone) return { emails, pages };
		cursor = result.continueCursor;
	}
}

describe('contactsOrganization.listExportPage', () => {
	it('pages through every live contact', async () => {
		const t = convexTest(schema, modules);
		await insertContacts(t, 1_100);
		await insertContacts(t, 1, { email: 'gone@example.com', deletedAt: 1 });

		const { emails, pages } = await exportAll(t);

		expect(new Set(emails).size).toBe(1_100);
		expect(emails).not.toContain('gone@example.com');
		expect(pages).toBeGreaterThan(1);
	});

	it('answers a search from the index, in one page', async () => {
		const t = convexTest(schema, modules);
		await insertContacts(t, 600);
		await insertContacts(t, 1, {
			email: 'ada@lovelace.org',
			searchableText: 'ada@lovelace.org ada lovelace',
		});

		expect(await exportAll(t, ' Lovelace ')).toEqual({ emails: ['ada@lovelace.org'], pages: 1 });
	});

	it('returns every match of a search that the index cannot answer completely', async () => {
		const t = convexTest(schema, modules);
		await insertContacts(t, 1_100);
		await insertContacts(t, 1, {
			email: 'ada@lovelace.org',
			searchableText: 'ada@lovelace.org ada lovelace',
		});
		await insertContacts(t, 1, {
			email: 'gone@example.com',
			deletedAt: 1,
		});

		const { emails } = await exportAll(t, 'reader');

		expect(new Set(emails).size).toBe(1_100);
		expect(emails).toHaveLength(1_100);
		expect(emails.every((email) => email.startsWith('c'))).toBe(true);
	});
});

// ============ getForExport ============

describe('contactsOrganization.getForExport', () => {
	it('returns the live contacts of the selection', async () => {
		const t = convexTest(schema, modules);
		const [live] = await insertContacts(t, 2);
		const [erased] = await insertContacts(t, 1, { deletedAt: 1 });

		const rows = await t.query(api.contacts.organization.getForExport, {
			contactIds: [live!, erased!, live!],
		});

		expect(rows.map((row) => row._id)).toEqual([live]);
	});
});
