import { childBlockLists, type BlockTreeNode } from './blockTree';
import { brandWebFontUrls } from './brandKit';
import type { EmailTheme } from './types/editor';

/**
 * The stylesheets an email has to load: the theme's, and those of the web
 * fonts its Blocks name at any depth. The theme alone knows only the brand
 * kit's two fonts, so every render of an editor's Blocks passes these on as
 * `fontUrls`.
 */
export function emailFontUrls(
	blocks: readonly BlockTreeNode[],
	theme: Pick<EmailTheme, 'fontUrls'> | undefined
): string[] {
	const stacks: string[] = [];
	const pending = [...blocks];
	while (pending.length > 0) {
		const block = pending.pop();
		// Stored data is not trusted: a list can hold entries that are no Blocks.
		if (!block) continue;
		const stack = (block.content as { fontFamily?: unknown } | undefined)?.fontFamily;
		if (typeof stack === 'string') stacks.push(stack);
		for (const list of childBlockLists(block)) pending.push(...list);
	}
	// Sorted, so the same fonts give the same HTML in whatever order they are used.
	return [...new Set([...(theme?.fontUrls ?? []), ...brandWebFontUrls(...stacks.sort())])];
}
