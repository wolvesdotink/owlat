import type { EditorBlock, EmailClientSimulator, EmailTheme, VariableType } from '@owlat/shared';
import type { Placement } from './blocks/_module';

/**
 * Target email client for render preview simulation.
 * Degrades the output to approximate how a specific client would render the email.
 * The names come from the client list in `@owlat/shared/compatibility`.
 */
export type TargetClient = EmailClientSimulator;

/**
 * Validation strictness level.
 * - 'skip': No validation (production performance)
 * - 'soft': Collect warnings but don't throw (development default)
 * - 'strict': Throw on error-level validation issues
 */
export type ValidationLevel = 'skip' | 'soft' | 'strict';

/** What happened to one Block between two versions of a template (`./templateDiff.ts`). */
export type BlockChangeKind = 'added' | 'removed' | 'edited' | 'moved';

/** Where a Block sits and how many pixels wide its space is. */
export interface BlockFrame {
	placement: Placement;
	width: number;
}

export interface RenderOptions {
	theme?: EmailTheme;
	darkMode?: boolean;
	/**
	 * Send the email without dark styles and tell clients that it is light only.
	 * Left out, `theme.isLightOnly` decides. It wins over `darkMode`: a client in
	 * dark mode that follows the email shows it light.
	 */
	isLightOnly?: boolean;
	variableType?: VariableType;
	minify?: boolean;
	/** Hidden preview text shown in inbox after subject line */
	preheaderText?: string;
	/**
	 * Document title, which screen readers and browser tabs name the email by.
	 * Left out, the title is empty and a send fills it with the subject it
	 * personalizes (`composeForSend`).
	 */
	title?: string;
	/** Responsive breakpoint in px (default: 480) */
	breakpoint?: number;
	/** Text direction for RTL language support */
	direction?: 'ltr' | 'rtl';
	/** Web font URLs to import (Google Fonts, etc.) */
	fontUrls?: string[];
	/** Custom CSS, written as the last <style> block so it overrides the renderer's rules */
	customCss?: string;
	/** Variable values for conditional content evaluation */
	variableValues?: Record<string, string>;
	/**
	 * Leave each Block's condition and repeat for the send to resolve: the Block
	 * is rendered once, between region markers (`@owlat/shared/sendRegions`),
	 * instead of being dropped or repeated here. Only HTML that a send personalizes
	 * per request sets it (a transactional email's stored body); `variableValues`
	 * is then ignored for conditions and repeats.
	 */
	sendTimeBlockLogic?: boolean;
	/**
	 * Language of the HTML document, a BCP 47 tag such as `de` or `pt-BR`
	 * (default: 'en'). A value that is not a language tag renders as 'en'.
	 * `null` says the language is unknown: the document then names none, because
	 * a wrong one makes screen readers mispronounce the text.
	 */
	lang?: string | null;
	/**
	 * Absolute http(s) origin the renderer's own assets (the social block's
	 * default icons) are loaded from, such as `https://app.example.com`. Unset,
	 * they keep a site-relative path, which resolves inside the web app but not
	 * in a recipient's mail client, so HTML that is sent must set it.
	 */
	assetBaseUrl?: string;
	/** Transform function applied to all link URLs before rendering (UTM, click tracking) */
	linkTransform?: (url: string, context: { blockType: string; blockId: string }) => string;
	/** Callback invoked for non-fatal rendering warnings */
	onWarning?: (msg: string) => void;
	/** Inline CSS onto elements for maximum client compatibility (default: true) */
	inlineCss?: boolean;
	/** Base content width in px (default: 600). Affects layout, columns, and VML. */
	baseWidth?: number;
	/**
	 * Simulate rendering for a specific email client.
	 * Post-processes HTML to approximate client behavior (e.g. Gmail drops the dark
	 * rules, Outlook on Windows ignores border-radius). Useful for previews.
	 */
	targetClient?: TargetClient;
	/** Validation strictness level (default: 'soft') */
	validationLevel?: ValidationLevel;
	/**
	 * Annotations for the Promotions tab of consumer Gmail accounts. A value whose
	 * format Gmail does not accept is left out and reported to `onWarning`.
	 */
	gmailAnnotations?: GmailAnnotations;
	/**
	 * Comparison previews only: outline these Blocks, by id, as the given kind
	 * of change (`diffTemplateVersions().outlines`). HTML that is sent or stored
	 * never sets it.
	 */
	diffOutlines?: Readonly<Record<string, BlockChangeKind>>;
}

/** Options of `renderCanvasBlock`. */
export interface CanvasBlockOptions extends RenderOptions {
	/** The space the Block sits in. Omit for a root Block. */
	frame?: BlockFrame;
	/**
	 * Draws a composite's child instead of the Walker, given the space the email
	 * leaves it. The editor puts its own editable children there, inside the
	 * composite the email shows.
	 */
	renderChild?: (child: EditorBlock, frame: BlockFrame) => string;
}

/**
 * Gmail Promotions tab annotations. The names below are the ones Gmail's markup
 * uses: https://developers.google.com/workspace/gmail/promotab/reference
 */
export interface GmailAnnotations {
	/** https URL of the sender's logo. */
	logo?: string;
	/** The deal badge next to the subject line, or a deal card. */
	discountOffer?: GmailDiscountOffer;
	/**
	 * Image previews in display order: one card is a single image, two to ten are
	 * a product carousel. In a carousel every card needs its own image, all in one
	 * aspect ratio, and headlines and prices show only when every card has one.
	 */
	promotionCards?: GmailPromotionCard[];
}

/** Needs at least one of `description`, `discountCode` and `availabilityEnds`. */
export interface GmailDiscountOffer {
	/**
	 * The discount in at most 45 characters. Gmail recognizes English phrases such
	 * as "20% off", "$25 off", "Buy 1 get 1 free" and "Free shipping". The wording
	 * is not checked here.
	 */
	description?: string;
	/** 4 to 20 characters from A-Z and 0-9, such as "SAVE20". */
	discountCode?: string;
	/** ISO 8601 with seconds and an offset, such as "2028-08-24T18:44:37-07:00". */
	availabilityStarts?: string;
	/** Same format. Gmail does not bundle an email whose offer has expired. */
	availabilityEnds?: string;
	/**
	 * Deal cards only: an extra shipping perk in at most 45 characters. Not for a
	 * `description` that already offers free shipping.
	 */
	freeShippingDescription?: string;
	/** With a `description`, makes a deal card with a "Shop now" button. */
	offerPageUrl?: string;
	/** Like `offerPageUrl`, which wins over it, with a "Visit site" button. */
	merchantHomepageUrl?: string;
}

export interface GmailPromotionCard {
	/**
	 * https URL of a PNG or JPEG. A single image is 1.91:1; a carousel may use 4:5,
	 * 1:1 or 1.91:1. Every recipient must get the same image URL.
	 */
	image: string;
	/** The page a click on the image opens. */
	url: string;
	/** One or two lines under the image. */
	headline?: string;
	/** Original price, a positive number. Needs `priceCurrency`. */
	price?: number;
	/** ISO 4217 code, such as "USD". */
	priceCurrency?: string;
	/** Amount taken off `price`, not a percentage. At most `price`. */
	discountValue?: number;
}

export interface EmailHealthRecommendation {
	category: 'compatibility' | 'accessibility' | 'deliverability' | 'outlook';
	message: string;
	impact: 'high' | 'medium' | 'low';
}

export interface EmailHealthScore {
	/** Overall weighted composite score (0-100) */
	overall: number;
	/** Compatibility score from scoreBlockCompatibility */
	compatibility: number;
	/** Accessibility score from validateBlocks(accessibilityAudit) */
	accessibility: number;
	/** Deliverability score based on size, text ratio, spam signals */
	deliverability: number;
	/** Outlook-specific compatibility score */
	outlookSupport: number;
	/** Actionable recommendations grouped by category */
	recommendations: EmailHealthRecommendation[];
}

export interface RenderContext {
	theme: Required<Pick<EmailTheme, 'primaryColor' | 'fontFamily' | 'backgroundColor'>> & EmailTheme;
	darkMode: boolean;
	/** No dark styles, and the email says so (`RenderOptions.isLightOnly`). */
	isLightOnly: boolean;
	variableType: VariableType;
	variableClass: string;
	baseWidth: number;
	preheaderText: string;
	title: string;
	breakpoint: number;
	direction: 'ltr' | 'rtl';
	fontUrls: string[];
	customCss: string;
	variableValues: Record<string, string>;
	/** Language for the HTML document (default: 'en') */
	lang: string;
	/** `RenderOptions.assetBaseUrl` without a trailing slash; '' leaves asset paths site-relative. */
	assetBaseUrl: string;
	/** Collected responsive CSS rules injected into mobile media query */
	responsiveRules: string[];
	/** Collected global CSS rules injected into <style> block outside any media query */
	globalRules: string[];
	/** The rules of each distinct dark colour set on a block (`blockDarkColor` in `styles.ts`). */
	darkColorRules: string[];
	/** Writes the rules of nested dark surfaces: by how deep they nest others, then by class. */
	nestedDarkRules: Map<string, () => string>[];
	/** Whether a text block names its colour for the highlights in it (`highlightInk`). */
	hasHighlightInk: boolean;
	/** Link URL transform function for UTM/tracking rewriting */
	linkTransform?: (url: string, context: { blockType: string; blockId: string }) => string;
	/** Warnings emitted during rendering */
	warnings: string[];
	/** Blocks a comparison preview outlines, by id (`RenderOptions.diffOutlines`). */
	diffOutlines?: Readonly<Record<string, BlockChangeKind>>;
	/** `CanvasBlockOptions.renderChild`; only the editor canvas sets it. */
	renderChild?: CanvasBlockOptions['renderChild'];
}
