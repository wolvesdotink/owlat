import { ref, computed, watch, provide, onMounted, nextTick, toRaw } from 'vue';
import { BRAND_FONTS } from '@owlat/shared/brandKit';
import { emailFontUrls } from '@owlat/shared/emailFonts';
import { prefersReducedMotion } from '@owlat/ui/composables/useReducedMotion';
import type {
	EditorBlock,
	BlockType,
	Variable,
	EmailBuilderConfig,
	EmailTheme,
	VariableType,
	RemoteBlockMark,
	BuilderCollabFocus,
	CreatedVariable,
} from '../../types';
import { locateBlock } from '../../utils/blockTree';
import { BLOCK_FONTS_KEY } from '../../utils/fontOptions';
import {
	CONDITION_CONTEXT_KEY,
	conditionVariables,
	type ConditionContext,
} from '../../utils/blockCondition';
import { repeatVariables } from '../../utils/blockRepeat';
import { defaultTheme } from '../../defaults';
import { useEmailBuilderHandlers } from '../useEmailBuilderHandlers';
import { useFocusMode } from '../useFocusMode';
import { useBlockManagement } from '../useBlockManagement';
import { useRecentColors } from '../useRecentColors';
import { useHistory } from '../useHistory';
import { useInlineTextEdit } from '../useInlineTextEdit';
import { LINKED_BLOCK_INDEX_KEY, useLinkedBlocks } from '../useLinkedBlocks';
import { useSavedBlockPicker } from '../useSavedBlockPicker';
import { useSaveBlockModal } from '../useSaveBlockModal';
import { useSlashCommands } from '../useSlashCommands';
import { provideBlockRenderCache } from '../useBlockRenderer';
import { useBuilderModel } from './useBuilderModel';
import { useBuilderSelection } from './useBuilderSelection';
import { useBuilderBlockCommands } from './useBuilderBlockCommands';
import { useBuilderInsertCommands } from './useBuilderInsertCommands';
import { useBuilderBrandKit } from './useBuilderBrandKit';
import { useBuilderCoediting } from './useBuilderCoediting';
import { useBuilderPreview } from './useBuilderPreview';
import { useBuilderShortcuts } from './useBuilderShortcuts';
import { useDetachConfirm } from './useDetachConfirm';

export interface EmailBuilderProps {
	blocks: EditorBlock[];
	subject: string;
	name: string;
	variables: Variable[];
	config?: EmailBuilderConfig;
	isSaving?: boolean;
	/**
	 * The author's manual text/plain body, persisted with the email. Empty string
	 * (the default) means "ship the body generated from the blocks". Pass it and
	 * handle `update:plainTextOverride` to enable the Text view's editor.
	 */
	plainTextOverride?: string;
	/** Whether this host persists a plain-text override. */
	allowPlainTextOverride?: boolean;
	/**
	 * The inbox preview line. Where the subject is shown, it is edited under it
	 * through `update:previewText`; the preview and the test send render it as the
	 * hidden preheader.
	 */
	previewText?: string;
	/** The language the blocks are written in, which sets the preview's text direction. */
	language?: string;
	/**
	 * Other people on root blocks, keyed by root block id (co-editing). A
	 * locked block cannot be selected or edited here.
	 */
	remoteMarks?: Record<string, RemoteBlockMark>;
}

export interface EmailBuilderEmits {
	(e: 'update:blocks', value: EditorBlock[]): void;
	(e: 'update:subject', value: string): void;
	(e: 'update:name', value: string): void;
	(e: 'save'): void;
	(e: 'back'): void;
	(e: 'settings'): void;
	/**
	 * Send a test of the canvas. The payload is the Variable Values set in the
	 * preview, by variable; the email itself is the host's `blocks`, never the
	 * preview's HTML, which has its tokens filled and may show dark mode.
	 */
	(e: 'send-test', variableValues: Record<string, string>): void;
	(e: 'create-variable', variable: CreatedVariable): void;
	(e: 'update:plainTextOverride', value: string): void;
	(e: 'update:previewText', value: string): void;
	(e: 'collab-focus', value: BuilderCollabFocus): void;
}

/**
 * Everything EmailBuilder does, wired from the builder composables: the
 * editing state, selection, block commands, inline editing, history, brand
 * kit, co-editing, shortcuts, dialogs and preview. The component renders what
 * this returns.
 */
export function useEmailBuilder(props: EmailBuilderProps, emit: EmailBuilderEmits) {
	// Local state (synced with v-model props)
	const { canvasBlocks, formName, formSubject, blocksVersion, bumpBlocks } = useBuilderModel(
		props,
		emit
	);

	// ---------------------------------------------------------------------------
	// Configuration
	// ---------------------------------------------------------------------------
	// The body of a message in a composer (see EmailBuilderMode).
	const isCompose = computed(() => props.config?.mode === 'compose');

	// A composed message goes out in the default theme and loads no fonts, so
	// neither the field, the canvas nor the preview shows it a web font. Joined to
	// a string: the theme must stay the same object while the fonts do.
	provide(
		BLOCK_FONTS_KEY,
		computed(() => (isCompose.value ? BRAND_FONTS.filter((font) => !font.webFontUrl) : BRAND_FONTS))
	);
	const fontUrls = computed(() => {
		void blocksVersion.value;
		return isCompose.value
			? ''
			: emailFontUrls(toRaw(canvasBlocks.value), props.config?.theme).join('\n');
	});

	const theme = computed<Required<EmailTheme>>(() => ({
		...defaultTheme,
		...props.config?.theme,
		// The default theme names a heading font. The email, rendered from the
		// host's theme alone, has headings in its body font when it names none.
		headingFontFamily:
			props.config?.theme?.headingFontFamily ??
			props.config?.theme?.fontFamily ??
			defaultTheme.headingFontFamily,
		fontUrls: fontUrls.value ? fontUrls.value.split('\n') : [],
	}));

	const variableType = computed<VariableType>(
		() => props.config?.variableType ?? 'personalization'
	);

	// Only root Blocks: the renderer reads neither from a nested one. A composed
	// message goes to people the sender picks, so nothing is decided per recipient.
	provide(
		CONDITION_CONTEXT_KEY,
		computed<ConditionContext>(() => ({
			variables: conditionVariables(props.variables, variableType.value),
			allowsOther: props.config?.mode === 'block',
			lists: repeatVariables(props.variables, variableType.value),
			sendsLists: variableType.value === 'data' || props.config?.mode === 'block',
			isHonoured: (blockId) =>
				!isCompose.value && canvasBlocks.value.some(({ id }) => id === blockId),
		}))
	);

	// Data-variable authoring. Only the transactional editor (variableType: 'data')
	// lets the user DEFINE variables in-editor; marketing personalization variables
	// are derived from contact fields, not user-created here. The dialog re-emits
	// `create-variable` so the host page can persist it (api.transactional.emails.updateSchema).
	const showDataVariables = computed(() => variableType.value === 'data');
	const showVariableDialog = ref(false);
	// Prefill for the dialog when it opens from the subject's "Define <key>" hint.
	const variableDialogKey = ref('');
	const existingVariableKeys = computed(() => props.variables.map((v) => v.key));

	function openVariableDialog(key?: string) {
		variableDialogKey.value = key ?? '';
		showVariableDialog.value = true;
	}

	function handleVariableCreate(variable: CreatedVariable) {
		emit('create-variable', variable);
		showVariableDialog.value = false;
	}

	const showMandatoryUnsubscribeFooter = computed(
		() => props.config?.showMandatoryUnsubscribeFooter ?? false
	);
	const hideSubject = computed(() => props.config?.hideSubject ?? true);
	// Host-config allowlist for the insertable block palette. Threaded to the
	// floating sidebar, the block-picker popover, and the slash menu so a
	// constrained editor (e.g. transactional) can't insert blocks it disallows.
	// Undefined means "all blocks" (the default).
	const allowedBlockTypes = computed<BlockType[] | undefined>(() => props.config?.blockTypes);

	// ---------------------------------------------------------------------------
	// Composables
	// ---------------------------------------------------------------------------
	const handlers = useEmailBuilderHandlers();
	const acceptsImagePaste = computed(() => Boolean(handlers.uploadImage));

	// Linked blocks
	const linkedBlocks = useLinkedBlocks({ canvasBlocks, onTreeMutated: bumpBlocks });

	// Share the linked-block index with the canvas so both read one pass over the Blocks
	provide(LINKED_BLOCK_INDEX_KEY, linkedBlocks.index);

	// One fragment cache for the canvas previews, released with this editor
	provideBlockRenderCache();

	// Block selection
	const selection = useBuilderSelection({
		canvasBlocks,
		linkedBlocks,
		remoteMarks: () => props.remoteMarks,
	});
	const { blockState, activeBlock, selectedRootId } = selection;
	const {
		selectedBlockId,
		selectedBlock,
		blockElements,
		handleSelectBlock,
		clearSelection: clearBlockSelection,
	} = blockState;

	// Detaching a linked Block, after the user confirms
	const detach = useDetachConfirm({ linkedBlocks, selectedRootId });

	// Block CRUD (simplified: no TipTap cleanup callbacks)
	const blockManagement = useBlockManagement({
		canvasBlocks,
		selectedBlockId,
		theme,
		onTreeMutated: bumpBlocks,
	});

	// History. A composer's subject is a field of the message, not of the design:
	// recorded here, the design's Undo would take back a subject typed above it.
	const history = useHistory(canvasBlocks, formName, isCompose.value ? ref('') : formSubject, {
		blocksVersion,
	});

	// Brand kit: swatches for the colour pickers, the logo and footer Blocks, and
	// the "Apply brand kit" restyle (one undoable step).
	const brandKit = useBuilderBrandKit({
		brand: computed(() => props.config?.brand),
		theme,
		allowedBlockTypes,
		canvasBlocks,
		commitPendingHistory: () => history.commitPending(),
		isRootHeld: selection.isLockedRoot,
		selectedRootId,
		handleSelectBlock,
		clearSelection,
	});

	// Focus mode
	const { isFocusMode, toggleFocusMode, exitFocusMode, setupKeyboardShortcut } = useFocusMode();
	if (!isCompose.value) setupKeyboardShortcut();

	// Focus mode hint (auto-dismiss after 2.5s)
	const showFocusHint = ref(false);
	let focusHintTimer: ReturnType<typeof setTimeout> | undefined;

	watch(isFocusMode, (active) => {
		if (active) {
			showFocusHint.value = true;
			clearTimeout(focusHintTimer);
			focusHintTimer = setTimeout(() => {
				showFocusHint.value = false;
			}, 2500);
		} else {
			showFocusHint.value = false;
			clearTimeout(focusHintTimer);
		}
	});

	// Recent colors
	const { recentBackgroundColors, addRecentBackgroundColor } = useRecentColors();
	provide('recentColors', recentBackgroundColors);
	provide('addRecentColor', addRecentBackgroundColor);

	// Property writes, delete, duplicate, move and child commands on existing Blocks
	const blockCommands = useBuilderBlockCommands({
		canvasBlocks,
		theme,
		selection,
		linkedBlocks,
		blockManagement,
	});

	// Inline text editing
	const inlineEdit = useInlineTextEdit({
		activeBlock,
		onUpdate: blockCommands.handleBlockPropertyUpdate,
		onDeleteBlock: blockCommands.handleDeleteInlineEditedBlock,
		keepsPictures: Boolean(handlers.imageUrl),
	});
	const { inlineEditBlockId, inlineEditorRef, exitInlineEdit } = inlineEdit;

	// Undo and redo close an open inline editor first, its text recorded as part
	// of the edit they step over: left open, it would write that text back over
	// the restored state when it loses the focus.
	function stepHistory(step: () => void) {
		if (!inlineEditBlockId.value) return step();
		inlineEdit.syncInlineEdit();
		inlineEdit.dropInlineEdit();
		void nextTick(step);
	}
	const undo = () => stepHistory(history.undo);
	const redo = () => stepHistory(history.redo);

	/**
	 * Select the Block `blockId` (a root or a nested item) and scroll it into
	 * view, switching back from a preview to the canvas first. Hosts call it to
	 * point at a Block from outside the builder (the pre-send checks' "Show me").
	 * Returns false when no Block has that id.
	 */
	function selectBlock(blockId: string): boolean {
		const location = locateBlock(canvasBlocks.value, blockId);
		if (!location) return false;
		if (preview.previewMode.value !== 'edit') preview.togglePreviewMode();
		if (location.parent) selection.selectNestedItem(location.root.id, blockId);
		else handleSelectBlock(blockId);
		nextTick(() => {
			blockElements.value.get(location.root.id)?.scrollIntoView({
				behavior: prefersReducedMotion() ? 'auto' : 'smooth',
				block: 'nearest',
			});
		});
		return true;
	}

	// A host's explicit load, other people's edits, and the focus reported to them
	const { loadState, applyRemoteOps } = useBuilderCoediting({
		canvasBlocks,
		formName,
		formSubject,
		history,
		selection,
		inlineEditBlockId,
		clearSelection,
		remoteMarks: () => props.remoteMarks,
		emitCollabFocus: (focus) => emit('collab-focus', focus),
	});

	// Saved block picker
	const savedBlockPicker = useSavedBlockPicker({ canvasBlocks, selectedBlockId });

	// Save-as-reusable-block modal. Only the root-selected block is offered (the
	// composable persists a single top-level block via handlers.savedBlocks.save).
	const saveBlockModal = useSaveBlockModal({ selectedBlock });

	// Whether the host wired a savedBlocks.save handler — gates the toolbar button.
	const canSaveAsBlock = computed(() => Boolean(handlers.savedBlocks?.save));

	// Provide registerInlineEditor for CanvasBlock to forward inline editor refs
	provide('registerInlineEditor', (editorRef: { el: HTMLElement } | null) => {
		inlineEditorRef.value = editorRef;
	});

	// Wrap clearSelection to also exit inline edit
	function clearSelection() {
		exitInlineEdit();
		clearBlockSelection();
	}

	// Global shortcuts and their help sheet
	const { showShortcutsDialog } = useBuilderShortcuts({
		isInlineEditing: inlineEdit.isInlineEditing,
		isLinkDialogOpen: inlineEdit.showLinkDialog,
		// The selection is kept while a preview covers the canvas, and Delete must
		// not remove a block nobody can see.
		activeBlock: computed(() => (preview.previewMode.value === 'edit' ? activeBlock.value : null)),
		exitInlineEdit,
		undo,
		redo,
		moveBlock: blockCommands.handleMoveBlock,
		deleteActiveBlock: blockCommands.handleDeleteActiveBlock,
		duplicateActiveBlock: blockCommands.handleDuplicateActiveBlock,
	});

	// Slash commands — fetch saved blocks so they appear directly in the slash menu
	const { setSavedBlocks, setAllowedBlockTypes, setBrandBlocks } = useSlashCommands();

	// Keep the slash menu's insertable set in sync with the host config allowlist.
	watch(allowedBlockTypes, (types) => setAllowedBlockTypes(types), { immediate: true });
	watch(brandKit.insertableBrandBlocks, (kinds) => setBrandBlocks(kinds), { immediate: true });

	async function fetchSavedBlocksForSlashMenu() {
		if (!handlers.savedBlocks) return;
		try {
			const blocks = await handlers.savedBlocks.fetch();
			setSavedBlocks(blocks);
		} catch {
			// Fetch failed silently
		}
	}

	onMounted(() => {
		fetchSavedBlocksForSlashMenu();
	});

	// The rendered email and everything the previewer shows about it
	const preview = useBuilderPreview({
		canvasBlocks,
		blocksVersion,
		formSubject,
		theme,
		variableType,
		showMandatoryUnsubscribeFooter,
		senderAddress: computed(() => props.config?.senderAddress),
		showViewInBrowser: computed(() => props.config?.showViewInBrowser ?? false),
		plainTextOverride: computed(() => props.plainTextOverride),
		variables: computed(() => props.variables),
		previewText: computed(() => props.previewText),
		language: computed(() => props.language),
		assetBaseUrl: computed(() => props.config?.assetBaseUrl),
	});

	/**
	 * Show the preview, or the canvas again. The preview takes the canvas away,
	 * and an open inline editor with it, so its text is saved first. The preview
	 * waits for that change to settle: opened in the same tick it would render
	 * twice, and the second render would hide what the edit changed.
	 */
	function togglePreviewMode() {
		if (preview.previewMode.value !== 'edit' || !inlineEditBlockId.value) {
			preview.togglePreviewMode();
			return;
		}
		exitInlineEdit();
		void nextTick(() => {
			if (preview.previewMode.value === 'edit') preview.togglePreviewMode();
		});
	}

	// Sidebar, insert points, placeholder, inline editor and paste insertions
	const insertCommands = useBuilderInsertCommands({
		canvasBlocks,
		theme,
		selection,
		blockManagement,
		inlineEdit,
		handlers,
		handleSavedBlockSelect: savedBlockPicker.handleSavedBlockSelect,
		insertBrandBlocks: brandKit.insertBrandBlocks,
	});

	return {
		canvasBlocks,
		formName,
		formSubject,
		theme,
		showDataVariables,
		showVariableDialog,
		variableDialogKey,
		existingVariableKeys,
		openVariableDialog,
		handleVariableCreate,
		hideSubject,
		isCompose,
		acceptsImagePaste,
		allowedBlockTypes,
		...selection,
		selectedBlockId,
		...detach,
		...history,
		undo,
		redo,
		...brandKit,
		isFocusMode,
		toggleFocusMode,
		exitFocusMode,
		showFocusHint,
		...blockCommands,
		...inlineEdit,
		selectBlock,
		loadState,
		applyRemoteOps,
		...savedBlockPicker,
		...saveBlockModal,
		canSaveAsBlock,
		clearSelection,
		showShortcutsDialog,
		...preview,
		togglePreviewMode,
		...insertCommands,
	};
}
