/**
 * The CSS reading the client simulators share: just enough structure to drop
 * the rules, selectors and declarations a client drops. Text that needs no
 * change is returned as it was written.
 */

/**
 * A comment, or a string up to its closing quote (captured) or the end of its
 * line. Both alternatives always match once started, so the scan stays linear.
 */
const COMMENT_OR_STRING =
	/\/\*[\s\S]*?(?:\*\/|$)|"(?:[^"\\\n]|\\[\s\S])*("?)|'(?:[^'\\\n]|\\[\s\S])*('?)/g;

/** CSS without comments and with empty strings, and whether a string stays open. */
export const cssCode = (css: string): { code: string; unclosedString: boolean } => {
	let unclosedString = false;
	const code = css.replace(
		COMMENT_OR_STRING,
		(token: string, double: string | undefined, single: string | undefined) => {
			if (token.startsWith('/*')) return ' ';
			if (!double && !single) unclosedString = true;
			return '""';
		}
	);
	return { code, unclosedString };
};

/** The end of the comment or string starting at `i`, or `i` when none does. */
const skipToken = (css: string, i: number): number => {
	const char = css[i];
	if (char === '/' && css[i + 1] === '*') {
		const end = css.indexOf('*/', i + 2);
		return end === -1 ? css.length : end + 2;
	}
	if (char !== '"' && char !== "'") return i;
	for (let j = i + 1; j < css.length; j++) {
		if (css[j] === '\\') j++;
		else if (css[j] === char) return j + 1;
		else if (css[j] === '\n') return j;
	}
	return css.length;
};

/** Splits at `separator` outside strings, comments, brackets and HTML entities. */
const splitTopLevel = (css: string, separator: ',' | ';'): string[] => {
	const parts: string[] = [];
	const entity = /&#?\w{1,10};/y;
	let depth = 0;
	let start = 0;
	for (let i = 0; i < css.length; i++) {
		const skipped = skipToken(css, i);
		if (skipped > i) {
			i = skipped - 1;
			continue;
		}
		const char = css[i];
		if (char === '&') {
			// A style attribute writes its quotes as `&quot;`.
			entity.lastIndex = i;
			const length = entity.exec(css)?.[0].length ?? 1;
			i += length - 1;
		} else if (char === '(' || char === '[') depth++;
		else if (char === ')' || char === ']') depth = Math.max(0, depth - 1);
		else if (char === separator && depth === 0) {
			parts.push(css.slice(start, i));
			start = i + 1;
		}
	}
	parts.push(css.slice(start));
	return parts;
};

/** The declarations of a `style`, each as it was written. */
export const splitDeclarations = (css: string): string[] => splitTopLevel(css, ';');

export const splitList = (css: string): string[] =>
	splitTopLevel(css, ',')
		.map((part) => part.trim())
		.filter(Boolean);

export type KeepDeclaration = (property: string, value: string) => boolean;

/** Prefixed properties, which a browser showing the preview ignores anyway. */
const VENDOR_PROPERTY = /^(?:-|mso-)/;

/**
 * Declarations without the ones `keep` refuses. `removed` leaves out vendor
 * properties and variables, because dropping them changes nothing an author can
 * see.
 */
export const filterDeclarations = (
	css: string,
	keep: KeepDeclaration
): { css: string; removed: number } => {
	let removed = 0;
	let changed = false;
	const kept = splitDeclarations(css).filter((declaration) => {
		const colon = declaration.indexOf(':');
		if (colon === -1) return true;
		const property = declaration
			.slice(0, colon)
			.replace(/\/\*[\s\S]*?\*\//g, '')
			.trim()
			.toLowerCase();
		if (keep(property, declaration.slice(colon + 1).trim())) return true;
		changed = true;
		if (!VENDOR_PROPERTY.test(property)) removed++;
		return false;
	});
	return { css: changed ? kept.join(';') : css, removed };
};

export interface RuleFilter {
	keepDeclaration: KeepDeclaration;
	keepSelector: (selector: string) => boolean;
	/** The part of an `@media` condition list the client follows; '' drops the rule. */
	media: (conditions: string) => string;
	/** Other at-rules the client reads, without the `@`. */
	atRules: ReadonlySet<string>;
	/** The client drops a rule that holds a comment. */
	dropsCommented?: boolean;
}

/** Index of the `}` closing the block opened before `from`, or the end of the CSS. */
const blockEnd = (css: string, from: number): number => {
	let depth = 1;
	for (let i = from; i < css.length; i++) {
		const skipped = skipToken(css, i);
		if (skipped > i) i = skipped - 1;
		else if (css[i] === '{') depth++;
		else if (css[i] === '}' && --depth === 0) return i;
	}
	return css.length;
};

/** Where the prelude starting at `from` ends: at `{`, or at `;` for an at-rule. */
const preludeEnd = (css: string, from: number, atRule: boolean): number => {
	for (let i = from; i < css.length; i++) {
		const skipped = skipToken(css, i);
		if (skipped > i) i = skipped - 1;
		else if (css[i] === '{' || (atRule && css[i] === ';')) return i;
	}
	return css.length;
};

/** Every level is read again by its parent, so the depth has to stay bounded. */
const MAX_DEPTH = 8;

/** The rules of a stylesheet that pass `filter`. */
export const filterRules = (
	css: string,
	filter: RuleFilter,
	depth = 0
): { css: string; removed: number } => {
	const out: string[] = [];
	let removed = 0;
	let changed = false;
	let i = 0;
	while (i < css.length) {
		const skipped = css.startsWith('/*', i) ? skipToken(css, i) : i;
		if (skipped > i || /\s/.test(css[i]!)) {
			i = Math.max(skipped, i + 1);
			continue;
		}
		const atRule = css[i] === '@';
		const open = preludeEnd(css, i, atRule);
		const prelude = css.slice(i, open).trim();
		const name = atRule ? (/^@([\w-]+)/.exec(prelude)?.[1]?.toLowerCase() ?? '') : '';
		if (css[open] !== '{') {
			if (atRule && filter.atRules.has(name)) out.push(`${prelude};`);
			else changed = true;
			i = open + 1;
			continue;
		}
		const close = blockEnd(css, open + 1);
		const body = css.slice(open + 1, close);
		i = close + 1;

		if (!atRule) {
			if (filter.dropsCommented && (prelude + body).includes('/*')) {
				removed += filterDeclarations(cssCode(body).code, () => false).removed;
				changed = true;
				continue;
			}
			const all = splitList(prelude);
			const selectors = all.filter(filter.keepSelector);
			if (selectors.length < all.length) changed = true;
			if (selectors.length === 0) continue;
			const declarations = filterDeclarations(body, filter.keepDeclaration);
			removed += declarations.removed;
			if (declarations.css !== body) changed = true;
			if (declarations.css.trim()) out.push(`${selectors.join(',')}{${declarations.css}}`);
			continue;
		}
		if (name !== 'media' && name !== 'supports') {
			if (filter.atRules.has(name)) out.push(`${prelude}{${body}}`);
			else changed = true;
			continue;
		}
		const conditions = prelude.slice(name.length + 1).trim();
		const followed =
			name === 'media'
				? filter.media(conditions)
				: filter.atRules.has('supports')
					? conditions
					: '';
		if (followed !== conditions) changed = true;
		if (!followed) continue;
		if (depth >= MAX_DEPTH) {
			changed = true;
			continue;
		}
		const inner = filterRules(body, filter, depth + 1);
		removed += inner.removed;
		if (inner.css !== body) changed = true;
		if (inner.css) out.push(`@${name} ${followed}{${inner.css}}`);
	}
	return { css: changed ? out.join('\n') : css, removed };
};
