/** The media query the email's own dark-mode rules sit behind. */
export const PREFERS_DARK_QUERY = '(prefers-color-scheme:dark)';

/** The same condition as authors write it in custom CSS, for either scheme. */
const PREFERS_SCHEME = /\(\s*prefers-color-scheme\s*:\s*(dark|light)\s*\)/gi;

/**
 * The rendered email as a client set to one colour scheme shows it: the
 * email's own `prefers-color-scheme` rules (colours, the dark logo swap)
 * follow `scheme`, whatever the viewer's system says. The render API and the
 * client previews pin the scheme this way. Clients that recolour an email by
 * themselves (the Gmail app, Outlook) are not modelled.
 *
 * The replacements are media features, not `all`, so they also hold inside
 * `screen and (…)`.
 */
export const forceColorScheme = (html: string, scheme: 'light' | 'dark'): string =>
	html.replace(PREFERS_SCHEME, (_query, wanted: string) =>
		wanted.toLowerCase() === scheme ? '(min-width:0)' : '(max-width:0)'
	);
