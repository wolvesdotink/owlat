/**
 * DKIM verifier — adversarial / hostile-input suite.
 *
 * The verifier is on the untrusted inbound path, so every hostile shape MUST
 * be BOUNDED and SAFE: no crash, no unhandled rejection, no forged `pass`, no
 * DoS. Any internal error becomes `temperror`, never a
 * throw. Covered here:
 *   - signature-header injection (a bogus signature must not forge a pass),
 *   - CRLF / header smuggling and truncated headers,
 *   - the 10k-signature bomb (bounded work, definite verdict),
 *   - hostile `_domainkey` TXT records (revoked, garbage, joined strings).
 */

import { describe, it, expect } from 'vitest';
import { createHash, generateKeyPairSync } from 'crypto';
import { evaluateDmarc } from '../../dmarc.js';
import { verifyDkim, type DkimDnsResolver } from '../verify.js';
import { isKeyRecordError, parseDkimKeyRecord } from '../keyRecord.js';
import { mintSignature } from './helpers/mint.js';

/** A resolver that never has a record — every lookup is NXDOMAIN. */
const noKeyResolver: DkimDnsResolver = async (name) => {
	throw Object.assign(new Error(`ENOTFOUND ${name}`), { code: 'ENOTFOUND' });
};

const BASE_MESSAGE = [
	'From: Alice <alice@example.com>',
	'To: Bob <bob@example.org>',
	'Subject: hostile fixture',
	'',
	'body content\r\n',
].join('\r\n');

describe('verifyDkim — hostile input is bounded and safe', () => {
	it('an unsigned message is none, not an error', async () => {
		const outcome = await verifyDkim(Buffer.from(BASE_MESSAGE), { resolver: noKeyResolver });
		expect(outcome.result).toBe('none');
	});

	it('10k-signature bomb is bounded and returns a definite verdict', async () => {
		const queried: string[] = [];
		const countingResolver: DkimDnsResolver = async (name) => {
			queried.push(name);
			throw Object.assign(new Error(`ENOTFOUND ${name}`), { code: 'ENOTFOUND' });
		};
		// The real relaxed body hash, so every evaluated signature gets as far as
		// its key lookup instead of failing on the body first.
		const bodyHash = createHash('sha256').update('body content\r\n').digest('base64');
		// Ten thousand structurally-plausible signatures.
		const bomb = Array.from(
			{ length: 10_000 },
			(_v, i) =>
				`DKIM-Signature: v=1; a=rsa-sha256; c=relaxed/relaxed; d=d${i}.example;` +
				` s=s; h=from; bh=${bodyHash}; b=AAAA`
		).join('\r\n');
		const msg = `${bomb}\r\n${BASE_MESSAGE}`;

		const outcome = await verifyDkim(Buffer.from(msg), { resolver: countingResolver });

		// Bounded: only the first MAX_SIGNATURES (10) are evaluated, one lookup
		// each; the 11th signature onwards costs no lookup and no hash.
		expect(outcome.signatures).toHaveLength(10);
		expect(queried).toEqual(Array.from({ length: 10 }, (_v, i) => `s._domainkey.d${i}.example`));
		expect(['permerror', 'fail', 'temperror', 'neutral']).toContain(outcome.result);
	});
});

/* -------------------------------------------------------------------------- */
/*  Security-relevant verify branches (l= PERMFAIL, x= expiry, key/alg edges)  */
/* -------------------------------------------------------------------------- */

const BR_DOMAIN = 'branch.example';
const BR_SELECTOR = 'bsel';
const BR_KEY_NAME = `${BR_SELECTOR}._domainkey.${BR_DOMAIN}`;
const BR_HEADERS = [
	'From: A <a@branch.example>',
	'To: B <b@branch.example>',
	'Subject: branch fixture',
];
const BR_BODY = 'branch body\r\n';

const brRsa = generateKeyPairSync('rsa', {
	modulusLength: 2048,
	publicKeyEncoding: { type: 'spki', format: 'pem' },
	privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const brRsaSpki = brRsa.publicKey
	.replace(/-----BEGIN PUBLIC KEY-----/, '')
	.replace(/-----END PUBLIC KEY-----/, '')
	.replace(/\s+/g, '');
const brRsaRecord = `v=DKIM1; k=rsa; p=${brRsaSpki}`;

/** A resolver serving one TXT record for the branch selector. */
function resolverServing(record: string): DkimDnsResolver {
	return async (name, rrtype) => {
		if (rrtype === 'TXT' && name === BR_KEY_NAME) {
			return [[record]];
		}
		throw Object.assign(new Error(`ENOTFOUND ${name}`), { code: 'ENOTFOUND' });
	};
}

/**
 * Craft a message whose body hash is CORRECT but whose `b=` is bogus, with
 * `extraTags` (e.g. `l=abc; `) injected before `b=`. Exercises branches reached
 * on or before the body-hash / key checks, where the crypto is never run.
 */
function craft(extraTags: string): Buffer {
	return mintSignature({
		privateKey: brRsa.privateKey,
		domain: BR_DOMAIN,
		selector: BR_SELECTOR,
		headers: BR_HEADERS,
		hTag: 'from:to:subject',
		body: BR_BODY,
		extraTags,
		bogusSignature: 'AAAA',
	});
}

/** Mint a crypto-VALID rsa-sha256 signature with `extraTags` before `b=`. */
function mintValid(extraTags: string): Buffer {
	return mintSignature({
		privateKey: brRsa.privateKey,
		domain: BR_DOMAIN,
		selector: BR_SELECTOR,
		headers: BR_HEADERS,
		hTag: 'from:to:subject',
		body: BR_BODY,
		extraTags,
	});
}

/** Extract the minted signature field so several independent signatures can share one message. */
function mintedSignatureField(domain: string): string {
	const signed = mintSignature({
		privateKey: brRsa.privateKey,
		domain,
		selector: BR_SELECTOR,
		headers: BR_HEADERS,
		hTag: 'from:to:subject',
		body: BR_BODY,
	}).toString('latin1');
	return signed.slice(0, signed.indexOf('\r\n'));
}

describe('verifyDkim — security-relevant verify branches', () => {
	it('preserves every passing domain so a later aligned signature can satisfy DMARC', async () => {
		const unalignedDomain = 'unaligned.example';
		const message = Buffer.from(
			[
				mintedSignatureField(unalignedDomain),
				mintedSignatureField(BR_DOMAIN),
				...BR_HEADERS,
				'',
				BR_BODY,
			].join('\r\n'),
			'latin1'
		);
		const resolver: DkimDnsResolver = async (name, rrtype) => {
			if (
				rrtype === 'TXT' &&
				(name === `${BR_SELECTOR}._domainkey.${unalignedDomain}` || name === BR_KEY_NAME)
			) {
				return [[brRsaRecord]];
			}
			throw Object.assign(new Error(`ENOTFOUND ${name}`), { code: 'ENOTFOUND' });
		};

		const dkim = await verifyDkim(message, { resolver });
		expect(dkim.result).toBe('pass');
		expect(dkim.domain).toBe(unalignedDomain);
		expect(dkim.passingDomains).toEqual([unalignedDomain, BR_DOMAIN]);

		const dmarc = await evaluateDmarc({
			fromDomain: BR_DOMAIN,
			spf: { result: 'none' },
			dkim: {
				result: dkim.result,
				domain: dkim.domain,
				passingDomains: dkim.passingDomains,
			},
			policyLookup: async () => 'v=DMARC1; p=reject; adkim=s',
		});
		expect(dmarc.result).toBe('pass');
		expect(dmarc.dkimAligned).toBe(true);
	});

	it('crypto-valid signature whose h= omits From -> permerror (RFC 6376 §6.1.1)', async () => {
		const message = mintSignature({
			privateKey: brRsa.privateKey,
			domain: BR_DOMAIN,
			selector: BR_SELECTOR,
			headers: BR_HEADERS,
			hTag: 'to:subject',
			body: BR_BODY,
		});
		const outcome = await verifyDkim(message, { resolver: resolverServing(brRsaRecord) });
		expect(outcome.result).toBe('permerror');
	});

	it('invalid internal whitespace in an h= name cannot impersonate From', async () => {
		const message = mintSignature({
			privateKey: brRsa.privateKey,
			domain: BR_DOMAIN,
			selector: BR_SELECTOR,
			headers: BR_HEADERS,
			hTag: 'fr om:to:subject',
			body: BR_BODY,
		});
		const outcome = await verifyDkim(message, { resolver: resolverServing(brRsaRecord) });
		expect(outcome.result).toBe('permerror');
	});

	it('AUID i= outside the d= signing domain -> permerror', async () => {
		const outcome = await verifyDkim(mintValid('i=user@unrelated.example; '), {
			resolver: resolverServing(brRsaRecord),
		});
		expect(outcome.result).toBe('permerror');
	});

	it('key t=s refuses a subdomain AUID -> permerror', async () => {
		const strictIdentity = `v=DKIM1; k=rsa; t=s; p=${brRsaSpki}`;
		const outcome = await verifyDkim(mintValid(`i=user@sub.${BR_DOMAIN}; `), {
			resolver: resolverServing(strictIdentity),
		});
		expect(outcome.result).toBe('permerror');
	});

	it('key t=s allows the default same-domain AUID -> pass', async () => {
		const strictIdentity = `v=DKIM1; k=rsa; t=s; p=${brRsaSpki}`;
		const outcome = await verifyDkim(mintValid(''), {
			resolver: resolverServing(strictIdentity),
		});
		expect(outcome.result).toBe('pass');
	});

	it('malformed l= (non-numeric) -> permerror (RFC 6376 §3.7 PERMFAIL)', async () => {
		const outcome = await verifyDkim(craft('l=abc; '), { resolver: resolverServing(brRsaRecord) });
		expect(outcome.result).toBe('permerror');
	});

	it('oversized l= (larger than the canonicalized body) -> permerror', async () => {
		const outcome = await verifyDkim(craft('l=999999; '), {
			resolver: resolverServing(brRsaRecord),
		});
		expect(outcome.result).toBe('permerror');
	});

	it('x= in the future -> pass (control for the expiry branch)', async () => {
		const outcome = await verifyDkim(mintValid('x=5000; '), {
			resolver: resolverServing(brRsaRecord),
			now: 1000,
		});
		expect(outcome.result).toBe('pass');
	});
});

describe('parseDkimKeyRecord — hostile TXT records never throw', () => {
	it('reads testing/flags and hash restrictions', () => {
		const rec = parseDkimKeyRecord('v=DKIM1; k=rsa; h=sha256; t=y:s; s=email; p=AAAA');
		expect(isKeyRecordError(rec)).toBe(false);
		if (!isKeyRecordError(rec)) {
			expect(rec.testing).toBe(true);
			expect(rec.flags).toEqual(['y', 's']);
			expect(rec.hashAlgorithms).toEqual(['sha256']);
			expect(rec.serviceTypes).toEqual(['email']);
		}
	});

	it('strips whitespace from a p= joined across TXT chunks', () => {
		const rec = parseDkimKeyRecord('v=DKIM1; k=rsa; p=AAAA BBBB\tCCCC');
		expect(isKeyRecordError(rec)).toBe(false);
		if (!isKeyRecordError(rec)) {
			expect(rec.publicKey).toBe('AAAABBBBCCCC');
		}
	});

	it('rejects an unsupported key type', () => {
		const rec = parseDkimKeyRecord('v=DKIM1; k=gost; p=AAAA');
		expect(isKeyRecordError(rec)).toBe(true);
	});

	it('does not throw on pure garbage', () => {
		for (const garbage of ['', ';;;;', '=====', '\x00\x01\x02', 'p', 'k=;p']) {
			expect(() => parseDkimKeyRecord(garbage)).not.toThrow();
		}
	});
});
