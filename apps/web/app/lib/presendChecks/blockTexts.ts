/**
 * The texts a Block writes in colours of its own fields, for the contrast
 * checks. A text Block and a button on a fill of its own are measured in
 * `contrast.ts`. Pictures' alt text, bullets, separators and arrows are left
 * out, and so is text whose colour only the author's HTML names.
 */
import { progressLabelColor, socialTextColor } from '@owlat/email-renderer';
import type { EditorBlock, EmailTheme } from '@owlat/shared';

export interface BlockText {
	/** Its colour in the mode asked for, where dark mode leaves it alone. */
	ink: string | undefined;
	/** What the Block paints right under it; nothing or `transparent` for the Block's surface. */
	fill?: string;
	/**
	 * What dark mode makes of it. `text` and `link` are recoloured, except on a
	 * fill, which keeps its colours. `label` is never recoloured, `forced` always.
	 */
	kind: 'text' | 'link' | 'label' | 'forced';
}

/** What the renderer writes where neither Block nor theme names a colour. */
export const DEFAULT_INK = '#333333';

/** What a mail client writes where the email names no colour. */
const CLIENT_INK = '#000000';

/**
 * A stored list, or none. A Block whose condition does not hold is never
 * rendered, so nothing before this check has rejected incomplete content in it.
 */
const listOf = <T>(value: readonly T[] | undefined): readonly (T | null | undefined)[] =>
	Array.isArray(value) ? value : [];

const isFilled = (text: unknown): boolean => String(text ?? '').trim() !== '';

/** The texts of a Block that has the theme's defaults in it. */
export function blockTexts(
	{ type, content }: EditorBlock,
	theme: EmailTheme,
	mode: 'light' | 'dark'
): BlockText[] {
	const bodyInk = theme.bodyTextColor || DEFAULT_INK;
	switch (type) {
		case 'button':
			// On a fill of the button's own dark mode changes neither colour, and the
			// check of the light rendering reports the pair.
			return isFilled(content.text) &&
				!content.backgroundGradient &&
				(!content.backgroundColor || content.backgroundColor === 'transparent')
				? [{ ink: content.textColor, kind: 'label' }]
				: [];
		case 'list':
			return listOf(content.items).some(isFilled)
				? [{ ink: content.textColor || DEFAULT_INK, kind: 'text' }]
				: [];
		case 'menu':
			return listOf(content.items).some((item) => isFilled(item?.label))
				? [{ ink: content.textColor || bodyInk, kind: 'link' }]
				: [];
		case 'social':
			return content.showLabels === true &&
				listOf(content.links).some((link) => link?.enabled && link.url)
				? [{ ink: socialTextColor(content, theme.bodyTextColor), kind: 'link' }]
				: [];
		case 'accordion':
			return listOf(content.sections).some((section) => isFilled(section?.title))
				? [
						{
							ink: content.headerTextColor || DEFAULT_INK,
							fill: content.headerBackgroundColor || '#f5f5f5',
							kind: 'text',
						},
					]
				: [];
		case 'progressBar': {
			if (!content.showLabel) return [];
			const position = content.labelPosition || 'right';
			if (position === 'right') {
				return [{ ink: content.labelColor || DEFAULT_INK, kind: 'text' }];
			}
			// A shorter bar has no room for its label.
			const share = Number(content.value) / Number(content.maxValue || 100);
			if (position !== 'inside' || !(share > 0.15)) return [];
			return [
				{
					ink: progressLabelColor(content.barColor),
					fill: content.barColor || '#4CAF50',
					kind: content.darkTextColor ? 'forced' : 'text',
				},
			];
		}
		case 'table': {
			const header = {
				ink: content.headerTextColor || DEFAULT_INK,
				fill: content.headerBackgroundColor || '#f5f5f5',
				kind: 'text' as const,
			};
			// Without a theme colour, only the dark styles give a cell one.
			const cellInk = mode === 'dark' ? bodyInk : theme.bodyTextColor || CLIENT_INK;
			const cells = listOf(content.cells).map((row) => listOf(row ?? undefined));
			const plain = listOf(content.rows).map((row) =>
				listOf(row ?? undefined).map((cell) => ({ content: cell, backgroundColor: undefined }))
			);
			const cellTexts = (cells.length > 0 ? cells : plain).flatMap((row, index): BlockText[] => {
				const stripe =
					content.striped && index % 2 === 1 ? content.stripeColor || '#fafafa' : undefined;
				return row
					.filter((cell) => isFilled(cell?.content))
					.map((cell) => ({ ink: cellInk, fill: cell?.backgroundColor || stripe, kind: 'text' }));
			});
			return [
				...(isFilled(content.captionText) ? [{ ink: '#666666', kind: 'text' as const }] : []),
				...([...listOf(content.headers), ...listOf(content.footerRow)].some(isFilled)
					? [header]
					: []),
				...cellTexts,
			];
		}
		default:
			return [];
	}
}
