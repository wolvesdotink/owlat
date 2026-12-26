/**
 * A condition for `@supports` that only the browser engine on iPhones and iPads
 * meets. Every mail app there uses that engine, and none elsewhere does.
 */
export const IOS_ENGINE_QUERY = '(-webkit-touch-callout:none)';

/** The email with `IOS_ENGINE_QUERY` answered for the client, whatever engine the viewer has. */
export const forceIosEngine = (html: string, isIos: boolean): string =>
	html.replaceAll(IOS_ENGINE_QUERY, isIos ? '(display:block)' : '(display:none-of-these)');

const SCROLLING = /((?:^|[;{\s])overflow(?:-[xy])?\s*:\s*)(?:auto|scroll)(?![\w-])/gi;

/** `css` in a client that cuts a scroll box off without scrolling to the rest. */
export const clipScrollBoxes = (css: string): string => css.replace(SCROLLING, '$1hidden');
