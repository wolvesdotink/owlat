/** `link-locale` guard: a page opened from a mail shows the mail's language. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RouteLocationNormalized } from 'vue-router';
import { route } from '~/__tests__/middlewareHarness';

type Middleware = (to: RouteLocationNormalized) => Promise<unknown>;

const cookie = { value: 'en' };
const i18n = {
	locale: { value: 'en' },
	// The i18n module's own: it switches the language and saves it as the choice.
	setLocale: vi.fn(async (code: string) => {
		i18n.locale.value = code;
		cookie.value = code;
	}),
	setLocaleCookie: (code: string) => {
		cookie.value = code;
	},
};

async function open(query: Record<string, string>) {
	vi.stubGlobal('defineNuxtRouteMiddleware', (guard: Middleware) => guard);
	vi.stubGlobal('useNuxtApp', () => ({ $i18n: i18n }));
	const { default: middleware } = await import('../link-locale');
	await (middleware as unknown as Middleware)(route('/confirm', { query }));
}

beforeEach(() => {
	i18n.locale.value = 'en';
	cookie.value = 'en';
	i18n.setLocale.mockClear();
});
afterEach(() => vi.unstubAllGlobals());

describe('link-locale middleware', () => {
	it('shows the language of the link and keeps the saved choice', async () => {
		await open({ token: 'tok', lang: 'de' });
		expect(i18n.locale.value).toBe('de');
		expect(cookie.value).toBe('en');
	});

	it.each([{}, { lang: 'fr' }, { lang: '' }, { lang: '<b>' }, { lang: 'en' }])(
		'leaves the page as it is for %o',
		async (query) => {
			await open(query as Record<string, string>);
			expect(i18n.setLocale).not.toHaveBeenCalled();
		}
	);
});
