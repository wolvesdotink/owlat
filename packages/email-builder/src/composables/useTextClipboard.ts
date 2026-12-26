import { inject, type Ref } from 'vue';
import { useBuilderI18n } from '../i18n/useBuilderI18n';
import { copyFromEditor, pasteIntoEditor } from '../utils/textClipboard';
import { EmailBuilderHandlersKey } from './useEmailBuilderHandlers';

/** Copy, cut and paste handlers for a text editor's contenteditable. */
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

	function onPaste(event: ClipboardEvent) {
		const root = options.editorEl.value;
		if (!root) return;
		const target = options.inlineOnly() ? 'inline' : 'text';
		reportDroppedImages(pasteIntoEditor(event, root, target, handlers?.imageUrl));
	}

	return { onCopy, onPaste };
}

/** Tells the author through the host that a paste left pictures out. */
export function useDroppedImagesNotice() {
	const { t } = useBuilderI18n();
	const handlers = inject(EmailBuilderHandlersKey, null);
	return (count: number) => {
		if (count > 0) handlers?.onError?.(t('builder.paste.droppedImages', { count }));
	};
}
