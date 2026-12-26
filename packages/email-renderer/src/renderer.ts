import type { EditorBlock, CommonBlockProperties } from '@owlat/shared';
import { normalizeBlockTreeIds } from '@owlat/shared/blockTree';
import { DEFAULT_EMAIL_BASE_WIDTH, DEFAULT_EMAIL_THEME } from '@owlat/shared/emailDefaults';
import type { CanvasBlockOptions, RenderOptions, RenderContext } from './types';
import { wrapDocument } from './boilerplate';
import { gmailAnnotationsScript } from './gmailAnnotations';
import { renderBlock, renderBlockInFrame } from './blocks';
import { resolveBlockLogic } from './blockLogic';
import { getFragmentStyles } from './styles';
import { applyThemeDefaults } from './blocks/_theme';
import { withEmailColors, writeEmailColors } from './helpers/emailColors';
import { markLinks } from './helpers/linkTransform';
import { inlineCss } from './inliner';
import { minifyHtml } from './minify';
import { simulateClient } from './simulators';
import { validateBlocks } from './validator';
import { px } from './helpers/padding';
import {
	CONDITION_REGION_END,
	REPEAT_REGION_END,
	conditionRegionStart,
	repeatRegionStart,
	stripSendRegionMarkers,
} from '@owlat/shared/sendRegions';

const MAX_WARNINGS = 50;
const addWarning = (ctx: RenderContext, message: string): void => {
	if (ctx.warnings.length >= MAX_WARNINGS) {
		if (ctx.warnings.length === MAX_WARNINGS) {
			ctx.warnings.push(`... further warnings suppressed (limit: ${MAX_WARNINGS})`);
		}
		return;
	}
	// Deduplicate by message
	if (!ctx.warnings.includes(message)) {
		ctx.warnings.push(message);
	}
};

export const DEFAULT_BASE_WIDTH = DEFAULT_EMAIL_BASE_WIDTH;

/**
 * The theme keys the renderer fills in when the caller leaves them unset,
 * picked from the shared defaults. Deliberately not the whole
 * `DEFAULT_EMAIL_THEME`: keys such as bodyTextColor, linkColor or borderRadius
 * would then reach every block's render context and change the emitted HTML.
 */
export const DEFAULT_THEME = {
	primaryColor: DEFAULT_EMAIL_THEME.primaryColor,
	fontFamily: DEFAULT_EMAIL_THEME.fontFamily,
	backgroundColor: DEFAULT_EMAIL_THEME.backgroundColor,
	darkModeBackgroundColor: DEFAULT_EMAIL_THEME.darkModeBackgroundColor,
	darkModeTextColor: DEFAULT_EMAIL_THEME.darkModeTextColor,
	darkModeLinkColor: DEFAULT_EMAIL_THEME.darkModeLinkColor,
};

// A BCP 47 language tag: a 2–8 letter primary subtag and alphanumeric subtags.
// The value lands in the document's `lang` attribute and often comes from a
// stored row, so anything else is dropped rather than only escaped.
const LANGUAGE_TAG = /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/;
const documentLanguage = (lang: string | null | undefined): string => {
	if (lang === null) return '';
	const trimmed = lang?.trim();
	return trimmed && LANGUAGE_TAG.test(trimmed) ? trimmed : 'en';
};

// Only an absolute http(s) URL can serve assets to a mail client; anything else
// leaves the site-relative default in place. A query or fragment is dropped so
// the appended asset path stays part of the path.
const assetBase = (url: string | undefined): string => {
	const trimmed = url?.trim();
	if (!trimmed) return '';
	try {
		const parsed = new URL(trimmed);
		if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '';
		return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
	} catch {
		return '';
	}
};

export const createContext = (options: RenderOptions = {}): RenderContext => {
	const theme = withEmailColors({ ...DEFAULT_THEME, ...options.theme });
	const isLightOnly = options.isLightOnly ?? theme.isLightOnly ?? false;
	const darkMode = !isLightOnly && (options.darkMode ?? false);
	const variableType = options.variableType ?? 'personalization';

	return {
		theme,
		darkMode,
		isLightOnly,
		variableType,
		variableClass:
			variableType === 'personalization' ? 'personalization-variable' : 'data-variable',
		baseWidth: px(options.baseWidth, px(options.theme?.baseWidth, DEFAULT_BASE_WIDTH)),
		preheaderText: options.preheaderText ?? '',
		title: options.title ?? '',
		breakpoint: px(options.breakpoint, 480),
		direction: options.direction ?? 'ltr',
		// A theme names the web fonts its stacks need (the brand kit); explicit
		// render options win.
		fontUrls: options.fontUrls ?? options.theme?.fontUrls ?? [],
		customCss: options.customCss ?? '',
		variableValues: options.variableValues ?? {},
		lang: documentLanguage(options.lang),
		assetBaseUrl: assetBase(options.assetBaseUrl),
		responsiveRules: [],
		globalRules: [],
		darkColorRules: [],
		nestedDarkRules: [],
		hasHighlightInk: false,
		linkTransform: options.linkTransform,
		warnings: [],
		diffOutlines: options.diffOutlines,
	};
};

/**
 * A top-level Block rendered for the send to resolve: once, without its repeat,
 * between the region markers of its repeat and its condition. The condition
 * wraps the repeat because the preview tests every repeated copy against the
 * same variables. Marker-shaped comments a Block's own HTML carries are
 * dropped, so the only markers in the body are these.
 */
const renderBlockForSend = (block: EditorBlock, ctx: RenderContext): string => {
	const c = block.content as CommonBlockProperties;
	const { condition, repeat } = c;
	let source = block;
	if (repeat) {
		const { repeat: _resolvedAtSend, ...content } = c;
		source = { ...block, content } as unknown as EditorBlock;
	}
	const html = stripSendRegionMarkers(renderBlock(applyThemeDefaults(source, ctx), ctx));
	if (!html) return '';
	const repeated = repeat ? `${repeatRegionStart(repeat)}${html}${REPEAT_REGION_END}` : html;
	return condition
		? `${conditionRegionStart(condition)}${repeated}${CONDITION_REGION_END}`
		: repeated;
};

/**
 * `blocks` with an id on every Block and accordion section, at any depth. The
 * block modules key attributes, CSS selectors, link tracking and accordion
 * toggles by id, and a caller's stored data is not trusted to carry one.
 * The fill is the readers' deterministic one, so a Block the server
 * or editor already gave an id keeps it.
 */
export const withBlockIds = (blocks: EditorBlock[]): EditorBlock[] => normalizeBlockTreeIds(blocks);

/**
 * Render an array of EditorBlocks to a complete HTML email document.
 */
export const renderEmailHtml = (input: EditorBlock[], options?: RenderOptions): string => {
	const ctx = createContext(options);
	const blocks = withBlockIds(input);

	// Validate block content at the render boundary. The block-module
	// `validate?` methods cover shape + semantic + Outlook rules; we surface
	// only error-severity issues here to match the historical behaviour of
	// "shape errors become render-time warnings".
	const validation = validateBlocks(blocks, { level: options?.validationLevel });
	for (const issue of validation.issues) {
		if (issue.severity === 'error') {
			addWarning(ctx, `Block validation: ${issue.blockType}[${issue.blockId}]: ${issue.message}`);
		}
	}

	const sendTimeBlockLogic = options?.sendTimeBlockLogic === true;

	// Responsive CSS (e.g. mobile font sizes) is collected by the Walker
	// during dispatch via each module's `responsiveCss?()` hook; nothing to
	// pre-scan here.

	const bodyContent = sendTimeBlockLogic
		? blocks
				.map((block) => renderBlockForSend(block, ctx))
				.filter(Boolean)
				.join('')
		: resolveBlockLogic(blocks, ctx.variableValues, (message) => addWarning(ctx, message))
				.map((block) => renderBlock(applyThemeDefaults(block, ctx), ctx))
				.filter(Boolean)
				.join('');

	const gmailAnnotations = gmailAnnotationsScript(options?.gmailAnnotations, (message) =>
		addWarning(ctx, message)
	);

	// Forward warnings to callback
	if (options?.onWarning) {
		for (const w of ctx.warnings) {
			options.onWarning(w);
		}
	}

	// The marks are for the dark link colour alone.
	let html = wrapDocument(
		ctx.isLightOnly ? bodyContent : markLinks(bodyContent),
		ctx,
		gmailAnnotations
	);

	// CSS inlining pass: inline computed styles onto elements for Gmail/Yahoo compatibility
	const shouldInline = options?.inlineCss !== false; // default: true
	if (shouldInline) {
		html = inlineCss(html);
	}

	// After inlining, so the colours of custom CSS are among them.
	html = writeEmailColors(html);

	if (options?.minify) {
		html = minifyHtml(html, sendTimeBlockLogic);
	}

	// Apply client simulation as the final step
	if (options?.targetClient) {
		html = simulateClient(html, options.targetClient);
	}

	return html;
};

/**
 * Render a single EditorBlock to an HTML fragment (no document wrapper).
 */
export const renderBlockFragment = (block: EditorBlock, options?: RenderOptions): string => {
	const ctx = createContext(options);
	const themedBlock = applyThemeDefaults(withBlockIds([block])[0]!, ctx);
	return writeEmailColors(renderBlock(themedBlock, ctx), ctx.theme.backgroundColor);
};

/**
 * One Block as the editor canvas shows it: the email's own HTML for the Block
 * in the given space, with the canvas's children in place of a composite's.
 */
export const renderCanvasBlock = (block: EditorBlock, options: CanvasBlockOptions = {}): string => {
	const ctx = createContext(options);
	ctx.renderChild = options.renderChild;
	const themedBlock = applyThemeDefaults(withBlockIds([block])[0]!, ctx);
	const frame = options.frame ?? { placement: 'root', width: ctx.baseWidth };
	return renderBlockInFrame(themedBlock, frame, ctx);
};

/** The head CSS a Block's HTML relies on, for showing it outside an email document. */
export const canvasBlockStyles = (theme?: RenderOptions['theme']): string =>
	getFragmentStyles(createContext({ theme }));
