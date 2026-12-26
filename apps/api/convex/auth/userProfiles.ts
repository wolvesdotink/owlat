import { v } from 'convex/values';
import { appLocaleValidator } from '../lib/convexValidators';
import type { Id } from '../_generated/dataModel';
import { internalQuery, type MutationCtx } from '../_generated/server';
import { internalMutation } from '../lib/writeFence';
import { authedIdentityMutation } from '../lib/authedFunctions';
import {
	validateStringLength,
	STRING_LIMITS,
	isValidEmail,
	normalizeEmail,
} from '../lib/inputGuards';
import { requireAuthenticatedIdentity } from '../lib/sessionOrganization';
import { throwForbidden, throwInvalidInput } from '../_utils/errors';

// Create a user profile on signup. Runs before org membership exists, so it
// uses the authenticated-identity floor rather than the org-member one.
// Auth: verifies the authenticated user's identity matches the authUserId being
// registered, so a caller cannot create/claim a profile for someone else.
export const create = authedIdentityMutation({
	args: {
		authUserId: v.string(),
		// Accepted for wire compatibility but IGNORED: the stored email is bound to
		// the verified identity from the JWT, never this client-supplied value.
		email: v.string(),
		name: v.optional(v.string()),
	},
	handler: async (ctx, args) => {
		// Verify the caller is authenticated AND the authUserId matches their
		// own identity — without this an authenticated user could register a
		// profile bound to another user's auth id.
		const identity = await requireAuthenticatedIdentity(ctx);
		if (identity.subject !== args.authUserId) {
			throwForbidden('Cannot create a profile for a different user');
		}

		// H3: bind the profile email to the VERIFIED identity email carried in the
		// JWT, not the client-supplied `args.email`. The claim paths
		// (mail/pendingInboxMembership.claimInboxMemberships, mail/pendingMailbox)
		// match a caller's profile email against reserved grants, so trusting a
		// client value here would let a caller register any address and hijack a
		// teammate's inbox reservation. Stored normalized so the `by_email` index
		// lookups (canonical lowercase) match.
		const identityEmail = typeof identity.email === 'string' ? normalizeEmail(identity.email) : '';
		if (!identityEmail || !isValidEmail(identityEmail)) {
			throwInvalidInput('Authenticated identity is missing a valid email');
		}

		// Validate input lengths
		if (args.name) validateStringLength(args.name, STRING_LIMITS.NAME, 'Name');

		// Idempotent: return existing profile if already created
		const existing = await ctx.db
			.query('userProfiles')
			.withIndex('by_auth_user_id', (q) => q.eq('authUserId', args.authUserId))
			.first();

		if (existing) {
			return existing._id;
		}

		const now = Date.now();

		const profileId = await ctx.db.insert('userProfiles', {
			authUserId: args.authUserId,
			email: identityEmail,
			name: args.name,
			createdAt: now,
			updatedAt: now,
		});

		return profileId;
	},
});

// Internal mutation to create a user profile (for seed/admin setup, no auth required)
export const createInternal = internalMutation({
	args: {
		authUserId: v.string(),
		email: v.string(),
		name: v.optional(v.string()),
	},
	handler: async (ctx, args) => ensureUserProfile(ctx, args),
});

/** Create the profile for a BetterAuth user, or return the one it already has. */
export async function ensureUserProfile(
	ctx: MutationCtx,
	args: { authUserId: string; email: string; name?: string }
): Promise<Id<'userProfiles'>> {
	const existing = await ctx.db
		.query('userProfiles')
		.withIndex('by_auth_user_id', (q) => q.eq('authUserId', args.authUserId))
		.first();

	if (existing) {
		return existing._id;
	}

	const now = Date.now();

	return await ctx.db.insert('userProfiles', {
		authUserId: args.authUserId,
		// Normalized so it matches the canonical `by_email` lookups the claim
		// paths perform (same binding as the public `create`).
		email: normalizeEmail(args.email),
		name: args.name,
		createdAt: now,
		updatedAt: now,
	});
}

/**
 * Remember the interface language this person just picked.
 *
 * The `owlat-locale` cookie is still what decides the render, and it is still
 * written first — this is the copy that survives the cookie: a new device before
 * its first visit, and every system EMAIL. Most of those are composed with no
 * request (and therefore no cookie) behind them, and an account mail that has
 * one (`auth/mailLocale.ts`) still takes this language over the request's.
 *
 * Auth: the authenticated-identity floor, and the row is looked up BY the
 * caller's own subject rather than by an id from the arguments — so there is no
 * shape of this call that writes another account's language.
 */
export const setLocale = authedIdentityMutation({
	args: { locale: appLocaleValidator },
	handler: async (ctx, args) => {
		const identity = await requireAuthenticatedIdentity(ctx);
		const profile = await ctx.db
			.query('userProfiles')
			.withIndex('by_auth_user_id', (q) => q.eq('authUserId', identity.subject))
			.first();
		// No profile yet (mid-signup, or a seeded account): the cookie already
		// carries the choice, and `create` will write the row soon enough. A
		// preference is not worth failing a language switch over.
		if (!profile) return null;
		if (profile.locale === args.locale) return profile._id;
		await ctx.db.patch(profile._id, { locale: args.locale, updatedAt: Date.now() });
		return profile._id;
	},
});

/** The most accounts one `localesOf` call reads; an alert's audience is capped below it. */
const LOCALES_OF_LIMIT = 100;

/**
 * The interface language each account chose, for system mail. An account with
 * no profile, or one that never touched the language picker, is left out, and
 * the caller decides what that means: English, or the language of the request
 * behind the mail (`auth/mailLocale.ts`).
 */
export const localesOf = internalQuery({
	args: { authUserIds: v.array(v.string()) },
	handler: async (ctx, args): Promise<Array<{ authUserId: string; locale: string }>> => {
		const found: Array<{ authUserId: string; locale: string }> = [];
		for (const authUserId of new Set(args.authUserIds.slice(0, LOCALES_OF_LIMIT))) {
			const profile = await ctx.db
				.query('userProfiles')
				.withIndex('by_auth_user_id', (q) => q.eq('authUserId', authUserId))
				.first();
			if (profile?.locale) found.push({ authUserId, locale: profile.locale });
		}
		return found;
	},
});
