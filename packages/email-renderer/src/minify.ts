/**
 * HTML minification for a rendered email: collapses whitespace, strips comments
 * and tidies style attributes, without changing what any client shows.
 *
 * Works token by token, because each part needs its own rule: whitespace
 * between inline elements is a visible space, preformatted text shows all of
 * it, and an Outlook conditional comment is markup. A `[if !mso]` region in
 * particular is two comments (`<!--[if !mso]><!-->` and `<!--<![endif]-->`)
 * around content every other client shows.
 */

/** Tags that whitespace next to them never shows for, so it can go. */
const LAYOUT_TAGS = new Set([
	'doctype',
	'html',
	'head',
	'body',
	'meta',
	'title',
	'link',
	'style',
	'table',
	'thead',
	'tbody',
	'tfoot',
	'tr',
	'td',
	'th',
	'colgroup',
	'col',
	'caption',
]);

export const VOID_TAGS = new Set([
	'area',
	'base',
	'br',
	'col',
	'hr',
	'img',
	'input',
	'link',
	'meta',
	'wbr',
]);

/** The parts of an HTML document, each matched whole: comments, tags and text. */
export const HTML_TOKENS = new RegExp(
	[
		// A conditional comment's opening, with the part that reveals its content.
		/<!--\[if[^\]]*\]>(?:<!-->|-->)?/,
		/<!(?:--<!)?\[endif\]-->/,
		/<!--[\s\S]*?-->/,
		/<(style|script)\b[\s\S]*?<\/\1\s*>/,
		/<[/!]?[a-z](?:"[^"]*"|'[^']*'|[^'">])*>/,
		/[^<]+|</,
	]
		.map((part) => part.source)
		.join('|'),
	'gi'
);

/** HTML whitespace. `\s` would also take the no-break space, which is text. */
const collapse = (text: string): string => text.replace(/[ \t\r\n\f]+/g, ' ');

const minifyStyleAttribute = (tag: string): string =>
	tag.replace(/(\sstyle=")([^"]*)"/i, (_match, open: string, styles: string) => {
		// A character reference such as `&quot;` ends in a `;` of its own.
		const cleaned = styles
			.replace(/&#?\w+;|\s*([;:])\s*/g, (match, separator?: string) => separator ?? match)
			.replace(/&#?\w+;$|;+$/, (end) => (end.startsWith('&') ? end : ''))
			.trim();
		return `${open}${cleaned}"`;
	});

/** Whether a tag keeps its whitespace, or `undefined` when it does not say. */
const preservesWhitespace = (name: string, tag: string): boolean | undefined => {
	const value = /\sstyle="[^"]*\bwhite-space\s*:\s*([a-z-]+)/i.exec(tag)?.[1]?.toLowerCase();
	if (value) return value.startsWith('pre') || value === 'break-spaces';
	return name === 'pre' || name === 'textarea' ? true : undefined;
};

/** `keepSendRegions` leaves the region markers that the send resolves. */
export const minifyHtml = (html: string, keepSendRegions = false): string => {
	const open: { name: string; preserve: boolean }[] = [];
	let out = '';
	// A collapsed space is written only once the next token shows it is needed.
	let pendingSpace = false;
	let afterLayoutTag = true;

	const write = (token: string, isLayoutTag = false): void => {
		if (pendingSpace && !afterLayoutTag && !isLayoutTag) out += ' ';
		pendingSpace = false;
		out += token;
		afterLayoutTag = isLayoutTag;
	};

	for (const [token] of html.matchAll(HTML_TOKENS)) {
		if (token.startsWith('<!--') || /^<!\[endif/i.test(token)) {
			const isConditional = /^<!(?:--)?(?:<!)?\[(?:end)?if/i.test(token);
			const isSendRegion = keepSendRegions && token.startsWith('<!--owlat:');
			if (isConditional || isSendRegion) write(token);
			continue;
		}

		const name = /^<[/!]?([a-z][^\s/>]*)/i.exec(token)?.[1]?.toLowerCase();
		if (!name) {
			if (open[open.length - 1]?.preserve) {
				write(token);
				continue;
			}
			const text = collapse(token);
			if (text.startsWith(' ')) pendingSpace = true;
			const words = text.replace(/^ | $/g, '');
			if (words) {
				write(words);
				pendingSpace = text.endsWith(' ');
			}
			continue;
		}

		if (name === 'script') {
			write(token);
		} else if (name === 'style') {
			write(token.replace(/[ \t\r\n\f]{2,}/g, ' '), true);
		} else if (token.startsWith('</')) {
			write(token, LAYOUT_TAGS.has(name));
			const index = open.map((element) => element.name).lastIndexOf(name);
			if (index !== -1) open.length = index;
		} else {
			const preserve = preservesWhitespace(name, token) ?? open[open.length - 1]?.preserve ?? false;
			write(minifyStyleAttribute(token), LAYOUT_TAGS.has(name));
			if (!VOID_TAGS.has(name) && !token.endsWith('/>') && !token.startsWith('<!')) {
				open.push({ name, preserve });
			}
		}
	}
	return out;
};
