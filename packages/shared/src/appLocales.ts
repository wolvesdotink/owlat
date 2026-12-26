/**
 * The interface languages this product ships — the one list.
 *
 * The web app's i18n config (`apps/web/nuxt.config.ts` → `i18n.locales`,
 * `apps/web/i18n/formats.ts`), the Convex validator on `userProfiles.locale`
 * and the system-email copy tables all derive from it, so a new language is
 * added here and every table keyed by `AppLocale` fails to compile until its
 * copy exists.
 *
 * Import-free on purpose: `nuxt.config.ts` loads it at build time.
 */
export const APP_LOCALES = ['en', 'de'] as const;

export type AppLocale = (typeof APP_LOCALES)[number];

const APP_LOCALE_SET: ReadonlySet<string> = new Set(APP_LOCALES);

/** Whether a stored or requested code is one this product ships. */
export function isAppLocale(value: unknown): value is AppLocale {
	return typeof value === 'string' && APP_LOCALE_SET.has(value);
}

/** The cookie the web app keeps the chosen interface language in. */
export const LOCALE_COOKIE = 'owlat-locale';

/**
 * The shipped language a tag from outside reads as: its base subtag (`de-DE`
 * and `DE_at` read as `de`), or nothing when this product does not ship it.
 */
export function shippedLocaleOf(tag: unknown): AppLocale | undefined {
	if (typeof tag !== 'string') return undefined;
	const base = tag.trim().toLowerCase().split(/[-_]/)[0];
	return isAppLocale(base) ? base : undefined;
}

/** The interface language a requested tag reads as, else English. */
export function appLocaleOf(tag: string): AppLocale {
	return shippedLocaleOf(tag) ?? 'en';
}

/**
 * The shipped language an `Accept-Language` header prefers, or nothing when it
 * names none. The header comes from outside, so a part that does not parse is
 * skipped.
 */
export function acceptedLocaleOf(header: string | null | undefined): AppLocale | undefined {
	let accepted: AppLocale | undefined;
	let highest = 0;
	for (const entry of (header ?? '').split(',')) {
		const [tag, ...params] = entry.split(';');
		const locale = shippedLocaleOf(tag);
		if (!locale) continue;
		const quality = params.map((param) => param.trim()).find((param) => param.startsWith('q='));
		const weight = quality === undefined ? 1 : Number(quality.slice(2));
		if (weight > highest) {
			accepted = locale;
			highest = weight;
		}
	}
	return accepted;
}

/**
 * The BCP-47 tag `Intl` formats each interface language with. Naming the
 * region keeps a system email's dates consistent with what the app renders for
 * the same person.
 */
export const APP_LOCALE_BCP47: Record<AppLocale, string> = {
	en: 'en-US',
	de: 'de-DE',
};
