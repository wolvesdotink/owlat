import { v } from 'convex/values';
import { components } from '../_generated/api';
import { internalQuery } from '../_generated/server';
import { adminQuery } from '../lib/authedFunctions';
import { requireOrgMember, requireOrgPermission } from '../lib/sessionOrganization';

/**
 * Internal organization-membership assertion backing the `authedAction` floor.
 *
 * Actions cannot touch the database directly, so the `authedAction` wrapper runs
 * this query — which inherits the action's authenticated identity through
 * `ctx.runQuery` — to enforce the SAME org-member floor that `authedQuery` and
 * `authedMutation` apply. Without it, an org-wide `authedAction` would be
 * reachable by any logged-in identity, including a self-registered non-member.
 *
 * Throws `unauthenticated` (no session) / `forbidden` (no active org or not a
 * member). Returns the org the floor resolved, which the action builder uses
 * only to attribute a failed invocation in its failure log
 * (`lib/functionLogging.ts`); the handler still gets no session.
 */
export const assertOrgMember = internalQuery({
	args: {},
	handler: async (ctx): Promise<{ organizationId: string }> => {
		const session = await requireOrgMember(ctx);
		return { organizationId: session.activeOrganizationId };
	},
});

/**
 * Internal owner/admin (`organization:manage`) assertion for `authedAction`
 * handlers that need an admin floor, not merely a member one. Same rationale as
 * `assertOrgMember`: a `'use node'` action cannot run `requireOrgPermission`
 * itself (it needs the db), so it inherits the action's identity through
 * `ctx.runQuery` here. Throws `forbidden` for non-admins; returns `null` on
 * success.
 */
export const assertOrgAdmin = internalQuery({
	args: {},
	handler: async (ctx): Promise<null> => {
		await requireOrgPermission(ctx, 'organization:manage');
		return null;
	},
});

/**
 * Public owner/admin (`organization:manage`) assertion for the Nitro gate
 * `requireOrgAdmin`, which guards the org-owner actions of the Settings ->
 * Delivery transport editor (validate and apply). The `adminQuery`
 * builder enforces the floor before the handler runs, so a clean `null` IS the
 * proof: it reads nothing and returns nothing. It exists so that gate no longer
 * borrows the authorization of an unrelated read model, whose permission could
 * be widened on its own.
 *
 * Throws `unauthenticated` (no session) / `forbidden` (not an owner or admin).
 */
export const assertOrganizationManage = adminQuery({
	args: {},
	returns: v.null(),
	handler: async () => null,
});

interface MemberRow {
	userId: string;
	role: string;
}

interface UserRow {
	_id: string;
	name: string;
	email: string;
}

/** The deployment allows 50 members (`auth/auth.ts` membershipLimit). */
const MEMBER_PAGE = 200;

/** The members of the workspace, for a caller that has to name one by user id. */
export const listMembers = adminQuery({
	args: {},
	handler: async (ctx, _args, session) => {
		const members = (await ctx.runQuery(components.betterAuth.adapter.findMany, {
			model: 'member',
			where: [{ field: 'organizationId', value: session.activeOrganizationId }],
			paginationOpts: { cursor: null, numItems: MEMBER_PAGE },
		})) as { page: MemberRow[] };
		if (members.page.length === 0) return [];
		const users = (await ctx.runQuery(components.betterAuth.adapter.findMany, {
			model: 'user',
			where: [{ field: '_id', operator: 'in', value: members.page.map((row) => row.userId) }],
			paginationOpts: { cursor: null, numItems: MEMBER_PAGE },
		})) as { page: UserRow[] };
		const byId = new Map(users.page.map((user) => [user._id, user]));
		return members.page.map(({ userId, role }) => ({
			userId,
			role,
			name: byId.get(userId)?.name ?? null,
			email: byId.get(userId)?.email ?? null,
		}));
	},
});
