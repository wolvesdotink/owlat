/**
 * The direction a language is written in, from its BCP 47 tag.
 *
 * An explicit script subtag decides (`az-Arab`, `ku-Arab`, `ar-Latn`), then the
 * language itself, then the few languages that switch script by region. The
 * lists are written out so that the editor preview and the server render agree:
 * `Intl.Locale` text info depends on the runtime and is missing from some.
 */

export type TextDirection = 'ltr' | 'rtl';

/** ISO 15924 codes of the right-to-left scripts in use today. */
const RTL_SCRIPTS: ReadonlySet<string> = new Set([
	'adlm', // Adlam
	'arab', // Arabic
	'aran', // Arabic, Nastaliq
	'hebr', // Hebrew
	'mand', // Mandaic
	'nkoo', // N'Ko
	'rohg', // Hanifi Rohingya
	'samr', // Samaritan
	'syrc', // Syriac
	'thaa', // Thaana
]);

/** Languages whose usual script is one of the above. */
const RTL_LANGUAGES: ReadonlySet<string> = new Set(
	[
		// Arabic and its spoken varieties
		'ar acm aeb ajp apc apd arb arq ars ary arz ayl',
		// Hebrew and Yiddish, with their withdrawn codes
		'he iw yi ji',
		// Persian and its neighbours
		'fa pes prs azb bqi glk lrc luz mzn',
		// Central and Southern Kurdish; Kurmanji (`ku`, `kmr`) is written in Latin
		'ckb sdh',
		// Pashto, Urdu and other languages of South and Central Asia
		'ps pbt pbu ur sd ks ug bal brh khw pnb skr rhg',
		// Syriac and Aramaic, Dhivehi, N'Ko
		'syr arc aii dv nqo',
	].flatMap((codes) => codes.split(' '))
);

/** Regions where a language that is otherwise left-to-right uses Arabic script. */
const RTL_REGIONS: ReadonlySet<string> = new Set([
	'az-iq',
	'az-ir',
	'kk-cn',
	'ku-iq',
	'ku-ir',
	'pa-pk',
	'uz-af',
]);

/**
 * `rtl` for a right-to-left language tag, else `ltr`, also for a missing or
 * unreadable tag. Case and the `_` separator (`ar_EG`) do not matter.
 */
export function languageDirection(tag: string | null | undefined): TextDirection {
	const [language = '', ...rest] = (tag ?? '').trim().toLowerCase().split(/[-_]/);
	// Extensions and private use start at a single character; what follows is
	// not a script or a region.
	const singleton = rest.findIndex((part) => part.length === 1);
	const subtags = singleton === -1 ? rest : rest.slice(0, singleton);

	const script = subtags.find((part) => /^[a-z]{4}$/.test(part));
	if (script) return RTL_SCRIPTS.has(script) ? 'rtl' : 'ltr';
	if (RTL_LANGUAGES.has(language)) return 'rtl';
	const region = subtags.find((part) => /^[a-z]{2}$/.test(part));
	return region && RTL_REGIONS.has(`${language}-${region}`) ? 'rtl' : 'ltr';
}
