/**
 * What each mail client ignores in an email. Gmail's rules come from its own
 * documentation (`gmailCss.ts`), the others from Can I Email
 * (`@owlat/shared/caniemailData`); `simulatorProfiles.test.ts` holds the
 * property lists to that data.
 */

import type { TargetClient } from '../types';
import { splitList, type KeepDeclaration, type RuleFilter } from './css';
import { gmailDeclaration, gmailMedia, gmailSelector } from './gmailCss';

export interface ClientProfile {
	/**
	 * How the client reads `<style>`. `gmail` reads only those in `<head>`, up to
	 * its size limit, and discards one it cannot parse; `none` reads none.
	 */
	styles: 'all' | 'gmail' | 'none';
	/** Rules and declarations the client follows inside a `<style>`. */
	rules: RuleFilter;
	/** Declarations it follows in the `style` attribute of a `tag`. */
	keepInline: (tag: string, property: string, value: string) => boolean;
	/** Elements it leaves out, but not what they hold. */
	dropTags: ReadonlySet<string>;
	/** Loads web fonts from a `<link>`. */
	fontLinks: boolean;
	/** Reads `srcset`. */
	srcset: boolean;
	/** Shows images embedded as `data:` URLs. */
	dataImages: boolean;
	/** Shows no remote image until the reader asks for them. */
	blocksRemoteImages?: boolean;
	/** Lays the email out with Word: conditional comments and VML apply. */
	word?: boolean;
	/** Its apps for phones all show the email in the engine of iPhones. */
	iosEngine?: boolean;
	/**
	 * One of the apps behind this profile, usually the Android one, cuts off what
	 * does not fit in an `overflow` box and cannot scroll to it.
	 */
	clipsOverflow?: boolean;
	/** Marks an email shown in its dark mode with `data-ogsc` and `data-ogsb`. */
	outlookDarkMarkers?: boolean;
}

/** Whether `property` is one of `names` or a longhand of one. */
const isOneOf = (property: string, names: readonly string[]): boolean =>
	names.some((name) => property === name || property.startsWith(`${name}-`));

const words = (list: string): string[] => list.split(/\s+/).filter(Boolean);

const IMPORTANT = /!\s*important\s*$/i;

/** Keeps every declaration except `properties` and those whose value matches `values`. */
const without = (
	properties: string,
	values: RegExp | null,
	position: RegExp | null
): KeepDeclaration => {
	const dropped = words(properties);
	return (property, value) =>
		!isOneOf(property, dropped) &&
		!(property.startsWith('--') && values?.test('var(')) &&
		!values?.test(value) &&
		!values?.test(value.replace(IMPORTANT, '').trimEnd()) &&
		!(property === 'position' && position !== null && !position.test(value));
};

/** Media queries of the list that name no `unsupported` feature. */
const mediaWithout =
	(unsupported: RegExp) =>
	(conditions: string): string =>
		splitList(conditions)
			.filter((query) => !unsupported.test(query))
			.join(',');

const everySelector = (): boolean => true;
const everyMedia = (conditions: string): string => conditions;

/** What Outlook on Windows, Yahoo, GMX and Orange all drop. */
const COMMON_DROPS = `align-items animation aspect-ratio backdrop-filter background-blend-mode
	background-clip background-origin block-size border-image box-shadow clip-path filter
	flex-direction flex-wrap gap grid-template inline-size justify-content mix-blend-mode
	object-fit object-position resize transform writing-mode`;

/** The names that follow the writing direction, which Outlook, Yahoo and GMX do not know. */
const LOGICAL_PROPERTIES = `border-block border-end border-inline border-start margin-block margin-inline
	max-block-size max-inline-size min-block-size min-inline-size padding-block
	padding-inline`;

const FORM_TAGS = 'form input select textarea';
const MEDIA_TAGS = 'video audio';

interface BrowserClient {
	/** Properties it drops, with their longhands. */
	drops?: string;
	/** Values it drops the declaration for. */
	dropsValues?: RegExp;
	/** `position` values it follows; every value when left out. */
	position?: RegExp;
	keepSelector?: (selector: string) => boolean;
	media?: (conditions: string) => string;
	atRules?: string;
	/** Drops a rule or `style` attribute that holds a comment. */
	dropsCommented?: boolean;
	dropTags?: string;
	fontLinks?: boolean;
	srcset?: boolean;
	blocksRemoteImages?: boolean;
	outlookDarkMarkers?: boolean;
	iosEngine?: boolean;
	clipsOverflow?: boolean;
}

/** A client that shows the email in a browser engine and filters it first. */
const browserClient = ({
	drops = '',
	dropsValues,
	position,
	keepSelector = everySelector,
	media = everyMedia,
	atRules = 'media supports keyframes font-face import',
	dropsCommented = false,
	dropTags = '',
	fontLinks = false,
	srcset = true,
	blocksRemoteImages = false,
	outlookDarkMarkers = false,
	iosEngine = false,
	clipsOverflow = false,
}: BrowserClient): ClientProfile => {
	const keepDeclaration = without(drops, dropsValues ?? null, position ?? null);
	return {
		styles: 'all',
		rules: {
			keepDeclaration,
			keepSelector,
			media,
			atRules: new Set(words(atRules)),
			dropsCommented,
		},
		keepInline: (_tag, property, value) => keepDeclaration(property, value),
		dropTags: new Set(words(dropTags)),
		fontLinks,
		srcset,
		dataImages: true,
		blocksRemoteImages,
		outlookDarkMarkers,
		iosEngine,
		clipsOverflow,
	};
};

const gmailClient = (
	styles: 'gmail' | 'none',
	keepDeclaration: KeepDeclaration
): ClientProfile => ({
	styles,
	rules: {
		keepDeclaration,
		keepSelector: gmailSelector,
		media: gmailMedia,
		atRules: new Set(),
	},
	keepInline: (_tag, property, value) => keepDeclaration(property, value),
	dropTags: new Set(words(`${MEDIA_TAGS} picture source`)),
	fontLinks: false,
	srcset: false,
	dataImages: false,
	clipsOverflow: true,
});

const keepWithoutGoogleAccount = without(
	`background-blend-mode background-clip background-size mix-blend-mode object-fit object-position
	text-decoration text-overflow white-space writing-mode`,
	/\b(?:calc|clamp|max|min)\(|^(?:flex|grid|initial)$/i,
	null
);

const keepInWord = without(
	`${COMMON_DROPS} ${LOGICAL_PROPERTIES} background-image background-position
	background-repeat background-size border-radius border-spacing box-sizing caption-side
	clear column columns flex float font-stretch grid hyphens inset left list-style-image
	list-style-position mask-image max-height min-height min-width opacity outline
	overflow position right shape-outside tab-size table-layout text-align-last
	text-decoration-color text-decoration-line text-decoration-style
	text-decoration-thickness text-emphasis text-overflow text-shadow
	text-underline-offset text-wrap top transition visibility white-space word-spacing
	word-wrap z-index`,
	/\b(?:fit|max|min)-content\b|\b(?:var|light-dark|calc|clamp|max|min|rgba|hsla|url|(?:linear|radial|conic)-gradient)\(|\d(?:rem|vh|vw|ch)\b/i,
	null
);

const WORD_TEXT_BOXES = new Set(['body', 'div', 'p', 'span']);

/** Properties Word follows on some elements only. */
const keepInlineInWord = (tag: string, property: string, value: string): boolean => {
	if (!keepInWord(property, value)) return false;
	if (property === 'width') return tag !== 'img' && !WORD_TEXT_BOXES.has(tag);
	if (property === 'height') return !WORD_TEXT_BOXES.has(tag);
	if (property === 'max-width') return tag === 'table';
	if (property === 'display') return value.toLowerCase().startsWith('none') && tag !== 'img';
	if (property.startsWith('padding')) return tag === 'td' || tag === 'th';
	if (property.startsWith('margin')) {
		return tag !== 'span' && tag !== 'body' && !/auto|-\d/.test(value);
	}
	return true;
};

/** A pseudo-class after a class, an id or an attribute, which Outlook does not follow. */
const PSEUDO_ON_CLASS = /[.#][\w-]+[^\s>+~,]*:(?!:)|\][^\s>+~,]*:(?!:)/;

export const clientProfiles: Record<TargetClient, ClientProfile> = {
	appleMail: browserClient({ fontLinks: true, iosEngine: true }),
	gmail: gmailClient('gmail', gmailDeclaration),
	gmailOtherAccount: gmailClient(
		'none',
		(property, value) =>
			gmailDeclaration(property, value) && keepWithoutGoogleAccount(property, value)
	),
	outlookDesktop: {
		styles: 'all',
		rules: {
			keepDeclaration: keepInWord,
			// Types, classes, ids, descendants and `:link`.
			keepSelector: (selector) => !/[>+~*[:]/.test(selector.replace(/:link(?![\w-])/g, '')),
			media: () => '',
			atRules: new Set(),
		},
		keepInline: keepInlineInWord,
		dropTags: new Set(words(`${FORM_TAGS} ${MEDIA_TAGS} picture source`)),
		fontLinks: false,
		srcset: false,
		dataImages: true,
		word: true,
	},
	// Outlook.com, the new Outlook for Windows and Mac, and the mobile apps.
	outlookNew: browserClient({
		drops: `${LOGICAL_PROPERTIES} block-size inline-size animation aspect-ratio border-image clip-path color-scheme cursor
			filter grid-template hyphens inset list-style-image outline-offset overflow-wrap resize
			text-align-last text-decoration-thickness text-shadow text-underline-offset text-wrap
			transform transition user-select`,
		dropsValues: /\b(?:var|light-dark|calc|clamp|max|min|(?:linear|radial|conic)-gradient)\(/i,
		position: /^sticky/i,
		keepSelector: (selector) =>
			!/:(?:has|not|nth-)/i.test(selector) && !PSEUDO_ON_CLASS.test(selector),
		media: mediaWithout(/prefers-reduced-motion/i),
		atRules: '',
		dropTags: `${MEDIA_TAGS} picture source`,
		srcset: false,
		outlookDarkMarkers: true,
		clipsOverflow: true,
	}),
	// Yahoo turns `height` into `min-height`, which shows the same here.
	yahooMail: browserClient({
		drops: `${COMMON_DROPS} ${LOGICAL_PROPERTIES} bottom box-sizing color-scheme column columns
			font-kerning font-stretch hyphens inset left list-style-image mask-image
			outline-offset overflow-wrap right shape-outside tab-size text-align-last
			text-decoration-thickness text-emphasis text-overflow text-underline-offset text-wrap
			top user-select word-break`,
		dropsValues:
			/\b(?:fit|max|min)-content\b|\b(?:var|light-dark|calc|clamp|max|min|(?:linear|radial|conic)-gradient)\(|\d(?:rem|ch|vmin|vmax)\b/i,
		position: /^relative/i,
		keepSelector: (selector) => !/:(?:has|lang|not|nth-|:?before|:?after)/i.test(selector),
		media: (conditions) =>
			splitList(conditions)
				.filter((query) =>
					/^(?:(?:only\s+)?screen|\(\s*(?:min|max)-(?:width|height)\s*:[^()]+\))(?:\s+and\s+\(\s*(?:min|max)-(?:width|height)\s*:[^()]+\))*$/i.test(
						query
					)
				)
				.join(','),
		atRules: 'supports keyframes',
		dropTags: `${MEDIA_TAGS} picture source`,
		srcset: false,
		clipsOverflow: true,
	}),
	samsungMail: browserClient({
		drops: `aspect-ratio border-end border-start font-stretch inset text-emphasis text-justify
			text-overflow white-space`,
		dropsValues: /\b(?:fit|max|min)-content\b/i,
		atRules: 'media supports keyframes font-face',
	}),
	thunderbird: browserClient({
		drops: 'animation aspect-ratio',
		media: () => '',
		atRules: 'keyframes font-face',
		blocksRemoteImages: true,
	}),
	protonMail: browserClient({
		drops: 'accent-color animation',
		keepSelector: (selector) =>
			!/:(?:checked|default|visited|not|(?:first|last|nth|only)-|:?before|:?after)|\[/i.test(
				selector
			),
		media: mediaWithout(/prefers-color-scheme|orientation|device-pixel-ratio/i),
		atRules: '',
		dropTags: `${FORM_TAGS} ${MEDIA_TAGS} picture source`,
		srcset: false,
		clipsOverflow: true,
	}),
	// GMX and WEB.DE on the web, which are one webmail under two names.
	gmxWeb: {
		...browserClient({
			drops: `${COMMON_DROPS} ${LOGICAL_PROPERTIES} background-size border-radius color-scheme
				column columns font-kerning hyphenate-character hyphenate-limit-chars inset mask-image
				opacity orphans outline-offset tab-size text-decoration-color text-decoration-line
				text-decoration-skip-ink text-decoration-style text-decoration-thickness text-emphasis
				text-orientation text-overflow text-underline text-wrap user-select widows word-break`,
			dropsValues:
				/!\s*important|\b(?:var|light-dark|calc|clamp|max|min|rgba|(?:linear|radial|conic)-gradient)\(|\d(?:rem|ch|vh|vw|vmin|vmax)\b|^(?:(?:inline-)?(?:flex|grid)|initial)$/i,
			position: /^sticky/i,
			dropTags: `${FORM_TAGS} button ${MEDIA_TAGS} picture source svg`,
			srcset: false,
		}),
		styles: 'none',
	},
	gmxIos: browserClient({
		drops: 'cursor resize user-select',
		keepSelector: (selector) => !/:visited/i.test(selector),
		fontLinks: true,
		iosEngine: true,
	}),
	gmxAndroid: browserClient({
		drops: 'tab-size word-break',
		keepSelector: (selector) =>
			!/:(?:checked|default|focus|target|visited|:?placeholder)/i.test(selector),
		atRules: 'media supports keyframes',
		dropTags: `${FORM_TAGS} button ${MEDIA_TAGS} picture source svg`,
		srcset: false,
		clipsOverflow: true,
	}),
	// The webmail and both apps, which differ in a few properties: what one of them
	// supports stays. `inline-size` goes, because the newer of its two tests says so.
	orange: browserClient({
		drops: `${COMMON_DROPS} accent-color background-size border-radius box-sizing opacity outline
			scroll-snap text-decoration-skip-ink transition visibility`,
		// `!important` counts only after a space; without one the declaration goes.
		dropsValues:
			/\S!important|\b(?:fit|max|min)-content\b|\b(?:var|light-dark|calc|clamp|max|min|rgba|(?:linear|conic)-gradient)\(|\d(?:rem|ch|vh|vw|vmin|vmax)\b|^(?:(?:inline-)?(?:flex|grid)|initial)$/i,
		position: /^(?:relative|absolute)/i,
		keepSelector: (selector) => !/:(?:checked|:?before|:?after|:?placeholder)/i.test(selector),
		atRules: 'media supports',
		dropsCommented: true,
		dropTags: `form input ${MEDIA_TAGS} picture source`,
		srcset: false,
	}),
	laPoste: {
		...browserClient({
			position: /^(?:relative|sticky)/i,
			dropTags: `${FORM_TAGS} ${MEDIA_TAGS}`,
		}),
		styles: 'none',
		dataImages: false,
	},
	hey: browserClient({
		drops: 'color-scheme',
		keepSelector: (selector) => !/:(?:checked|target)/i.test(selector),
		media: mediaWithout(/prefers-color-scheme/i),
		dropTags: `${FORM_TAGS} ${MEDIA_TAGS} picture source`,
		srcset: false,
	}),
	fastmail: browserClient({
		drops: `accent-color aspect-ratio color-scheme filter grid-template
			mix-blend-mode writing-mode`,
		dropsValues: /\b(?:var|clamp|max|min)\(|\d(?:vh|vw)\b/i,
		media: mediaWithout(/prefers-reduced-motion/i),
		atRules: 'keyframes',
		dropTags: `form ${MEDIA_TAGS} picture source`,
		srcset: false,
	}),
};
