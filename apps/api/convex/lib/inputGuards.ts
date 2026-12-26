import { throwInvalidInput } from '../_utils/errors';
import { isValidEmail as sharedIsValidEmail } from '@owlat/shared/utils/validation';
import { normalizeEmail } from '@owlat/shared/address';

/**
 * `decodeURIComponent` that returns `null` instead of throwing on malformed
 * percent-encoding (e.g. a stray `%` in a path segment). Lets HTTP handlers map
 * a bad path segment to a 400 invalid_input rather than a generic 500.
 */
export function safeDecodeURIComponent(value: string): string | null {
	try {
		return decodeURIComponent(value);
	} catch {
		return null;
	}
}

/**
 * Fold an email into its canonical lookup key (trimmed + lowercased).
 * Re-exported from `@owlat/shared` so the Convex backend imports email
 * primitives from one local module.
 */
export { normalizeEmail };

/**
 * Validate an email address format.
 *
 * Delegates to the shared RFC-compliant validator and adds an RFC 5321
 * length cap (254 chars). This is the single source of truth for email
 * validation in the Convex backend.
 *
 * @param email - The email address to validate
 * @returns true if the email format is valid
 */
export function isValidEmail(email: string): boolean {
	if (email.length > 254) return false;
	return sharedIsValidEmail(email);
}

/** A JSON primitive: the value type `jsonPrimitiveRecord` accepts. */
export type JsonPrimitiveValue = string | number | boolean | null;

/**
 * Whether an untrusted JSON value is a flat object of primitives, the shape the
 * `jsonPrimitiveRecord` validator accepts. HTTP handlers check this before
 * passing request data to a mutation, so a nested value is a 400 at the
 * boundary instead of an argument-validation failure inside the call.
 */
export function isJsonPrimitiveRecord(value: unknown): value is Record<string, JsonPrimitiveValue> {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
	return Object.values(value).every(
		(entry) =>
			entry === null ||
			typeof entry === 'string' ||
			typeof entry === 'number' ||
			typeof entry === 'boolean'
	);
}

/** The most fields a Convex object can hold. */
const MAX_CONVEX_OBJECT_FIELDS = 1024;

/**
 * Convex refuses an object with more than 1024 fields, or with a key that is
 * longer than 1024 characters, starts with `$`, or holds a character outside
 * printable ASCII, and it throws while serializing a function's arguments.
 * The contract accepts any string key, so an HTTP handler passing a
 * client's record to a mutation checks it first and answers the caller's 400
 * with the message returned here, naming the record as `name`. Null when the
 * record can be stored.
 */
export function unstorableRecordMessage(
	record: Record<string, unknown> | undefined,
	name: string
): string | null {
	if (record === undefined) return null;
	const keys = Object.keys(record);
	if (keys.length > MAX_CONVEX_OBJECT_FIELDS) {
		return `${name} can hold at most ${MAX_CONVEX_OBJECT_FIELDS} entries`;
	}
	const storable = (key: string) =>
		key.length <= 1024 && !key.startsWith('$') && /^[\x20-\x7e]*$/.test(key);
	if (keys.every(storable)) return null;
	return `${name} keys must be printable ASCII, at most 1024 characters, and must not start with "$"`;
}

/**
 * Validate that a string looks like a valid Convex document ID.
 * Convex IDs are URL-safe base64 strings, typically 10+ characters.
 */
export function isValidConvexId(id: string): boolean {
	return /^[a-zA-Z0-9_-]{10,}$/.test(id);
}

/**
 * Validate string length and throw if exceeded.
 *
 * @param value - The string to validate
 * @param maxLen - Maximum allowed length
 * @param fieldName - Name of the field (for error messages)
 */
export function validateStringLength(value: string, maxLen: number, fieldName: string): void {
	if (value.length > maxLen) {
		throwInvalidInput(`${fieldName} must be at most ${maxLen} characters`);
	}
}

/** Standard length limits for common fields */
export const STRING_LIMITS = {
	NAME: 200,
	FILENAME: 255,
	MIME_TYPE: 255,
	EMAIL: 254,
	TAG: 200,
	QUESTION: 16000,
	SUBJECT: 1000,
	DESCRIPTION: 5000,
	EVENT_NAME: 100,
	URL: 2000,
	FORM_FIELD_VALUE: 10000,
} as const;

/**
 * Validate that a URL is safe for redirect (http/https only, valid hostname).
 * Prevents open redirect attacks via javascript:, data:, or other dangerous protocols.
 * Also rejects URLs with credentials (user:pass@host) that could confuse browsers.
 */
export function isSafeRedirectUrl(url: string): boolean {
	try {
		const parsed = new URL(url);
		if (!['http:', 'https:'].includes(parsed.protocol)) {
			return false;
		}
		if (!parsed.hostname) {
			return false;
		}
		// Reject URLs with embedded credentials (e.g., https://user:pass@evil.com)
		if (parsed.username || parsed.password) {
			return false;
		}
		return true;
	} catch {
		return false;
	}
}

/**
 * Sanitize a value for use in email headers (From name, Reply-To, etc.).
 * Strips control characters, newlines, and null bytes that could enable header injection.
 * Limits length to 200 characters.
 */
export function sanitizeEmailHeaderValue(value: string): string {
	return (
		value
			// Strip control characters (U+0000–U+001F, U+007F, U+0080–U+009F) except space
			.replace(/[\p{Cc}\p{Cf}]/gu, '')
			// Collapse whitespace
			.replace(/\s+/g, ' ')
			.trim()
			.slice(0, 200)
	);
}

/**
 * Wrap a promise with a timeout. Rejects if the promise doesn't resolve within `ms` milliseconds.
 */
export function withTimeout<T>(
	promise: Promise<T>,
	ms: number,
	msg = 'Operation timed out'
): Promise<T> {
	return Promise.race([
		promise,
		new Promise<never>((_, reject) => setTimeout(() => reject(new Error(msg)), ms)),
	]);
}
