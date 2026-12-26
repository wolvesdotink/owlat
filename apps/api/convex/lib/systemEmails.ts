import { v, type Infer } from 'convex/values';
import { escapeHtml } from '@owlat/shared/html';
import { appLocaleValidator, type AppLocale } from './appLocales';
import { deletionEmailCopy, systemEmailLocale } from './systemEmailCopy';

/**
 * What Owlat's own mails say: sign-in, invitations, double opt-in, bookings and
 * alerts. A mail is a list of sections, not HTML. The Node action that sends it
 * renders them (`systemEmailRender.ts`), so this module stays free of the
 * renderer: BetterAuth's hooks import it into the default runtime.
 *
 * A field named `html` holds inline markup. Whoever fills it escapes the values
 * people typed, with `inlineText` or `strong`. Every other field is plain text,
 * which the renderer escapes.
 */

const sectionValidator = v.union(
	v.object({ kind: v.literal('heading'), text: v.string() }),
	/** The small line under the heading. */
	v.object({ kind: v.literal('subheading'), text: v.string() }),
	v.object({ kind: v.literal('text'), html: v.string() }),
	/** A heading in a red box, for something that cannot be undone. */
	v.object({ kind: v.literal('warning'), heading: v.string(), html: v.string() }),
	v.object({ kind: v.literal('list'), items: v.array(v.string()) }),
	/** A button, and under it the same link written out for clients that block buttons. */
	v.object({ kind: v.literal('action'), label: v.string(), url: v.string(), hint: v.string() }),
	v.object({ kind: v.literal('detail'), label: v.string(), html: v.string() }),
	v.object({ kind: v.literal('divider') }),
	/** Small print. */
	v.object({ kind: v.literal('note'), html: v.string() })
);

export const systemEmailContentValidator = v.object({
	title: v.string(),
	/** The language of the text; it also sets the direction. */
	lang: appLocaleValidator,
	sections: v.array(sectionValidator),
	/** The line under the card, as plain text. */
	footer: v.optional(v.string()),
});

export type SystemEmailSection = Infer<typeof sectionValidator>;
export type SystemEmailContent = Infer<typeof systemEmailContentValidator>;

/** Colours the sections' own markup uses; `systemEmailRender.ts` holds the rest. */
const EMPHASIS_COLOR = '#f5f2ef';
export const ACCENT_COLOR = '#c4785a';

const DEFAULT_FOOTER = 'Sent by Owlat';
const LINK_HINT = 'Or copy and paste this link into your browser:';

/**
 * A value a person typed, on one line. A line break would start a new line in
 * the text part or the subject, and a direction override would reorder the text
 * after it.
 */
export function singleLine(value: string): string {
	return value
		.replace(/[\u202a-\u202e\u2066-\u2069]/g, '')
		.replace(/[\s\p{Cc}]+/gu, ' ')
		.trim();
}

/** A value a person typed, for a section's `html`. */
export function inlineText(value: string): string {
	return escapeHtml(singleLine(value));
}

function strong(value: string, color = EMPHASIS_COLOR): string {
	return `<strong style="color: ${color};">${inlineText(value)}</strong>`;
}

/** A link in a section's `html`. */
export function inlineLink(url: string, label = url): string {
	return `<a href="${escapeHtml(url)}">${escapeHtml(label)}</a>`;
}

/**
 * A mail of nothing but paragraphs, titled with its subject: the alerts and the
 * delivery tests. The paragraphs are HTML-safe text in the language `locale`
 * names, a stored `userProfiles.locale` or nothing for English.
 */
export function paragraphsEmail(
	title: string,
	locale: string | undefined,
	paragraphs: string[]
): SystemEmailContent {
	return {
		title,
		lang: systemEmailLocale(locale),
		sections: paragraphs.map((html) => ({ kind: 'text', html })),
	};
}

/** Invitation to join an organization. */
export function invitationEmail(
	organizationName: string,
	inviterName: string,
	inviterEmail: string,
	acceptUrl: string,
	role: string
): SystemEmailContent {
	// BetterAuth's wire role is 'member', but every product surface calls that
	// role 'Editor' — map to the app label so the email matches what the team page
	// (and the accept screen) show. Other roles use their capitalized wire name.
	const roleLabel = role === 'member' ? 'Editor' : role.charAt(0).toUpperCase() + role.slice(1);
	const article = /^[aeiou]/i.test(roleLabel) ? 'an' : 'a';
	const orgName = singleLine(organizationName);

	return {
		title: `You're invited to join ${orgName}`,
		lang: 'en',
		sections: [
			{ kind: 'heading', text: "You're invited!" },
			{ kind: 'subheading', text: `Join ${orgName} on Owlat` },
			{
				kind: 'text',
				html: `${strong(inviterName)} (${inlineText(inviterEmail)}) has invited you to join ${strong(orgName)} as ${article} ${strong(roleLabel, ACCENT_COLOR)}.`,
			},
			{ kind: 'text', html: 'Click the button below to accept the invitation and get started.' },
			{ kind: 'action', label: 'Accept Invitation', url: acceptUrl, hint: LINK_HINT },
			{
				kind: 'note',
				html: "This invitation will expire in 7 days. If you didn't expect this invitation, you can safely ignore this email.",
			},
		],
		footer: DEFAULT_FOOTER,
	};
}

/**
 * Invitation to join an organization AND a specific team inbox. Sent instead of
 * the generic org invite when the invitee has a reserved team-inbox membership
 * (see `mail/pendingMailbox.ts`) — it names the inbox so the person knows what
 * they're joining, and the membership is waiting for them the moment they accept.
 */
export function inboxInviteEmail(
	organizationName: string,
	inviterName: string,
	inviterEmail: string,
	inboxAddress: string,
	acceptUrl: string
): SystemEmailContent {
	return {
		title: `You're invited to ${singleLine(inboxAddress)} on Owlat`,
		lang: 'en',
		sections: [
			{ kind: 'heading', text: "You're invited to a team inbox" },
			{ kind: 'subheading', text: `Join ${singleLine(organizationName)} on Owlat` },
			{
				kind: 'text',
				html: `${strong(inviterName)} (${inlineText(inviterEmail)}) invited you to the shared inbox ${strong(inboxAddress, ACCENT_COLOR)} in ${strong(organizationName)}.`,
			},
			{
				kind: 'text',
				html: 'Accept below to create your account. The inbox will be ready and waiting in your sidebar.',
			},
			{ kind: 'action', label: 'Accept & join the inbox', url: acceptUrl, hint: LINK_HINT },
			{
				kind: 'note',
				html: "This invitation will expire in 7 days. If you didn't expect this invitation, you can safely ignore this email.",
			},
		],
		footer: DEFAULT_FOOTER,
	};
}

/** Password reset. */
export function passwordResetEmail(userName: string, resetUrl: string): SystemEmailContent {
	return {
		title: 'Reset your password',
		lang: 'en',
		sections: [
			{ kind: 'heading', text: 'Reset your password' },
			{ kind: 'subheading', text: `Hi ${singleLine(userName)}` },
			{
				kind: 'text',
				html: 'We received a request to reset the password for your account. Click the button below to choose a new password.',
			},
			{ kind: 'action', label: 'Reset Password', url: resetUrl, hint: LINK_HINT },
			{
				kind: 'note',
				html: "This link will expire in 1 hour. If you didn't request this, you can safely ignore this email.",
			},
		],
		footer: DEFAULT_FOOTER,
	};
}

/** Address confirmation for a new account. BetterAuth sends it at sign-up and
 * whenever the person asks for the link again; invitation acceptance waits for
 * it, so the copy names that next step. */
export function accountVerificationEmail(
	userName: string,
	email: string,
	verifyUrl: string
): SystemEmailContent {
	return {
		title: 'Confirm your email address',
		lang: 'en',
		sections: [
			{ kind: 'heading', text: 'Confirm your email address' },
			{ kind: 'subheading', text: `Hi ${singleLine(userName)}` },
			{
				kind: 'text',
				html: `Click the button below to confirm ${strong(email)} and finish setting up your Owlat account. If you were invited to a team, you join it right after.`,
			},
			{ kind: 'action', label: 'Confirm email address', url: verifyUrl, hint: LINK_HINT },
			{
				kind: 'note',
				html: "This link expires in 1 hour. If you didn't create an account, you can safely ignore this email.",
			},
		],
		footer: DEFAULT_FOOTER,
	};
}

/** Change-of-login-email confirmation, step 1. Sent to the CURRENT address so
 * only the account owner can approve moving the login email to a new address.
 * Following the link does NOT yet change the email — it triggers a second
 * verification email to the NEW address (see newLoginEmailVerificationEmail),
 * and only following THAT link commits the change. */
export function changeLoginEmailEmail(
	userName: string,
	newEmail: string,
	verifyUrl: string
): SystemEmailContent {
	return {
		title: 'Confirm your new email',
		lang: 'en',
		sections: [
			{ kind: 'heading', text: 'Confirm your new email' },
			{ kind: 'subheading', text: `Hi ${singleLine(userName)}` },
			{
				kind: 'text',
				html: `We received a request to change the email you use to sign in to ${strong(newEmail)}. Click the button below to approve the change.`,
			},
			{
				kind: 'text',
				html: `We'll then send a final confirmation link to ${inlineText(newEmail)}. Your login email stays the same until that link is followed.`,
			},
			{ kind: 'action', label: 'Approve email change', url: verifyUrl, hint: LINK_HINT },
			{
				kind: 'note',
				html: "If you didn't request this change, you can safely ignore this email and your login email will not change.",
			},
		],
		footer: DEFAULT_FOOTER,
	};
}

/** Change-of-login-email verification, final step. Sent to the NEW address.
 * BetterAuth's change-email flow delivers this through
 * emailVerification.sendVerificationEmail — for verified accounts it is the
 * second hop (after the current-address approval), and for unverified accounts
 * it is the only hop. Following the link is what actually commits the new login
 * email and marks it verified. */
export function newLoginEmailVerificationEmail(
	userName: string,
	newEmail: string,
	verifyUrl: string
): SystemEmailContent {
	return {
		title: 'Verify your new login email',
		lang: 'en',
		sections: [
			{ kind: 'heading', text: 'Verify your new login email' },
			{ kind: 'subheading', text: `Hi ${singleLine(userName)}` },
			{
				kind: 'text',
				html: `You're almost done. Click the button below to confirm ${strong(newEmail)} and start using it to sign in to Owlat.`,
			},
			{ kind: 'text', html: 'Your login email only changes once you follow this link.' },
			{ kind: 'action', label: 'Verify new email', url: verifyUrl, hint: LINK_HINT },
			{
				kind: 'note',
				html: "If you didn't request this change, you can safely ignore this email and your login email will not change.",
			},
		],
		footer: DEFAULT_FOOTER,
	};
}

/**
 * Account-deletion confirmation, in the recipient's own language, with the
 * cancel link.
 *
 * The first of these mails whose copy is translated (`lib/systemEmailCopy.ts`),
 * because it is the one this product sends about something irreversible: a
 * person who set the interface to German and then received an English warning
 * about their account being erased in 30 days is being asked to act on a
 * sentence they may not read.
 */
export function deletionEmail(
	email: string,
	scheduledDate: string,
	cancelUrl: string,
	locale: AppLocale = 'en'
): SystemEmailContent {
	const copy = deletionEmailCopy(locale);
	return {
		title: copy.title,
		lang: locale,
		sections: [
			{
				kind: 'warning',
				heading: `\u26a0\ufe0f ${copy.heading}`,
				html: copy.scheduledFor(inlineText(scheduledDate)),
			},
			{ kind: 'text', html: copy.greeting },
			{ kind: 'text', html: copy.received(inlineText(email)) },
			{ kind: 'text', html: copy.graceNote },
			{ kind: 'list', items: [...copy.deletedItems] },
			{ kind: 'text', html: copy.changedYourMind },
			{ kind: 'action', label: copy.cta, url: cancelUrl, hint: copy.linkFallback },
			{ kind: 'divider' },
			{ kind: 'note', html: copy.noActionNeeded },
			{ kind: 'note', html: copy.irreversible },
		],
		footer: copy.footer,
	};
}

/** Double-opt-in subscription confirmation. */
export function subscriptionConfirmationEmail(
	firstName: string | undefined,
	confirmationUrl: string,
	teamName: string
): SystemEmailContent {
	const team = singleLine(teamName);
	return {
		title: 'Confirm your subscription',
		lang: 'en',
		sections: [
			{ kind: 'heading', text: 'Confirm your subscription' },
			{ kind: 'subheading', text: team },
			{ kind: 'text', html: firstName ? `Hi ${inlineText(firstName)},` : 'Hi,' },
			{
				kind: 'text',
				html: 'Thank you for signing up! Please confirm your email address by clicking the button below to complete your subscription.',
			},
			{ kind: 'action', label: 'Confirm subscription', url: confirmationUrl, hint: LINK_HINT },
			{ kind: 'note', html: "If you didn't request this email, you can safely ignore it." },
		],
		footer: `Sent by Owlat on behalf of ${team}`,
	};
}
