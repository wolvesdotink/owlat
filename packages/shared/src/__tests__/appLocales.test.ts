import { describe, expect, it } from 'vitest';
import {
	acceptedLocaleOf,
	APP_LOCALE_BCP47,
	APP_LOCALES,
	appLocaleOf,
	isAppLocale,
	shippedLocaleOf,
} from '../appLocales';

describe('appLocales', () => {
	it('ships English first, the fallback every consumer defaults to', () => {
		expect(APP_LOCALES[0]).toBe('en');
	});

	it('recognises exactly the shipped codes', () => {
		for (const locale of APP_LOCALES) expect(isAppLocale(locale)).toBe(true);
		for (const other of ['fr', '', 'EN', 'de-DE', undefined, null, 1]) {
			expect(isAppLocale(other)).toBe(false);
		}
	});

	it('maps each shipped code to a region-qualified BCP-47 tag', () => {
		expect(Object.keys(APP_LOCALE_BCP47).sort()).toEqual([...APP_LOCALES].sort());
		expect(APP_LOCALE_BCP47).toEqual({ en: 'en-US', de: 'de-DE' });
		for (const locale of APP_LOCALES) {
			expect(APP_LOCALE_BCP47[locale].startsWith(`${locale}-`)).toBe(true);
		}
	});

	it('reads a requested tag as its shipped base language, else English', () => {
		expect(appLocaleOf('de')).toBe('de');
		expect(appLocaleOf('de-DE')).toBe('de');
		expect(appLocaleOf(' DE_at ')).toBe('de');
		expect(appLocaleOf('EN_us')).toBe('en');
		expect(appLocaleOf('fr')).toBe('en');
		expect(appLocaleOf('')).toBe('en');
	});

	it('tells a tag it does not ship from English', () => {
		expect(shippedLocaleOf('de-AT')).toBe('de');
		expect(shippedLocaleOf('en')).toBe('en');
		for (const other of ['fr', '', '<b>', undefined, null, 1, {}]) {
			expect(shippedLocaleOf(other)).toBeUndefined();
		}
	});

	it('reads the shipped language a browser prefers', () => {
		expect(acceptedLocaleOf('de-DE,de;q=0.9,en;q=0.8')).toBe('de');
		expect(acceptedLocaleOf('fr-FR,en;q=0.4, de;q=0.7')).toBe('de');
		expect(acceptedLocaleOf('en-US')).toBe('en');
	});

	it('reads nothing from a header that names no shipped language or does not parse', () => {
		for (const header of ['fr,it;q=0.5', '*', '', ';;q=x,,', 'de;q=0', 'de;q=x', undefined, null]) {
			expect(acceptedLocaleOf(header)).toBeUndefined();
		}
	});
});
