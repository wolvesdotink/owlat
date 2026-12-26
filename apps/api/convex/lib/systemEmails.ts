import { v, type Infer } from 'convex/values';
import { escapeHtml } from '@owlat/shared/html';
import { appLocaleValidator, type AppLocale } from './appLocales';
import { linkEmailCopy } from './linkEmailCopy';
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
	role: string,
	locale: AppLocale
): SystemEmailContent {
	const { invitation: copy, linkHint, footer } = linkEmailCopy(locale);
	const roleLabel = copy.roles[role] ?? role.charAt(0).toUpperCase() + role.slice(1);
	const orgName = singleLine(organizationName);

	return {
		title: copy.title(orgName),
		lang: locale,
		sections: [
			{ kind: 'heading', text: copy.heading },
			{ kind: 'subheading', text: copy.subheading(orgName) },
			{
				kind: 'text',
				html: copy.body({
					inviter: strong(inviterName),
					email: inlineText(inviterEmail),
					organization: strong(orgName),
					role: strong(roleLabel, ACCENT_COLOR),
					roleLabel,
				}),
			},
			{ kind: 'text', html: copy.next },
			{ kind: 'action', label: copy.cta, url: acceptUrl, hint: linkHint },
			{ kind: 'note', html: copy.note },
		],
		footer,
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
	acceptUrl: string,
	locale: AppLocale
): SystemEmailContent {
	const { inboxInvite: copy, invitation, linkHint, footer } = linkEmailCopy(locale);
	return {
		title: copy.title(singleLine(inboxAddress)),
		lang: locale,
		sections: [
			{ kind: 'heading', text: copy.heading },
			{ kind: 'subheading', text: invitation.subheading(singleLine(organizationName)) },
			{
				kind: 'text',
				html: copy.body({
					inviter: strong(inviterName),
					email: inlineText(inviterEmail),
					inbox: strong(inboxAddress, ACCENT_COLOR),
					organization: strong(organizationName),
				}),
			},
			{ kind: 'text', html: copy.next },
			{ kind: 'action', label: copy.cta, url: acceptUrl, hint: linkHint },
			{ kind: 'note', html: copy.note },
		],
		footer,
	};
}

/** Password reset. */
export function passwordResetEmail(
	userName: string,
	resetUrl: string,
	locale: AppLocale
): SystemEmailContent {
	const { passwordReset: copy, greeting, linkHint, footer } = linkEmailCopy(locale);
	return {
		title: copy.heading,
		lang: locale,
		sections: [
			{ kind: 'heading', text: copy.heading },
			{ kind: 'subheading', text: greeting(singleLine(userName)) },
			{ kind: 'text', html: copy.body },
			{ kind: 'action', label: copy.cta, url: resetUrl, hint: linkHint },
			{ kind: 'note', html: copy.note },
		],
		footer,
	};
}

/** Address confirmation for a new account. BetterAuth sends it at sign-up and
 * whenever the person asks for the link again; invitation acceptance waits for
 * it, so the copy names that next step. */
export function accountVerificationEmail(
	userName: string,
	email: string,
	verifyUrl: string,
	locale: AppLocale
): SystemEmailContent {
	const { accountVerification: copy, greeting, linkHint, footer } = linkEmailCopy(locale);
	return {
		title: copy.heading,
		lang: locale,
		sections: [
			{ kind: 'heading', text: copy.heading },
			{ kind: 'subheading', text: greeting(singleLine(userName)) },
			{ kind: 'text', html: copy.body(strong(email)) },
			{ kind: 'action', label: copy.cta, url: verifyUrl, hint: linkHint },
			{ kind: 'note', html: copy.note },
		],
		footer,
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
	verifyUrl: string,
	locale: AppLocale
): SystemEmailContent {
	const { changeLoginEmail: copy, greeting, linkHint, footer } = linkEmailCopy(locale);
	return {
		title: copy.heading,
		lang: locale,
		sections: [
			{ kind: 'heading', text: copy.heading },
			{ kind: 'subheading', text: greeting(singleLine(userName)) },
			{ kind: 'text', html: copy.body(strong(newEmail)) },
			{ kind: 'text', html: copy.next(inlineText(newEmail)) },
			{ kind: 'action', label: copy.cta, url: verifyUrl, hint: linkHint },
			{ kind: 'note', html: copy.note },
		],
		footer,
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
	verifyUrl: string,
	locale: AppLocale
): SystemEmailContent {
	const { newLoginEmail: copy, greeting, linkHint, footer } = linkEmailCopy(locale);
	return {
		title: copy.heading,
		lang: locale,
		sections: [
			{ kind: 'heading', text: copy.heading },
			{ kind: 'subheading', text: greeting(singleLine(userName)) },
			{ kind: 'text', html: copy.body(strong(newEmail)) },
			{ kind: 'text', html: copy.next },
			{ kind: 'action', label: copy.cta, url: verifyUrl, hint: linkHint },
			{ kind: 'note', html: copy.note },
		],
		footer,
	};
}

/**
 * Account-deletion confirmation, in the recipient's own language, with the
 * cancel link.
 *
 * It is about something irreversible: a person who set the interface to German
 * must not be asked to act on an English warning they may not read.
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
	teamName: string,
	locale: AppLocale
): SystemEmailContent {
	const { subscription: copy, linkHint } = linkEmailCopy(locale);
	const team = singleLine(teamName);
	return {
		title: copy.heading,
		lang: locale,
		sections: [
			{ kind: 'heading', text: copy.heading },
			{ kind: 'subheading', text: team },
			{ kind: 'text', html: copy.greeting(firstName ? inlineText(firstName) : undefined) },
			{ kind: 'text', html: copy.body },
			{ kind: 'action', label: copy.cta, url: confirmationUrl, hint: linkHint },
			{ kind: 'note', html: copy.note },
		],
		footer: copy.footer(team),
	};
}
