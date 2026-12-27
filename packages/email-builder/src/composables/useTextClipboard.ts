import { inject, type Ref } from 'vue';
import { useBuilderI18n } from '../i18n/useBuilderI18n';
import {
	copyFromEditor,
	dragFromEditor,
	dropIntoEditor,
	pasteIntoEditor,
} from '../utils/textClipboard';
import { holdTextStyle } from '../utils/textCommands';
import { EmailBuilderHandlersKey } from './useEmailBuilderHandlers';

/**
 * Copy, cut, paste and drag handlers for a text editor's contenteditable, and
 * its `beforeinput`.
 */
export function useTextClipboard(options: {
	editorEl: Readonly<Ref<HTMLElement | null>>;
	/** The field holds one line of text with marks, such as a heading. */
	inlineOnly: () => boolean;
}) {
	const reportDroppedImages = useDroppedImagesNotice();
	const handlers = inject(EmailBuilderHandlersKey, null);

	function onCopy(event: ClipboardEvent) {
		if (options.editorEl.value) copyFromEditor(event, options.editorEl.value);
	}

	const target = () => (options.inlineOnly() ? 'inline' : 'text');

	function onPaste(event: ClipboardEvent) {
		const root = options.editorEl.value;
		if (root) reportDroppedImages(pasteIntoEditor(event, root, target(), handlers?.imageUrl));
	}

	/**
	 * The HTML this editor last gave to a drag, or null. A drop that brings the
	 * same is a move. The end of a drag proves nothing: `dragend` does not get
	 * here when the move took the dragged node away.
	 */
	let draggedHtml: string | null = null;

	function onDragstart(event: DragEvent) {
		const root = options.editorEl.value;
		draggedHtml =
			root !== null && dragFromEditor(event, root)
				? event.dataTransfer!.getData('text/html')
				: null;
	}

	function onBeforeinput(event: InputEvent) {
		const root = options.editorEl.value;
		if (!root) return;
		const isDrop = event.inputType === 'insertFromDrop';
		const html = isDrop ? event.dataTransfer?.getData('text/html') : undefined;
		if (isDrop && (!html || html !== draggedHtml)) {
			reportDroppedImages(dropIntoEditor(event, root, target(), handlers?.imageUrl));
			if (event.defaultPrevented) return;
		}
		// A deletion, a drop and typing over a selection can join text to other text.
		const joins =
			isDrop || event.inputType.startsWith('delete') || !window.getSelection()?.isCollapsed;
		if (!joins) return;
		// The browser edits the text right after this event, and then says so with
		// `input`, unless there was nothing to do.
		setTimeout(holdTextStyle(root, event.getTargetRanges()[0], html));
	}

	return { onCopy, onPaste, onDragstart, onBeforeinput };
}

/** Tells the author through the host that a paste left pictures out. */
export function useDroppedImagesNotice() {
	const { t } = useBuilderI18n();
	const handlers = inject(EmailBuilderHandlersKey, null);
	return (count: number) => {
		if (count > 0) handlers?.onError?.(t('builder.paste.droppedImages', { count }));
	};
}
