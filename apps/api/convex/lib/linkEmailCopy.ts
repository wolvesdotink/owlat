/**
 * The sentences of the mails that ask someone to follow a link: password
 * reset, address confirmation, email change, invitations and double opt-in.
 * The layout they fill is in `systemEmails.ts`; the callers pick the language.
 *
 * Both languages state the same link lifetimes and consequences. German
 * addresses the reader with "du". Parameters are finished pieces: HTML-safe
 * ones in a `body` or `next`, plain single-line text everywhere else.
 */

import type { AppLocale } from '@owlat/shared/appLocales';

/** What every one of these mails says around its own sentences. */
interface LinkMail {
	heading: string;
	/** The button. */
	cta: string;
	/** Small print: how long the link works, and what to do if it is not for you. */
	note: string;
}

interface LinkEmailCopy {
	greeting: (name: string) => string;
	linkHint: string;
	footer: string;
	invitation: LinkMail & {
		subject: (organization: string) => string;
		title: (organization: string) => string;
		subheading: (organization: string) => string;
		/** `roleLabel` is `role` without its markup. */
		body: (mail: {
			inviter: string;
			email: string;
			organization: string;
			role: string;
			roleLabel: string;
		}) => string;
		next: string;
		/**
		 * The app's label of each role, by its BetterAuth name. 'member' is the
		 * wire name of the role every product surface calls an editor.
		 */
		roles: Partial<Record<string, string>>;
	};
	inboxInvite: LinkMail & {
		subject: (inviter: string, inbox: string) => string;
		title: (inbox: string) => string;
		body: (mail: { inviter: string; email: string; inbox: string; organization: string }) => string;
		next: string;
	};
	passwordReset: LinkMail & { subject: string; body: string };
	accountVerification: LinkMail & { subject: string; body: (email: string) => string };
	changeLoginEmail: LinkMail & {
		subject: string;
		body: (newEmail: string) => string;
		next: (newEmail: string) => string;
	};
	newLoginEmail: LinkMail & { subject: string; body: (newEmail: string) => string; next: string };
	subscription: LinkMail & {
		subject: (team: string) => string;
		/** Without a name when the signup gave none. */
		greeting: (firstName: string | undefined) => string;
		body: string;
		footer: (team: string) => string;
	};
}

const EN: LinkEmailCopy = {
	greeting: (name) => `Hi ${name}`,
	linkHint: 'Or copy and paste this link into your browser:',
	footer: 'Sent by Owlat',
	invitation: {
		subject: (organization) => `You're invited to join ${organization} on Owlat`,
		title: (organization) => `You're invited to join ${organization}`,
		heading: "You're invited!",
		subheading: (organization) => `Join ${organization} on Owlat`,
		body: ({ inviter, email, organization, role, roleLabel }) =>
			`${inviter} (${email}) has invited you to join ${organization} as ${/^[aeiou]/i.test(roleLabel) ? 'an' : 'a'} ${role}.`,
		next: 'Click the button below to accept the invitation and get started.',
		roles: { owner: 'Owner', admin: 'Admin', editor: 'Editor', member: 'Editor' },
		cta: 'Accept Invitation',
		note: "This invitation will expire in 7 days. If you didn't expect this invitation, you can safely ignore this email.",
	},
	inboxInvite: {
		subject: (inviter, inbox) => `${inviter} invited you to ${inbox}`,
		title: (inbox) => `You're invited to ${inbox} on Owlat`,
		heading: "You're invited to a team inbox",
		body: ({ inviter, email, inbox, organization }) =>
			`${inviter} (${email}) invited you to the shared inbox ${inbox} in ${organization}.`,
		next: 'Accept below to create your account. The inbox will be ready and waiting in your sidebar.',
		cta: 'Accept & join the inbox',
		note: "This invitation will expire in 7 days. If you didn't expect this invitation, you can safely ignore this email.",
	},
	passwordReset: {
		subject: 'Reset your password — Owlat',
		heading: 'Reset your password',
		body: 'We received a request to reset the password for your account. Click the button below to choose a new password.',
		cta: 'Reset Password',
		note: "This link expires 1 hour after it was requested. If you didn't request this, you can safely ignore this email.",
	},
	accountVerification: {
		subject: 'Confirm your email address — Owlat',
		heading: 'Confirm your email address',
		body: (email) =>
			`Click the button below to confirm ${email} and finish setting up your Owlat account. If you were invited to a team, you join it right after.`,
		cta: 'Confirm email address',
		note: "This link expires 1 hour after it was requested. If you didn't create an account, you can safely ignore this email.",
	},
	changeLoginEmail: {
		subject: 'Confirm your new email — Owlat',
		heading: 'Confirm your new email',
		body: (newEmail) =>
			`We received a request to change the email you use to sign in to ${newEmail}. Click the button below to approve the change.`,
		next: (newEmail) =>
			`We'll then send a final confirmation link to ${newEmail}. Your login email stays the same until that link is followed.`,
		cta: 'Approve email change',
		note: "If you didn't request this change, you can safely ignore this email and your login email will not change.",
	},
	newLoginEmail: {
		subject: 'Verify your new login email — Owlat',
		heading: 'Verify your new login email',
		body: (newEmail) =>
			`You're almost done. Click the button below to confirm ${newEmail} and start using it to sign in to Owlat.`,
		next: 'Your login email only changes once you follow this link.',
		cta: 'Verify new email',
		note: "If you didn't request this change, you can safely ignore this email and your login email will not change.",
	},
	subscription: {
		subject: (team) => `Confirm your subscription to ${team}`,
		heading: 'Confirm your subscription',
		greeting: (firstName) => (firstName ? `Hi ${firstName},` : 'Hi,'),
		body: 'Thank you for signing up! Please confirm your email address by clicking the button below to complete your subscription.',
		cta: 'Confirm subscription',
		note: "If you didn't request this email, you can safely ignore it.",
		footer: (team) => `Sent by Owlat on behalf of ${team}`,
	},
};

const DE: LinkEmailCopy = {
	greeting: (name) => `Hallo ${name}`,
	linkHint: 'Oder kopiere diesen Link in deinen Browser:',
	footer: 'Gesendet von Owlat',
	invitation: {
		subject: (organization) => `Du bist zu ${organization} auf Owlat eingeladen`,
		title: (organization) => `Du bist zu ${organization} eingeladen`,
		heading: 'Du bist eingeladen!',
		subheading: (organization) => `Tritt ${organization} auf Owlat bei`,
		body: ({ inviter, email, organization, role }) =>
			`${inviter} (${email}) hat dich zu ${organization} eingeladen. Deine Rolle: ${role}.`,
		next: 'Klicke unten auf die Schaltfläche, um die Einladung anzunehmen und loszulegen.',
		roles: { owner: 'Inhaber', admin: 'Admin', editor: 'Redakteur', member: 'Redakteur' },
		cta: 'Einladung annehmen',
		note: 'Diese Einladung läuft in 7 Tagen ab. Falls du sie nicht erwartet hast, kannst du diese E-Mail einfach ignorieren.',
	},
	inboxInvite: {
		subject: (inviter, inbox) => `${inviter} hat dich zu ${inbox} eingeladen`,
		title: (inbox) => `Du bist zu ${inbox} auf Owlat eingeladen`,
		heading: 'Du bist zu einem Team-Postfach eingeladen',
		body: ({ inviter, email, inbox, organization }) =>
			`${inviter} (${email}) hat dich zum gemeinsamen Postfach ${inbox} in ${organization} eingeladen.`,
		next: 'Nimm die Einladung unten an, um dein Konto zu erstellen. Das Postfach wartet dann schon in deiner Seitenleiste auf dich.',
		cta: 'Annehmen und dem Postfach beitreten',
		note: 'Diese Einladung läuft in 7 Tagen ab. Falls du sie nicht erwartet hast, kannst du diese E-Mail einfach ignorieren.',
	},
	passwordReset: {
		subject: 'Passwort zurücksetzen — Owlat',
		heading: 'Passwort zurücksetzen',
		body: 'Wir haben eine Anfrage erhalten, das Passwort für dein Konto zurückzusetzen. Klicke unten auf die Schaltfläche, um ein neues Passwort zu wählen.',
		cta: 'Passwort zurücksetzen',
		note: 'Dieser Link läuft 1 Stunde nach der Anfrage ab. Falls du das nicht angefordert hast, kannst du diese E-Mail einfach ignorieren.',
	},
	accountVerification: {
		subject: 'Bestätige deine E-Mail-Adresse — Owlat',
		heading: 'Bestätige deine E-Mail-Adresse',
		body: (email) =>
			`Klicke unten auf die Schaltfläche, um ${email} zu bestätigen und die Einrichtung deines Owlat-Kontos abzuschließen. Falls du in ein Team eingeladen wurdest, trittst du ihm direkt danach bei.`,
		cta: 'E-Mail-Adresse bestätigen',
		note: 'Dieser Link läuft 1 Stunde nach der Anfrage ab. Falls du kein Konto erstellt hast, kannst du diese E-Mail einfach ignorieren.',
	},
	changeLoginEmail: {
		subject: 'Bestätige deine neue E-Mail-Adresse — Owlat',
		heading: 'Bestätige deine neue E-Mail-Adresse',
		body: (newEmail) =>
			`Wir haben eine Anfrage erhalten, deine Anmelde-E-Mail in ${newEmail} zu ändern. Klicke unten auf die Schaltfläche, um die Änderung zu genehmigen.`,
		next: (newEmail) =>
			`Danach senden wir einen abschließenden Bestätigungslink an ${newEmail}. Deine Anmelde-E-Mail bleibt gleich, bis jemand diesem Link folgt.`,
		cta: 'Änderung genehmigen',
		note: 'Falls du diese Änderung nicht angefordert hast, kannst du diese E-Mail einfach ignorieren. Deine Anmelde-E-Mail ändert sich dann nicht.',
	},
	newLoginEmail: {
		subject: 'Bestätige deine neue Anmelde-E-Mail — Owlat',
		heading: 'Bestätige deine neue Anmelde-E-Mail',
		body: (newEmail) =>
			`Du hast es fast geschafft. Klicke unten auf die Schaltfläche, um ${newEmail} zu bestätigen. Ab dann meldest du dich damit bei Owlat an.`,
		next: 'Deine Anmelde-E-Mail ändert sich erst, wenn du diesem Link folgst.',
		cta: 'Neue E-Mail-Adresse bestätigen',
		note: 'Falls du diese Änderung nicht angefordert hast, kannst du diese E-Mail einfach ignorieren. Deine Anmelde-E-Mail ändert sich dann nicht.',
	},
	subscription: {
		subject: (team) => `Bestätige deine Anmeldung bei ${team}`,
		heading: 'Bestätige deine Anmeldung',
		greeting: (firstName) => (firstName ? `Hallo ${firstName},` : 'Hallo,'),
		body: 'Danke für deine Anmeldung! Bitte klicke unten auf die Schaltfläche, um deine E-Mail-Adresse zu bestätigen und die Anmeldung abzuschließen.',
		cta: 'Anmeldung bestätigen',
		note: 'Falls du diese E-Mail nicht angefordert hast, kannst du sie einfach ignorieren.',
		footer: (team) => `Gesendet von Owlat im Auftrag von ${team}`,
	},
};

const LINK_EMAIL_COPY: Record<AppLocale, LinkEmailCopy> = { en: EN, de: DE };

export function linkEmailCopy(locale: AppLocale): LinkEmailCopy {
	return LINK_EMAIL_COPY[locale];
}
