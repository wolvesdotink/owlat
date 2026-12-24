/**
 * What the CSV import says about addresses before they are imported: which
 * domains the file uses, which of them look like a slip of a large mail
 * provider, and how many addresses are roles rather than people.
 *
 * Everything here only reports. Rows are never rewritten or dropped.
 */
import { normalizeDomain } from '@owlat/shared';

/**
 * Misspellings that are nobody's real mail domain, by the domain that was meant.
 * A fixed list, not the composer's edit distance (`recipientTypo.ts`): over a
 * whole file that distance also flags real domains one letter away from a
 * provider, such as ymail.com, aon.com or one.com.
 */
const TYPOS_BY_DOMAIN: Record<string, readonly string[]> = {
	'gmail.com': [
		'gmial.com',
		'gmai.com',
		'gmal.com',
		'gmil.com',
		'gmali.com',
		'gamil.com',
		'gnail.com',
		'gmaill.com',
		'gmaiil.com',
		'gmail.co',
		'gmail.cm',
		'gmail.con',
		'gmail.comm',
	],
	'googlemail.com': ['googlemial.com', 'googelmail.com', 'goglemail.com', 'googlemail.con'],
	'hotmail.com': [
		'hotmial.com',
		'hotmai.com',
		'hotmal.com',
		'hotmil.com',
		'hotmaill.com',
		'hotnail.com',
		'homail.com',
		'hotmail.co',
		'hotmail.con',
	],
	'outlook.com': ['outlok.com', 'outloook.com', 'oulook.com', 'outlook.co', 'outlook.con'],
	'yahoo.com': ['yaho.com', 'yahooo.com', 'yhoo.com', 'yahoo.co', 'yahoo.con'],
	'icloud.com': ['iclod.com', 'icoud.com', 'iclound.com', 'icloud.co', 'icloud.con'],
	'gmx.de': ['gmx.dee', 'gmx.ed'],
	'web.de': ['web.dee', 'web.ed'],
	't-online.de': ['t-onlin.de', 't-onine.de', 't-oline.de', 't-onlien.de'],
};

const SUGGESTION_BY_TYPO: ReadonlyMap<string, string> = new Map(
	Object.entries(TYPOS_BY_DOMAIN).flatMap(([domain, typos]) =>
		typos.map((typo): [string, string] => [typo, domain])
	)
);

/** Local parts that name a function, not a person (RFC 2142 and common usage). */
const ROLE_LOCAL_PARTS: ReadonlySet<string> = new Set([
	'abuse',
	'admin',
	'administrator',
	'billing',
	'contact',
	'do-not-reply',
	'donotreply',
	'help',
	'hostmaster',
	'info',
	'kontakt',
	'mailer-daemon',
	'marketing',
	'no-reply',
	'noreply',
	'office',
	'postmaster',
	'root',
	'sales',
	'security',
	'support',
	'webmaster',
]);

/** The domain a row is checked under, in the spelling the backend answers with. */
export const importDomainOf = (email: string): string =>
	normalizeDomain(email.slice(email.lastIndexOf('@') + 1));

export interface DomainCount {
	domain: string;
	count: number;
}

export interface TypoDomain extends DomainCount {
	suggested: string;
}

export interface ImportAddressFlags {
	/** Every distinct domain, the most used first. */
	domains: DomainCount[];
	/** The domains that look mistyped, the most used first. */
	typos: TypoDomain[];
	roleCount: number;
}

export function flagImportAddresses(emails: readonly string[]): ImportAddressFlags {
	const counts = new Map<string, number>();
	let roleCount = 0;
	for (const email of emails) {
		const domain = importDomainOf(email);
		counts.set(domain, (counts.get(domain) ?? 0) + 1);
		const local = email.slice(0, email.lastIndexOf('@')).trim().toLowerCase();
		// `info+shop@` is still the info mailbox.
		if (ROLE_LOCAL_PARTS.has(local.split('+')[0] ?? local)) roleCount++;
	}
	const domains = [...counts]
		.map(([domain, count]) => ({ domain, count }))
		.sort((a, b) => b.count - a.count);
	const typos = domains.flatMap((entry) => {
		const suggested = SUGGESTION_BY_TYPO.get(entry.domain);
		return suggested ? [{ ...entry, suggested }] : [];
	});
	return { domains, typos, roleCount };
}
