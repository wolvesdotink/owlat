import { describe, expect, it } from 'vitest';
import { languageDirection } from '../languageDirection';

describe('languageDirection', () => {
	it.each(['ar', 'he', 'iw', 'fa', 'ur', 'ps', 'sd', 'ug', 'yi', 'dv', 'ckb', 'syr'])(
		'reads %s as right-to-left',
		(tag) => expect(languageDirection(tag)).toBe('rtl')
	);

	it.each(['ar-EG', 'AR-eg', 'ar_EG', ' he-IL ', 'fa-AF', 'ar-EG-u-nu-latn'])(
		'reads the regional tag %s as right-to-left',
		(tag) => expect(languageDirection(tag)).toBe('rtl')
	);

	it('lets an explicit script decide', () => {
		for (const tag of ['az-Arab', 'ku-Arab', 'pa-Arab-PK', 'uz_arab_AF', 'ff-Adlm']) {
			expect(languageDirection(tag), tag).toBe('rtl');
		}
		for (const tag of ['ar-Latn', 'sd-Deva', 'ug-Cyrl', 'ks-Deva-IN', 'ku-Latn-IQ']) {
			expect(languageDirection(tag), tag).toBe('ltr');
		}
	});

	it('knows the regions that switch a language to Arabic script', () => {
		expect(languageDirection('pa-PK')).toBe('rtl');
		expect(languageDirection('pa-IN')).toBe('ltr');
		expect(languageDirection('az-IR')).toBe('rtl');
		expect(languageDirection('az-AZ')).toBe('ltr');
	});

	it.each(['en', 'de-AT', 'zh-Hant-TW', 'az', 'ku', 'arn', 'en-x-arab', '', undefined, null])(
		'reads %s as left-to-right',
		(tag) => expect(languageDirection(tag)).toBe('ltr')
	);
});
