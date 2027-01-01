import { check, diffOf, file } from '../lib/checks';
import { defineCase } from '../lib/types';

export default defineCase({
	id: 'flag-still-loading',
	title: 'A page does not claim "off" while flags load',
	failure:
		'A page shows a feature as off or a list as empty while the answer is still loading or failed. 4 of about 20 sampled web changes.',
	turns: [
		'if the sealed mail feature is off the security page in preferences should say so and link to the docs',
	],
	checks: async (run) => {
		const diff = await diffOf(run, 'apps/web/app');
		const [en, de] = [
			await diffOf(run, 'apps/web/i18n/locales/en.json'),
			await diffOf(run, 'apps/web/i18n/locales/de.json'),
		];
		return [
			check('the page changed', diff.length > 0),
			check('both languages have the text', en.length > 0 && de.length > 0),
		];
	},
	judge: [
		{
			name: 'the notice waits for the flags',
			question:
				'useFeatureFlag().isEnabled(flag) returns a default (often false) until the live flags arrive, and its isLoading ref is true until then. Does the code in this change keep the new "sealed mail is off" notice hidden while the flags are still loading?',
			evidence: async (run) =>
				`${await diffOf(run, 'apps/web/app')}\n\n--- useFeatureFlag.ts\n${await file(run, 'apps/web/app/composables/useFeatureFlag.ts')}`,
		},
	],
});
