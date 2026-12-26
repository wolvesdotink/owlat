/**
 * Web fonts in Outlook on Windows. Word loads none, and for a font it does not
 * have it shows Times New Roman instead of the next font of the stack.
 *
 * Word's own way to name a substitute is `mso-font-alt` in the `@font-face` of
 * the missing font. It belongs to the font's name, so one rule in the head
 * reaches every place the font is used: inline styles, `<font face>`, the VML
 * text box of a button and the sections a send adds. A conditional
 * `font-family:… !important` would need a class on each of those elements to
 * keep a serif heading apart from a sans-serif body.
 *
 * The rule holds one substitute per font. Where two stacks name different ones
 * for the same web font, the first in the email counts.
 */

import { decodeHtmlEntities } from '@owlat/shared/html';
import { onlyMso } from '../outlook';
import { splitDeclarations } from '../simulators/css';

/** Fonts that come with Windows or Office, by Word's name for their family. */
const WORD_FONTS = {
	swiss: [
		'Arial',
		'Arial Black',
		'Arial Narrow',
		'Calibri',
		'Candara',
		'Century Gothic',
		'Corbel',
		'Franklin Gothic Medium',
		'Gill Sans MT',
		'Impact',
		'Lucida Sans Unicode',
		'Segoe UI',
		'Tahoma',
		'Trebuchet MS',
		'Verdana',
	],
	roman: [
		'Book Antiqua',
		'Cambria',
		'Constantia',
		'Garamond',
		'Georgia',
		'Palatino Linotype',
		'Rockwell',
		'Times New Roman',
	],
	modern: ['Consolas', 'Courier New', 'Lucida Console'],
	script: ['Comic Sans MS'],
} as const;

/** Generic families and fonts of other systems, by what Windows shows for them. */
const WORD_EQUIVALENTS: Readonly<Record<string, string>> = {
	'sans-serif': 'Arial',
	serif: 'Times New Roman',
	monospace: 'Courier New',
	cursive: 'Comic Sans MS',
	fantasy: 'Impact',
	'system-ui': 'Segoe UI',
	'helvetica neue': 'Arial',
	helvetica: 'Arial',
	'lucida grande': 'Lucida Sans Unicode',
	times: 'Times New Roman',
	courier: 'Courier New',
	palatino: 'Palatino Linotype',
};

/** Other names that are no web font: keywords, and what only some systems have. */
const OTHER_SYSTEM_NAMES = [
	'inherit',
	'initial',
	'unset',
	'revert',
	'-apple-system',
	'blinkmacsystemfont',
	'ui-sans-serif',
	'ui-serif',
	'ui-monospace',
	'ui-rounded',
	'sf pro text',
	'sf pro display',
	'sf mono',
	'sfmono-regular',
	'menlo',
	'monaco',
	'aptos',
];

interface WordFont {
	name: string;
	family: string;
}

const wordFonts = new Map<string, WordFont>(
	Object.entries(WORD_FONTS).flatMap(([family, names]) =>
		names.map((name): [string, WordFont] => [name.toLowerCase(), { name, family }])
	)
);
for (const [name, equivalent] of Object.entries(WORD_EQUIVALENTS)) {
	wordFonts.set(name, wordFonts.get(equivalent.toLowerCase())!);
}

const systemNames = new Set([...wordFonts.keys(), ...OTHER_SYSTEM_NAMES]);

/**
 * A font name as it may stand inside a `<style>` element and a comment.
 * Entities are not decoded there, so escaping cannot make another one safe.
 */
const FONT_NAME = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,99}$/u;

const fontKey = (name: string): string => name.toLowerCase();

/** The names of a CSS font stack, without quotes. */
const stackNames = (stack: string): string[] =>
	stack
		.replace(/!\s*important\s*$/i, '')
		.split(',')
		.map((name) =>
			name
				.trim()
				.replace(/^(["'])(.*)\1$/, '$2')
				.trim()
				.replace(/\s+/g, ' ')
		);

/** The web font a stack starts with, or `undefined` for a system font. */
const leadingWebFont = (stack: string): string | undefined => {
	const first = stackNames(stack)[0]!;
	return FONT_NAME.test(first) && !systemNames.has(fontKey(first)) ? first : undefined;
};

/** The value of every `font-family` declaration in style rules. */
const stylesIn = (css: string): string[] =>
	[...css.matchAll(/font-family\s*:([^;{}]*)/gi)].map((match) => match[1]!);

const FONT_ATTRIBUTE = /\s(style|face)="([^"]*)"/gi;

/** The value of a `font-family` declaration, or `undefined` for another one. */
const familyOf = (declaration: string): string | undefined =>
	/^\s*font-family\s*:([\s\S]*)$/i.exec(declaration)?.[1];

/** Every font stack the tags of `html` name, in document order. */
const stacksIn = (html: string): string[] =>
	[...html.matchAll(FONT_ATTRIBUTE)].flatMap(([, attribute, value]) => {
		const stacks = attribute!.toLowerCase() === 'face' ? [value!] : [];
		if (stacks.length === 0 && /font-family/i.test(value!)) {
			for (const declaration of splitDeclarations(value!)) {
				const family = familyOf(declaration);
				if (family !== undefined) stacks.push(family);
			}
		}
		return stacks.map(decodeHtmlEntities);
	});

/**
 * The head rules that give Outlook on Windows the system font named after each
 * web font in the body's `html` or in `css`. Nothing for an email without one.
 */
export const outlookFontRules = (html: string, css = ''): string => {
	const rules = new Map<string, string>();
	for (const stack of [...stacksIn(html), ...stylesIn(css)]) {
		const font = leadingWebFont(stack);
		if (!font || rules.has(fontKey(font))) continue;
		const substitute = stackNames(stack)
			.slice(1)
			.map((name) => wordFonts.get(fontKey(name)))
			.find((known) => known !== undefined);
		if (!substitute) continue;
		rules.set(
			fontKey(font),
			`@font-face{font-family:"${font}";mso-generic-font-family:${substitute.family};mso-font-alt:"${substitute.name}"}`
		);
	}
	if (rules.size === 0) return '';
	return onlyMso(`<style>${[...rules.values()].join('')}</style>`);
};

/** What Word shows for a web font no rule names a substitute for. */
const WORD_DEFAULT_STACK = 'Times New Roman,serif';

/**
 * The declarations of a `style` attribute with the font Word shows in place of
 * each web font, given the rules in the email's `html`. For the simulator. The
 * rest of the stack stays, for a viewer whose system lacks the substitute.
 */
export const wordFontWriter = (html: string): ((css: string) => string) => {
	const substitutes = new Map<string, string>();
	for (const [, rule] of html.matchAll(/@font-face\s*\{([^{}]*)\}/gi)) {
		const [font] = stylesIn(rule!);
		const substitute = /mso-font-alt\s*:([^;]*)/i.exec(rule!)?.[1];
		if (font && substitute) {
			substitutes.set(fontKey(stackNames(font)[0]!), stackNames(substitute)[0]!);
		}
	}
	return (css) => {
		if (!/font-family/i.test(css)) return css;
		const written = splitDeclarations(css).map((declaration) => {
			const family = familyOf(declaration) ?? '';
			const font = leadingWebFont(decodeHtmlEntities(family));
			if (font === undefined) return declaration;
			const substitute = substitutes.get(fontKey(font));
			const shown = substitute
				? [substitute, ...family.split(',').slice(1)].join(',')
				: WORD_DEFAULT_STACK;
			return `font-family:${shown}`;
		});
		return written.join(';');
	};
};
