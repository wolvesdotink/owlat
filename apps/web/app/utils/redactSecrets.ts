/** What a redacted credential reads as. Short, and obviously not a value. */
export const REDACTED_PLACEHOLDER = '[redacted]';

/**
 * Strip any entered credential out of a string before it is rendered, toasted
 * or logged.
 *
 * The credential itself never leaves the sealed apply/validate request — but a
 * provider's own error message can quote back the key it rejected, and an
 * unhandled `Error` can carry a request body in its message. That is the one
 * path by which a secret could reach a screen or a console, so every operator-
 * facing string in the wizard goes through here first. Shortest secrets are
 * replaced LAST so a value that contains another one is not half-redacted.
 */
export function redactSecrets(message: string, secrets: readonly string[]): string {
	const values = [...new Set(secrets.map((secret) => secret.trim()).filter((s) => s.length >= 4))];
	values.sort((a, b) => b.length - a.length);
	let redacted = message;
	for (const value of values) redacted = redacted.split(value).join(REDACTED_PLACEHOLDER);
	return redacted;
}
