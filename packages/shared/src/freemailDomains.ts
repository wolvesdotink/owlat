/**
 * Freemail and public-mailbox domains: zones where anyone can get an address
 * and nobody but the provider publishes DNS.
 *
 * Shared because several rules depend on the same list. The Add Domain form
 * blocks these zones (the operator cannot publish records there). The Postbox
 * shows no brand logo for a sender on one of them, and nobody can keep a whole
 * one of them out of Spam: a DMARC pass from gmail.com proves the mail came
 * from Gmail, not that the person writing is Google.
 *
 * Kept as an explicit static set, not a heuristic, so a rule only fires on
 * domains we are confident are shared mailbox providers.
 */

const FREEMAIL_DOMAINS: ReadonlySet<string> = new Set([
	// Google
	'gmail.com',
	'googlemail.com',
	// Microsoft
	'live.com',
	'live.co.uk',
	'live.de',
	'live.fr',
	'live.nl',
	'msn.com',
	// Apple
	'icloud.com',
	'me.com',
	'mac.com',
	'privaterelay.appleid.com',
	// Yahoo / AOL
	'ymail.com',
	'rocketmail.com',
	'aol.com',
	'aol.de',
	// Proton
	'proton.me',
	'protonmail.com',
	'pm.me',
	// German freemail
	'web.de',
	't-online.de',
	'freenet.de',
	'posteo.de',
	'mailbox.org',
	'mail.de',
	'arcor.de',
	'tutanota.com',
	'tutanota.de',
	'tuta.com',
	'tuta.io',
	// Other European providers
	'bluewin.ch',
	'orange.fr',
	'wanadoo.fr',
	'laposte.net',
	'free.fr',
	'sfr.fr',
	'libero.it',
	'virgilio.it',
	'btinternet.com',
	'seznam.cz',
	'wp.pl',
	'o2.pl',
	'onet.pl',
	'interia.pl',
	'ukr.net',
	// Other public mailboxes
	'mail.com',
	'zoho.com',
	'fastmail.com',
	'fastmail.fm',
	'hey.com',
	'hushmail.com',
	'comcast.net',
	'verizon.net',
	'sbcglobal.net',
	'yandex.com',
	'yandex.ru',
	'mail.ru',
	'bk.ru',
	'list.ru',
	'inbox.ru',
	'qq.com',
	'foxmail.com',
	'naver.com',
	'uol.com.br',
	'163.com',
	'126.com',
	// Anyone can open a group here and have it send
	'googlegroups.com',
]);

/**
 * First-label brands with many country-code TLDs, matched regardless of the
 * TLD so `gmx.de`, `gmx.net`, `yahoo.co.uk`, `yahoo.fr`, … are all covered
 * without enumerating every variant.
 */
const FREEMAIL_BRAND_LABELS: ReadonlySet<string> = new Set(['gmx', 'yahoo', 'hotmail', 'outlook']);

/** Trim, lowercase and drop a trailing dot. */
function normalizeDomain(domain: string): string {
	return domain.trim().toLowerCase().replace(/\.+$/, '');
}

/** True when `domain` is a known freemail / public-mailbox domain. */
export function isFreemailDomain(domain: string): boolean {
	const normalized = normalizeDomain(domain);
	if (!normalized || !normalized.includes('.')) return false;
	if (FREEMAIL_DOMAINS.has(normalized)) return true;
	const firstLabel = normalized.split('.')[0];
	return firstLabel !== undefined && FREEMAIL_BRAND_LABELS.has(firstLabel);
}
