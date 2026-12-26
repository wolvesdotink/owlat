import type { EditorBlock, CommonBlockProperties } from '@owlat/shared';
import { getColumnWidths } from '@owlat/shared';
import type { RenderContext } from '../types';
import type { BlockLayout } from '../blocks/_module';
import {
	getSectionMargin,
	getNestedItemPadding,
	getSectionBackground,
	getSectionBorder,
	getSectionBorderRadius,
} from './padding';
import { getLayoutPadding, sectionWidth } from './contentWidth';
import { gradientFallback, gradientToCss } from './gradient';
import { centredBox, omitFromOutlook } from '../outlook';
import { MOBILE_ONLY_OPEN } from '../preheader';
import { escapeAttr, escapeCss } from '../sanitize';
import { blockDarkColor, darkFlatBackground } from '../styles';

// Re-exported from @owlat/shared so existing renderer call sites keep importing
// it from here; the implementation is shared with the editor half of the
// columns Block module.
export { getColumnWidths };

/**
 * Marks a surface that paints its own background and has no dark colours to
 * replace it. Such a background stays light in dark mode, so the dark styles
 * in `styles.ts` leave the text colours on it as they are in light mode.
 */
export const OWN_BACKGROUND_CLASS = 'owlat-own-bg';

/** The class of a cell with this background, if it keeps it, and so its text colour, in dark mode. */
export const ownBackground = (color: string | undefined): string | false =>
	!!color && color !== 'transparent' && OWN_BACKGROUND_CLASS;

/** Next to `OWN_BACKGROUND_CLASS`: text without a colour of its own is light on it. */
export const OWN_DARK_BACKGROUND_CLASS = 'owlat-own-dark';

const HIDE_ON_MOBILE_CLASS = 'owlat-hide-mobile';

const hidesOnMobile = (content: EditorBlock['content']): boolean =>
	!!(content as CommonBlockProperties).hideOnMobile;

/**
 * A nested item in the element that hides it on phones. Items draw their own
 * shells, so the element goes around whatever the item drew.
 */
export const wrapNestedVisibility = (content: EditorBlock['content'], html: string): string =>
	html && hidesOnMobile(content) ? `<div class="${HIDE_ON_MOBILE_CLASS}">${html}</div>` : html;

/**
 * A block only phones show. It is hidden inline and shown by a media query, so
 * a client without media queries shows the desktop version alone, also on a
 * phone. Gmail in a phone's browser ignores `display:none`, but follows
 * `max-height` and `overflow`. Outlook on Windows ignores all three on images
 * and nested tables, so its markup leaves the block out.
 */
export const wrapMobileOnly = (html: string): string =>
	html &&
	omitFromOutlook(
		`${MOBILE_ONLY_OPEN} style="display:none;max-height:0;overflow:hidden">${html}</div>`
	);

/** The classes that give an element one of its block's own dark colours. */
const darkColorClasses = (
	kind: 'background' | 'text',
	color: string,
	ctx: RenderContext
): string[] => {
	const variableClass = kind === 'background' ? 'owlat-dark-bg' : 'owlat-dark-text';
	const literal = blockDarkColor(kind, color);
	if (!literal) return [variableClass];
	if (!ctx.darkColorRules.includes(literal.rules)) ctx.darkColorRules.push(literal.rules);
	return [variableClass, literal.className];
};

/**
 * The class attribute of a cell that covers a root block's section with
 * `background`. The block's dark background would stay hidden under
 * the cell, so the cell takes it too. A dark text colour alone was chosen for
 * the background the cell has.
 */
export const coveringCellClass = (
	content: CommonBlockProperties,
	background: string,
	ctx: RenderContext
): string => {
	if (content.darkBackgroundColor) {
		return ` class="${darkColorClasses('background', content.darkBackgroundColor, ctx).join(' ')}"`;
	}
	const own = !content.darkTextColor && ownBackground(background);
	return own ? ` class="${own}"` : '';
};

/**
 * Get CSS classes for responsive visibility, dark mode overrides, and custom CSS class.
 */
const getBlockClasses = (block: EditorBlock, ctx: RenderContext): string[] => {
	const c = block.content as CommonBlockProperties;
	const classes = hidesOnMobile(block.content) ? [HIDE_ON_MOBILE_CLASS] : [];
	if (c.darkBackgroundColor) {
		classes.push(...darkColorClasses('background', c.darkBackgroundColor, ctx));
	}
	if (c.darkTextColor) classes.push(...darkColorClasses('text', c.darkTextColor, ctx));
	if (c.cssClass && typeof c.cssClass === 'string') {
		classes.push(escapeAttr(c.cssClass));
	}
	return classes;
};

/**
 * Get inline CSS custom properties for dark mode overrides.
 */
const getDarkModeVars = (block: EditorBlock): string => {
	const c = block.content as CommonBlockProperties;
	const vars: string[] = [];
	if (c.darkBackgroundColor) vars.push(`--dark-bg:${escapeCss(c.darkBackgroundColor)}`);
	if (c.darkTextColor) vars.push(`--dark-text:${escapeCss(c.darkTextColor)}`);
	return vars.length > 0 ? vars.join(';') + ';' : '';
};

/**
 * Get data attributes for per-block responsive font sizing. A Block without a
 * string id (stored data from a direct caller is not trusted) renders
 * without the attribute instead of failing the whole render.
 */
export const getBlockDataAttrs = (block: Pick<EditorBlock, 'id'>): string => {
	const id: unknown = block.id;
	if (typeof id !== 'string') return '';
	return ` data-block-id="${escapeAttr(id)}"`;
};

/**
 * A collapsed table border ignores `border-radius`, so a table that carries a
 * radius opts out of the `border-collapse:collapse!important` reset in
 * `styles.ts`. Only an inline `!important` outranks that rule.
 */
export const SEPARATE_BORDERS = 'border-collapse:separate!important';

/**
 * Wraps block content in a section table with padding, background, and border.
 * Supports full-width mode where the section spans the full viewport.
 *
 * The optional `layout` descriptor lets a Block module override Walker defaults
 * without the Walker switching on `block.type`. Today: button overrides
 * `background` (its `backgroundColor` is the button's fill, not the section's);
 * hero sets `sectionMode: 'outer-only'` so its background image flows to the
 * outer table edges; container sets `backgroundImage` and `maxWidthPercent`.
 * See `BlockModule.layout?()` in `../blocks/_module.ts`.
 */
export const wrapSection = (
	block: EditorBlock,
	innerHtml: string,
	ctx: RenderContext,
	layout?: BlockLayout
): string => {
	const padding = getLayoutPadding(block.content, layout);
	const margin = getSectionMargin(block.content);
	const bgColor = escapeCss(layout?.background ?? getSectionBackground(block.content));
	const border = getSectionBorder(block);
	const borderRadius = layout?.borderRadius ?? getSectionBorderRadius(block);
	const classes = getBlockClasses(block, ctx);
	const c = block.content as CommonBlockProperties;
	const isFullWidth = c.fullWidth === true;

	const backgroundStyles: string[] = [];
	if (bgColor) backgroundStyles.push(`background-color:${bgColor}`);
	const gradient = c.backgroundGradient;
	const gradientCss = escapeCss(
		layout?.gradient ?? (gradient && gradient.stops?.length >= 2 ? gradientToCss(gradient) : '')
	);
	if (gradientCss) {
		const fallback = bgColor ? '' : gradientFallback(block, ctx);
		if (fallback) backgroundStyles.push(`background-color:${fallback}`);
		backgroundStyles.push(`background:${gradientCss}`);
	}
	const darkModeVars = getDarkModeVars(block);
	const tableStyles = [...(darkModeVars ? [darkModeVars] : []), ...backgroundStyles];
	if (border.width > 0 && border.style !== 'none') {
		tableStyles.push(
			`border:${border.width}px ${escapeCss(border.style)} ${escapeCss(border.color)}`
		);
	}
	if (borderRadius > 0) {
		tableStyles.push(`border-radius:${borderRadius}px`);
		tableStyles.push(SEPARATE_BORDERS);
	}
	const backgroundImage = layout?.backgroundImage ?? '';
	if (backgroundImage) tableStyles.push(backgroundImage);

	const tableStyleAttr = tableStyles.length > 0 ? ` style="${tableStyles.join(';')}"` : '';
	// A block with a dark background or text colour is restyled in dark mode,
	// so only a block with neither keeps its own colours.
	const paintsBackground = !!(bgColor || backgroundImage || gradientCss);
	if (paintsBackground && !c.darkBackgroundColor && !c.darkTextColor) {
		classes.push(OWN_BACKGROUND_CLASS);
	}
	// A section as wide as the content keeps its gradient in dark mode.
	if (isFullWidth && gradientCss && !backgroundImage && c.darkBackgroundColor) {
		const { className, rule } = darkFlatBackground(ctx);
		classes.push(className);
		if (!ctx.darkColorRules.includes(rule)) ctx.darkColorRules.push(rule);
	}
	// With a margin cell around the section, hiding on phones hides that cell,
	// so the margin goes with the block. Every other class stays on the table
	// that carries the background.
	const visibility: string[] = margin ? classes.filter((cls) => cls === HIDE_ON_MOBILE_CLASS) : [];
	const boxClasses = classes.filter((cls) => !visibility.includes(cls));
	const classAttr = boxClasses.length > 0 ? ` class="${boxClasses.join(' ')}"` : '';
	const dataAttrs = getBlockDataAttrs(block);
	const fontFamily = escapeCss(ctx.theme.fontFamily);
	const maxWidthPercent = layout?.maxWidthPercent ?? 100;
	const boxWidth = sectionWidth(block.content, ctx.baseWidth, layout);

	let section: string;
	if (isFullWidth) {
		// Full-width: outer table at 100% width with background, inner content at baseWidth
		const outerStyles = `${darkModeVars}${[...backgroundStyles, backgroundImage]
			.filter(Boolean)
			.join(';')}`;
		const outerBg = outerStyles ? ` style="${outerStyles}"` : '';
		// Inside a margin cell the content is narrower than the base width, so
		// a fixed-width inner table would overflow the margin. Elsewhere the
		// attribute is for Outlook on Windows, and the style lets the table
		// shrink with the window in clients that drop the head CSS.
		const innerSize = margin
			? `width="${maxWidthPercent}%"`
			: `width="${boxWidth}" style="width:${maxWidthPercent}%;max-width:${boxWidth}px"`;
		// The class fills the window on a phone, which a narrower box must not.
		const innerClass = maxWidthPercent < 100 ? '' : ' class="owlat-full-width-inner"';
		section = `<table width="100%" cellpadding="0" cellspacing="0" border="0" role="presentation"${outerBg}${classAttr}${dataAttrs}><tr><td align="center"><table ${innerSize} cellpadding="0" cellspacing="0" border="0" role="presentation"${innerClass}><tr><td style="padding:${padding};font-family:${fontFamily}">${innerHtml}</td></tr></table></td></tr></table>`;
	} else {
		section = `<table width="100%" cellpadding="0" cellspacing="0" border="0" role="presentation"${tableStyleAttr}${classAttr}${dataAttrs}><tr><td style="padding:${padding};font-family:${fontFamily}">${innerHtml}</td></tr></table>`;
		if (maxWidthPercent < 100) section = centredBox(section, maxWidthPercent, boxWidth);
	}

	if (!margin) return section;
	const marginClassAttr = visibility.length > 0 ? ` class="${visibility.join(' ')}"` : '';
	return `<table width="100%" cellpadding="0" cellspacing="0" border="0" role="presentation"${marginClassAttr}><tr><td style="padding:${margin}">${section}</td></tr></table>`;
};

/** What a nested item's module adds to the shell `wrapNestedItem` draws. */
export interface NestedItemShell {
	/** Background colour of the item's box. Omit to read `content.backgroundColor`. */
	background?: string;
	/** Corner radius of the item's box. Omit to read `content.borderRadius`. */
	borderRadius?: number;
	/** Declarations appended to the cell's padding, such as fused text styles. */
	cellStyle?: string;
	/** Attributes written on the cell, each with its leading space. */
	cellAttrs?: string;
}

/**
 * Wraps a nested item's HTML (a column or container child) in its cell: the
 * item's padding (see `getNestedItemPadding`), and its background, border and
 * corner radius on the table around the cell. A margin goes in a further cell
 * outside that table, as `wrapSection` does for a root block. An item that
 * sets none of these renders as `<table><tr><td style="padding:8px 0">`.
 *
 * The radius is drawn only with a background or border to round, so a nested
 * image's radius, which also rounds the image, adds nothing invisible.
 */
export const wrapNestedItem = (
	content: EditorBlock['content'],
	innerHtml: string,
	shell: NestedItemShell = {}
): string => {
	// Nested items ignored these fields until they were drawn, so stored data
	// may hold a non-string colour; it is skipped instead of failing the render.
	const background = shell.background ?? getSectionBackground(content);
	const bgColor = typeof background === 'string' ? escapeCss(background) : '';
	const border = getSectionBorder({ content } as EditorBlock);
	const hasBorder =
		border.width > 0 &&
		border.style !== 'none' &&
		typeof border.style === 'string' &&
		typeof border.color === 'string';
	const borderRadius = shell.borderRadius ?? getSectionBorderRadius({ content } as EditorBlock);

	const tableStyles: string[] = [];
	if (bgColor) tableStyles.push(`background-color:${bgColor}`);
	if (hasBorder) {
		tableStyles.push(
			`border:${border.width}px ${escapeCss(border.style)} ${escapeCss(border.color)}`
		);
	}
	if (borderRadius > 0 && (bgColor || hasBorder)) {
		tableStyles.push(`border-radius:${borderRadius}px`);
		tableStyles.push(SEPARATE_BORDERS);
	}
	const tableStyleAttr = tableStyles.length > 0 ? ` style="${tableStyles.join(';')}"` : '';
	const classAttr = bgColor ? ` class="${OWN_BACKGROUND_CLASS}"` : '';
	const cellStyle = shell.cellStyle
		? `padding:${getNestedItemPadding(content)};${shell.cellStyle}`
		: `padding:${getNestedItemPadding(content)}`;
	const item = `<table width="100%" cellpadding="0" cellspacing="0" border="0" role="presentation"${classAttr}${tableStyleAttr}><tr><td${shell.cellAttrs ?? ''} style="${cellStyle}">${innerHtml}</td></tr></table>`;

	const margin = getSectionMargin(content);
	if (!margin) return item;
	return `<table width="100%" cellpadding="0" cellspacing="0" border="0" role="presentation"><tr><td style="padding:${margin}">${item}</td></tr></table>`;
};
