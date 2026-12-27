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
	...[
		'com',
		'at',
		'be',
		'ca',
		'cl',
		'cn',
		'co.kr',
		'co.uk',
		'co.za',
		'com.ar',
		'com.au',
		'com.mx',
		'com.my',
		'com.ph',
		'com.pt',
		'com.sg',
		'de',
		'dk',
		'fi',
		'fr',
		'hk',
		'ie',
		'in',
		'it',
		'jp',
		'nl',
		'no',
		'ru',
		'se',
	].map((suffix) => `live.${suffix}`),
	'msn.com',
	'passport.com',
	'windowslive.com',
	// Apple
	'icloud.com',
	'me.com',
	'mac.com',
	'privaterelay.appleid.com',
	// Yahoo / AOL
	'ymail.com',
	'rocketmail.com',
	'aim.com',
	// Proton
	'proton.me',
	'protonmail.com',
	'protonmail.ch',
	'pm.me',
	// German freemail
	'web.de',
	't-online.de',
	'freenet.de',
	'posteo.de',
	'posteo.net',
	'email.de',
	'mailbox.org',
	'mail.de',
	'arcor.de',
	'tutanota.com',
	'tutanota.de',
	'tutamail.com',
	'keemail.me',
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
	'tiscali.it',
	'alice.it',
	'tin.it',
	'btinternet.com',
	'virginmedia.com',
	'ntlworld.com',
	'sky.com',
	'talktalk.net',
	'telenet.be',
	'skynet.be',
	'ziggo.nl',
	'hetnet.nl',
	'seznam.cz',
	'centrum.cz',
	'abv.bg',
	'sapo.pt',
	'wp.pl',
	'o2.pl',
	'onet.pl',
	'interia.pl',
	'ukr.net',
	// Other public mailboxes
	'mail.com',
	'email.com',
	'usa.com',
	'duck.com',
	'riseup.net',
	'zoho.com',
	'zoho.eu',
	'zohomail.com',
	'zohomail.eu',
	'fastmail.com',
	'fastmail.fm',
	'hey.com',
	'hushmail.com',
	'comcast.net',
	'verizon.net',
	'sbcglobal.net',
	'att.net',
	'bellsouth.net',
	'charter.net',
	'cox.net',
	'earthlink.net',
	'optonline.net',
	'shaw.ca',
	'rogers.com',
	'bigpond.com',
	'ya.ru',
	'mail.ru',
	'bk.ru',
	'list.ru',
	'inbox.ru',
	'internet.ru',
	'rambler.ru',
	'inbox.lv',
	'qq.com',
	'foxmail.com',
	'naver.com',
	'hanmail.net',
	'daum.net',
	'rediffmail.com',
	'uol.com.br',
	'bol.com.br',
	'terra.com.br',
	'163.com',
	'126.com',
	'yeah.net',
	'sina.com',
	'sohu.com',
	// Anyone can open a group here and have it send
	'googlegroups.com',
]);

/**
 * Brands that hand out mailboxes under many country-code TLDs, so `gmx.net`,
 * `yahoo.co.uk`, `yandex.com.tr`, … need no entry each. Only the brand right
 * below a TLD, `co.<tld>` or `com.<tld>` counts: `outlook.acme.com` is Acme's.
 */
const FREEMAIL_BRAND = /^(?:aol|gmx|hotmail|outlook|yahoo|yandex)\.(?:com?\.)?[a-z]{2,}$/;

/** Trim, lowercase and drop a trailing dot. */
function normalizeDomain(domain: string): string {
	return domain
		.trim()
		.toLowerCase()
		.replace(/(?<!\.)\.+$/, '');
}

/** True when `domain` is a known freemail / public-mailbox domain. */
export function isFreemailDomain(domain: string): boolean {
	const normalized = normalizeDomain(domain);
	if (!normalized || !normalized.includes('.')) return false;
	if (FREEMAIL_DOMAINS.has(normalized)) return true;
	return FREEMAIL_BRAND.test(normalized);
}
