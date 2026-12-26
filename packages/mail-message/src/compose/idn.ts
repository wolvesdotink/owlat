/**
 * Internationalized addresses: domains to punycode, and which addresses need
 * SMTPUTF8. No Node globals, because Convex modules of the V8 runtime import this
 * one directly.
 */

/** Extract the bare `addr-spec` (`m@x.test`) from an `addr-spec` or `name-addr` string. */
export function addrSpec(addr: string): string {
	const s = addr.replace(/[\r\n]+/g, ' ').trim();
	const lt = s.lastIndexOf('<');
	const gt = s.lastIndexOf('>');
	if (lt >= 0 && gt > lt) return s.slice(lt + 1, gt).trim();
	return s;
}

// eslint-disable-next-line no-control-regex -- the ASCII range starts at NUL
export const NON_ASCII = /[^\x00-\x7F]/;

/**
 * IDNA ToASCII (U-label → A-label / punycode) using the global WHATWG `URL`
 * class — no `node:url` import, so mail-message keeps its pure import contract
 * (node:crypto + @owlat/mail-canon only, pinned by
 * scripts/check-cross-package-imports.sh). The `URL` constructor runs the same UAX-46 ToASCII the browser does and exposes
 * the A-label form on `.hostname`. It THROWS on an undecodable label where
 * `url.domainToASCII` returns `''`; we map both to the empty string so the
 * caller's undecodable-label fallback semantics are identical (pinned by test).
 */
function idnToAscii(domain: string): string {
	try {
		return new URL(`http://${domain}`).hostname;
	} catch {
		return '';
	}
}

/**
 * IDN-normalize the DOMAIN of an `addr-spec` / `name-addr` to IDNA A-labels
 * (punycode), preserving the display name and local-part exactly. A non-ASCII
 * domain has a lossless ASCII downgrade (RFC 5890 U-label → A-label), so it never
 * requires SMTPUTF8: `user@例え.test` becomes `user@xn--r8jz45g.test`
 * (envelope domains are IDN-punycoded at composition), which also lets DNS MX
 * resolution find it (RFC 6531 §3.7.1 needs A-labels). A non-ASCII LOCAL-PART is
 * left untouched: no ASCII form exists for it, so it can only ride SMTPUTF8/EAI.
 */
export function idnNormalizeAddress(addr: string): string {
	const lt = addr.lastIndexOf('<');
	const gt = addr.lastIndexOf('>');
	const hasAngle = lt >= 0 && gt > lt;
	const spec = hasAngle ? addr.slice(lt + 1, gt) : addr;
	const at = spec.lastIndexOf('@');
	if (at < 0) return addr;
	const local = spec.slice(0, at);
	const domain = spec.slice(at + 1).trim();
	if (!NON_ASCII.test(domain)) return addr; // already all-ASCII — nothing to normalize
	const ascii = idnToAscii(domain);
	if (ascii === '') return addr; // undecodable label — leave as-is (validation rejects it upstream)
	const newSpec = `${local}@${ascii}`;
	return hasAngle ? `${addr.slice(0, lt + 1)}${newSpec}${addr.slice(gt)}` : newSpec;
}

/**
 * Does any addr-spec carry a non-ASCII LOCAL-PART? Such a local-part has no RFC
 * 2047 / punycode fallback the composer can apply itself, so the message MUST ride
 * as SMTPUTF8 / EAI (native UTF-8 headers). Domains are IDN-punycoded before this
 * check (`idnNormalizeAddress`), so a domain-only-IDN address is all-ASCII here and
 * does NOT trip EAI. A message whose only non-ASCII text is a display name or
 * subject does NOT trip this either — those round-trip losslessly through RFC 2047
 * encoded-words, so the encoded-word output is preserved and the golden corpus
 * is unchanged. Callers pass the already-domain-normalized address list.
 */
export function messageRequiresEai(addresses: string[]): boolean {
	for (const addr of addresses) {
		if (NON_ASCII.test(addrSpec(addr))) return true;
	}
	return false;
}
