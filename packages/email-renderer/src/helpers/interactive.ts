import { fullSupport, type ClientSupport, type FeatureCompatibility } from '@owlat/shared';
import type { RenderContext } from '../types';

const TYPE_SELECTORS_ONLY =
	'Outlook follows :checked on type selectors only, and Owlat uses classes';
const MEDIA_FEATURE_MISSING = 'It ignores the media query Owlat puts the toggle rules in';

/** Why `checkedToggleSupport` differs from Can I Email's `:checked` data. */
export const checkedToggleDifferences: FeatureCompatibility['canIEmailDifferences'] = {
	outlook365: TYPE_SELECTORS_ONLY,
	outlookNew: TYPE_SELECTORS_ONLY,
	outlookMac: TYPE_SELECTORS_ONLY,
	yahooMail: MEDIA_FEATURE_MISSING,
	thunderbird: MEDIA_FEATURE_MISSING,
	samsungMail: 'Not with a Microsoft account, where it drops every style element',
};

/** Where the rules `addInteractiveRules` emits take effect. */
export const checkedToggleSupport: ClientSupport = {
	...fullSupport,
	gmail: 'none',
	gmailApp: 'none',
	outlookDesktop: 'none',
	outlook365: 'none',
	outlookNew: 'none',
	outlookMac: 'none',
	yahooMail: 'none',
	samsungMail: 'partial',
	thunderbird: 'none',
	protonMail: 'none',
};

/**
 * CSS that makes a block interactive, added to the head once per email however
 * many blocks need it.
 *
 * The rules only apply where the whole `:checked` toggle works. The media
 * feature keeps them away from Gmail, Yahoo and Thunderbird. Outlook.com and
 * the Outlook apps match it, but support `:checked` on type selectors only,
 * so every selector must put it on a class (`.owlat-x:checked`): Outlook then
 * drops the rules that hide content together with the rules that reveal it.
 * Everything outside these rules must therefore be a complete static block.
 */
export const addInteractiveRules = (
	ctx: Pick<RenderContext, 'globalRules'>,
	rules: string,
	maxWidth?: number
): void => {
	const width = maxWidth === undefined ? '' : `(max-width:${maxWidth}px) and `;
	const css = `@media only screen and ${width}(-webkit-min-device-pixel-ratio:0){${rules}}`;
	if (!ctx.globalRules.includes(css)) ctx.globalRules.push(css);
};

/** Markup Outlook desktop never sees: it draws form controls and ignores `display:none` on images. */
export const hideFromOutlook = (html: string): string =>
	`<!--[if !mso]><!-->${html}<!--<![endif]-->`;
