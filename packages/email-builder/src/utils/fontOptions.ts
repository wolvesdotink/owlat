import { fontName, type BrandFont } from '@owlat/shared/brandKit';

/** The key of the fonts a Block can take; without a provider, the whole brand kit list. */
export const BLOCK_FONTS_KEY = 'blockFonts';

/**
 * The options of a Block's font field. A stack an email already holds stays
 * selected and is never rewritten: it stands in for the listed font of the
 * same name, or is added under its own name.
 */
export function fontOptions(
	fonts: readonly BrandFont[],
	current: string
): { label: string; value: string }[] {
	const options = fonts.map((font) => ({ label: fontName(font.stack), value: font.stack }));
	if (!current || options.some((option) => option.value === current)) return options;
	const name = fontName(current);
	const sameFont = options.find((option) => option.label === name);
	if (sameFont) sameFont.value = current;
	else options.unshift({ label: name, value: current });
	return options;
}
