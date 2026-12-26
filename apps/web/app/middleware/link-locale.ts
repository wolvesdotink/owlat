/**
 * Shows a page a mail links to in the language of that mail, named by the
 * link's `lang` parameter.
 *
 * It runs before the page renders, so nothing flashes in the other language.
 * `setLocale` also writes the language cookie, which holds what the visitor (or
 * their browser) chose for this app. A link must not change that choice, so the
 * cookie is put back; a reload reads `lang` from the address again.
 *
 * Usage: `definePageMeta({ middleware: 'link-locale' })`
 */
import { shippedLocaleOf } from '@owlat/shared/appLocales';

export default defineNuxtRouteMiddleware(async (to) => {
	const { $i18n } = useNuxtApp();
	const chosen = $i18n.locale.value;
	const locale = shippedLocaleOf(to.query['lang']);
	if (!locale || locale === chosen) return;
	await $i18n.setLocale(locale);
	$i18n.setLocaleCookie(chosen);
});
