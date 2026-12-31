import { betterAuth } from 'better-auth/minimal';
import { organization, twoFactor } from 'better-auth/plugins';
import { createAccessControl } from 'better-auth/plugins/access';
import { getOptional, getRequired, getBoolean } from '../lib/env';
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from '@owlat/shared/passwordPolicy';
import {
	defaultStatements,
	adminAc,
	ownerAc,
	memberAc,
} from 'better-auth/plugins/organization/access';
import { createClient } from '@convex-dev/better-auth';
import { convex, crossDomain } from '@convex-dev/better-auth/plugins';
import { components, internal } from '../_generated/api';
import type { DataModel } from '../_generated/dataModel';
import type { ActionCtx } from '../_generated/server';
// NOTE: `auth.config.ts` must live at the convex root under exactly that name —
// it is Convex's instance auth configuration, evaluated at push time to
// register the JWT provider. Nesting it into a domain folder (as `auth/config.ts`)
// silently strips ALL auth providers from freshly-pushed deployments: sessions
// still work (BetterAuth plane) but every `ctx.auth.getUserIdentity()` returns
// null and every authed query throws "Not authenticated".
import authConfig from '../auth.config';
import {
	changeLoginEmailEmail,
	inboxInviteEmail,
	invitationEmail,
	passwordResetEmail,
	singleLine,
	type SystemEmailContent,
} from '../lib/systemEmails';
import { linkEmailCopy } from '../lib/linkEmailCopy';
import type { AppLocale } from '../lib/appLocales';
import { answerBeforeLookup } from './anonymousMail';
import { attemptLimits } from './attemptLimit';
import { AUTH_LINK_LIFETIME_MS, type AuthMailKind } from './authMailLimit';
import { desktopConnectToken } from './desktopConnectToken';
import { resolveBetterAuthIpAddressConfig } from './ipAddress';
import { accountMailLocale, requestLocale } from './mailLocale';
import { resolveTrustedOrigins } from './trustedOrigins';
import { assertRegistrationAllowed } from './registrationGate';
import { isEmailChangeToken, verificationEmailFor } from './verificationEmail';
import {
	SystemSenderNotConfiguredError,
	requireSystemSenderAddress,
	systemSenderAddress,
} from '../lib/systemSender';

// Custom access control to use 'editor' instead of 'member'
// This matches the legacy team role system
const statement = { ...defaultStatements } as const;
const ac = createAccessControl(statement);

// Define custom roles - 'editor' has same permissions as BetterAuth's 'member'
const owner = ac.newRole({ ...ownerAc.statements });
const admin = ac.newRole({ ...adminAc.statements });
const editor = ac.newRole({ ...memberAc.statements });

// Create the auth component client using Convex components
// The local betterAuth component (./betterAuth/convex.config.ts) includes
// organization plugin tables for full organization support
export const authComponent = createClient<DataModel>(components.betterAuth);

type AuthMailOptions = {
	/** Set by a caller that charged its own limit for the mail it is about to send. */
	isRecipientLimitCharged?: boolean;
	/** The language of the page that asked, from a caller that has no request to pass on. */
	pageLocale?: AppLocale;
};

/** The claims of a Convex token: the user row, and the organization they work in. */
export function convexTokenClaims(user: Record<string, unknown>, activeOrganizationId: unknown) {
	const { id: _id, image: _image, ...claims } = user;
	return { ...claims, activeOrganizationId };
}

// Factory function to create auth options. The betterAuth component does not load
// it: a plugin that adds a unique field also goes into `uniquenessOptions` in
// betterAuth/schema.ts.
export const createAuthOptions = (
	ctx: ActionCtx,
	{ isRecipientLimitCharged = false, pageLocale }: AuthMailOptions = {}
) => {
	// Auth emails send through the configured system transport (Send system email
	// module), which routes to whatever delivery provider is set up (MTA / Resend
	// / SES) — so auth mail no longer hard-requires the built-in MTA. Closes over
	// the action ctx so the four hooks below stay unchanged.
	const sendViaMta = (params: {
		to: string;
		from: string;
		subject: string;
		content: SystemEmailContent;
		linkExpiresAt?: number;
	}) => ctx.runAction(internal.maintenance.systemMail.sendSystemEmail, params);
	type LinkMail = Omit<Parameters<typeof sendViaMta>[0], 'linkExpiresAt'>;
	// For a link that was made just now.
	const withLinkExpiry = (params: LinkMail) => ({
		...params,
		idempotencyKey: crypto.randomUUID(),
		expiresAt: Date.now() + AUTH_LINK_LIFETIME_MS,
	});
	// A mail refused at the moment goes out later, except an admin's resend: the
	// admin is told that it failed.
	const sendLinkMail = (params: LinkMail) =>
		isRecipientLimitCharged
			? sendViaMta({ ...params, linkExpiresAt: Date.now() + AUTH_LINK_LIFETIME_MS })
			: ctx.runAction(internal.maintenance.systemMail.sendLinkEmail, withLinkExpiry(params));
	// BetterAuth answers a change to an address that is already taken without a
	// mail. The answer must not wait for the mail otherwise: that would tell the
	// two apart.
	const scheduleLinkMail = (params: LinkMail) =>
		ctx.scheduler.runAfter(
			0,
			internal.maintenance.systemMail.sendLinkEmail,
			withLinkExpiry(params)
		);
	const mailLocale = (authUserId: string, request?: Request) =>
		accountMailLocale(ctx, authUserId, requestLocale(request) ?? pageLocale);
	const isHeldBack = async (kind: AuthMailKind, recipient: string): Promise<boolean> =>
		!isRecipientLimitCharged &&
		(await ctx.runMutation(internal.auth.authMailLimit.isHeldBack, { kind, recipient }));
	// Email verification is opt-in per deployment so enabling it can never lock
	// out an existing install whose current users signed up before verification
	// existed (they'd have no verified flag). Unset ⇒ off (current behavior); when
	// on it also gates sign-in. Invitation acceptance always requires verification
	// independently: existing members can enumerate pending invitation IDs.
	const requireEmailVerification = getBoolean('REQUIRE_EMAIL_VERIFICATION');
	// The `userProfiles` row is what the app reads as org membership
	// (lib/userProfiles.ts): without it a member can be listed by BetterAuth yet
	// refused by every membership write (team inboxes, chat, assignment). It is
	// written when the membership is, not at sign-up: with verification required,
	// sign-up returns no session, so the sign-up page cannot write it.
	const ensureMemberProfile = async (user: { id: string; email: string; name?: string | null }) => {
		await ctx.runMutation(internal.auth.userProfiles.createInternal, {
			authUserId: user.id,
			email: user.email,
			name: user.name || undefined,
		});
	};
	const limits = attemptLimits(ctx);
	return {
		// Cast required: BetterAuth component bundles its own copy of Convex types
		// which are structurally identical but nominally different (bun duplicate resolution)
		database: authComponent.adapter(ctx as Parameters<typeof authComponent.adapter>[0]),
		// H3: enforce invite-only registration on the server. Fires for every email
		// signup routed through the BetterAuth instance (the seed path uses the raw
		// component adapter and is intentionally not gated). See
		// `assertRegistrationAllowed` in `auth/registrationGate.ts`.
		databaseHooks: {
			user: {
				create: {
					before: async (user: { email?: string }) => {
						await assertRegistrationAllowed(ctx, user.email);
					},
				},
			},
		},
		// Fail closed: an unset secret makes BetterAuth fall back to a built-in,
		// publicly-known default, which would let anyone forge session cookies.
		// Real deploys always set it (quickstart generates it); this throws loudly
		// on a misconfigured deploy instead of silently signing with a weak key.
		// Lazy getter: setup pushes the functions before it sets the secret, and
		// the options can be built without a request, to read the schema or the
		// paths. Reading on first access keeps the throw for real auth flows only.
		get secret() {
			return getRequired('BETTER_AUTH_SECRET');
		},
		baseURL: getOptional('SITE_URL'),
		emailAndPassword: {
			enabled: true,
			minPasswordLength: MIN_PASSWORD_LENGTH,
			maxPasswordLength: MAX_PASSWORD_LENGTH,
			password: { verify: limits.verify },
			onPasswordReset: limits.onPasswordReset,
			// When enabled (REQUIRE_EMAIL_VERIFICATION), an unverified account cannot
			// sign in — BetterAuth sends a verification link instead. Guarded so
			// existing installs default to the prior behavior.
			requireEmailVerification,
			resetPasswordTokenExpiresIn: AUTH_LINK_LIFETIME_MS / 1000,
			sendResetPassword: async (
				{ user, token }: { user: { id: string; name?: string; email: string }; token: string },
				request?: Request
			) => {
				const siteUrl = getOptional('SITE_URL') || 'http://localhost:3000';
				const from = `Owlat <${requireSystemSenderAddress()}>`;
				if (await isHeldBack('passwordReset', user.email)) return;
				const resetUrl = `${siteUrl}/auth/reset-password?token=${encodeURIComponent(token)}`;
				const locale = await mailLocale(user.id, request);

				await sendLinkMail({
					to: user.email,
					from,
					subject: linkEmailCopy(locale).passwordReset.subject,
					content: passwordResetEmail(user.name || user.email, resetUrl, locale),
				});
			},
		},
		user: {
			// Let signed-in users change the email they log in with.
			//
			// updateEmailWithoutVerification stays FALSE so a session holder can
			// never relocate the login identity to an address they don't control:
			// the change only lands after a confirmation link sent to an owned
			// inbox is followed (fail-closed), matching the password-reset trust
			// model.
			//
			// BetterAuth gates the two flows on emailVerified:
			//  - Verified accounts (the seeded owner) take the two-hop path:
			//    sendChangeEmailConfirmation emails the CURRENT address; following
			//    that link triggers emailVerification.sendVerificationEmail to the
			//    NEW address, and following THAT link finally commits the change.
			//  - Unverified accounts (invited members who sign up without a
			//    verification flow) skip the first hop and go straight to
			//    emailVerification.sendVerificationEmail on the NEW address; the
			//    change only lands once that link is followed. With
			//    updateEmailWithoutVerification:false they no longer change
			//    silently and immediately.
			// Both emailVerification.sendVerificationEmail hops are required for
			// the email to ever actually change.
			changeEmail: {
				enabled: true,
				updateEmailWithoutVerification: false,
				sendChangeEmailConfirmation: async (
					{
						user,
						newEmail,
						url,
					}: {
						user: { id: string; name?: string; email: string };
						newEmail: string;
						url: string;
					},
					request?: Request
				) => {
					const from = `Owlat <${requireSystemSenderAddress()}>`;

					if (await isHeldBack('emailChangeApproval', user.email)) return;
					const locale = await mailLocale(user.id, request);
					await scheduleLinkMail({
						// Sent to the CURRENT address on file, not the new one.
						to: user.email,
						from,
						subject: linkEmailCopy(locale).changeLoginEmail.subject,
						content: changeLoginEmailEmail(user.name || user.email, newEmail, url, locale),
					});
				},
			},
		},
		emailVerification: {
			// New invitees must prove inbox ownership before joining, even when
			// legacy members can still sign in without a verified-email flag.
			sendOnSignUp: true,
			expiresIn: AUTH_LINK_LIFETIME_MS / 1000,
			// No autoSignInAfterVerification: the link would then mint a session
			// from inbox access alone, skipping the password and any TOTP factor.
			// The invitation page re-reads the session past the cookie cache to
			// see the address as confirmed instead.
			//
			// One hook, two flows. For a new account (sign-up or a resend) this
			// confirms the address. It is also the final hop of the change-email
			// flow: BetterAuth then invokes it with `user.email` already set to
			// the NEW address, so the link reaches the address being claimed, and
			// following it is what commits the new login email. Without this hook
			// BetterAuth dead-ends after the current-address approval and the
			// login email can never change. `verificationEmailFor` picks the copy.
			sendVerificationEmail: async (
				{
					user,
					url,
					token,
				}: {
					user: { id: string; name?: string; email: string };
					url: string;
					token: string;
				},
				request?: Request
			) => {
				const from = `Owlat <${requireSystemSenderAddress()}>`;
				const isEmailChange = isEmailChangeToken(token);
				const kind = isEmailChange ? 'emailChangeVerification' : 'verification';
				if (await isHeldBack(kind, user.email)) return;
				const locale = await mailLocale(user.id, request);
				const { subject, content } = verificationEmailFor({ user, url, token, locale });

				const mail = { to: user.email, from, subject, content };
				await (isEmailChange ? scheduleLinkMail(mail) : sendLinkMail(mail));
			},
		},
		session: {
			expiresIn: 60 * 60 * 24 * 3, // 3 days
			updateAge: 60 * 60 * 12, // Update session every 12 hours
			// Freshness OFF, deliberately.
			//
			// BetterAuth's `freshAge` (default 24h, measured from session
			// CREATION and never refreshed by updateAge) gates exactly three
			// endpoints. Two are unreachable on this instance: `/delete-user` is
			// 404 because `user.deleteUser` is not enabled — account deletion runs
			// through convex/auth/accountManagement.ts instead — and
			// `/unlink-account` has nothing to unlink with no social providers
			// configured. The third is `/list-sessions`, which the sign-in and
			// security page is built on.
			//
			// So the default would buy no protection here and would instead make
			// that page fail with SESSION_NOT_FRESH for two of every three days of
			// a session's life. A security page that usually cannot load is worse
			// than one with no freshness gate: it teaches people to ignore it.
			// Revoking is unaffected either way — the revoke endpoints use the
			// authoritative-session middleware, which has no freshness component.
			//
			// Re-enabling `user.deleteUser` means revisiting this.
			freshAge: 0,
			cookieCache: {
				enabled: true,
				maxAge: 5 * 60, // 5 minutes
			},
		},
		// Off: `limits` (auth/attemptLimit.ts) does this with stored counts. This one
		// counts in module memory, which Convex drops between requests.
		rateLimit: { enabled: false },
		advanced: {
			// The client-IP header list derives from the same RATE_LIMIT_TRUSTED_PROXY
			// policy as publicRateLimit.getClientIp (lib/clientIp.ts), replacing
			// BetterAuth's default leftmost X-Forwarded-For. For the cloudflare /
			// xrealip modes the proxy-secret check happens on the HTTP route
			// (`withVerifiedClientIp` in http.ts), since this list is static.
			ipAddress: resolveBetterAuthIpAddressConfig(),
		},
		// A function, not an eager array: in production this REQUIRES SITE_URL
		// rather than silently trusting the loopback fallback, and building the
		// options must not throw on a deployment that has not set it yet.
		trustedOrigins: () => resolveTrustedOrigins(),
		plugins: [
			// First, so a refused request reaches no other hook and `crossDomain`
			// still sees the cookie it sets.
			limits.plugin,
			// Next, so a refused request schedules nothing.
			answerBeforeLookup(ctx),
			// Mints the short-lived token the desktop app redeems on the
			// cross-domain verify route below.
			desktopConnectToken(),
			// Cross-domain plugin: enables cookieless, cross-origin auth for the
			// Tauri desktop app. It rewrites the `Better-Auth-Cookie` request
			// header into a real cookie before session resolution and moves
			// `Set-Cookie` into `Set-Better-Auth-Cookie` on responses, and exposes
			// the one-time-token verify endpoint the desktop handshake redeems.
			// Must precede `convex` so its before-hook resolves the session that
			// `/convex/token` then mints a JWT from.
			crossDomain({ siteUrl: getOptional('SITE_URL') || 'http://localhost:3000' }),
			// TOTP two-factor. Enrolment is entirely opt-in and lives on
			// /dashboard/preferences/security: nothing about sign-in changes for an
			// account that never enables it, and the plugin only intercepts
			// `/sign-in/email` once `user.twoFactorEnabled` is true (the response
			// then carries `twoFactorRedirect` instead of a session, and the web
			// login page prompts for the code).
			//
			// Only the TOTP and backup-code factors are wired. `otpOptions` is
			// deliberately left unconfigured: an emailed OTP would travel over the
			// very mailbox the second factor exists to protect. Without a
			// `sendOTP`, `/two-factor/send-otp` fails closed with
			// OTP_NOT_CONFIGURED, so the factor cannot be reached at all.
			//
			// The plugin's schema additions (`twoFactor.failedVerificationCount`,
			// `twoFactor.lockedUntil`, `user.twoFactorEnabled`) are mirrored into
			// convex/betterAuth/schema.ts — Convex rejects writes of undeclared
			// fields, so the account-lockout counter would otherwise throw on the
			// first wrong code. authSchemaParity.test.ts holds that mirror exact.
			twoFactor({ issuer: 'Owlat' }),
			// Convex plugin provides /convex/token and /convex/jwks endpoints
			// Required for Convex client authentication via JWT
			convex({
				authConfig,
				jwt: {
					definePayload: ({ user, session }) =>
						convexTokenClaims(user, session['activeOrganizationId'] ?? null),
					// REVOCATION WINDOW (accepted): the payload carries
					// `activeOrganizationId`, so lib/sessionOrganization's claims path
					// serves calls from the token WITHOUT re-reading the BetterAuth
					// session row. A server-side revocation (logout-everywhere,
					// password reset) therefore leaves an already-minted JWT valid for
					// up to the plugin's 15-minute TTL. This is deliberate: role and
					// membership are still re-derived per call from the live `member`
					// row (getBetterAuthSessionWithRole), so demotion fails closed
					// immediately — only full session revocation has the bounded
					// window. Revisit only if that window becomes a real requirement;
					// checking the session row per call would add a DB read to every
					// authed function the dashboard live-subscribes.
				},
			}),
			organization({
				// Custom access control with 'editor' role instead of 'member'
				ac,
				roles: { owner, admin, editor },
				// Invitation IDs are visible to organization members; possession is
				// not proof of owning the invited email. Keep this independent of
				// legacy sign-in policy so an editor cannot claim an admin invitation.
				requireEmailVerificationOnInvitation: true,
				// Single-org-per-instance: the one org is bootstrapped by the
				// /seed/admin HTTP action (apps/api/convex/auth/seedAdminHttp.ts) which
				// writes through the BetterAuth adapter directly. The public
				// `auth/organization/create` endpoint stays disabled so users
				// cannot create additional orgs and silently merge data with
				// the existing tenant.
				allowUserToCreateOrganization: false,
				organizationHooks: {
					afterAcceptInvitation: async ({ user }) => ensureMemberProfile(user),
					afterAddMember: async ({ user }) => ensureMemberProfile(user),
				},
				// Default role for organization creator
				creatorRole: 'owner',
				// Maximum members per organization (reasonable limit)
				membershipLimit: 50,
				// Invitation expiration: 7 days (in seconds)
				invitationExpiresIn: 60 * 60 * 24 * 7,
				// Email invitation handler - sends invitation emails via own MTA
				sendInvitationEmail: async (
					{ email, organization: org, inviter, invitation },
					request?: Request
				) => {
					// Resolved first, so an install with no sender fails without
					// spending the invitation's resend cooldown on a mail that never left.
					// BetterAuth drops the error, so it is noted at the invitation.
					const sender = systemSenderAddress();
					if (!sender) {
						await ctx.runMutation(internal.auth.invitationResend.recordNoSender, {
							invitationId: invitation.id,
							organizationId: org.id,
						});
						throw new SystemSenderNotConfiguredError();
					}
					const from = `Owlat <${sender}>`;
					// Single enforcement choke point for the 1/min-per-invite floor.
					// Every send path — first invite, cooperating-client resend, and a
					// raw `invite-member` API call with resend:true — routes through
					// this hook, so the throttle can't be bypassed. Throws (and thus
					// skips the send) when inside the cooldown; stamps otherwise.
					const sentAt = await ctx.runMutation(
						internal.auth.invitationResend.enforceResendThrottle,
						{ invitationId: invitation.id, organizationId: org.id }
					);

					const siteUrl = getOptional('SITE_URL') || 'http://localhost:3000';

					// Build accept URL - BetterAuth uses the invitation ID
					const acceptUrl = `${siteUrl}/invite/accept?id=${encodeURIComponent(invitation.id)}`;

					// If this invitee was pre-added to a team inbox (reserved before the
					// invite was issued), name the inbox in the email and waiting
					// membership; otherwise send the generic org invite.
					const inboxContext = await ctx.runQuery(
						internal.mail.pendingInboxMembership.inboxInviteContextForEmail,
						{ organizationId: org.id, email }
					);

					// The invited person usually has no account yet and the organization
					// stores no language, so the mail is in the language of the person
					// who writes to them.
					const locale = await mailLocale(inviter.user.id, request);
					const copy = linkEmailCopy(locale);
					const inviterDisplayName = inviter.user.name || inviter.user.email;
					const content = inboxContext
						? inboxInviteEmail(
								org.name,
								inviterDisplayName,
								inviter.user.email,
								inboxContext.inboxAddress,
								acceptUrl,
								locale
							)
						: invitationEmail(
								org.name,
								inviterDisplayName,
								inviter.user.email,
								acceptUrl,
								invitation.role,
								locale
							);

					// BetterAuth drops an error of this hook, so the inviter would not hear
					// of a refused mail either: it goes out later, like the ones above.
					await ctx.runAction(internal.maintenance.systemMail.sendLinkEmail, {
						to: email,
						from,
						subject: inboxContext
							? copy.inboxInvite.subject(singleLine(inviterDisplayName), inboxContext.inboxAddress)
							: copy.invitation.subject(singleLine(org.name)),
						content,
						idempotencyKey: crypto.randomUUID(),
						expiresAt: new Date(invitation.expiresAt).getTime(),
						invitation: { id: invitation.id, sentAt },
					});
				},
			}),
		],
	};
};

// Factory function to create auth instance with proper context
export const createAuth = (ctx: ActionCtx, mail?: AuthMailOptions) => {
	return betterAuth(createAuthOptions(ctx, mail));
};
