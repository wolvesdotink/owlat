/**
 * The deterministic filter for questions that ask for a secret. In a module of
 * its own, away from the zod schemas in `clarificationSlots.ts`: mailbox
 * modules reach this check through `mail/ai/composeDraftPolicy.ts`, and every
 * import they carry is evaluated inside a cold query's one second.
 */

/**
 * Phrases that mark a question as a credential / one-time-code solicitation.
 * A legitimate reply NEVER needs the owner to type these into a chip, and
 * inbound mail asking for them is phishing — so any generated question that
 * looks like it is fishing for a secret is dropped outright, regardless of the
 * model's judgment.
 */
const CREDENTIAL_SOLICITATION =
	/\b(password|passwort|kennwort|mot de passe|contraseña|passphrase|passcode|pin\b|otp\b|one[-\s]?time\s*(code|password|pin)|2fa|mfa|verification\s*code|security\s*code|auth(?:entication)?\s*code|social\s*security|ssn\b|credit\s*card|card\s*number|cvv|cvc|routing\s*number|account\s*number|api[-\s]?key|secret\s*key|private\s*key|seed\s*phrase|recovery\s*(phrase|code))\b/i;

/** True when a question is fishing for a secret the owner must never disclose. */
export function isCredentialSolicitation(text: string): boolean {
	return CREDENTIAL_SOLICITATION.test(text);
}
