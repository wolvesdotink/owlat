import { ref, shallowRef, computed, type Ref, type ShallowRef, type ComputedRef } from 'vue';
import { sanitizeEditorHtml } from '@owlat/email-renderer';
import type { EditorBlock } from '../types';
import { writtenHostImages } from '../utils/hostImages';
import {
	linkAtSelection,
	setTextLink,
	storedTextHtml,
	toggleTextFormat,
	type TextFormat,
} from '../utils/textCommands';

export interface UseInlineTextEditOptions {
	activeBlock: ComputedRef<EditorBlock | null>;
	onUpdate: (blockId: string, key: string, value: unknown) => void;
	onDeleteBlock?: (blockId: string) => void;
	/**
	 * Whether a text block that holds only a picture stays. In a message, a picture
	 * can stand in the text, and deleting its block would take it out of the mail.
	 */
	keepsPictures?: boolean;
}

export interface UseInlineTextEditReturn {
	isInlineEditing: ComputedRef<boolean>;
	inlineEditBlockId: Ref<string | null>;
	inlineEditorRef: ShallowRef<{ el: HTMLElement } | null>;
	showLinkDialog: Ref<boolean>;
	linkDialogInitialUrl: Ref<string>;
	linkDialogIsEditing: Ref<boolean>;
	enterInlineEdit: (blockId: string) => void;
	exitInlineEdit: () => void;
	/** End the edit without writing its text to the block. */
	dropInlineEdit: () => void;
	syncInlineEdit: () => void;
	handleInlineFormat: (command: TextFormat | 'createLink') => void;
	openLinkDialog: () => void;
	handleLinkApply: (url: string) => void;
	handleLinkRemove: () => void;
	closeLinkDialog: () => void;
}

/**
 * Manages inline text editing state for the email builder canvas.
 */
export function useInlineTextEdit(options: UseInlineTextEditOptions): UseInlineTextEditReturn {
	const { activeBlock, onUpdate, onDeleteBlock, keepsPictures } = options;

	const inlineEditBlockId = ref<string | null>(null);
	const inlineEditorRef = shallowRef<{ el: HTMLElement } | null>(null);

	// Link dialog state
	const showLinkDialog = ref(false);
	const linkDialogInitialUrl = ref('');
	const linkDialogIsEditing = ref(false);
	let savedSelection: Range | null = null;

	const isInlineEditing = computed(() => inlineEditBlockId.value !== null);

	function enterInlineEdit(blockId: string) {
		// Allow inline editing for text blocks at any level
		const block = activeBlock.value;
		if (!block || block.id !== blockId || block.type !== 'text') return;
		inlineEditBlockId.value = blockId;
	}

	function exitInlineEdit() {
		if (!inlineEditBlockId.value) return;

		// Save final HTML from editor ref
		if (inlineEditorRef.value?.el) {
			const html = inlineEditorRef.value.el.innerHTML;

			// Auto-delete empty text blocks on blur
			const holdsPicture = keepsPictures && /<img\b/i.test(html);
			const isEmpty = !holdsPicture && html.replace(/<[^>]*>/g, '').trim() === '';
			if (isEmpty && onDeleteBlock) {
				onDeleteBlock(inlineEditBlockId.value);
				dropInlineEdit();
				return;
			}

			commitHtml(inlineEditBlockId.value, html);
		}

		dropInlineEdit();
	}

	function dropInlineEdit() {
		inlineEditBlockId.value = null;
		inlineEditorRef.value = null;
		// Without an editor the dialog has nothing to put its link in.
		closeLinkDialog();
	}

	function commitHtml(blockId: string, html: string) {
		// Belt-and-suspenders: scrub contenteditable output before it is
		// persisted, so a pasted `<img onerror=…>`/`<script>` never reaches
		// storage. The renderer sanitises again at the email boundary.
		const committed = storedTextHtml(html);
		// Closing without a change commits nothing: rewriting the block would
		// count as an edit, and a host that held a newer server copy back
		// while the editor was open could no longer follow it.
		// The same goes for tags an older editor stored under another name.
		const block = activeBlock.value;
		const stored = block?.id === blockId && (block.content as { html?: unknown }).html;
		if (stored === committed || stored === sanitizeEditorHtml(writtenHostImages(html))) return;
		onUpdate(blockId, 'html', committed);
	}

	/**
	 * Write the text typed so far to the block and keep the editor open. The
	 * canvas draws the open editor from its own DOM, so the caret stays put.
	 */
	function syncInlineEdit() {
		if (!inlineEditBlockId.value || !inlineEditorRef.value?.el) return;
		commitHtml(inlineEditBlockId.value, inlineEditorRef.value.el.innerHTML);
	}

	function handleInlineFormat(command: TextFormat | 'createLink') {
		if (!isInlineEditing.value || !inlineEditorRef.value?.el) return;
		if (command === 'createLink') openLinkDialog();
		else toggleTextFormat(inlineEditorRef.value.el, command);
	}

	function saveSelection() {
		const selection = window.getSelection();
		if (selection && selection.rangeCount > 0) {
			savedSelection = selection.getRangeAt(0).cloneRange();
		}
	}

	function restoreSelection() {
		if (savedSelection) {
			const selection = window.getSelection();
			if (selection) {
				selection.removeAllRanges();
				selection.addRange(savedSelection);
			}
		}
	}

	function openLinkDialog() {
		if (!inlineEditorRef.value?.el) return;

		inlineEditorRef.value.el.focus();
		saveSelection();

		const link = linkAtSelection(inlineEditorRef.value.el);
		// As written: the `href` property resolves it against the page's own URL.
		linkDialogInitialUrl.value = link?.getAttribute('href') ?? '';
		linkDialogIsEditing.value = link !== null;
		showLinkDialog.value = true;
	}

	function applyLink(url: string | null) {
		const root = inlineEditorRef.value?.el;
		closeLinkDialog();
		if (root) setTextLink(root, url);
	}

	const handleLinkApply = (url: string) => applyLink(url);
	const handleLinkRemove = () => applyLink(null);

	function closeLinkDialog() {
		showLinkDialog.value = false;
		linkDialogInitialUrl.value = '';
		linkDialogIsEditing.value = false;
		// The dialog's field took the focus and, with it, the selection.
		const root = inlineEditorRef.value?.el;
		if (root) {
			root.focus();
			restoreSelection();
		}
		savedSelection = null;
	}

	return {
		isInlineEditing,
		inlineEditBlockId,
		inlineEditorRef,
		showLinkDialog,
		linkDialogInitialUrl,
		linkDialogIsEditing,
		enterInlineEdit,
		exitInlineEdit,
		dropInlineEdit,
		syncInlineEdit,
		handleInlineFormat,
		openLinkDialog,
		handleLinkApply,
		handleLinkRemove,
		closeLinkDialog,
	};
}
