import { fullSupport, type ClientSupport, type FeatureCompatibility } from '@owlat/shared';

/**
 * Support levels several blocks share, with the reasons they differ from Can I
 * Email where they do. `compatibilityData.test.ts` compares both to its data.
 */
type SharedSupport = Required<
	Pick<FeatureCompatibility, 'support' | 'canIEmailSlug' | 'canIEmailDifferences'>
>;

const WIDTH_QUERIES = 'Only query kinds Owlat does not use are missing; plain width queries work';

/** Rules behind Owlat's `@media only screen and (max-width: …)`. */
export const mobileRules: SharedSupport = {
	support: {
		...fullSupport,
		// Not with an account of another provider, and not with a Microsoft one.
		gmailApp: 'partial',
		samsungMail: 'partial',
		outlookDesktop: 'none',
		thunderbird: 'none',
	},
	canIEmailSlug: 'css-at-media',
	canIEmailDifferences: {
		gmail: WIDTH_QUERIES,
		outlook365: WIDTH_QUERIES,
		outlookNew: WIDTH_QUERIES,
		outlookMac: WIDTH_QUERIES,
		yahooMail: WIDTH_QUERIES,
		protonMail: WIDTH_QUERIES,
	},
};

export const roundedCorners: SharedSupport = {
	support: { ...fullSupport, outlookDesktop: 'none' },
	canIEmailSlug: 'css-border-radius',
	canIEmailDifferences: { yahooMail: 'Only elliptical corners are missing' },
};

const SINGLE_IMAGE = 'Only several images on one element are missing';

/** A background image Owlat also draws in VML. */
export const vmlBackgroundImage: SharedSupport = {
	support: fullSupport,
	canIEmailSlug: 'css-background-image',
	canIEmailDifferences: {
		outlookDesktop: 'Owlat draws the image as a VML shape',
		yahooMail: SINGLE_IMAGE,
	},
};

/** A background image in CSS alone. */
export const cssBackgroundImage: SharedSupport = {
	support: { ...fullSupport, outlookDesktop: 'none' },
	canIEmailSlug: 'css-background-image',
	canIEmailDifferences: { yahooMail: SINGLE_IMAGE },
};

/** Clients that follow `prefers-color-scheme`. */
export const darkRulesSupport: ClientSupport = {
	...fullSupport,
	gmail: 'none',
	gmailApp: 'none',
	outlookDesktop: 'none',
	yahooMail: 'none',
	thunderbird: 'none',
	protonMail: 'none',
};
