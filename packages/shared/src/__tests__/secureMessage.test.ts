import { describe, it, expect } from 'vitest';
import { parseBody } from '@owlat/mail-message/parse/body';
import {
	classifySecureMessage,
	classifyRawSecureMessage,
	extractArmoredCiphertext,
	extractClearsignedBlock,
	extractClearsignedText,
	isEncryptedClass,
	isSignedPgpMime,
} from '../secureMessage';
import {
	clearsignedBareBody,
	clearsignedBody,
	isClearsigned,
	isClearsignedText,
} from '../clearsignedBody';
import { SCALING_FACTOR, clearsignedBlankRun } from './hostileRegexInputs';

/** A real, structurally complete inline clearsigned body (RFC 4880 §7). */
const CLEARSIGNED_BODY = [
	'-----BEGIN PGP SIGNED MESSAGE-----',
	'Hash: SHA256',
	'',
	'Hello there',
	'-----BEGIN PGP SIGNATURE-----',
	'',
	'iQEcBAEBCgAGBQJ...',
	'-----END PGP SIGNATURE-----',
].join('\n');

/** The same body as a reply would quote it back — every line prefixed. */
function quoted(body: string, prefix = '> '): string {
	return body
		.split('\n')
		.map((line) => `${prefix}${line}`)
		.join('\n');
}

describe('classifySecureMessage', () => {
	it('detects PGP/MIME signed + encrypted from part content types', () => {
		expect(
			classifySecureMessage({ attachments: [{ contentType: 'application/pgp-signature' }] })
		).toBe('pgp-signed');
		expect(
			classifySecureMessage({ attachments: [{ contentType: 'application/pgp-encrypted' }] })
		).toBe('pgp-encrypted');
	});

	it('detects S/MIME signed + encrypted', () => {
		expect(
			classifySecureMessage({ attachments: [{ contentType: 'application/pkcs7-signature' }] })
		).toBe('smime-signed');
		expect(
			classifySecureMessage({ attachments: [{ contentType: 'application/x-pkcs7-mime' }] })
		).toBe('smime-encrypted');
	});

	it('detects inline armored PGP from the body', () => {
		expect(classifySecureMessage({ textBody: 'x\n-----BEGIN PGP MESSAGE-----\n...' })).toBe(
			'pgp-encrypted'
		);
		expect(classifySecureMessage({ textBody: CLEARSIGNED_BODY })).toBe('pgp-clearsigned');
	});

	it('returns none for ordinary mail', () => {
		expect(
			classifySecureMessage({
				attachments: [{ contentType: 'application/pdf', filename: 'a.pdf' }],
				textBody: 'hello',
			})
		).toBe('none');
	});

	it('flags encrypted classes', () => {
		expect(isEncryptedClass('pgp-encrypted')).toBe(true);
		expect(isEncryptedClass('smime-encrypted')).toBe(true);
		expect(isEncryptedClass('pgp-signed')).toBe(false);
		expect(isEncryptedClass('none')).toBe(false);
	});
});

describe('extractClearsignedText', () => {
	it('extracts the cleartext and undoes dash-escaping', () => {
		const body = [
			'-----BEGIN PGP SIGNED MESSAGE-----',
			'Hash: SHA256',
			'',
			'Hello world',
			'- -----dashed line',
			'-----BEGIN PGP SIGNATURE-----',
			'iQEcBAEBCgAGBQJ...',
			'-----END PGP SIGNATURE-----',
		].join('\n');
		expect(extractClearsignedText(body)).toBe('Hello world\n-----dashed line');
	});

	it('returns null for non-clearsigned bodies', () => {
		expect(extractClearsignedText('just a normal message')).toBeNull();
	});

	it('tolerates CRLF line endings', () => {
		const body = [
			'-----BEGIN PGP SIGNED MESSAGE-----',
			'Hash: SHA256',
			'',
			'Hello CRLF',
			'-----BEGIN PGP SIGNATURE-----',
			'sig',
			'-----END PGP SIGNATURE-----',
		].join('\r\n');
		expect(extractClearsignedText(body)).toBe('Hello CRLF');
	});
});

/**
 * Lock the classifier against the part shapes of real RFC 3156 / RFC 8551
 * messages. The `attachments` here mirror what the MIME parser records for each
 * leaf part of these canonical structures, so a future refactor can't silently
 * regress the wire-format detection — including its KNOWN coarseness (S/MIME
 * signed-data is reported as `smime-encrypted` because owlat does not parse the
 * PKCS#7 smime-type, only the pkcs7-mime content-type).
 */
describe('classifySecureMessage — real RFC fixtures', () => {
	it('RFC 3156 multipart/encrypted (protocol application/pgp-encrypted) -> pgp-encrypted', () => {
		// Content-Type: multipart/encrypted; protocol="application/pgp-encrypted"
		//   part 1: Content-Type: application/pgp-encrypted  (Version: 1)
		//   part 2: Content-Type: application/octet-stream   (the ciphertext)
		const cls = classifySecureMessage({
			attachments: [
				{ contentType: 'application/pgp-encrypted' },
				{ contentType: 'application/octet-stream', filename: 'encrypted.asc' },
			],
		});
		expect(cls).toBe('pgp-encrypted');
		expect(isEncryptedClass(cls)).toBe(true);
	});

	it('RFC 3156 multipart/signed (protocol application/pgp-signature) -> pgp-signed', () => {
		// Content-Type: multipart/signed; protocol="application/pgp-signature"
		//   part 1: the signed text/plain payload
		//   part 2: Content-Type: application/pgp-signature  (signature.asc)
		const cls = classifySecureMessage({
			attachments: [
				{ contentType: 'text/plain' },
				{ contentType: 'application/pgp-signature', filename: 'signature.asc' },
			],
			textBody: 'The signed message body.',
		});
		expect(cls).toBe('pgp-signed');
		expect(isEncryptedClass(cls)).toBe(false);
	});

	it('RFC 8551 S/MIME pkcs7-mime smime-type=signed-data -> smime-encrypted (known coarseness)', () => {
		// Content-Type: application/pkcs7-mime; smime-type=signed-data; name="smime.p7m"
		// This is actually a SIGNED message, but owlat keys only off the
		// pkcs7-mime content-type, so it is reported as smime-encrypted. This
		// assertion DOCUMENTS that limitation rather than claiming correctness.
		const cls = classifySecureMessage({
			attachments: [{ contentType: 'application/pkcs7-mime', filename: 'smime.p7m' }],
		});
		expect(cls).toBe('smime-encrypted');
	});

	it('RFC 8551 S/MIME multipart/signed (application/pkcs7-signature) -> smime-signed', () => {
		const cls = classifySecureMessage({
			attachments: [
				{ contentType: 'text/plain' },
				{ contentType: 'application/pkcs7-signature', filename: 'smime.p7s' },
			],
		});
		expect(cls).toBe('smime-signed');
	});

	it('detects an inline-armored encrypted body with no PGP/MIME part', () => {
		const cls = classifySecureMessage({
			attachments: [],
			textBody: 'see below\n-----BEGIN PGP MESSAGE-----\nhQ..\n-----END PGP MESSAGE-----\n',
		});
		expect(cls).toBe('pgp-encrypted');
	});
});

/**
 * The F1 raw-message structural gates — server twins of the classifier above.
 * Ingest (`mail/delivery.ts`) consumes these on the RAW RFC 5322 text, so they
 * are locked against real wire shapes here where the classifier lives.
 */
describe('raw-message gates — isSignedPgpMime / isClearsigned', () => {
	const signedRaw = [
		'From: alice@sender.test',
		'To: bob@example.com',
		'Subject: signed',
		'MIME-Version: 1.0',
		'Content-Type: multipart/signed; micalg=pgp-sha256;',
		'\tprotocol="application/pgp-signature"; boundary="sig-b"',
		'',
		'--sig-b',
		'Content-Type: text/plain; charset=utf-8',
		'',
		'Signed content.',
		'--sig-b',
		'Content-Type: application/pgp-signature; name="signature.asc"',
		'',
		'-----BEGIN PGP SIGNATURE-----',
		'',
		'iQ..',
		'-----END PGP SIGNATURE-----',
		'--sig-b--',
		'',
	].join('\r\n');

	const clearsignedRaw = [
		'From: alice@sender.test',
		'Subject: clearsigned',
		'Content-Type: text/plain; charset=utf-8',
		'',
		'-----BEGIN PGP SIGNED MESSAGE-----',
		'Hash: SHA256',
		'',
		'Hello',
		'-----BEGIN PGP SIGNATURE-----',
		'iQ..',
		'-----END PGP SIGNATURE-----',
		'',
	].join('\r\n');

	const encryptedRaw = [
		'Content-Type: multipart/encrypted;',
		'\tprotocol="application/pgp-encrypted"; boundary="enc-b"',
		'',
		'--enc-b',
		'Content-Type: application/pgp-encrypted',
		'',
		'Version: 1',
		'--enc-b',
		'Content-Type: application/octet-stream',
		'',
		'-----BEGIN PGP MESSAGE-----',
		'hQ..',
		'-----END PGP MESSAGE-----',
		'--enc-b--',
		'',
	].join('\r\n');

	it('detects RFC 3156 multipart/signed (folded protocol parameter included)', () => {
		expect(isSignedPgpMime(signedRaw)).toBe(true);
		expect(isClearsigned(signedRaw)).toBe(false);
		expect(classifyRawSecureMessage(signedRaw)).toBe('pgp-signed');
	});

	it('detects an inline clearsigned body', () => {
		expect(isClearsigned(clearsignedRaw)).toBe(true);
		expect(isSignedPgpMime(clearsignedRaw)).toBe(false);
	});

	/** `clearsignedRaw` with its body sent under `encoding`, a binary string. */
	function encodedClearsigned(encoding: 'base64' | 'quoted-printable', body: string): string {
		const encoded =
			encoding === 'base64'
				? Buffer.from(body, 'latin1').toString('base64')
				: body.replace(/[=\x80-\xff]/g, (c) => `=${c.charCodeAt(0).toString(16).toUpperCase()}`);
		return [
			'From: alice@sender.test',
			'Subject: clearsigned',
			'Content-Type: text/plain; charset=iso-8859-1',
			`Content-Transfer-Encoding: ${encoding}`,
			'',
			encoded,
			'',
		].join('\r\n');
	}
	const LATIN1_BLOCK = CLEARSIGNED_BODY.replace('Hello there', 'Gr\xfc\xdfe')
		.replace('iQEcBAEBCgAGBQJ...', 'iQEcBAEBCgAGBQJ==\n=AbCd')
		.replace(/\n/g, '\r\n');

	it('detects a clearsigned body hidden by base64, and hands back its decoded octets (#1300)', () => {
		const raw = encodedClearsigned('base64', LATIN1_BLOCK);
		expect(classifyRawSecureMessage(raw)).toBe('none');
		expect(isClearsigned(raw)).toBe(true);
		expect(clearsignedBody(raw)).toEqual({
			verifiable: true,
			text: LATIN1_BLOCK.replace(/\r\n/g, '\n').replace('Gr\xfc\xdfe', 'Grüße'),
			octets: LATIN1_BLOCK.replace(/\r\n/g, '\n'),
		});
	});

	it('reads a quoted-printable clearsigned body from its decoded octets, not its escaped armor', () => {
		const raw = encodedClearsigned('quoted-printable', LATIN1_BLOCK);
		expect(raw).toContain('=3D');
		expect(isClearsigned(raw)).toBe(true);
		expect(clearsignedBody(raw)).toEqual({
			verifiable: true,
			text: LATIN1_BLOCK.replace(/\r\n/g, '\n').replace('Gr\xfc\xdfe', 'Grüße'),
			octets: LATIN1_BLOCK.replace(/\r\n/g, '\n'),
		});
	});

	it('hands back the displayed body part of an 8-bit message', () => {
		const body = clearsignedBody(clearsignedRaw);
		expect(body).toMatchObject({ verifiable: true });
		const { octets } = body as { octets: string };
		expect(octets.startsWith('-----BEGIN PGP SIGNED MESSAGE-----')).toBe(true);
		expect(octets).not.toContain('Subject: clearsigned');
	});

	/** A multipart/mixed message of `parts` (header lines + body each). */
	function mixed(parts: Array<[string[], string]>): string {
		return [
			'From: alice@sender.test',
			'Subject: clearsigned',
			'Content-Type: multipart/mixed; boundary="mx"',
			'',
			...parts.flatMap(([headers, body]) => ['--mx', ...headers, '', body]),
			'--mx--',
			'',
		].join('\r\n');
	}
	const ATTACHED = [
		'Content-Type: text/plain; name="signed.txt"',
		'Content-Disposition: attachment',
		'Content-Transfer-Encoding: base64',
	];
	const attachedBlock = Buffer.from(
		CLEARSIGNED_BODY.replace('Hello there', 'Attached text'),
		'latin1'
	).toString('base64');

	it('never picks a clearsigned ATTACHMENT over the displayed body (#1300)', () => {
		const visible = CLEARSIGNED_BODY.replace('Hello there', 'Visible text');
		const raw = mixed([
			[ATTACHED, attachedBlock],
			[['Content-Type: text/plain; charset=utf-8'], visible],
		]);
		const { text } = clearsignedBody(raw) as { text: string };
		expect(text).toContain('Visible text');
		expect(text).not.toContain('Attached text');
	});

	it('a clearsigned attachment alone does not make the message clearsigned', () => {
		const raw = mixed([
			[['Content-Type: text/plain; charset=utf-8'], 'Nothing signed in the body.'],
			[ATTACHED, attachedBlock],
		]);
		expect(isClearsigned(raw)).toBe(false);
		expect(clearsignedBody(raw)).toBeNull();
	});

	it('with two text body parts, the block comes from the one the reader shows it from', () => {
		const raw = mixed([
			[['Content-Type: text/plain'], 'Unsigned preamble part.'],
			[['Content-Type: text/plain'], CLEARSIGNED_BODY],
			[['Content-Type: text/plain'], 'Mailing list footer.'],
		]);
		expect(clearsignedBody(raw)).toEqual({
			verifiable: true,
			text: CLEARSIGNED_BODY,
			octets: CLEARSIGNED_BODY,
		});
	});

	it('a block split across two body parts is clearsigned but not verifiable', () => {
		const [head, tail] = CLEARSIGNED_BODY.split('-----BEGIN PGP SIGNATURE-----');
		const raw = mixed([
			[['Content-Type: text/plain'], head!],
			[['Content-Type: text/plain'], `-----BEGIN PGP SIGNATURE-----${tail!}`],
		]);
		expect(isClearsigned(raw)).toBe(true);
		expect(clearsignedBody(raw)).toEqual({ verifiable: false, reason: 'split' });
	});

	it('a base64 body that only QUOTES a clearsigned block is not clearsigned', () => {
		const raw = encodedClearsigned('base64', `Thanks.\r\n${quoted(CLEARSIGNED_BODY)}`);
		expect(isClearsigned(raw)).toBe(false);
		expect(clearsignedBody(raw)).toBeNull();
	});

	/** A base64 body part (so any octets survive) under `charset`. */
	const base64Part = (charset: string, bytes: Buffer): [string[], string] => [
		[`Content-Type: text/plain; charset=${charset}`, 'Content-Transfer-Encoding: base64'],
		bytes.toString('base64'),
	];
	/** The block text the reader shows: its own body assembly, then its own extractor. */
	const readerShows = (raw: string) => extractClearsignedText(parseBody(raw).text ?? '');

	it('a UTF-16 block the reader shows above a valid ASCII block is not verifiable (#1300 r2)', () => {
		const altered = CLEARSIGNED_BODY.replace('Hello there', 'Altered text');
		const raw = mixed([
			base64Part('utf-16le', Buffer.from(altered, 'utf16le')),
			base64Part('us-ascii', Buffer.from(CLEARSIGNED_BODY, 'latin1')),
		]);
		// The reader decodes the UTF-16 part and shows its block.
		expect(readerShows(raw)).toBe('Altered text');
		expect(isClearsigned(raw)).toBe(true);
		expect(clearsignedBody(raw)).toEqual({ verifiable: false, reason: 'ambiguous' });
	});

	it('a single block in a UTF-16 part is clearsigned but not verifiable', () => {
		const raw = mixed([base64Part('utf-16', Buffer.from(`\ufeff${CLEARSIGNED_BODY}`, 'utf16le'))]);
		expect(readerShows(raw)).toBe('Hello there');
		expect(clearsignedBody(raw)).toEqual({ verifiable: false, reason: 'charset' });
	});

	it('two blocks in one body part are not verifiable', () => {
		const second = CLEARSIGNED_BODY.replace('Hello there', 'Second block');
		const raw = mixed([[['Content-Type: text/plain'], `${CLEARSIGNED_BODY}\n\n${second}`]]);
		expect(clearsignedBody(raw)).toEqual({ verifiable: false, reason: 'ambiguous' });
		expect(clearsignedBareBody(`${CLEARSIGNED_BODY}\n\n${second}`)).toEqual({
			verifiable: false,
			reason: 'ambiguous',
		});
	});

	it.each([
		[
			'ISO-8859-1',
			'iso-8859-1',
			Buffer.from(CLEARSIGNED_BODY.replace('Hello there', 'Grüße aus Köln'), 'latin1'),
		],
		[
			'UTF-8',
			'utf-8',
			Buffer.from(CLEARSIGNED_BODY.replace('Hello there', 'Grüße aus Köln'), 'utf8'),
		],
		[
			'windows-1251',
			'windows-1251',
			Buffer.concat([
				Buffer.from(CLEARSIGNED_BODY.split('Hello there')[0]!, 'latin1'),
				Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]),
				Buffer.from(CLEARSIGNED_BODY.split('Hello there')[1]!, 'latin1'),
			]),
		],
	])(
		'a single %s block: the reader and the verifier agree on its text',
		(_label, charset, bytes) => {
			const raw = mixed([
				[['Content-Type: text/plain'], 'Unsigned preamble part.'],
				base64Part(charset, bytes),
			]);
			const body = clearsignedBody(raw);
			expect(body).toMatchObject({ verifiable: true });
			const { text, octets } = body as { text: string; octets: string };
			expect(extractClearsignedText(text)).toBe(readerShows(raw));
			expect(octets).toBe(bytes.toString('latin1'));
			expect(readerShows(raw)).toMatch(/^(Grüße aus Köln|Привет)$/);
		}
	);

	it('PGP/MIME wins over a clearsigned text part, as it does over a raw one', () => {
		const signedWithBlock = signedRaw.replace('Signed content.', CLEARSIGNED_BODY);
		expect(isSignedPgpMime(signedWithBlock)).toBe(true);
		expect(isClearsigned(signedWithBlock)).toBe(false);
		expect(clearsignedBody(encryptedRaw.replace('Version: 1', CLEARSIGNED_BODY))).toBeNull();
	});

	it('an ENCRYPTED message is neither signed-plaintext nor clearsigned (sealed path wins)', () => {
		expect(isSignedPgpMime(encryptedRaw)).toBe(false);
		expect(isClearsigned(encryptedRaw)).toBe(false);
		expect(isEncryptedClass(classifyRawSecureMessage(encryptedRaw))).toBe(true);
	});

	it('plaintext mail passes both gates untouched', () => {
		const plain = 'From: x@y.z\r\nSubject: hi\r\n\r\nJust text.\r\n';
		expect(isSignedPgpMime(plain)).toBe(false);
		expect(isClearsigned(plain)).toBe(false);
		expect(classifyRawSecureMessage(plain)).toBe('none');
	});
});

/**
 * FU1: innocent mail must never reach the warn-tone "signature invalid" badge.
 * Merely CONTAINING armor (a reply quoting a signed message) or naming a
 * content type used to classify as signed; the sender's key would then resolve,
 * verification of the quoted armor would fail, and mail nobody signed rendered
 * as "Signed · signature invalid". The structural gates therefore require armor
 * at an UNQUOTED line start plus the full clearsign structure — and the client
 * classifier and the raw server twin are asserted side by side here so they
 * cannot drift.
 */
describe('structural gates reject quoted / merely-mentioned armor', () => {
	const REPLY_HEADERS = ['From: bob@example.com', 'Subject: Re: signed', '', ''].join('\r\n');

	it('a plaintext reply quoting a clearsigned message is not signed', () => {
		const body = `Thanks, got it.\n\nOn Monday, alice wrote:\n${quoted(CLEARSIGNED_BODY)}\n`;
		expect(classifySecureMessage({ textBody: body })).toBe('none');
		expect(classifyRawSecureMessage(REPLY_HEADERS + body)).toBe('none');
		expect(isClearsigned(REPLY_HEADERS + body)).toBe(false);
	});

	it.each([
		['double quote', '>> '],
		['tight quote', '>'],
		['indented quote', '  > '],
		['tab-indented quote', '\t> '],
		['plain indent', '  '],
	])('%s prefixes keep the armor out of the clearsign gate', (_label, prefix) => {
		const body = `see below\n${quoted(CLEARSIGNED_BODY, prefix)}\n`;
		expect(classifySecureMessage({ textBody: body })).toBe('none');
		expect(isClearsignedText(body)).toBe(false);
		expect(isClearsigned(REPLY_HEADERS + body)).toBe(false);
	});

	it('a quoted encrypted block does not make the reply encrypted', () => {
		const body = `no idea what this is:\n${quoted('-----BEGIN PGP MESSAGE-----\nhQ..\n-----END PGP MESSAGE-----')}\n`;
		expect(classifySecureMessage({ textBody: body })).toBe('none');
		expect(isEncryptedClass(classifyRawSecureMessage(REPLY_HEADERS + body))).toBe(false);
	});

	it('CRLF quoting is rejected too (the wire form of the same reply)', () => {
		const raw = (REPLY_HEADERS + quoted(CLEARSIGNED_BODY) + '\n').replace(/\n/g, '\r\n');
		expect(isClearsigned(raw)).toBe(false);
		expect(classifyRawSecureMessage(raw)).toBe('none');
	});

	it('a clearsign header with no signature block is a mention, not a signature', () => {
		const body = '-----BEGIN PGP SIGNED MESSAGE-----\nHash: SHA256\n\nhi';
		expect(classifySecureMessage({ textBody: body })).toBe('none');
		expect(isClearsignedText(body)).toBe(false);
		expect(isClearsigned(REPLY_HEADERS + body)).toBe(false);
	});

	it('a body that merely names the pgp-signature content type is not signed', () => {
		const raw = [
			'From: alice@sender.test',
			'Subject: how does PGP/MIME work?',
			'Content-Type: text/plain; charset=utf-8',
			'',
			'The second part is labelled',
			'Content-Type: application/pgp-signature',
			'and carries the armor. Right?',
			'',
		].join('\r\n');
		expect(isSignedPgpMime(raw)).toBe(false);
		expect(classifyRawSecureMessage(raw)).toBe('none');
	});

	it('a quoted detached-signature part does not corroborate a signed classification', () => {
		const raw = [
			'From: bob@example.com',
			'Subject: Re: signed',
			'Content-Type: text/plain; charset=utf-8',
			'',
			'Here is what your mailer sent:',
			'Content-Type: application/pgp-signature; name="signature.asc"',
			'> -----BEGIN PGP SIGNATURE-----',
			'> iQ..',
			'> -----END PGP SIGNATURE-----',
			'',
		].join('\r\n');
		expect(isSignedPgpMime(raw)).toBe(false);
		expect(classifyRawSecureMessage(raw)).toBe('none');
	});

	it('real clearsigned mail still classifies — armor on the first line', () => {
		expect(classifySecureMessage({ textBody: CLEARSIGNED_BODY })).toBe('pgp-clearsigned');
		expect(isClearsignedText(CLEARSIGNED_BODY)).toBe(true);
		expect(isClearsigned(REPLY_HEADERS + CLEARSIGNED_BODY)).toBe(true);
	});

	it('real clearsigned mail still classifies — armor after a preamble line', () => {
		const body = `Signed as always.\n\n${CLEARSIGNED_BODY}\n`;
		expect(classifySecureMessage({ textBody: body })).toBe('pgp-clearsigned');
		expect(isClearsignedText(body)).toBe(true);
		expect(isClearsigned(REPLY_HEADERS + body)).toBe(true);
	});

	it('a clearsigned reply that also quotes one is signed, and its OWN block is extracted', () => {
		const body = `${CLEARSIGNED_BODY}\n\nOn Monday, alice wrote:\n${quoted(CLEARSIGNED_BODY.replace('Hello there', 'Quoted original'))}\n`;
		expect(classifySecureMessage({ textBody: body })).toBe('pgp-clearsigned');
		expect(extractClearsignedText(body)).toBe('Hello there');
		expect(extractClearsignedBlock(body)).toBe(CLEARSIGNED_BODY);
	});

	it('the quoted-armor reply yields no clearsign block to verify', () => {
		const body = `nothing signed here\n${quoted(CLEARSIGNED_BODY)}\n`;
		expect(extractClearsignedBlock(body)).toBeNull();
		expect(extractClearsignedText(body)).toBeNull();
	});
});

/**
 * The detached-signature corroboration is STRUCTURAL, not armor-based: the
 * scraped `application/pgp-signature` content-type counts only from a genuine
 * MIME header position inside a `multipart/signed` entity. Requiring a literal
 * armor line instead (the first cut at the anti-spoof gate) silently excluded
 * real RFC 3156 mail whose signature part is transfer-encoded — no armor line
 * exists in its raw text at all — so ingest never verified those messages and
 * the reader was stuck on the neutral "signed · not verified" badge.
 */
describe('raw detached-signature corroboration is structural', () => {
	const ARMOR = [
		'-----BEGIN PGP SIGNATURE-----',
		'',
		'iQEcBAEBCgAGBQJhZm9vAAoJEExampleSignatureBytes0123456789abcdef',
		'=AbCd',
		'-----END PGP SIGNATURE-----',
	].join('\r\n');

	/** RFC 2045 §6.7 as a conforming encoder emits it for 7-bit ASCII armor. */
	function quotedPrintable(text: string): string[] {
		return text.split('\r\n').map((line) => line.replace(/=/g, '=3D'));
	}

	/** The canonical single-part signed payload. */
	const FLAT_FIRST_PART = ['Content-Type: text/plain; charset=utf-8', '', 'Signed content.'];

	/**
	 * A `multipart/alternative` first part — the everyday shape of signed mail
	 * from Thunderbird & co. In the ADJACENT form its close delimiter is the very
	 * last line, so the enclosing `multipart/signed` delimiter follows on the next
	 * line with NO blank line between: RFC 2046 §5.1.1 attaches the preceding CRLF
	 * to the delimiter, so nothing is missing.
	 */
	function nestedFirstPart(adjacent: boolean): string[] {
		return [
			'Content-Type: multipart/alternative; boundary="alt-b"',
			'',
			'--alt-b',
			'Content-Type: text/plain; charset=utf-8',
			'',
			'Signed content.',
			'--alt-b',
			'Content-Type: text/html; charset=utf-8',
			'',
			'<p>Signed content.</p>',
			'--alt-b--',
			...(adjacent ? [] : ['']),
		];
	}

	/** Compose an RFC 3156 message whose signature part carries `encoding`. */
	function signedRaw(
		encoding: '7bit' | 'base64' | 'quoted-printable',
		firstPart: string[] = FLAT_FIRST_PART,
		boundary = 'sig-b'
	): string {
		const body =
			encoding === 'base64'
				? (Buffer.from(ARMOR, 'utf8')
						.toString('base64')
						.match(/.{1,76}/g) ?? [])
				: encoding === 'quoted-printable'
					? quotedPrintable(ARMOR)
					: ARMOR.split('\r\n');
		return [
			'From: alice@sender.test',
			'To: bob@example.com',
			'Subject: signed',
			'MIME-Version: 1.0',
			'Content-Type: multipart/signed; micalg=pgp-sha256;',
			`\tprotocol="application/pgp-signature"; boundary="${boundary}"`,
			'',
			`--${boundary}`,
			...firstPart,
			`--${boundary}`,
			'Content-Type: application/pgp-signature; name="signature.asc"',
			...(encoding === '7bit' ? [] : [`Content-Transfer-Encoding: ${encoding}`]),
			'',
			...body,
			`--${boundary}--`,
			'',
		].join('\r\n');
	}

	it('a base64-encoded signature part classifies — no armor line survives encoding', () => {
		const raw = signedRaw('base64');
		// The premise: the armor is genuinely absent from the raw text.
		expect(raw).not.toContain('-----BEGIN PGP SIGNATURE-----');
		expect(classifyRawSecureMessage(raw)).toBe('pgp-signed');
		expect(isSignedPgpMime(raw)).toBe(true);
	});

	it('a quoted-printable signature part classifies (its checksum line is escaped)', () => {
		const raw = signedRaw('quoted-printable');
		expect(raw).toContain('=3DAbCd');
		expect(isSignedPgpMime(raw)).toBe(true);
	});

	it.each([['7bit'], ['base64']] as Array<['7bit' | 'base64']>)(
		'a nested multipart/alternative first part classifies (%s) — close delimiter ADJACENT',
		(encoding) => {
			// RFC 2046 §5.1.1 attaches the CRLF preceding a delimiter to it, so an
			// inner entity that ends without a trailing CRLF puts `--alt-b--` and the
			// parent's `--sig-b` on adjacent lines. Reading the close delimiter as
			// the start of a header block swallowed both that parent delimiter and
			// the signature part's real headers, and this everyday shape (any signed
			// mail with an HTML alternative) went undetected.
			const raw = signedRaw(encoding, nestedFirstPart(true));
			expect(raw).toContain('--alt-b--\r\n--sig-b\r\n');
			expect(classifyRawSecureMessage(raw)).toBe('pgp-signed');
			expect(isSignedPgpMime(raw)).toBe(true);
		}
	);

	it.each([['7bit'], ['base64']] as Array<['7bit' | 'base64']>)(
		'a nested multipart/alternative first part classifies (%s) — blank line before the parent delimiter',
		(encoding) => {
			const raw = signedRaw(encoding, nestedFirstPart(false));
			expect(raw).toContain('--alt-b--\r\n\r\n--sig-b\r\n');
			expect(isSignedPgpMime(raw)).toBe(true);
		}
	);

	it('the inner parts of a nested first part cannot corroborate on their own', () => {
		// Same nesting, but the signature part is gone: the `application/pgp-
		// signature` header would have to come from a block the SIGNED boundary
		// opened, and multipart/alternative's parts are not that.
		const raw = signedRaw('7bit', nestedFirstPart(true))
			.replace(
				'Content-Type: application/pgp-signature; name="signature.asc"',
				'Content-Type: text/plain'
			)
			.replace('Content-Type: text/html; charset=utf-8', 'Content-Type: application/pgp-signature');
		expect(isSignedPgpMime(raw)).toBe(false);
	});

	it('the 7bit/armored detached case still classifies exactly as before', () => {
		expect(isSignedPgpMime(signedRaw('7bit'))).toBe(true);
	});

	it('the same part header in BODY position does not corroborate', () => {
		// Structurally a multipart/signed, but the "signature part" header lines sit
		// in the first part's BODY — no boundary delimiter opens them.
		const raw = [
			'MIME-Version: 1.0',
			'Content-Type: multipart/signed; protocol="application/pgp-signature";',
			'\tboundary="sig-b"',
			'',
			'--sig-b',
			'Content-Type: text/plain; charset=utf-8',
			'',
			'A second part would say:',
			'Content-Type: application/pgp-signature; name="signature.asc"',
			'',
			'--sig-b--',
			'',
		].join('\r\n');
		expect(classifyRawSecureMessage(raw)).toBe('none');
	});

	it('a plaintext body pasting a whole signed message inline does not corroborate', () => {
		// Every line of a real multipart/signed message, unquoted, in the body of a
		// text/plain one: the pasted `Content-Type` lines are body text here, and
		// the pasted boundary was never declared by a header of THIS message.
		const raw = [
			'From: bob@example.com',
			'Subject: what does this mean?',
			'Content-Type: text/plain; charset=utf-8',
			'',
			'My mailer produced this and I cannot read it:',
			'',
			...signedRaw('7bit').split('\r\n'),
		].join('\r\n');
		expect(classifyRawSecureMessage(raw)).toBe('none');
		expect(isSignedPgpMime(raw)).toBe(false);
	});

	it('a quoted signed message does not corroborate (reply quoting)', () => {
		const raw = [
			'From: bob@example.com',
			'Subject: Re: signed',
			'Content-Type: text/plain; charset=utf-8',
			'',
			'On Monday, alice wrote:',
			...quoted(signedRaw('7bit').replace(/\r\n/g, '\n')).split('\n'),
		].join('\r\n');
		expect(classifyRawSecureMessage(raw)).toBe('none');
	});

	it('an undeclared boundary opens nothing — the delimiter must match a header', () => {
		const raw = [
			'Content-Type: text/plain; charset=utf-8',
			'',
			'--sig-b',
			'Content-Type: application/pgp-signature; name="signature.asc"',
			'',
			...ARMOR.split('\r\n'),
			'--sig-b--',
			'',
		].join('\r\n');
		expect(isSignedPgpMime(raw)).toBe(false);
	});

	it('a multipart/signed carrying a DIFFERENT protocol does not corroborate the PGP part', () => {
		const raw = signedRaw('7bit').replace(
			'protocol="application/pgp-signature"',
			'protocol="application/pkcs7-signature"'
		);
		// The PGP gate stays shut; the S/MIME protocol the outer header names is
		// what the message is then classified by (the PGP checks run first, so a
		// corroborated pgp-signature part would have won).
		expect(isSignedPgpMime(raw)).toBe(false);
		expect(classifyRawSecureMessage(raw)).toBe('smime-signed');
	});

	it('an omitted protocol parameter is tolerated (the part header is the evidence)', () => {
		// RFC 3156 §5 requires the parameter, but mailers omit it; mail-canon can
		// still extract and verify such a message, so the gate must not skip it.
		const raw = signedRaw('base64').replace('protocol="application/pgp-signature"; ', '');
		expect(isSignedPgpMime(raw)).toBe(true);
	});

	it('the client attachment classifier is untouched by the raw corroboration', () => {
		expect(
			classifySecureMessage({
				attachments: [{ contentType: 'application/pgp-signature', filename: 'signature.asc' }],
				textBody: 'Signed content.',
			})
		).toBe('pgp-signed');
	});
});

describe('extractArmoredCiphertext', () => {
	const ARMORED = [
		'-----BEGIN PGP MESSAGE-----',
		'',
		'hQEMA1234567890abcdefPAYLOAD',
		'=AbCd',
		'-----END PGP MESSAGE-----',
	].join('\n');

	it('returns the full armored block from an inline body', () => {
		expect(extractArmoredCiphertext(`Hi there,\n\n${ARMORED}\n\nregards`)).toBe(ARMORED);
	});

	it('normalizes CRLF to LF', () => {
		const crlf = ARMORED.replace(/\n/g, '\r\n');
		expect(extractArmoredCiphertext(`prefix\r\n${crlf}`)).toBe(ARMORED);
	});

	it('recovers a truncated block (header but no footer)', () => {
		const truncated = '-----BEGIN PGP MESSAGE-----\n\nhQEMApayload-no-footer';
		expect(extractArmoredCiphertext(truncated)).toBe(truncated.trim());
	});

	it('returns null when the body holds no armored block', () => {
		expect(extractArmoredCiphertext('just a normal message')).toBeNull();
		// A PGP/MIME message keeps its ciphertext in a part, not the body, so the
		// inline-recovery escape hatch does not apply (the attachment row does).
		expect(extractArmoredCiphertext('Version: 1')).toBeNull();
	});
});

describe('long blank runs stay linear', () => {
	// Counted, not timed: the structure check looks at each line once and scans
	// back over a delimiter's padding at most once.
	it.each([
		['padding followed by text', `--${' \t'.repeat(250_000)}x`],
		['trailing padding', `--${' \t'.repeat(250_000)}`],
	])(
		'classifies a raw message with a long blank-padded dash line (%s) in linear work',
		(_l, dashLine) => {
			const raw = [
				'From: a@example.com',
				'Content-Type: text/plain',
				'',
				'hello',
				'Content-Type: application/pgp-signature',
				dashLine,
				'',
			].join('\r\n');
			const meter = { lines: 0, chars: 0 };
			expect(classifyRawSecureMessage(raw, meter)).toBe('none');
			expect(meter.lines).toBeGreaterThan(0);
			expect(meter.lines).toBeLessThanOrEqual(raw.split('\n').length);
			expect(meter.chars).toBeLessThanOrEqual(dashLine.length);
		}
	);

	it('reads the structure once, however many lines name the signature type', () => {
		const raw = [
			'From: a@example.com',
			'Content-Type: text/plain',
			'',
			...Array.from({ length: 500 }, () => 'Content-Type: application/pgp-signature'),
			'',
		].join('\r\n');
		const meter = { lines: 0, chars: 0 };
		expect(classifyRawSecureMessage(raw, meter)).toBe('none');
		expect(meter.lines).toBeGreaterThan(0);
		expect(meter.lines).toBeLessThanOrEqual(raw.split('\n').length);
	});

	it('still ignores transport padding after a delimiter', () => {
		const raw = [
			'Content-Type: multipart/signed; protocol="application/pgp-signature";',
			' micalg=pgp-sha256; boundary="sig"',
			'',
			'--sig \t ',
			'Content-Type: text/plain',
			'',
			'Signed text',
			'--sig',
			'Content-Type: application/pgp-signature',
			'',
			'-----BEGIN PGP SIGNATURE-----',
			'',
			'iQEcBAEBCgAGBQJ...',
			'-----END PGP SIGNATURE-----',
			'--sig-- \t',
			'',
		].join('\r\n');
		expect(isSignedPgpMime(raw)).toBe(true);
	});

	it('extracts clearsigned text with a long inner blank run', () => {
		// The time this takes is reported by `bun run perf:bench` (family
		// shared-regex-scaling); here the run must survive and the tail be trimmed.
		const body = clearsignedBlankRun(SCALING_FACTOR * 500_000);
		expect(extractClearsignedText(body)).toBe(`Hello${' '.repeat(2_000_000)}world`);
	});
});
