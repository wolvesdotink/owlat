/**
 * Text dragged into the composer from outside: a received message in its frame,
 * another window, another program.
 *
 * The browser inserts such a drop as it stands on the page it came from, with
 * its class names and computed styles. In the app's own page both could take it
 * out of the editor and lay it over the app, so it goes through the allowlist
 * of personal mail first. Text the person moves inside the editor has been
 * through it and is left to the browser, which keeps the move one undo step.
 */
import { sanitizePostboxHtml } from '~/utils/postboxSanitizeHtml';

export function usePostboxDroppedText() {
	/**
	 * The HTML the browser last took from this editor for a drag. A drop that
	 * brings the same is a move. The end of a drag proves nothing: `dragend` does
	 * not get here when the move took the dragged node away.
	 */
	let draggedHtml = '';

	function onDragstart(event: DragEvent) {
		draggedHtml = event.dataTransfer?.getData('text/html') ?? '';
	}

	/** Take over the drop of foreign HTML. Returns whether it did. */
	function handleBeforeInput(event: InputEvent): boolean {
		if (event.inputType !== 'insertFromDrop') return false;
		const html = event.dataTransfer?.getData('text/html');
		if (!html || html === draggedHtml) return false;
		event.preventDefault();
		// Not every browser has moved the caret to the drop by now.
		const target = event.getTargetRanges()[0];
		if (target) {
			window
				.getSelection()
				?.setBaseAndExtent(
					target.startContainer,
					target.startOffset,
					target.endContainer,
					target.endOffset
				);
		}
		document.execCommand('insertHTML', false, sanitizePostboxHtml(html));
		return true;
	}

	return { onDragstart, handleBeforeInput };
}
