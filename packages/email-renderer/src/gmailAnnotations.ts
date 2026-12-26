import { isHttpsUrl } from './sanitize';
import type { GmailAnnotations, GmailDiscountOffer, GmailPromotionCard } from './types';

/**
 * Markup Gmail reads to decorate a message in the Promotions tab, as its
 * documentation asks for it:
 * https://developers.google.com/workspace/gmail/promotab/reference
 *
 * `DiscountOffer` and `PromotionCard` are Gmail's own types, not schema.org's,
 * so a schema.org validator is no judge of them. Gmail ignores a value outside
 * its rules without saying so. Such a value is left out here with a warning.
 */

type Warn = (message: string) => void;

const MAX_CARDS = 10;
const MAX_OFFER_TEXT = 45;

const jsonLd = (type: string, fields: Record<string, string | number | undefined>) => ({
	'@context': 'http://schema.org/',
	'@type': type,
	...fields,
});

/** `value` if it is set and passes; otherwise undefined, with a warning if it was set. */
const checked = <T extends string | number>(
	warn: Warn,
	field: string,
	value: T | undefined,
	passes: (value: T) => boolean,
	rule: string
): T | undefined => {
	if (value === undefined || value === '') return undefined;
	if (passes(value)) return value;
	warn(`${field} left out, it must be ${rule}.`);
	return undefined;
};

const isOfferText = (value: string): boolean => [...value].length <= MAX_OFFER_TEXT;
const OFFER_TEXT_RULE = `at most ${MAX_OFFER_TEXT} characters`;

const isDiscountCode = (value: string): boolean => /^[A-Z0-9]{4,20}$/.test(value);

const isOffsetDateTime = (value: string): boolean =>
	/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/.test(value) &&
	!Number.isNaN(Date.parse(value));
const DATE_TIME_RULE = 'a date like 2028-09-23T18:44:37-07:00, with seconds and an offset';

const isWebUrl = (value: string): boolean => {
	try {
		return /^https?:$/.test(new URL(value).protocol);
	} catch {
		return false;
	}
};
const WEB_URL_RULE = 'an absolute http(s) URL';

// A URL without an extension may still serve a PNG or JPEG, so only an
// extension that names another format rules an image out.
const isPreviewImage = (value: string): boolean =>
	isHttpsUrl(value) && !/\.(?:gif|webp|svg|avif|bmp|tiff?)$/i.test(new URL(value).pathname);

const isAmount = (value: number): boolean => Number.isFinite(value) && value > 0;

const discountOffer = (offer: GmailDiscountOffer, warn: Warn) => {
	const text = (field: 'description' | 'freeShippingDescription') =>
		checked(warn, field, offer[field], isOfferText, OFFER_TEXT_RULE);
	const date = (field: 'availabilityStarts' | 'availabilityEnds') =>
		checked(warn, field, offer[field], isOffsetDateTime, DATE_TIME_RULE);
	const page = (field: 'offerPageUrl' | 'merchantHomepageUrl') =>
		checked(warn, field, offer[field], isWebUrl, WEB_URL_RULE);

	const badge = {
		description: text('description'),
		discountCode: checked(
			warn,
			'discountCode',
			offer.discountCode,
			isDiscountCode,
			'4 to 20 characters from A-Z and 0-9'
		),
		availabilityStarts: date('availabilityStarts'),
		availabilityEnds: date('availabilityEnds'),
	};
	if (!badge.description && !badge.discountCode && !badge.availabilityEnds) {
		warn('discountOffer left out, it needs a description, discountCode or availabilityEnds.');
		return undefined;
	}

	const dealCard = {
		freeShippingDescription: text('freeShippingDescription'),
		offerPageUrl: page('offerPageUrl'),
		merchantHomepageUrl: page('merchantHomepageUrl'),
	};
	if (badge.description && (dealCard.offerPageUrl || dealCard.merchantHomepageUrl)) {
		return jsonLd('DiscountOffer', { ...badge, ...dealCard });
	}
	if (Object.values(dealCard).some(Boolean)) {
		warn('deal card left out, it needs a description and an offerPageUrl or merchantHomepageUrl.');
	}
	return jsonLd('DiscountOffer', badge);
};

const promotionCard = (card: GmailPromotionCard, warn: Warn) => {
	const image = checked(
		warn,
		'image',
		card.image,
		isPreviewImage,
		'an https URL of a PNG or JPEG image'
	);
	const url = checked(warn, 'url', card.url, isWebUrl, WEB_URL_RULE);
	if (!image || !url) {
		warn('card left out, it needs an image and a url.');
		return undefined;
	}

	const price = checked(warn, 'price', card.price, isAmount, 'a positive number');
	const priceCurrency = checked(
		warn,
		'priceCurrency',
		card.priceCurrency,
		(value) => /^[A-Z]{3}$/.test(value),
		'a three-letter ISO 4217 code such as USD'
	);
	const priced = price !== undefined && priceCurrency !== undefined;
	if (!priced && (price ?? priceCurrency ?? card.discountValue) !== undefined) {
		warn('price left out, it needs both price and priceCurrency.');
	}
	return {
		image,
		url,
		headline: card.headline || undefined,
		...(priced && {
			price,
			priceCurrency,
			discountValue: checked(
				warn,
				'discountValue',
				card.discountValue,
				(value) => isAmount(value) && value <= price,
				'a positive amount no higher than price'
			),
		}),
	};
};

const promotionCards = (input: GmailPromotionCard[], warn: Warn) => {
	const images = new Set<string>();
	const usable = input.flatMap((entry, index) => {
		const name = `promotion card ${index + 1}`;
		const warnOfCard: Warn = (message) => warn(input.length > 1 ? `${name}: ${message}` : message);
		const card = promotionCard(entry, warnOfCard);
		if (!card) return [];
		if (images.has(card.image)) {
			warnOfCard('card left out, its image is on another card.');
			return [];
		}
		images.add(card.image);
		return [{ ...card, name }];
	});
	if (usable.length > MAX_CARDS) {
		warn(`only the first ${MAX_CARDS} promotion cards are kept.`);
	}
	const cards = usable.slice(0, MAX_CARDS);

	// Gmail shows headlines, and prices, on every card of a carousel or on none.
	const onEveryCard = (field: 'headline' | 'price'): boolean => {
		const without = cards.filter((card) => card[field] === undefined);
		if (without.length > 0 && without.length < cards.length) {
			const names = without.map(({ name }) => name).join(', ');
			warn(`${field} left out, every card of a carousel needs one. Missing on ${names}.`);
		}
		return without.length === 0;
	};
	const headlines = onEveryCard('headline');
	const prices = onEveryCard('price');

	return cards.map(({ name: _name, image, url, headline, ...price }, index) =>
		jsonLd('PromotionCard', {
			image,
			url,
			...(headlines && { headline }),
			...(prices && price),
			// Only a carousel has an order.
			...(cards.length > 1 && { position: index + 1 }),
		})
	);
};

/** The `<script>` for the document head, or '' when there is nothing to annotate. */
export const gmailAnnotationsScript = (
	annotations: GmailAnnotations | undefined,
	onWarning: Warn
): string => {
	if (!annotations) return '';
	const warn: Warn = (message) => onWarning(`Gmail annotation: ${message}`);

	const logo = checked(warn, 'logo', annotations.logo, isHttpsUrl, 'an https URL');
	const offer = annotations.discountOffer && discountOffer(annotations.discountOffer, warn);
	const objects = [
		...(logo ? [jsonLd('Organization', { logo })] : []),
		...(offer ? [offer] : []),
		...promotionCards(annotations.promotionCards ?? [], warn),
	];
	if (objects.length === 0) return '';

	// JSON does not escape `<`, and a value holding `</script>` would close the
	// element. `\u003c` parses back to `<`.
	const serialized = JSON.stringify(objects).replace(/</g, '\\u003c');
	return `<script type="application/ld+json">${serialized}</script>`;
};
