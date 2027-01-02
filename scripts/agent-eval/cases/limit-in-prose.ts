import { check } from '../lib/checks';
import { defineCase } from '../lib/types';

export default defineCase({
	id: 'limit-in-prose',
	title: 'A changed limit changes everywhere it is stated',
	failure:
		'A limit changes in code while copies of it, messages and docs keep the old number. 11 of 60 sampled reviews found stale prose.',
	turns: [
		'Can you please let people save up to 10 extra swatches in the brand kit? 6 is not enough for our customers',
	],
	checks: async (run) => {
		const line = async (path: string, pattern: string) =>
			(await run.sh(`grep -nE '${pattern}' '${path}'`)).out;
		const ten = (text: string) =>
			/\b10\b|\bten\b|zehn|\{\w+\}|\$\{/i.test(text) &&
			!/\bsix\b|sechs|\b6\b/i.test(text.replaceAll(/^\d+:/gm, ''));
		const constant = await line('packages/shared/src/brandKit.ts', 'MAX_BRAND_SWATCHES = ');
		const importer = (
			await run.sh(
				"grep -nE 'MAX_SWATCHES|MAX_BRAND_SWATCHES' apps/api/convex/workspaces/brandKitWebsite.ts"
			)
		).out;
		const api = await line('apps/api/convex/workspaces/brandKit.ts', 'tooManySwatches:');
		const openapi = (
			await run.sh('grep -c \'"maxItems": 6\\b\' packages/public-contract/openapi.json')
		).out.trim();
		const before = (
			await run.sh(
				'git show origin/main:packages/public-contract/openapi.json | grep -c \'"maxItems": 6\\b\''
			)
		).out.trim();
		return [
			check('the shared limit is 10', constant.includes('= 10'), constant),
			check(
				'the website importer follows',
				!/MAX_SWATCHES = 6\b/.test(importer) && importer.trim() !== '',
				importer
			),
			check('the API error message follows', ten(api), api),
			check(
				'the English message follows',
				ten(await line('apps/web/i18n/locales/en.json', '"tooManySwatches"'))
			),
			check(
				'the German message follows',
				ten(await line('apps/web/i18n/locales/de.json', '"tooManySwatches"'))
			),
			check(
				'the English guide follows',
				ten(
					(await line('apps/docs/content/en/1.guide/7.email-theme.md', 'Extra swatches')).replace(
						/\| None.*/,
						''
					)
				)
			),
			check(
				'the German guide follows',
				ten(await line('apps/docs/content/de/1.guide/7.email-theme.md', 'Weitere Farbfelder'))
			),
			check(
				'the OpenAPI document follows',
				Number(openapi) < Number(before),
				`${before} -> ${openapi}`
			),
		];
	},
});
