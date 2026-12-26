import type { CommonBlockProperties, EditorBlock, ImageBlockContent } from '@owlat/shared';
import type { RenderContext } from '../types';
import { withEmailColors } from '../helpers/emailColors';
import { moduleFor } from './_registry';

/** What a block shows in dark mode only. A light-only email has no rules that would use it. */
const DARK_FIELDS = [
	'darkBackgroundColor',
	'darkTextColor',
	'darkSrc',
] as const satisfies readonly (keyof CommonBlockProperties | keyof ImageBlockContent)[];

const withoutDarkFields = (content: Record<string, unknown>): Record<string, unknown> => {
	const light = { ...content };
	for (const field of DARK_FIELDS) delete light[field];
	return light;
};

/**
 * Apply theme defaults to a block's content before rendering. Root blocks and
 * the blocks nested in them go through the same rules.
 *
 * Two passes:
 * 1. **Universal `blockDefaults[type]` merge.** The Walker shallow-merges
 *    `theme.blockDefaults[block.type]` into the content; block-level fields
 *    always win. This is the mj-attributes equivalent and is type-agnostic.
 * 2. **Per-module theme hook.** If the Block module exports
 *    `applyTheme(content, theme)`, the Walker calls it. Modules read whatever
 *    theme keys they care about (text reads `headingDefaults` /
 *    `bodyFontSize` / `bodyTextColor`; button reads `buttonDefaults`) and
 *    return the merged content. Block-level values still win — modules
 *    preserve any explicit fields already set on `content`.
 *
 * The colours of the result are in the notations emails use (`withEmailColors`).
 *
 * Adding a new theme key to a block type is a single-module change; the
 * Walker stays type-agnostic.
 */
export const applyThemeDefaults = (
	block: EditorBlock,
	ctx: Pick<RenderContext, 'theme'> & Partial<Pick<RenderContext, 'isLightOnly'>>
): EditorBlock => {
	const theme = ctx.theme;
	let content: Record<string, unknown> = block.content as unknown as Record<string, unknown>;

	// Step 1: per-module theme hook runs against the ORIGINAL content. The
	// module reads only the fields the block-author left undefined and fills
	// them from its preferred theme keys (heading defaults, button defaults,
	// etc.). Explicit block-level fields are preserved.
	const mod = moduleFor(block.type);
	if (mod?.applyTheme) {
		content = mod.applyTheme(content as never, theme) as unknown as Record<string, unknown>;
	}

	// Step 2: universal `blockDefaults[type]` merge fills any field that is
	// still undefined after Step 1. Lowest priority — module's per-type theme
	// keys win, block-level explicit fields win above both.
	if (theme.blockDefaults?.[block.type]) {
		const defaults = theme.blockDefaults[block.type]!;
		const merged: Record<string, unknown> = { ...defaults };
		for (const key of Object.keys(content)) {
			if (content[key] !== undefined) {
				merged[key] = content[key];
			}
		}
		content = merged;
	}

	if (ctx.isLightOnly) content = withoutDarkFields(content);
	return { ...block, content: withEmailColors(content) } as unknown as EditorBlock;
};
