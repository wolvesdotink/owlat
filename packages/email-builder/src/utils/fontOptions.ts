import type { BrandFont } from '@owlat/shared/brandKit';

/** The key of the fonts a Block can take; without a provider, the whole brand kit list. */
export const BLOCK_FONTS_KEY = 'blockFonts';

/** The first font a CSS stack names, without its quotes. */
const familyOf = (stack: string) =>
	stack
		.split(',')[0]!
		.trim()
		.replace(/^['"]|['"]$/g, '');

/**
 * The options of a Block's font field. A stack an email already holds stays
 * selected and is never rewritten: it stands in for the listed font of the
 * same name, or is added under its own name.
 */
export function fontOptions(
	fonts: readonly BrandFont[],
	current: string
): { label: string; value: string }[] {
	const options = fonts.map((font) => ({ label: font.name, value: font.stack }));
	if (!current || options.some((option) => option.value === current)) return options;
	const family = familyOf(current);
	const sameFont = options.find((option) => option.label === family);
	if (sameFont) sameFont.value = current;
	else options.unshift({ label: family, value: current });
	return options;
}
