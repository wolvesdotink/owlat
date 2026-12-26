/**
 * Lightweight CSS inliner for email rendering.
 *
 * Parses the generated <style> blocks and applies computable styles inline
 * onto matching elements. Preserves media queries, prefers-color-scheme,
 * keyframes, and animation rules in the <style> blocks (they can't be inlined).
 *
 * This is critical for Gmail, Yahoo, and other clients that strip <style> tags.
 */

interface CssRule {
	selector: string;
	declarations: string; // e.g. "color:red;font-size:16px"
}

interface Declaration {
	text: string; // e.g. "color:red"
	prop: string; // e.g. "color"
}

/**
 * Properties that stay in the <style> block. An email repeats the resets on
 * hundreds of tables and cells, and Gmail clips a message at about 102 KB.
 */
const SKIP_INLINE_PROPS = new Set([
	// Only Outlook on Windows and Internet Explorer know these, and both read a
	// <style> in the head.
	'mso-table-lspace',
	'mso-table-rspace',
	'mso-line-height-rule',
	'-ms-interpolation-mode',
	// Inherited, so the copy `wrapDocument` puts on the outermost table is enough.
	'-webkit-text-size-adjust',
	'-ms-text-size-adjust',
	'animation',
	'animation-name',
	'animation-duration',
	'animation-delay',
	'animation-timing-function',
	'animation-fill-mode',
	'transition',
]);

const IMPORTANT = /\s*!\s*important\s*$/i;

/**
 * Declarations in the order a style attribute needs them. GMX, WEB.DE and
 * Orange drop a declaration with `!important`, and Outlook on Windows ignores
 * one in a style attribute, so each comes after a copy without it. They go
 * last, where the copies win over the declarations `!important` outranks.
 */
const withPlainCopies = (declarations: Declaration[]): Declaration[] => [
	...declarations.filter(({ text }) => !IMPORTANT.test(text)),
	...declarations
		.filter(({ text }) => IMPORTANT.test(text))
		.flatMap(({ text, prop }) => [
			{ text: text.replace(IMPORTANT, ''), prop },
			{ text, prop },
		]),
];

/**
 * Annotation comments an author can put before a rule:
 * - `/* @inline *\/` before a rule: force-inline that rule even if it has complex selectors
 * - `/* @head-only *\/` before a rule: keep that rule in the <style> block only, never inline
 *
 * They hold for the selector in every <style> block: inlining another block's
 * rule for a head-only selector would beat the head-only rule.
 */
interface Annotations {
	headOnly: Set<string>;
	forceInline: Set<string>;
}

const parseAnnotations = (css: string): Annotations => {
	const headOnly = new Set<string>();
	const headOnlyRegex = /\/\*\s*@head-only\s*\*\/\s*([^{]+)\{([^}]+)\}/g;
	let headMatch: RegExpExecArray | null;
	while ((headMatch = headOnlyRegex.exec(css)) !== null) {
		headOnly.add(headMatch[1]!.trim());
	}

	const forceInline = new Set<string>();
	const inlineRegex = /\/\*\s*@inline\s*\*\/\s*([^{]+)\{/g;
	let inlineMatch: RegExpExecArray | null;
	while ((inlineMatch = inlineRegex.exec(css)) !== null) {
		forceInline.add(inlineMatch[1]!.trim());
	}

	return { headOnly, forceInline };
};

/**
 * Parse a CSS string into individual rules, extracting only non-at-rule blocks.
 * At-rules (@media, @keyframes, etc.) are left in the <style> block untouched.
 */
const parseCssRules = (css: string, annotations: Annotations): CssRule[] => {
	const rules: CssRule[] = [];

	// Remove comments
	let cleaned = css.replace(/\/\*[\s\S]*?\*\//g, '');

	// Extract and skip all @-blocks (media queries, keyframes, etc.)
	// We need to match nested braces, so use a simple depth counter
	let i = 0;
	let plainCss = '';
	while (i < cleaned.length) {
		if (cleaned[i] === '@') {
			// Skip to the matching closing brace
			let depth = 0;
			let foundOpen = false;
			while (i < cleaned.length) {
				if (cleaned[i] === '{') {
					depth++;
					foundOpen = true;
				} else if (cleaned[i] === '}') {
					depth--;
					if (foundOpen && depth === 0) {
						i++;
						break;
					}
				}
				i++;
			}
		} else {
			plainCss += cleaned[i];
			i++;
		}
	}

	// Parse remaining plain rules: selector { declarations }
	const ruleRegex = /([^{}]+)\{([^{}]+)\}/g;
	let match: RegExpExecArray | null;
	while ((match = ruleRegex.exec(plainCss)) !== null) {
		const selector = match[1]!.trim();
		const declarations = match[2]!.trim();

		// Skip @head-only annotated rules
		if (annotations.headOnly.has(selector)) {
			continue;
		}

		// Force-inline annotated rules bypass complex selector check
		const forceInline = annotations.forceInline.has(selector);

		// Skip pseudo-selectors and complex selectors that can't be inlined (unless force-inlined)
		if (
			!forceInline &&
			(selector.includes(':') ||
				selector.includes('[') ||
				selector.includes('>') ||
				selector.includes('+') ||
				selector.includes('~'))
		) {
			continue;
		}

		// Only inline class selectors and element selectors
		if (selector && declarations) {
			rules.push({ selector, declarations });
		}
	}

	return rules;
};

/**
 * Filter declarations to only include properties safe for inlining.
 */
const filterDeclarations = (declarations: string): string => {
	return declarations
		.split(';')
		.map((d) => d.trim())
		.filter((d) => {
			if (!d) return false;
			const prop = d.split(':')[0]?.trim().toLowerCase();
			if (!prop) return false;
			return !SKIP_INLINE_PROPS.has(prop);
		})
		.join(';');
};

/**
 * Check if an element's existing style or class/tag matches a CSS selector.
 * Supports: tag selectors (body, table, td, a, p, etc.), class selectors (.foo),
 * and compound class selectors (.foo.bar).
 */
const matchesSelector = (tagName: string, classNames: string[], selector: string): boolean => {
	const parts = selector.split(',').map((s) => s.trim());
	return parts.some((part) => {
		// Pure element selector
		if (!part.startsWith('.') && !part.includes('.')) {
			return part.toLowerCase() === tagName.toLowerCase();
		}

		// Class selector(s)
		const classParts = part.split('.').filter(Boolean);

		// If selector starts with a tag (e.g., "td.owlat-dark-bg")
		if (!part.startsWith('.')) {
			const tag = classParts[0];
			if (tag && tag.toLowerCase() !== tagName.toLowerCase()) return false;
			const requiredClasses = classParts.slice(1);
			return requiredClasses.every((c) => classNames.includes(c));
		}

		// Pure class selector(s)
		return classParts.every((c) => classNames.includes(c));
	});
};

/**
 * The contents of the document's <style> blocks, in cascade order. A <style> in
 * the body belongs to the block that wrote it and is not inlined.
 */
const styleContents = (html: string): string[] => {
	const headEnd = html.indexOf('</head>');
	const scope = headEnd === -1 ? html : html.slice(0, headEnd);
	return [...scope.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((match) => match[1]!);
};

const attributeValue = (attrs: string, name: string): string | undefined =>
	new RegExp(`\\s${name}="([^"]*)"`, 'i').exec(attrs)?.[1];

const TABLE_PARTS = /<(\/?)(table|thead|tbody|tfoot|tr|td|th|colgroup|col)\b([^>]*)>/gi;

/**
 * Where in `html` the tables start that look different without
 * `border-collapse:collapse`, for clients that read no <style>. The others have
 * `cellspacing="0"`, no border on themselves or their own cells, and no padding,
 * which a collapsed table ignores. `styleOf` returns all of an element's CSS.
 */
const tablesToCollapse = (
	html: string,
	styleOf: (tagName: string, attrs: string) => string
): Set<number> => {
	const found = new Set<number>();
	const open: number[] = [];
	for (const { index, 1: slash, 2: tagName, 3: attrs } of html.matchAll(TABLE_PARTS)) {
		const isTable = tagName!.toLowerCase() === 'table';
		if (slash) {
			if (isTable) open.pop();
			continue;
		}
		if (isTable) open.push(index);
		const style = styleOf(tagName!, attrs!);
		const table = open[open.length - 1];
		if (table === undefined) continue;
		if (
			/(?:^|;)\s*border(?!-collapse)/i.test(style) ||
			(isTable &&
				(/(?:^|;)\s*padding/i.test(style) ||
					attributeValue(attrs!, 'cellspacing') !== '0' ||
					/\sborder(?!="0"|[-\w])/i.test(attrs!)))
		) {
			found.add(table);
		}
	}
	return found;
};

/**
 * Inline CSS from the <style> blocks onto matching HTML elements.
 *
 * Strategy:
 * 1. Extract the content of each <style> block
 * 2. Parse non-at-rule CSS into selector -> declarations
 * 3. For each HTML element, check if any CSS selector matches
 * 4. Merge declarations into the element's existing inline style
 * 5. Leave the <style> blocks intact (they still contain media queries, etc.)
 */
export const inlineCss = (html: string): string => {
	const styles = styleContents(html);
	const annotations = parseAnnotations(styles.join('\n'));
	// Parsed one by one, so an unclosed brace or comment ends with its block, as
	// it does in a client.
	const rules = styles
		.flatMap((css) => parseCssRules(css, annotations))
		.map((rule) => ({
			selector: rule.selector,
			declarations: filterDeclarations(rule.declarations),
		}));
	if (rules.length === 0) return html;

	// Which declarations apply depends on the tag and its classes only, and an
	// email repeats the same few combinations over hundreds of elements.
	const declarationsByElement = new Map<string, Declaration[]>();
	const declarationsFor = (tagName: string, classNames: string[]): Declaration[] => {
		const key = [tagName.toLowerCase(), ...classNames].join(' ');
		const known = declarationsByElement.get(key);
		if (known) return known;
		const declarations = withPlainCopies(
			rules
				.filter((rule) => rule.declarations && matchesSelector(tagName, classNames, rule.selector))
				.flatMap((rule) => rule.declarations.split(';'))
				// The declarations go into a double-quoted `style` attribute.
				.map((declaration) => declaration.replace(/"/g, '&quot;'))
				.map((text) => ({ text, prop: text.split(':')[0]?.trim().toLowerCase() ?? '' }))
				.filter((declaration) => declaration.prop)
		);
		declarationsByElement.set(key, declarations);
		return declarations;
	};

	const collapsing = tablesToCollapse(html, (tagName, attrs) => {
		const classNames = (attributeValue(attrs, 'class') ?? '').split(/\s+/).filter(Boolean);
		const fromRules = declarationsFor(tagName, classNames).map(({ text }) => text);
		return [...fromRules, attributeValue(attrs, 'style') ?? ''].join(';');
	});

	// Process each HTML element that could receive inlined styles
	// Match opening tags: <tagName ...attributes...>
	const result = html.replace(
		/<((?:table|tr|td|th|div|p|span|a|img|h[1-6]|body|center))\b([^>]*)>/gi,
		(fullMatch, tagName: string, attrs: string, offset: number) => {
			// Extract existing class and style
			const classMatch = attrs.match(/class="([^"]*)"/);
			const styleMatch = attrs.match(/style="([^"]*)"/);
			const classNames = classMatch ? classMatch[1]!.split(/\s+/).filter(Boolean) : [];
			const existingStyle = styleMatch ? styleMatch[1]! : '';

			// Merge: CSS rule declarations come first (lower priority),
			// existing inline styles override (higher priority)
			const keepsSeparate = tagName.toLowerCase() === 'table' && !collapsing.has(offset);
			const newDeclarations = declarationsFor(tagName, classNames).filter(
				({ prop }) => !(keepsSeparate && prop === 'border-collapse')
			);
			if (newDeclarations.length === 0) return fullMatch;

			// Build merged style: new declarations, then existing (existing wins on conflict)
			const existingProps = new Set<string>();
			if (existingStyle) {
				for (const decl of existingStyle.split(';')) {
					const prop = decl.split(':')[0]?.trim().toLowerCase();
					if (prop) existingProps.add(prop);
				}
			}

			// Filter out declarations that are already set inline
			const filteredNew = newDeclarations
				.filter(({ prop }) => !existingProps.has(prop))
				.map(({ text }) => text)
				.join(';');

			if (!filteredNew) return fullMatch;

			const mergedStyle = existingStyle ? `${filteredNew};${existingStyle}` : filteredNew;

			if (styleMatch) {
				// Replace existing style attribute
				const newAttrs = attrs.replace(/style="[^"]*"/, () => `style="${mergedStyle}"`);
				return `<${tagName}${newAttrs}>`;
			} else {
				// Add new style attribute
				return `<${tagName}${attrs} style="${mergedStyle}">`;
			}
		}
	);

	return result;
};
