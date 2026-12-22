/**
 * An AddressObject layer over a self-contained RFC 5322 mailbox primitive.
 *
 * `mail-message` is the in-house parser that replaces mailparser, so it owns
 * its own mailbox primitive rather than depending back on the foundational
 * `@owlat/shared` package — that keeps the workspace graph one-directional
 * (`shared` re-exports the header helpers *from* `mail-message`; nothing flows
 * back). On top of the single-mailbox parse this module adds what a message
 * parser needs: RFC 5322 group syntax (`Team: a@x, b@y;`), a decoded display
 * `name`, a `.text` reconstruction of the whole list, and the mailparser-style
 * single-header-vs-many-headers duality (`from` is one object, repeated `To:`
 * headers are an array).
 */

import { collapseControlChars, decodeHeaderValue } from './headers';

/** One parsed mailbox, or (when `group` is set) a group container. */
export interface EmailAddress {
	/**
	 * Display name, decoded through RFC 2047, as one line: control characters
	 * an encoded word carried become a space. Empty string when absent.
	 */
	name: string;
	/** Mailbox address, lowercased. Empty string for a group container. */
	address: string;
	/** Members, present only when this entry is an RFC 5322 group. */
	group?: EmailAddress[];
}

/** The raw name/address of a single mailbox before RFC 2047 decoding. */
interface RawMailbox {
	name?: string;
	address: string;
}

/**
 * Defensive upper bound on the length of an address-header value handed to the
 * parser. Address headers (`To:`, `Cc:`, …) reach this parser straight off the
 * wire — the unauthenticated MX accepts a DATA body up to 10 MiB and nothing
 * upstream of `parse/` caps header size. A real RFC 5322 address-list header is
 * at most a few hundred bytes; anything past 16 KiB is already absurd. Capping
 * the input here keeps every scan in this module strictly bounded so a single
 * hostile header can never drive superlinear work (defense in depth even if a
 * future regex change reintroduces backtracking). Exceeding the cap degrades
 * gracefully — we parse the leading 16 KiB and drop the rest — and NEVER
 * throws, honoring the parser's never-throws/bounded contract.
 */
export const MAX_ADDRESS_HEADER_LENGTH = 16 * 1024;

/**
 * Counts the characters the address scans read, for the tests that hold them
 * to linear work: the list scan's pass, each mailbox's comment pass,
 * angle-addr split and bare-address scan, and each group-name check's search
 * for `@`.
 */
interface AddressScanMeter {
	chars: number;
}

/** Whether `buf` holds an `@`, metering the characters the search reads. */
function includesAt(buf: string, meter: AddressScanMeter | undefined): boolean {
	const at = buf.indexOf('@');
	if (meter) meter.chars += at === -1 ? buf.length : at + 1;
	return at !== -1;
}

/**
 * Strip RFC 5322 CFWS comments (`(...)`, nesting- and quoted-pair-aware) from a
 * mailbox token, returning the comment-free text and the comment contents in
 * order. Parentheses inside a quoted string are literal and are NOT treated as
 * comment delimiters, so a quoted local-part (`"a(b"@x`) or quoted display name
 * (`"Foo (Bar)"`) survives intact. An unterminated comment consumes the rest of
 * the token (matching a lenient real-world parser). The scan is a single O(n)
 * pass with no backtracking, preserving the module's bounded-work contract.
 */
function stripComments(input: string): { stripped: string; comments: string[] } {
	let stripped = '';
	const comments: string[] = [];
	let inQuote = false;
	let depth = 0;
	let comment = '';
	for (let i = 0; i < input.length; i++) {
		const ch = input[i]!;
		if (depth > 0) {
			if (ch === '\\' && i + 1 < input.length) {
				comment += input[++i]!;
			} else if (ch === '(') {
				depth += 1;
				comment += ch;
			} else if (ch === ')') {
				depth -= 1;
				if (depth === 0) {
					comments.push(comment);
					comment = '';
				} else {
					comment += ch;
				}
			} else {
				comment += ch;
			}
			continue;
		}
		if (inQuote) {
			stripped += ch;
			if (ch === '\\' && i + 1 < input.length) {
				stripped += input[++i]!;
			} else if (ch === '"') {
				inQuote = false;
			}
			continue;
		}
		if (ch === '"') {
			inQuote = true;
			stripped += ch;
		} else if (ch === '(') {
			depth = 1;
			comment = '';
		} else {
			stripped += ch;
		}
	}
	if (depth > 0) comments.push(comment); // unterminated comment
	return { stripped, comments };
}

/**
 * Drop the list separators (`,` / `;`) an address token can carry off a
 * malformed header, returning `null` when nothing shaped like `local@domain`
 * survives.
 *
 * The bare-address scan's character class (`[^\s<>]`) admits the separators
 * themselves, so `parseMailbox('a@x.com, b@y.com')` used to answer
 * `a@x.com,` — a single field parsed WITHOUT the list scan (an API `from`, an
 * inbound recipient) is exactly where that happens, and `,a@x.com` is the
 * mirror case when no space follows the separator. A trailing `;` arrives the
 * same way from a group terminator the list scan did not consume.
 *
 * Leaving one attached is worse than dropping the token: a separator is never
 * part of an address, but it survives `normalizeEmail` intact and so reaches
 * suppression lists, blocklists and routing lookups as an address that
 * silently matches the same mailbox written cleanly.
 */
function stripAddressSeparators(address: string): string | null {
	// The trailing separators are walked from the end: a `[,;]+$` pattern is
	// retried from every separator of a run in the middle of the token.
	let end = address.length;
	while (end > 0 && (address[end - 1] === ',' || address[end - 1] === ';')) end -= 1;
	const stripped = address.slice(0, end).replace(/^[,;]+/, '');
	const at = stripped.indexOf('@');
	// Both a local part and a domain must survive; a token that was separators
	// on one side of the `@` was never an address.
	if (at <= 0 || at === stripped.length - 1) return null;
	return stripped;
}

/**
 * The first run of characters other than whitespace and angle brackets that
 * holds an `@` with something on both sides, or `null`. Each run is read once:
 * a `[^\s<>]+@[^\s<>]+` pattern rereads a run without an `@` from every one of
 * its characters.
 */
function firstBareAddress(text: string, meter: AddressScanMeter | undefined): string | null {
	for (const [run] of text.matchAll(/[^\s<>]+/g)) {
		if (meter) meter.chars += run.length;
		const at = run.indexOf('@', 1);
		if (at !== -1 && at < run.length - 1) return run;
	}
	return null;
}

/**
 * Parse one mailbox token. Accepts `email@host`, `<email@host>`, or
 * `"Name" <email@host>` / `Name <email@host>`; returns `null` when no
 * `local@domain` can be extracted. Address is lowercased; a surrounding pair
 * of quotes is stripped from the display name (RFC 2047 decoding happens in
 * {@link parseMailboxAddress}).
 *
 * RFC 5322 CFWS comments (`(...)`) are removed before address extraction so a
 * leading/trailing comment cannot be mistaken for the address itself (mailparser
 * parity: `(x@y) real@z` → address `real@z`, not `(x@y)`); when the token carries
 * no display phrase, the comment text becomes the display name, matching the
 * oracle.
 *
 * The display-name / angle-addr split is performed with plain index scans
 * (`lastIndexOf`/`indexOf`) rather than a regex: the previous anchored pattern
 * `/^(.*?)<\s*([^>]+?)\s*>\s*$/` backtracked catastrophically (O(n^2)) on a
 * long run of `<` with no closing `>`, so a crafted address header could pin a
 * core for minutes. This scan is O(n) and produces identical results for every
 * valid input (verified against the differential mailparser oracle).
 */
function parseMailbox(input: string, meter?: AddressScanMeter): RawMailbox | null {
	// The same defensive bound {@link parseAddressList} applies, repeated here
	// because a mailbox is also parsed WITHOUT going through the list scan:
	// `parseMailboxAddress` is the entry point `@owlat/shared`'s single-address
	// parser adapts, and it is handed raw `From:` values straight off the wire.
	// Truncating keeps `stripComments` and the bare-address scan below bounded
	// no matter which door the input came through. Tokens arriving from
	// `parseAddressList` are already under the cap, so this is a no-op for them.
	if (input.length > MAX_ADDRESS_HEADER_LENGTH) {
		input = input.slice(0, MAX_ADDRESS_HEADER_LENGTH);
	}
	const { stripped, comments } = stripComments(input);
	const trimmed = stripped.trim();
	// One pass for the comments, at most one more for the angle-addr split.
	if (meter) meter.chars += input.length + trimmed.length;
	if (!trimmed) return null;
	// A comment stands in as the display name only when no explicit phrase exists.
	const commentName = comments.length > 0 ? comments.join(' ').trim() || undefined : undefined;
	// Angle-addr form: `[display] <addr>`. The old lazy regex chose the LEFTMOST
	// `<` whose content reached a trailing `>` at end-of-string with no `>` in
	// between. Reproduce that in linear time: the terminal `>` is the last char
	// (input is trimmed), the opening `<` is the first `<` after the previous
	// `>` (so the angle content holds no `>`), and empty content means "no angle
	// match" — fall through to the bare-address scan exactly as the regex did.
	if (trimmed.endsWith('>')) {
		const finalGt = trimmed.length - 1;
		const prevGt = trimmed.lastIndexOf('>', finalGt - 1);
		const openLt = trimmed.indexOf('<', prevGt + 1);
		if (openLt !== -1 && openLt < finalGt) {
			const content = trimmed.slice(openLt + 1, finalGt).trim();
			if (content !== '') {
				const rawName =
					trimmed
						.slice(0, openLt)
						.trim()
						.replace(/^"(.*)"$/, '$1') || commentName;
				const address = stripAddressSeparators(content.toLowerCase());
				if (address === null) return null;
				return { name: rawName || undefined, address };
			}
		}
	}
	const run = firstBareAddress(trimmed, meter);
	if (run === null) return null;
	const bare = stripAddressSeparators(run.toLowerCase());
	return bare === null ? null : { name: commentName, address: bare };
}

/** The parsed contents of one address header. */
export interface AddressObject {
	/** Top-level mailboxes and groups in document order. */
	value: EmailAddress[];
	/** A canonical reconstruction of the list (`"Doe, John" <j@x>, b@y`). */
	text: string;
}

const NAME_NEEDS_QUOTING = /[()<>[\]:;@\\",.]/;

/**
 * Parse ONE mailbox token — no list splitting, no group syntax — into an
 * {@link EmailAddress}, or `null` when no `local@domain` can be extracted.
 * The display name is decoded through RFC 2047 and is `''` when absent.
 *
 * Exported because a single-address field (an API's `from`, an inbound
 * recipient, a `From:` header the caller already knows holds one mailbox) must
 * NOT be run through the list scan: an unquoted comma in a display phrase
 * (`Smith, John <j@x>`) is a list separator there and would truncate the name.
 * `@owlat/shared`'s `parseAddress` is the adapter over this.
 */
export function parseMailboxAddress(raw: string, meter?: AddressScanMeter): EmailAddress | null {
	const parsed = parseMailbox(raw, meter);
	if (!parsed) return null;
	return {
		name: parsed.name === undefined ? '' : displayName(parsed.name),
		address: parsed.address,
	};
}

/**
 * A display or group name as one line of text. An RFC 2047 encoded word can
 * carry any byte, CR and LF included, so the decoded name has its control
 * characters collapsed, as the subject has.
 */
function displayName(raw: string): string {
	return collapseControlChars(decodeHeaderValue(raw));
}

/**
 * Split an address-list header into its top-level mailboxes and groups,
 * honoring quoted strings, angle brackets, and `name: … ;` group syntax so a
 * comma inside any of those does not split the list.
 */
export function parseAddressList(input: string, meter?: AddressScanMeter): EmailAddress[] {
	// Defensive bound: never scan more than MAX_ADDRESS_HEADER_LENGTH bytes of a
	// single address header. A legitimate header is orders of magnitude shorter;
	// truncating a hostile one keeps this loop (and every per-token parse it
	// drives) linear and bounded. Degrade gracefully — parse what fits, drop the
	// rest — rather than throw, per the never-throws contract.
	if (input.length > MAX_ADDRESS_HEADER_LENGTH) {
		input = input.slice(0, MAX_ADDRESS_HEADER_LENGTH);
	}
	const result: EmailAddress[] = [];
	let group: { name: string; members: EmailAddress[] } | null = null;
	let buf = '';
	let inQuote = false;
	let angle = 0;
	let comment = 0;

	const flushInto = (target: EmailAddress[]): void => {
		if (buf.trim() === '') {
			buf = '';
			return;
		}
		const addr = parseMailboxAddress(buf, meter);
		if (addr) target.push(addr);
		buf = '';
	};

	for (let i = 0; i < input.length; i++) {
		if (meter) meter.chars += 1;
		const ch = input[i]!;
		// Inside an RFC 5322 comment: buffer bytes verbatim (parseMailbox strips the
		// comment later) so an inner `,` / `:` / `;` / `<` / `>` cannot split the list
		// or open a spurious group. Comments never start inside a quoted string.
		if (comment > 0) {
			buf += ch;
			if (ch === '\\' && i + 1 < input.length) {
				buf += input[++i]!;
			} else if (ch === '(') {
				comment += 1;
			} else if (ch === ')') {
				comment -= 1;
			}
			continue;
		}
		if (ch === '"') {
			inQuote = !inQuote;
			buf += ch;
			continue;
		}
		if (inQuote) {
			buf += ch;
			continue;
		}
		if (ch === '(') {
			comment = 1;
			buf += ch;
			continue;
		}
		if (ch === '<') {
			angle += 1;
			buf += ch;
			continue;
		}
		if (ch === '>') {
			if (angle > 0) angle -= 1;
			buf += ch;
			continue;
		}
		if (angle > 0) {
			buf += ch;
			continue;
		}
		if (ch === ':' && group === null && !includesAt(buf, meter)) {
			group = { name: displayName(buf.trim()), members: [] };
			buf = '';
			continue;
		}
		if (ch === ',') {
			flushInto(group ? group.members : result);
			continue;
		}
		if (ch === ';' && group !== null) {
			flushInto(group.members);
			result.push({ name: group.name, address: '', group: group.members });
			group = null;
			continue;
		}
		buf += ch;
	}

	if (group !== null) {
		flushInto(group.members);
		result.push({ name: group.name, address: '', group: group.members });
	} else {
		flushInto(result);
	}
	return result;
}

function quoteName(name: string): string {
	return NAME_NEEDS_QUOTING.test(name) ? `"${name.replace(/(["\\])/g, '\\$1')}"` : name;
}

/** Reconstruct one address (or group) into its canonical header form. */
export function formatAddress(addr: EmailAddress): string {
	if (addr.group !== undefined) {
		const members = addr.group.map(formatAddress).join(', ');
		return members === '' ? `${quoteName(addr.name)}:;` : `${quoteName(addr.name)}: ${members};`;
	}
	if (addr.name !== '') return `${quoteName(addr.name)} <${addr.address}>`;
	return addr.address;
}

/** Reconstruct a whole list into its canonical header form. */
function formatAddressList(list: readonly EmailAddress[]): string {
	return list.map(formatAddress).join(', ');
}

/** Parse a single address header value into an {@link AddressObject}. */
export function parseAddressObject(value: string): AddressObject {
	const list = parseAddressList(value);
	return { value: list, text: formatAddressList(list) };
}

/**
 * Parse the values of one address header name. Mirrors mailparser's duality:
 * `undefined` when the header is absent, a single {@link AddressObject} when
 * present once, and an array when the header is repeated.
 */
export function parseAddressObjects(
	values: readonly string[]
): AddressObject | AddressObject[] | undefined {
	if (values.length === 0) return undefined;
	if (values.length === 1) return parseAddressObject(values[0]!);
	return values.map(parseAddressObject);
}

/** An address field as {@link parseAddressObjects} returns it. */
type AddressField = AddressObject | AddressObject[] | undefined;

/**
 * Every top-level mailbox of a `To:`/`Cc:`/`Bcc:`-shaped field, across repeated
 * headers, in document order. Group containers carry no address of their own
 * and are left out; an absent header yields `[]`.
 */
export function addressFieldList(field: AddressField): EmailAddress[] {
	if (!field) return [];
	const objs = Array.isArray(field) ? field : [field];
	const out: EmailAddress[] = [];
	for (const o of objs) {
		for (const v of o.value) {
			if (v.address) out.push(v);
		}
	}
	return out;
}

/**
 * The single mailbox of a `From:`-shaped field: the first entry of the field,
 * or `undefined` when the header is absent or that entry has no address (a
 * group). `parseMessage` collapses a repeated `From:` to the LAST instance
 * (mailparser `singleKeys` parity), so the array arm is a defensive fallback
 * that reads the LAST object, consistent with that collapse.
 */
export function primaryMailbox(field: AddressField): EmailAddress | undefined {
	const obj = Array.isArray(field) ? field[field.length - 1] : field;
	const first = obj?.value[0];
	return first?.address ? first : undefined;
}
