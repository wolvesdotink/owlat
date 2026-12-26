import { describe, it, expect, vi } from 'vitest';
import {
	parseAddress,
	parseAddressList,
	extractDomain,
	extractDomainOrNull,
	type ParsedAddress,
} from '../address';
import type * as AddressModule from '@owlat/mail-message/parse/address';

/** The characters the bounded parser's scans read, through the adapters below. */
const scan = vi.hoisted(() => ({ chars: 0 }));

vi.mock('@owlat/mail-message/parse/address', async (importOriginal) => {
	const actual = await importOriginal<typeof AddressModule>();
	return {
		...actual,
		parseMailboxAddress: (raw: string) => actual.parseMailboxAddress(raw, scan),
		parseAddressList: (input: string) => actual.parseAddressList(input, scan),
	};
});

describe('parseAddressList', () => {
	it('returns an empty list for empty input', () => {
		expect(parseAddressList('')).toEqual([]);
	});
});

describe('extractDomain', () => {
	it('extracts the domain from a bare address', () => {
		expect(extractDomain('me@hl.camp')).toBe('hl.camp');
	});

	it('lowercases the domain', () => {
		expect(extractDomain('me@HL.CAMP')).toBe('hl.camp');
	});

	it('throws on invalid input', () => {
		expect(() => extractDomain('not an email')).toThrow(/Invalid email/);
		expect(() => extractDomain('')).toThrow(/Invalid email/);
	});
});

describe('extractDomainOrNull', () => {
	it('returns null on invalid input instead of throwing', () => {
		expect(extractDomainOrNull('not an email')).toBeNull();
		expect(extractDomainOrNull('')).toBeNull();
	});

	it('handles display-name wrapped addresses', () => {
		expect(extractDomainOrNull('"Marcel" <me@hl.camp>')).toBe('hl.camp');
	});
});

/**
 * Differential suite for the 2026-09 rewrite of `address.ts` into an adapter
 * over `@owlat/mail-message`'s parser.
 *
 * The pre-rewrite implementation is inlined below as the oracle. Copying ~35
 * lines of retired code into a test is the only way to assert the property
 * that matters — "the swap did not move any behaviour we did not mean to
 * move" — since the original is gone from the source tree. Every input the
 * two agree on lives in AGREE; every input they do NOT agree on is listed
 * individually under `deliberate divergences` with the reason, so a future
 * reader can tell a fix from a regression without re-deriving it.
 */
const legacyParseAddress = (input: string): ParsedAddress | null => {
	const trimmed = input.trim();
	if (!trimmed) return null;
	const angle = trimmed.match(/^(.*?)<\s*([^>]+?)\s*>\s*$/);
	if (angle && angle[1] !== undefined && angle[2] !== undefined) {
		const rawName = angle[1].trim().replace(/^"(.*)"$/, '$1');
		const address = angle[2].toLowerCase();
		if (!address.includes('@')) return null;
		return { name: rawName || undefined, address };
	}
	const bareMatch = trimmed.match(/([^\s<>]+@[^\s<>]+)/);
	if (!bareMatch || bareMatch[1] === undefined) return null;
	return { address: bareMatch[1].toLowerCase() };
};

const legacyParseAddressList = (value: string): ParsedAddress[] => {
	const out: ParsedAddress[] = [];
	let depth = 0;
	let inQuote = false;
	let buf = '';
	const flush = (): void => {
		const parsed = legacyParseAddress(buf);
		if (parsed) out.push(parsed);
		buf = '';
	};
	for (let i = 0; i < value.length; i++) {
		const ch = value[i];
		if (ch === '"') inQuote = !inQuote;
		if (!inQuote && ch === '<') depth += 1;
		if (!inQuote && ch === '>') depth -= 1;
		if (ch === ',' && depth === 0 && !inQuote) {
			flush();
			continue;
		}
		buf += ch;
	}
	flush();
	return out;
};

/**
 * Everything the pre-rewrite tests covered, plus the malformed and
 * quoted-local-part shapes they did not. The adapter must be byte-identical
 * to the retired parser on all of them.
 */
const AGREE = [
	'me@hl.camp',
	'Me@HL.Camp',
	'Marcel <me@hl.camp>',
	'"Marcel Pfeifer" <me@hl.camp>',
	'no email here',
	'',
	'   ',
	'\t\r\n ',
	'Bad <invalid>',
	'"Smith, John" <john@x.com>, jane@y.com',
	'Alice <a@x.com>, b@y.com, "Bob" <c@z.com>',
	// A single field whose display phrase carries an unquoted comma: `parseAddress`
	// must NOT read it as a list separator, which is why the adapter delegates to
	// the single-mailbox entry point rather than to `parseAddressList(x)[0]`.
	'Smith, John <j@x.com>',
	// Quoted local parts holding the two characters that drive the scanners.
	'"weird@local"@example.com',
	'"Doe, John" <"j,d"@x.com>',
	// An INNER separator is left alone: `a@x.com,,b@y.com` is a malformed single
	// field and guessing which half was meant would be worse than passing it on.
	'a@x.com,,b@y.com',
	// Angle-bracket nesting and unbalanced brackets.
	'A <<a@x.com>>',
	'<<a@x.com>',
	'Name <a@x.com',
	'a@x.com>',
	'<a@x.com>',
	'< a@x.com >',
	' \t me@hl.camp \t ',
	',',
	';',
];

describe('parser swap — agreement with the retired implementation', () => {
	it.each(AGREE)('parseAddress(%j) is unchanged', (input) => {
		expect(parseAddress(input)).toEqual(legacyParseAddress(input));
	});

	it.each(AGREE)('parseAddressList(%j) is unchanged', (input) => {
		expect(parseAddressList(input)).toEqual(legacyParseAddressList(input));
	});
});

describe('parser swap — deliberate divergences', () => {
	it('no longer mistakes a leading RFC 5322 comment for the address', () => {
		// The retired parser returned the comment itself: `{ address: '(a@b.com)' }`.
		expect(legacyParseAddress('(a@b.com) real@z.com')).toEqual({ address: '(a@b.com)' });
		expect(parseAddress('(a@b.com) real@z.com')).toEqual({
			name: 'a@b.com',
			address: 'real@z.com',
		});
	});

	it('keeps a comma inside a comment from splitting the list', () => {
		expect(parseAddressList('a@x.com (comment, with comma), b@y.com')).toEqual([
			{ name: 'comment, with comma', address: 'a@x.com' },
			{ address: 'b@y.com' },
		]);
	});

	it('drops a comment from an explicit display phrase (it is not part of the name)', () => {
		expect(parseAddress('Bob (the builder) <bob@x.com>')).toEqual({
			name: 'Bob',
			address: 'bob@x.com',
		});
	});

	it('yields no recipients for an empty group', () => {
		expect(parseAddressList('Undisclosed recipients:;')).toEqual([]);
	});

	/**
	 * The bare-address scan's character class (`[^\s<>]`) admits `,` and `;`, so
	 * a single field parsed without the list scan kept the separator glued to the
	 * address. That is not cosmetic: the trailing comma survives `normalizeEmail`
	 * and reaches suppression lists, blocklists and routing lookups as an address
	 * that silently matches nothing.
	 */
	it('strips a trailing separator the bare scan used to keep', () => {
		expect(legacyParseAddress('a@x.com, b@y.com')).toEqual({ address: 'a@x.com,' });
		expect(parseAddress('a@x.com, b@y.com')).toEqual({ address: 'a@x.com' });
		expect(parseAddress('a@x.com,')).toEqual({ address: 'a@x.com' });
		expect(parseAddress('a@x.com;')).toEqual({ address: 'a@x.com' });
	});

	it('strips a trailing separator from a quoted local part too', () => {
		expect(legacyParseAddress('"a,b"@example.com, c@d.com')).toEqual({
			address: '"a,b"@example.com,',
		});
		expect(parseAddress('"a,b"@example.com, c@d.com')).toEqual({
			address: '"a,b"@example.com',
		});
	});

	it('strips a LEADING separator, with or without a following space', () => {
		// Without the space the scan swallowed the separator into the local part
		// (`,a@x.com`); with it, the old scan already skipped past.
		expect(legacyParseAddress(',a@x.com')).toEqual({ address: ',a@x.com' });
		expect(parseAddress(',a@x.com')).toEqual({ address: 'a@x.com' });
		expect(parseAddress(';a@x.com')).toEqual({ address: 'a@x.com' });
		expect(parseAddress(', a@x.com')).toEqual({ address: 'a@x.com' });
		expect(parseAddress(',a@x.com,')).toEqual({ address: 'a@x.com' });
	});

	it('applies the same rule inside angle brackets, so the two forms agree', () => {
		expect(parseAddress('<a@x.com,>')).toEqual({ address: 'a@x.com' });
		expect(parseAddress('Name <a@x.com;>')).toEqual({ name: 'Name', address: 'a@x.com' });
	});

	it('rejects a token that was separators on either side of the @', () => {
		// Stripping must not manufacture an address out of punctuation.
		for (const garbage of [',@,', ',@x.com', 'a@,', '@x.com', 'a@', ',,,', ' , ; ']) {
			expect(parseAddress(garbage)).toBeNull();
			expect(parseAddressList(garbage)).toEqual([]);
		}
	});
});

/**
 * `apps/imap`'s APPEND header extractor calls `parseAddressList` four times on
 * headers the connecting client supplies verbatim. This is the shape that path
 * sees: MIME-decoded upstream, folded, with a group and a quoted comma.
 */
describe('IMAP APPEND header shapes', () => {
	it('parses a folded To: header with a group and a quoted comma', () => {
		const header = '"Smith, John" <john@x.com>, Team: a@y.com, b@z.com;, c@w.com';
		expect(parseAddressList(header)).toEqual([
			{ name: 'Smith, John', address: 'john@x.com' },
			{ address: 'a@y.com' },
			{ address: 'b@z.com' },
			{ address: 'c@w.com' },
		]);
	});
});
