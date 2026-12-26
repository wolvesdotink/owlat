/**
 * The offer a campaign shows on its preview in Gmail's Promotions tab: what the
 * campaign form and the backend both accept. Unless noted, the limits are the ones
 * Google documents, because Gmail drops a value outside them without saying so:
 * https://developers.google.com/workspace/gmail/promotab/reference
 */

const GMAIL_OFFER_TEXT_MAX = 45;
/** Owlat's own cap: the link goes out in every copy of the email. */
const GMAIL_PROMOTION_LINK_MAX = 1000;
/** A single preview image is 1.91:1, and Gmail crops the rest off the sides. */
const GMAIL_IMAGE_RATIO = 1.91;
/** Lets the usual 1200 x 630 through; a crop this small cuts nothing that matters. */
const RATIO_TOLERANCE = 0.05;
/** The end of the year 9999: a later date has no four-digit year to write. */
const LATEST_INSTANT = Date.UTC(9999, 11, 30);

export interface GmailPromotionFields {
	/** The discount phrase on the badge. */
	description?: string;
	discountCode?: string;
	/** Epoch ms. */
	startsAt?: number;
	/** Epoch ms. */
	endsAt?: number;
	/** The page the image opens; set with an image and only then. */
	imageLink?: string;
}

export type GmailPromotionField = keyof GmailPromotionFields;

export type GmailPromotionProblem =
	| 'empty'
	| 'mergeVariable'
	| 'descriptionTooLong'
	| 'invalidCode'
	| 'invalidDate'
	| 'endsBeforeStart'
	| 'linkMissing'
	| 'invalidLink'
	| 'linkTooLong';

export interface GmailPromotionIssue {
	problem: GmailPromotionProblem;
	/** Absent when the promotion as a whole is at fault. */
	field?: GmailPromotionField;
}

/**
 * An absolute https address without a user name or password in it. The parser
 * alone is not enough: it repairs `https:example.com` and drops spaces, and the
 * markup carries the address as written.
 */
function isPlainHttpsUrl(value: string): boolean {
	if (!/^https:\/\/\S+$/i.test(value)) return false;
	try {
		const url = new URL(value);
		return !url.username && !url.password;
	} catch {
		return false;
	}
}

const isInstant = (value: number): boolean =>
	Number.isInteger(value) && value > 0 && value < LATEST_INSTANT;

/** The first thing wrong with trimmed `fields`, or null when they can be sent. */
export function gmailPromotionIssue(
	fields: GmailPromotionFields,
	hasImage: boolean
): GmailPromotionIssue | null {
	const { description, discountCode, startsAt, endsAt, imageLink } = fields;
	// Checked first: a variable also fails the other rules, whose messages would
	// not say why.
	for (const field of ['description', 'discountCode', 'imageLink'] as const) {
		if (fields[field]?.includes('{{')) return { problem: 'mergeVariable', field };
	}
	if (description && [...description].length > GMAIL_OFFER_TEXT_MAX) {
		return { problem: 'descriptionTooLong', field: 'description' };
	}
	if (discountCode && !/^[A-Z0-9]{4,20}$/.test(discountCode)) {
		return { problem: 'invalidCode', field: 'discountCode' };
	}
	for (const field of ['startsAt', 'endsAt'] as const) {
		const at = fields[field];
		if (at !== undefined && !isInstant(at)) return { problem: 'invalidDate', field };
	}
	if (startsAt !== undefined && endsAt !== undefined && endsAt <= startsAt) {
		return { problem: 'endsBeforeStart', field: 'endsAt' };
	}
	if (hasImage) {
		if (!imageLink) return { problem: 'linkMissing', field: 'imageLink' };
		if (!isPlainHttpsUrl(imageLink)) return { problem: 'invalidLink', field: 'imageLink' };
		if (imageLink.length > GMAIL_PROMOTION_LINK_MAX) {
			return { problem: 'linkTooLong', field: 'imageLink' };
		}
	}
	// Dates alone say nothing about what is on offer.
	if (!description && !discountCode && !hasImage) return { problem: 'empty' };
	return null;
}

export type GmailImageProblem = 'notHttps' | 'format' | 'unknownSize' | 'ratio';

/** Why Gmail would not show this picture as the preview image, or null. */
export function gmailPromotionImageProblem(image: {
	url: string;
	mimeType: string;
	width?: number;
	height?: number;
}): GmailImageProblem | null {
	if (image.mimeType !== 'image/png' && image.mimeType !== 'image/jpeg') return 'format';
	if (!isPlainHttpsUrl(image.url)) return 'notHttps';
	if (!image.width || !image.height) return 'unknownSize';
	const ratio = image.width / image.height;
	return Math.abs(ratio - GMAIL_IMAGE_RATIO) > RATIO_TOLERANCE ? 'ratio' : null;
}
