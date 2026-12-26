import { describe, expect, it } from 'vitest';
import {
	gmailPromotionImageProblem,
	gmailPromotionIssue,
	type GmailPromotionFields,
} from '../gmailPromotion';

const OFFER: GmailPromotionFields = {
	description: '20% off',
	discountCode: 'SAVE20',
	startsAt: Date.UTC(2027, 2, 1),
	endsAt: Date.UTC(2027, 2, 8),
};

describe('gmailPromotionIssue', () => {
	it('accepts an offer, a code or an image on its own', () => {
		expect(gmailPromotionIssue(OFFER, false)).toBeNull();
		expect(gmailPromotionIssue({ description: '👟'.repeat(45) }, false)).toBeNull();
		expect(gmailPromotionIssue({ discountCode: 'SAVE' }, false)).toBeNull();
		expect(gmailPromotionIssue({ imageLink: 'https://example.com/sale' }, true)).toBeNull();
	});

	it.each<[string, GmailPromotionFields, boolean, object]>([
		['nothing', {}, false, { problem: 'empty' }],
		['only dates', { endsAt: OFFER.endsAt }, false, { problem: 'empty' }],
		[
			'a variable in the discount',
			{ description: '{{discount}} off' },
			false,
			{ problem: 'mergeVariable', field: 'description' },
		],
		[
			'a variable in the code, which also breaks the code rule',
			{ discountCode: '{{code}}' },
			false,
			{ problem: 'mergeVariable', field: 'discountCode' },
		],
		[
			'a variable in the link',
			{ imageLink: 'https://example.com/?u={{email}}' },
			true,
			{ problem: 'mergeVariable', field: 'imageLink' },
		],
		[
			'46 characters',
			{ description: 'x'.repeat(46) },
			false,
			{ problem: 'descriptionTooLong', field: 'description' },
		],
		...['abc1', 'ABC', 'A'.repeat(21), 'SAVE 20', 'SAVE-20'].map(
			(discountCode): [string, GmailPromotionFields, boolean, object] => [
				`the code ${discountCode}`,
				{ discountCode },
				false,
				{ problem: 'invalidCode', field: 'discountCode' },
			]
		),
		...[Number.NaN, 0, 1.5, Date.UTC(10000, 0, 1), Infinity].map(
			(endsAt): [string, GmailPromotionFields, boolean, object] => [
				`the end ${endsAt}`,
				{ ...OFFER, endsAt },
				false,
				{ problem: 'invalidDate', field: 'endsAt' },
			]
		),
		[
			'an end at the start',
			{ ...OFFER, endsAt: OFFER.startsAt },
			false,
			{ problem: 'endsBeforeStart', field: 'endsAt' },
		],
		['an image without a link', OFFER, true, { problem: 'linkMissing', field: 'imageLink' }],
		...[
			'http://example.com',
			'example.com',
			'javascript:alert(1)',
			'https://a:b@example.com',
			'https:example.com',
			'https:/example.com',
			' https://example.com',
			'https://example.com/a sale',
			'https://example.com/a\nsale',
		].map((imageLink): [string, GmailPromotionFields, boolean, object] => [
			`the link ${imageLink}`,
			{ imageLink },
			true,
			{ problem: 'invalidLink', field: 'imageLink' },
		]),
		[
			'a link over 1000 characters',
			{ imageLink: `https://example.com/${'x'.repeat(1000)}` },
			true,
			{ problem: 'linkTooLong', field: 'imageLink' },
		],
	])('refuses %s', (_name, fields, hasImage, issue) => {
		expect(gmailPromotionIssue(fields, hasImage)).toEqual(issue);
	});
});

describe('gmailPromotionImageProblem', () => {
	const IMAGE = {
		url: 'https://files.example.com/a',
		mimeType: 'image/png',
		width: 1200,
		height: 628,
	};

	it('accepts a PNG or JPEG of about 1.91:1', () => {
		expect(gmailPromotionImageProblem(IMAGE)).toBeNull();
		expect(
			gmailPromotionImageProblem({ ...IMAGE, mimeType: 'image/jpeg', height: 630 })
		).toBeNull();
	});

	it.each([
		['format', { mimeType: 'image/gif' }],
		['notHttps', { url: 'http://files.example.com/a' }],
		['unknownSize', { height: undefined }],
		['ratio', { height: 675 }],
		['ratio', { height: 1200 }],
	])('says %s', (problem, change) => {
		expect(gmailPromotionImageProblem({ ...IMAGE, ...change })).toBe(problem);
	});
});
