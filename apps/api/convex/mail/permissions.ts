/**
 * Mailbox gate (helper).
 *
 * One canonical permission predicate for every `mail/*` mutation and query
 * operating on a `mailboxes` row. Mirrors `workspaces/abuseGate.ts` in
 * role — a read-side check co-located with the area it gates — but is a
 * single function rather than a sibling-paired module family.
 *
 * Outcome shape `{ ok: true; userId; mailbox } | { ok: false; reason }`
 * is discriminated on `reason` so future audit logging or HTTP error
 * mapping can dispatch on the failure mode (no_session / mailbox_missing
 * / mailbox_inactive / forbidden).
 *
 * Policy (preserved from the eleven pre-deepening clones, extended for
 * shared mailboxes):
 *   - Session must exist with a role.
 *   - Mailbox must exist and `status === 'active'` — read paths refuse on
 *     suspended/deleted alongside writes.
 *   - Caller must be one of:
 *       · org 'owner' / 'admin' (acting on behalf of any user in the org),
 *       · `mailbox.userId === s.userId` (the mailbox's own user — always
 *         owner-level access), or
 *       · a member of the mailbox via a `mailboxMembers` row whose `role`
 *         meets the requested `minRole` (this is what grants a teammate
 *         access to a *shared* inbox; org membership alone grants nothing).
 *
 * Personal mailboxes carry only a single implicit 'owner' membership for
 * their own `userId`, which the `mailbox.userId === s.userId` clause already
 * covers — so this leaves personal-mailbox behaviour bit-for-bit unchanged.
 *
 * See `CONTEXT.md` § Postbox mailbox for terminology.
 */

import type { Doc, Id } from '../_generated/dataModel';
import type { QueryCtx } from '../_generated/server';
import { components } from '../_generated/api';
import {
	getBetterAuthSessionWithRole,
	hasPermission,
	type MutationSessionContext,
	type OrganizationRole,
} from '../lib/sessionOrganization';
import { batchGet } from '../_utils/batchLoader';
import { getStoredFlags, resolveStoredFeatureFlags } from '../lib/featureFlags';
import { POSTBOX_FEATURE_FLAGS } from './_helpers';
import { mailboxScope } from './mailbox/shared';

/**
 * Membership role on a mailbox. `owner` is a superset of `member`. Derived
 * from the schema so the `'owner' | 'member'` union has a single source of
 * truth (`mailboxMembers.role`) and the two can never drift.
 */
type MailboxMemberRole = Doc<'mailboxMembers'>['role'];

/** Does `role` satisfy the required `minRole`? `owner` satisfies both. */
function roleSatisfies(role: MailboxMemberRole, minRole: MailboxMemberRole): boolean {
	return minRole === 'member' || role === 'owner';
}

export type MailboxAccessOutcome =
	| { ok: true; userId: string; mailbox: Doc<'mailboxes'>; role: MailboxMemberRole }
	| {
			ok: false;
			reason: 'no_session' | 'feature_off' | 'mailbox_missing' | 'mailbox_inactive' | 'forbidden';
	  };

/**
 * Does this instance have a personal-mail capability at all?
 *
 * The mailbox gate is the one predicate every mailbox-scoped read and write in
 * `mail/**` funnels through, which makes it the cheapest place to make the
 * Postbox feature flags real for the soft-failing reads. A `publicQuery` that
 * returns an empty result for a mailbox the caller cannot see returns the same
 * empty result when the instance has no personal mail — no new throw, no new
 * error shape for the always-mounted callers (global search, the desktop
 * unread peek) that live on routes with no feature meta.
 *
 * Any-of for the same reason `mail/_helpers.ts` is: hosted mailboxes and
 * connected external ones are independent capabilities, and either one makes a
 * mailbox legitimate.
 */
export async function personalMailEnabled(ctx: QueryCtx): Promise<boolean> {
	// One storage read for the whole any-of set (plan 1.13): the old loop called
	// `isFeatureEnabled` per flag, reading and resolving the settings row twice
	// whenever the first flag was off.
	const resolved = resolveStoredFeatureFlags(await getStoredFlags(ctx));
	return POSTBOX_FEATURE_FLAGS.some((flag) => resolved[flag] === true);
}

/**
 * Is this mailbox in use? Disconnecting or removing one leaves its row in place
 * with another status. A connection that fails (a refused password, a sync
 * error) is recorded on the `externalMailAccounts` row instead, so it never
 * makes a mailbox inactive.
 */
export function isMailboxActive(mailbox: Pick<Doc<'mailboxes'>, 'status'>): boolean {
	return mailbox.status === 'active';
}

type GateCtx = Parameters<typeof getBetterAuthSessionWithRole>[0];
type GateSession = Awaited<ReturnType<typeof getBetterAuthSessionWithRole>>;

/**
 * The caller's session with role, as {@link requireMailboxAccess} needs it.
 *
 * `session` is the one the `authedMutation` / `authedQuery` floor (and so
 * `postboxMutation` / `postboxQuery`) already resolved and passes to every
 * handler as its third argument. It comes from the very same
 * `getBetterAuthSessionWithRole` call in the same transaction, so reusing it
 * decides exactly what a second call would — minus a second Better Auth
 * `member` component lookup (plan 1.13 / C6). Callers without a floor session
 * (public queries, other surfaces) omit it and resolve here as before.
 */
async function resolveGateSession(
	ctx: GateCtx,
	session: MutationSessionContext | undefined
): Promise<GateSession> {
	return session ?? (await getBetterAuthSessionWithRole(ctx));
}

export async function requireMailboxAccess(
	ctx: GateCtx,
	mailboxId: Id<'mailboxes'>,
	minRole: MailboxMemberRole = 'member',
	session?: MutationSessionContext
): Promise<MailboxAccessOutcome> {
	if (!(await personalMailEnabled(ctx as QueryCtx))) return { ok: false, reason: 'feature_off' };
	return decideMailboxAccess(ctx, mailboxId, minRole, await resolveGateSession(ctx, session));
}

/**
 * A {@link requireMailboxAccess} memoized for ONE handler invocation (plan
 * 1.13 / C6): the flag floor is read once, the session is resolved at most
 * once (or taken from the floor), and the decision is cached per
 * `mailboxId` + `minRole`.
 *
 * For the bulk triage loops (`applyFlags`, `purge`, `moveToRoleWithVerdict`),
 * which would otherwise run the whole gate — two flag reads plus a Better Auth
 * member lookup — once per message. Nothing those loops write can change a decision
 * (they patch messages and folders, never mailboxes, memberships, flags or the
 * org role), so a cached decision is the one a fresh check would make. Create
 * it inside the handler and drop it with the handler; never share one across
 * invocations. The `mailbox` doc on a cached outcome is the one read at the
 * first check — callers here use only the decision.
 */
export function createMailboxAccessGate(
	ctx: GateCtx,
	session?: MutationSessionContext
): (mailboxId: Id<'mailboxes'>, minRole?: MailboxMemberRole) => Promise<MailboxAccessOutcome> {
	let enabled: Promise<boolean> | undefined;
	let resolvedSession: Promise<GateSession> | undefined;
	const decisions = new Map<string, Promise<MailboxAccessOutcome>>();
	return (mailboxId, minRole = 'member') => {
		const key = `${mailboxId}:${minRole}`;
		let decision = decisions.get(key);
		if (!decision) {
			enabled ??= personalMailEnabled(ctx as QueryCtx);
			decision = (async (): Promise<MailboxAccessOutcome> => {
				if (!(await enabled)) return { ok: false, reason: 'feature_off' };
				resolvedSession ??= resolveGateSession(ctx, session);
				return decideMailboxAccess(ctx, mailboxId, minRole, await resolvedSession);
			})();
			decisions.set(key, decision);
		}
		return decision;
	};
}

/** The body of the gate once the feature floor has passed. */
async function decideMailboxAccess(
	ctx: GateCtx,
	mailboxId: Id<'mailboxes'>,
	minRole: MailboxMemberRole,
	s: GateSession
): Promise<MailboxAccessOutcome> {
	if (!s || !s.role) return { ok: false, reason: 'no_session' };
	const mailbox = await ctx.db.get(mailboxId);
	if (!mailbox) return { ok: false, reason: 'mailbox_missing' };
	if (!isMailboxActive(mailbox)) return { ok: false, reason: 'mailbox_inactive' };
	// Org scoping is enforced ahead of EVERY access branch — owner/admin, the
	// mailbox's own user, and explicit members alike — so a caller-supplied
	// mailbox id belonging to another organization can never be reached, whatever
	// the caller's role. In single-org-per-deployment this holds trivially; it is
	// the fail-closed defense-in-depth against a stale/mis-seeded row or a mailbox
	// that lives in a different org, and it keeps the owner/admin branch from
	// short-circuiting the check the membership branch already relied on.
	if (mailbox.organizationId !== s.activeOrganizationId) {
		return { ok: false, reason: 'forbidden' };
	}
	// Org owner/admin act on behalf of any user in the org, and the mailbox's
	// own user always has owner-level access — both bypass the membership read.
	// Their effective role on the mailbox is `owner` (the single source of truth
	// the `myRole` query consumes so effective-role policy never drifts).
	if (hasPermission(s.role, 'organization:manage') || mailbox.userId === s.userId) {
		return { ok: true, userId: s.userId, mailbox, role: 'owner' };
	}
	// Everyone else needs an explicit membership row meeting `minRole`. This is
	// the only path that reaches a shared mailbox; personal mailboxes never
	// carry non-owner members, so their behaviour is unchanged.
	const membership = await ctx.db
		.query('mailboxMembers')
		.withIndex('by_mailbox_user', (q) => q.eq('mailboxId', mailboxId).eq('authUserId', s.userId))
		.unique();
	if (membership && roleSatisfies(membership.role, minRole)) {
		return { ok: true, userId: s.userId, mailbox, role: membership.role };
	}
	return { ok: false, reason: 'forbidden' };
}

/**
 * The same policy as {@link requireMailboxAccess}, asked about SOMEONE ELSE:
 * could `userId` read `mailbox` right now? Used where a write fans out to other
 * people — a mention in a mail-thread discussion must only notify teammates who
 * can open the thread it points at.
 *
 * Mirrors the session gate branch for branch: personal-mail capability on, the
 * mailbox active, then the mailbox's own user, an explicit `mailboxMembers` row,
 * or an owner/admin member of the mailbox's organization. The org-role lookup
 * runs last because it is the only branch that leaves this database.
 */
export async function canUserReadMailbox(
	ctx: QueryCtx,
	mailbox: Doc<'mailboxes'>,
	userId: string
): Promise<boolean> {
	if (!(await personalMailEnabled(ctx))) return false;
	if (!isMailboxActive(mailbox)) return false;
	if (mailbox.userId === userId) return true;
	const membership = await ctx.db
		.query('mailboxMembers')
		.withIndex('by_mailbox_user', (q) => q.eq('mailboxId', mailbox._id).eq('authUserId', userId))
		.unique();
	if (membership) return true;
	const member = (await ctx.runQuery(components.betterAuth.adapter.findOne, {
		model: 'member',
		where: [
			{ field: 'organizationId', value: mailbox.organizationId },
			{ field: 'userId', value: userId },
		],
	})) as { role?: string } | null;
	return hasPermission((member?.role ?? null) as OrganizationRole | null, 'organization:manage');
}

/**
 * Read-side counterpart to {@link requireMailboxAccess}: same ownership +
 * `status === 'active'` policy, but collapsed to a plain
 * `Doc<'mailboxes'> | null` for the query soft-fail pattern (a `publicQuery`
 * that returns an empty/null result for anonymous, non-owner, or
 * suspended/deleted mailboxes instead of throwing).
 *
 * Use this in the mailbox read handlers (get / listMessages / listThreads /
 * listFolders / search / identity listing) so they share the one predicate —
 * crucially including the active-status clause the old inlined copies omitted,
 * which left a soft-deleted/suspended mailbox readable by id.
 */
export async function loadReadableMailbox(
	ctx: Parameters<typeof getBetterAuthSessionWithRole>[0],
	mailboxId: Id<'mailboxes'>
): Promise<Doc<'mailboxes'> | null> {
	const owned = await requireMailboxAccess(ctx, mailboxId);
	return owned.ok ? owned.mailbox : null;
}

/**
 * Is this mailbox someone's own inbox, i.e. personal data? A team inbox
 * (`scope: 'shared'`) and a deliverability seed (`scope: 'seed'`) both carry
 * the connecting member's `userId` because they need an owner, but they are org
 * infrastructure. The GDPR export and erasure jobs use this one predicate to
 * decide which of a member's mailboxes are theirs.
 */
export function isPersonalMailbox(mailbox: Pick<Doc<'mailboxes'>, 'scope'>): boolean {
	return mailboxScope(mailbox) === 'personal';
}

/** The user's own PERSONAL mailbox, in any status, or null. Used by the
 * self-scoped GDPR jobs (whose caller identity was verified before crossing a
 * query/action boundary; retained personal data in an inactive mailbox is still
 * part of a subject-access export) and by `teamInboxConversion.ts`, which may
 * only re-scope a mailbox that is the caller's own. */
export async function loadPersonalMailboxForUser(
	ctx: Pick<QueryCtx, 'db'>,
	mailboxId: Id<'mailboxes'>,
	userId: string
): Promise<Doc<'mailboxes'> | null> {
	const mailbox = await ctx.db.get(mailboxId);
	return mailbox && isPersonalMailbox(mailbox) && mailbox.userId === userId ? mailbox : null;
}

type MessageAccessOutcome =
	| {
			ok: true;
			userId: string;
			mailbox: Doc<'mailboxes'>;
			message: Doc<'mailMessages'>;
	  }
	| {
			ok: false;
			reason:
				| 'no_session'
				| 'feature_off'
				| 'message_missing'
				| 'mailbox_missing'
				| 'mailbox_inactive'
				| 'forbidden';
	  };

/** Same policy as {@link requireMailboxAccess}, keyed by a message id. */
export async function requireMessageAccess(
	ctx: Parameters<typeof getBetterAuthSessionWithRole>[0],
	messageId: Id<'mailMessages'>
): Promise<MessageAccessOutcome> {
	const message = await ctx.db.get(messageId);
	if (!message) return { ok: false, reason: 'message_missing' };
	const owned = await requireMailboxAccess(ctx, message.mailboxId);
	if (!owned.ok) return owned;
	return { ok: true, userId: owned.userId, mailbox: owned.mailbox, message };
}

/**
 * Every mailbox the caller can see in their own inbox surfaces: the mailboxes
 * they own (`mailboxes.by_user`) unioned with any shared mailbox they are an
 * explicit member of (`mailboxMembers.by_user`). Deduped by id; the caller
 * applies its own `status` filtering (this returns rows in every status).
 *
 * This is the enumeration counterpart to {@link requireMailboxAccess}: the
 * point read gates access to one mailbox, this lists the caller's set. For a
 * personal mailbox the only membership row is the mailbox's own backfilled
 * owner (already covered by the `by_user` query), so the union is a no-op and
 * inbox enumeration stays bit-for-bit unchanged.
 *
 * Defense-in-depth mirrors {@link requireMailboxAccess}: a membership-derived
 * mailbox is only surfaced when its `organizationId` matches the caller's
 * active organization, so a stale or mis-seeded membership row can never leak
 * another org's unread counts or sender/subject peeks. The owned side
 * (`mailboxes.by_user`) is untouched, keeping personal mailboxes bit-for-bit.
 */
export async function loadAccessibleMailboxes(
	ctx: QueryCtx,
	userId: string,
	activeOrganizationId: string
): Promise<Array<Doc<'mailboxes'>>> {
	// No personal-mail capability on this instance ⇒ no accessible mailbox, so
	// every caller (global search, the unread peek, the mailbox switcher) shows
	// its empty state instead of listing rows a disabled surface owns.
	if (!(await personalMailEnabled(ctx))) return [];
	const ownedRows = await ctx.db
		.query('mailboxes')
		.withIndex('by_user', (q) => q.eq('userId', userId))
		.collect(); // bounded: one user's own mailboxes (typically 1)
	// A deliverability SEED mailbox carries the connecting admin's `userId`
	// because it has no other owner, but it is org infrastructure, not an inbox:
	// surfacing it would drop the operator's consumer address into their own
	// Postbox as a mailbox that never syncs.
	const owned = ownedRows.filter((m) => m.scope !== 'seed');
	const seen = new Set<Id<'mailboxes'>>(owned.map((m) => m._id));
	const out = [...owned];
	const memberships = await ctx.db
		.query('mailboxMembers')
		.withIndex('by_user', (q) => q.eq('authUserId', userId))
		.collect(); // bounded: shared mailboxes one user belongs to
	// The membership rows point at independent mailboxes; `batchGet` dedupes
	// them and reads the rest in parallel. Rows for a mailbox the caller already
	// owns stay out of the read set, exactly as the `seen` skip below intends.
	const memberMailboxes = await batchGet(
		ctx,
		memberships.filter((row) => !seen.has(row.mailboxId)).map((row) => row.mailboxId)
	);
	for (const row of memberships) {
		if (seen.has(row.mailboxId)) continue;
		const mailbox = memberMailboxes.get(row.mailboxId);
		if (!mailbox) continue;
		// Same reason as the owned side: `provisionMailbox` writes an implicit
		// owner membership for every mailbox, including a seed's.
		if (mailbox.scope === 'seed') continue;
		// A membership row may only reach a mailbox in the caller's own org.
		if (mailbox.organizationId !== activeOrganizationId) continue;
		seen.add(mailbox._id);
		out.push(mailbox);
	}
	return out;
}
