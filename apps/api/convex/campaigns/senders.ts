/**
 * Campaign senders (module) — the curated list of from-addresses a campaign
 * may send from, plus the send-time enforcement helper.
 *
 * Locked product decision (2026-07-10 experience plan, decision 8): campaign
 * senders are CURATED. `instanceSettings.isCustomCampaignSendersAllowed` defaults
 * OFF for everyone (admins included); with it off, only an ENABLED row here may
 * be a campaign from-address. With it on, any from-address on a verified sending
 * domain is allowed. In BOTH branches the verified-domain hard gate remains the
 * floor — the write path rejects unverified domains at insert/update time, and
 * `campaigns/preflight.ts` + `campaigns/testSend.ts` keep the domain check.
 *
 * Single-org-per-deployment: the table has no `organizationId` column, mirroring
 * `campaigns` and the `instanceSettings` singleton. `email` is stored lowercased.
 */

import { v } from 'convex/values';
import type { Doc } from '../_generated/dataModel';
import { internalQuery, type MutationCtx, type QueryCtx } from '../_generated/server';
import { internalMutation } from '../lib/writeFence';
import { authedMutation, authedQuery } from '../lib/authedFunctions';
import { campaignsQuery } from './_helpers';
import {
	hasPermission,
	requirePermission,
	type MutationSessionContext,
} from '../lib/sessionOrganization';
import { checkEmailDomainVerification, memoizedEmailDomainVerification } from '../domains/domains';
import { isValidEmail } from '../lib/inputGuards';
import { checkFromAlignment } from '@owlat/shared/transportAlignment';
import { emailDomain } from '@owlat/shared/spfAlignment';
import { normalizeEmail } from '@owlat/shared/address';
import { outboundTransportFacts } from '../lib/outboundAlignment';
import { getOrThrow, throwInvalidInput, throwAlreadyExists } from '../_utils/errors';

type Ctx = QueryCtx | MutationCtx;

/**
 * `createdBy` sentinel for the bootstrap seed row (`seedDefaultSenderIfNeeded`),
 * which runs on the send path as any member rather than as a specific admin.
 */
const SYSTEM_SEED_CREATED_BY = 'system';

/**
 * Upper bound on a full-table scan of the curated list. The list is intentionally
 * tiny (a handful of addresses), so a single bounded `take` covers both the `list`
 * query and the default-clearing sweep without pagination.
 */
const MAX_CAMPAIGN_SENDERS = 200;

/**
 * Gate every campaign-sender management surface (the `list` query and the CRUD
 * mutations) on ONE admin-only permission. Curating the curated list stays an
 * admin surface even though d4 opened `campaigns:manage` to editors (2026-07-10
 * experience plan, decision 8): editors send FROM the list via the wizard
 * (`listForPicker`, member-level) but do not decide WHAT is on it. Gating on
 * `settings:manage` — the same owner/admin floor as the custom-senders policy
 * toggle on the settings page — keeps the whole surface admin-only in one place.
 * Extracted so the identical call can't drift across the five call sites. It
 * checks the session the builder's floor already resolved.
 */
function requireCampaignSendersManage(session: MutationSessionContext): void {
	requirePermission(
		hasPermission(session.role, 'settings:manage'),
		'Only owners and admins can manage campaign senders'
	);
}

/**
 * The single user-facing sentence shown when a from-address is neither an
 * enabled curated sender nor covered by the custom-senders toggle. Exported so
 * the campaign preflight and both test-send actions surface identical copy.
 */
export function senderNotAllowedMessage(fromEmail: string): string {
	return (
		`"${fromEmail}" is not an approved campaign sender. ` +
		'Add it under Campaign senders, or allow custom senders in Settings.'
	);
}

/**
 * Look up a curated sender row by (normalized) email. Case-insensitive.
 */
async function findByEmail(ctx: Ctx, email: string): Promise<Doc<'campaignSenders'> | null> {
	return await ctx.db
		.query('campaignSenders')
		.withIndex('by_email', (q) => q.eq('email', normalizeEmail(email)))
		.first();
}

/**
 * Whether the given from-address is a permitted campaign sender, independent of
 * the verified-domain floor (which callers already enforce separately).
 *
 * Allowed when the address is an ENABLED curated sender, OR when
 * `isCustomCampaignSendersAllowed` is on. This is the ONLY list/toggle gate — the
 * domain-verification hard gate lives in the send-time callers so its dedicated
 * "domain not verified" message keeps surfacing.
 */
export async function isCampaignSenderAllowed(ctx: Ctx, fromEmail: string): Promise<boolean> {
	const sender = await findByEmail(ctx, fromEmail);
	if (sender && sender.isEnabled) {
		return true;
	}
	const settings = await ctx.db.query('instanceSettings').first();
	return settings?.isCustomCampaignSendersAllowed === true;
}

/**
 * InternalQuery wrapper for a test-send action of the previous release still
 * running during the deploy; this release runs the list/toggle gate inside
 * `campaigns/testSendCommit.ts`. A read, so it is safe beside that commit.
 * Remove after release N+1.
 */
export const checkSenderAllowed = internalQuery({
	args: { fromEmail: v.string() },
	handler: async (ctx, args): Promise<boolean> => {
		return await isCampaignSenderAllowed(ctx, args.fromEmail);
	},
});

/**
 * Validate that a would-be curated sender sits on a verified sending domain.
 * Called only from `create`; `update` never changes the address (remove + re-add
 * to change it, which re-verifies here). Throws `invalid_input` when the address
 * is malformed or its domain is not verified. Never let an unverified domain onto
 * the curated list — that would create a hole in the send-time floor.
 */
async function assertVerifiedSenderDomain(ctx: MutationCtx, email: string): Promise<void> {
	if (!isValidEmail(email)) {
		throwInvalidInput(`Invalid email address: ${email}`);
	}
	const status = await checkEmailDomainVerification(ctx, email);
	if (!status.verified) {
		throwInvalidInput(
			status.error ??
				`Domain "${status.domain}" is not verified. Verify it in Settings > Domains before adding it as a campaign sender.`
		);
	}
}

/**
 * List every curated campaign sender. Gated on `campaigns:manage` (not merely a
 * role) so it moves with the four mutations when d4 remaps that permission to
 * editors — otherwise one surface would split across two auth models.
 */
// flag-exempt: the sender directory is curated from the team admin page
// (admin/team/senders), which stays reachable with `campaigns` off.
export const list = authedQuery({
	args: {},
	handler: async (ctx, _args, session): Promise<Doc<'campaignSenders'>[]> => {
		requireCampaignSendersManage(session);
		return await ctx.db.query('campaignSenders').take(MAX_CAMPAIGN_SENDERS);
	},
});

/**
 * Wizard-facing source for the campaign sender PICKER. Unlike `list` (the
 * management surface, gated on `settings:manage`), this floors only on org
 * membership: a campaign-builder who cannot themselves curate senders still needs
 * to READ the enabled list to pick one, and to learn whether they may add one
 * (`canManage`) so the empty-state can choose between the admin deep link and the
 * "ask your admin" copy. Editors (who can build and send campaigns but not curate
 * the list) get `canManage: false` and see the "ask your admin" branch. Returns
 * only the fields the picker renders — enabled senders, the custom-address
 * toggle, and the caller's manage capability.
 *
 * Each enabled sender also carries its live authenticity annotation so the picker
 * can render a chip and disable-with-reason a broken identity BEFORE any send:
 *  - `domainVerified` — the sender's domain still passes verification (a curated
 *    sender was verified when added, but the domain can lapse afterwards).
 *  - `alignment`      — whether the ACTIVE transport signs/bounces this From-domain
 *    in a DMARC-aligned way (`aligned` / `misaligned` / `unknown`). A relay that
 *    re-signs as its own domain comes back `misaligned`, so the wizard can block
 *    a send that would look spoofed.
 *  - `alignmentReason`— plain-language guidance when not cleanly aligned.
 */
export const listForPicker = campaignsQuery({
	args: {},
	handler: async (ctx, _args, session) => {
		// all-members: any campaign builder needs to read the enabled sender list to
		// pick one (and learn via canManage whether they may add one); rows expose
		// only email/displayName/isDefault, never the full curated record.
		const all = await ctx.db.query('campaignSenders').take(MAX_CAMPAIGN_SENDERS);
		const settings = await ctx.db.query('instanceSettings').first();

		// The active transport's effective outbound identities (non-secret), read
		// once and reused for every enabled sender's alignment check.
		const facts = outboundTransportFacts();

		const enabled = all.filter((s) => s.isEnabled);
		// Many senders commonly share one org domain — memoize domain verification
		// per domain so the same `domains` row isn't re-queried once per sender.
		const verifyDomain = memoizedEmailDomainVerification(ctx);
		const senders = await Promise.all(
			enabled.map(async (s) => {
				const verification = await verifyDomain(s.email);
				const alignment = checkFromAlignment(emailDomain(s.email), facts);
				return {
					_id: s._id,
					email: s.email,
					displayName: s.displayName,
					isDefault: s.isDefault,
					domainVerified: verification.verified,
					alignment: alignment.state,
					alignmentReason: alignment.reason,
				};
			})
		);

		return {
			senders,
			isCustomAllowed: settings?.isCustomCampaignSendersAllowed === true,
			canManage: hasPermission(session.role, 'settings:manage'),
		};
	},
});

/**
 * Add a curated sender. Rejects unverified-domain addresses and duplicates. The
 * first sender added (or one explicitly flagged) becomes the default.
 */
// flag-exempt: the sender directory is curated from the team admin page
// (admin/team/senders), which stays reachable with `campaigns` off.
export const create = authedMutation({
	args: {
		email: v.string(),
		displayName: v.optional(v.string()),
		isEnabled: v.optional(v.boolean()),
		isDefault: v.optional(v.boolean()),
	},
	handler: async (ctx, args, session) => {
		requireCampaignSendersManage(session);
		const email = normalizeEmail(args.email);
		await assertVerifiedSenderDomain(ctx, email);

		const existing = await findByEmail(ctx, email);
		if (existing) {
			throwAlreadyExists(`"${email}" is already a campaign sender.`);
		}

		const now = Date.now();
		// First-ever sender is the default; otherwise honor the explicit flag.
		const anySender = await ctx.db.query('campaignSenders').first();
		const makeDefault = args.isDefault === true || anySender === null;
		if (makeDefault) {
			await clearDefault(ctx);
		}

		return await ctx.db.insert('campaignSenders', {
			email,
			displayName: args.displayName?.trim() || undefined,
			isEnabled: args.isEnabled ?? true,
			isDefault: makeDefault,
			createdBy: session.userId,
			createdAt: now,
			updatedAt: now,
		});
	},
});

/**
 * Edit a curated sender's display name / enabled state. The address itself is
 * immutable (remove + re-add to change it, so the domain re-verifies).
 */
// flag-exempt: the sender directory is curated from the team admin page
// (admin/team/senders), which stays reachable with `campaigns` off.
export const update = authedMutation({
	args: {
		id: v.id('campaignSenders'),
		displayName: v.optional(v.string()),
		isEnabled: v.optional(v.boolean()),
	},
	handler: async (ctx, args, session) => {
		requireCampaignSendersManage(session);
		await getOrThrow(ctx, args.id, 'Campaign sender');
		const patch: Partial<Doc<'campaignSenders'>> = { updatedAt: Date.now() };
		if (args.displayName !== undefined) {
			patch.displayName = args.displayName.trim() || undefined;
		}
		if (args.isEnabled !== undefined) {
			patch.isEnabled = args.isEnabled;
		}
		await ctx.db.patch(args.id, patch);
		return args.id;
	},
});

/**
 * Make one sender the default for new campaigns, clearing the previous default.
 */
// flag-exempt: the sender directory is curated from the team admin page
// (admin/team/senders), which stays reachable with `campaigns` off.
export const setDefault = authedMutation({
	args: { id: v.id('campaignSenders') },
	handler: async (ctx, args, session) => {
		requireCampaignSendersManage(session);
		await getOrThrow(ctx, args.id, 'Campaign sender');
		await clearDefault(ctx);
		await ctx.db.patch(args.id, { isDefault: true, updatedAt: Date.now() });
		return args.id;
	},
});

/**
 * Remove a curated sender. Removing the default leaves the list with no default
 * until an admin sets a new one (a campaign then falls back to a custom sender
 * only if the toggle allows it).
 */
// flag-exempt: the sender directory is curated from the team admin page
// (admin/team/senders), which stays reachable with `campaigns` off.
export const remove = authedMutation({
	args: { id: v.id('campaignSenders') },
	handler: async (ctx, args, session) => {
		requireCampaignSendersManage(session);
		await getOrThrow(ctx, args.id, 'Campaign sender');
		await ctx.db.delete(args.id);
		return { success: true };
	},
});

/**
 * Idempotent bootstrap seed, run FROM THE SEND PATH (`campaigns/scheduling.ts`
 * schedule) right before pre-flight: if no
 * curated senders exist yet and the org has a `defaultFromEmail` on a verified
 * domain, create one enabled default row from `defaultFromName`/`defaultFromEmail`.
 *
 * Without this, upgrading an existing deployment (toggle OFF, list empty, no
 * management UI until d2/d3) would brick every campaign send with
 * `sender_not_allowed` and no admin-clickable recovery. Wiring it into the
 * mutation send path (not a query — a query can't write) means the first send
 * self-heals the common case where the campaign uses the org default address.
 *
 * A plain helper rather than a mutation: it runs as whichever member is sending
 * (`campaigns:send`), so it must NOT require `campaigns:manage`. Safe to call
 * repeatedly — a no-op once any sender exists. Returns whether it inserted.
 */
export async function seedDefaultSenderIfNeeded(ctx: MutationCtx): Promise<boolean> {
	const existing = await ctx.db.query('campaignSenders').first();
	if (existing) {
		return false;
	}
	const settings = await ctx.db.query('instanceSettings').first();
	const email = settings?.defaultFromEmail ? normalizeEmail(settings.defaultFromEmail) : undefined;
	if (!email || !isValidEmail(email)) {
		return false;
	}
	const status = await checkEmailDomainVerification(ctx, email);
	if (!status.verified) {
		return false;
	}
	const now = Date.now();
	await ctx.db.insert('campaignSenders', {
		email,
		displayName: settings?.defaultFromName?.trim() || undefined,
		isEnabled: true,
		isDefault: true,
		createdBy: SYSTEM_SEED_CREATED_BY,
		createdAt: now,
		updatedAt: now,
	});
	return true;
}

/**
 * InternalMutation wrapper for a test-send action of the previous release still
 * running during the deploy, which seeds before its curated-sender gate; this
 * release seeds inside `campaigns/testSendCommit.ts`. Idempotent, so it is safe
 * beside that commit. Remove after release N+1.
 */
export const seedDefaultSender = internalMutation({
	args: {},
	handler: async (ctx): Promise<boolean> => {
		return await seedDefaultSenderIfNeeded(ctx);
	},
});

/**
 * Clear the current default flag (at most one row carries it). Bounded scan —
 * the curated list is tiny.
 */
async function clearDefault(ctx: MutationCtx): Promise<void> {
	const all = await ctx.db.query('campaignSenders').take(MAX_CAMPAIGN_SENDERS);
	for (const s of all) {
		if (s.isDefault) {
			await ctx.db.patch(s._id, { isDefault: false, updatedAt: Date.now() });
		}
	}
}
