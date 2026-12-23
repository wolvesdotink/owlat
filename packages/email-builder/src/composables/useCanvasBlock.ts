import { computed, type ComputedRef } from 'vue';
import { escapeHtml, renderCanvasBlock, type BlockFrame } from '@owlat/email-renderer';
import type { EditorBlock, EmailTheme } from '../types';

/**
 * One child that stands for a whole list of a composite. The renderer draws
 * the list's place, the canvas fills it with its editable children, and an
 * empty list still gets a place to drop into.
 */
export const listStandIn = (slotName: string) =>
	({ id: slotName, type: 'text', content: {} }) as never;

export interface CanvasBlockRender {
	html: string;
	/** The space the email leaves the children, by list slot name. */
	frames: Record<string, BlockFrame>;
}

interface CanvasBlockInput {
	block: EditorBlock;
	theme: Required<EmailTheme>;
	/** Where the Block sits. Omit for a root Block. */
	frame?: BlockFrame;
}

/** The email's HTML for a Block, with a slot for every `listStandIn` in it. */
export function useCanvasBlock(input: () => CanvasBlockInput): ComputedRef<CanvasBlockRender> {
	return computed(() => {
		const { block, theme, frame } = input();
		const frames: Record<string, BlockFrame> = {};
		try {
			const html = renderCanvasBlock(block, {
				theme,
				frame,
				renderChild: (child, childFrame) => {
					frames[child.id] = childFrame;
					return `<slot name="${escapeHtml(child.id)}"></slot>`;
				},
			});
			return { html, frames };
		} catch (err) {
			// Stored content is not trusted to have the block's shape. One broken
			// Block must not take the canvas down with it.
			const message = err instanceof Error ? err.message : String(err);
			return {
				html: `<div style="padding:16px;color:#ef4444;font-size:12px">Render error: ${escapeHtml(message)}</div>`,
				frames,
			};
		}
	});
}
