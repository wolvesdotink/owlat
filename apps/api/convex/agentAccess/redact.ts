/**
 * Keeps secrets out of what an operation answers. The functions behind the
 * operations mask what they can, but some show a new secret once to the person
 * who made it, and that person is not the agent. This is the one place every
 * answer passes through.
 */

export const HIDDEN = '[hidden]';

const SECRET_NAME =
	/(?:secret|password|passphrase|token|credentials?|signature|keyhash|keypreview|keyprefix|(?:api|private|signing|encryption)_?key(?:armored)?)$/i;

/** The formats Owlat mints secrets in, and PEM or PGP private keys, wherever they stand. */
const SECRET_VALUE =
	/\b(?:lm_live_|whsec_|omcp_|bk_)[A-Za-z0-9]{8,}|-----BEGIN [A-Z ]*PRIVATE KEY[A-Z ]*-----[\s\S]*?(?:-----END [A-Z ]*-----|$)/g;

const WEB_ADDRESS = /\bhttps?:\/\/[^\s"'<>]+/g;

/** Whether a field with this name holds a secret. */
export const isSecretName = (name: string) => SECRET_NAME.test(name);

function originOf(address: string): string {
	try {
		const { origin, href } = new URL(address);
		return href === `${origin}/` ? origin : `${origin}/${HIDDEN}`;
	} catch {
		return HIDDEN;
	}
}

export interface RedactOptions {
	/** Show only the origin of web addresses: the rest of a webhook URL can be its secret. */
	hidesUrls: boolean;
}

/**
 * `value` as JSON data without its secrets. Under a secret name every text goes,
 * and yes, no and numbers stay: they say whether a secret is set, not what it is.
 */
export function redact(value: unknown, options: RedactOptions, isSecret = false): unknown {
	if (typeof value === 'string') {
		if (isSecret) return value === '' ? value : HIDDEN;
		const text = value.replace(SECRET_VALUE, HIDDEN);
		return options.hidesUrls ? text.replace(WEB_ADDRESS, originOf) : text;
	}
	if (typeof value === 'bigint') return value.toString();
	if (value instanceof ArrayBuffer) return HIDDEN;
	if (Array.isArray(value)) return value.map((item) => redact(item, options, isSecret));
	if (typeof value === 'object' && value !== null) {
		return Object.fromEntries(
			Object.entries(value).map(([name, item]) => [
				name,
				redact(item, options, isSecret || isSecretName(name)),
			])
		);
	}
	return value;
}
