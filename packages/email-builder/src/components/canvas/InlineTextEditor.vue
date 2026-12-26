<script setup lang="ts">
import { shallowRef, computed, inject, onMounted, onUnmounted, nextTick } from 'vue';
import {
	emailLinkColor,
	innerHeadingFont,
	sanitizeEditorHtml,
	type BlockFrame,
} from '@owlat/email-renderer';
import type {
	EditorBlock,
	EmailTheme,
	Variable,
	TextBlockContent,
	SlashCommand,
} from '../../types';
import { isHeadingBlock } from '../../utils/blocks';
import { EDITABLE_MARK } from '../../utils/canvasFragment';
import { showHostImages } from '../../utils/hostImages';
import { EmailBuilderHandlersKey } from '../../composables/useEmailBuilderHandlers';
import { useSlashCommands } from '../../composables/useSlashCommands';
import {
	menuPosition,
	removeTextRange,
	useVariableTrigger,
} from '../../composables/useVariableTrigger';
import { useEscapeLayer } from '@owlat/ui/composables/useEscapeLayer';
import { useRichText } from '@owlat/ui/composables/useRichText';
import { useTextClipboard } from '../../composables/useTextClipboard';
import { lockChips } from '../../utils/textClipboard';
import SlashCommandMenu, { orderSlashCommands, SLASH_MENU_ID } from './SlashCommandMenu.vue';
import VariablePickerMenu from './VariablePickerMenu.vue';
import RenderedText from './RenderedText.vue';
import { useBuilderI18n } from '../../i18n/useBuilderI18n';

const { t } = useBuilderI18n();

const props = defineProps<{
	block: EditorBlock;
	theme: Required<EmailTheme>;
	/** Where a nested Block sits. A root Block has none. */
	frame?: BlockFrame;
	variables?: Variable[];
}>();

const emit = defineEmits<{
	(e: 'exit'): void;
	(e: 'slash-command-select', command: SlashCommand): void;
	(e: 'insert-block-after'): void;
	(e: 'open-link-dialog'): void;
}>();

const editorEl = shallowRef<HTMLElement | null>(null);
const handlers = inject(EmailBuilderHandlersKey, null);
const wrapperEl = shallowRef<HTMLElement | null>(null);
let blurTimeout: ReturnType<typeof setTimeout> | null = null;

// Shared format primitives (Cmd+B/I/U). Slash commands, variable picker,
// link-dialog emission, and strikethrough remain local — they're specific
// to the campaign-builder context.
const richText = useRichText({ editorRef: editorEl });
const clipboard = useTextClipboard({
	editorEl,
	inlineOnly: () => isHeadingBlock(props.block),
});

// Slash commands
const slashCommands = useSlashCommands();
// A layer, not a branch of the editor's keydown: a host's Escape (a composer that
// leaves the field) may listen above the editor in the capture phase.
useEscapeLayer(slashCommands.isOpen, () => slashCommands.close());
// The menu's display order; Enter and Tab confirm against it, not the registry
// order, so they insert the highlighted row.
const orderedSlashCommands = computed(() =>
	orderSlashCommands(slashCommands.filteredCommands.value)
);

// One inline editor is active at a time, so a fixed id is unique on the page.
const VARIABLE_MENU_ID = 'eb-inline-variable-menu';
const variableMenuOpen = computed(
	() => variablePicker.open.value && variablePicker.filteredVariables.value.length > 0
);

function confirmSlashCommand(): SlashCommand | null {
	const cmd = orderedSlashCommands.value[slashCommands.state.selectedIndex] ?? null;
	slashCommands.close();
	return cmd;
}

// Track the position in text where "/" was typed
let slashStartOffset = -1;
let slashStartNode: Node | null = null;

// Variable picker ("{{" or "@")
const variablePicker = useVariableTrigger({
	variables: () => props.variables,
	wrapperEl,
});

function handleInput() {
	if (!editorEl.value) return;
	lockChips(editorEl.value);

	// Variable triggers take precedence, but only while the slash menu is closed.
	if (!slashCommands.isOpen.value && variablePicker.detect()) return;

	const selection = window.getSelection();
	if (!selection || selection.rangeCount === 0) return;

	const range = selection.getRangeAt(0);
	const node = range.startContainer;
	const offset = range.startOffset;

	if (node.nodeType !== Node.TEXT_NODE) {
		if (slashCommands.isOpen.value) slashCommands.close();
		return;
	}

	const text = node.textContent || '';
	const beforeCursor = text.slice(0, offset);

	// Check for "/" trigger (slash commands)
	const slashIdx = beforeCursor.lastIndexOf('/');

	if (slashIdx === -1) {
		if (slashCommands.isOpen.value) slashCommands.close();
		return;
	}

	// "/" must be at start or preceded by whitespace
	if (slashIdx > 0 && !/\s/.test(text[slashIdx - 1]!)) {
		if (slashCommands.isOpen.value) slashCommands.close();
		return;
	}

	const query = beforeCursor.slice(slashIdx + 1);

	if (!slashCommands.isOpen.value) {
		// Open the menu
		slashStartOffset = slashIdx;
		slashStartNode = node;
		slashCommands.open(menuPosition(wrapperEl.value));
	}

	slashCommands.updateQuery(query);
}

function cleanupSlashText() {
	if (slashStartNode !== null && slashStartOffset !== -1) {
		removeTextRange(slashStartNode, slashStartOffset);
	}
	slashStartOffset = -1;
	slashStartNode = null;
}

function handleSlashSelect(command: SlashCommand) {
	cleanupSlashText();
	slashCommands.close();
	emit('slash-command-select', command);
}

function handleBlur() {
	// Delay to allow toolbar/menu clicks to register
	blurTimeout = setTimeout(() => {
		if (slashCommands.isOpen.value) slashCommands.close();
		variablePicker.close();
		emit('exit');
	}, 150);
}

function handleFocus() {
	if (blurTimeout) {
		clearTimeout(blurTimeout);
		blurTimeout = null;
	}
}

function isCursorAtEnd(): boolean {
	const selection = window.getSelection();
	if (!selection || selection.rangeCount === 0 || !editorEl.value) return false;
	const range = selection.getRangeAt(0);
	if (!range.collapsed) return false;

	// Create a range from cursor to end of editor
	const testRange = document.createRange();
	testRange.setStart(range.endContainer, range.endOffset);
	testRange.setEnd(editorEl.value as Node, editorEl.value.childNodes.length);
	// If the remaining content is empty or only whitespace, cursor is at end
	const remaining = testRange.toString();
	return remaining.trim().length === 0;
}

function handleKeydown(event: KeyboardEvent) {
	const metaOrCtrl = event.metaKey || event.ctrlKey;

	// --- Variable picker navigation ---
	if (variablePicker.handleKeydown(event)) return;

	// --- Slash command navigation ---
	if (slashCommands.isOpen.value) {
		if (event.key === 'ArrowDown') {
			event.preventDefault();
			event.stopPropagation();
			slashCommands.selectNext();
			return;
		}
		if (event.key === 'ArrowUp') {
			event.preventDefault();
			event.stopPropagation();
			slashCommands.selectPrevious();
			return;
		}
		if (event.key === 'Enter') {
			event.preventDefault();
			event.stopPropagation();
			const cmd = confirmSlashCommand();
			if (cmd) {
				cleanupSlashText();
				emit('slash-command-select', cmd);
			}
			return;
		}
		if (event.key === 'Tab') {
			event.preventDefault();
			event.stopPropagation();
			const cmd = confirmSlashCommand();
			if (cmd) {
				cleanupSlashText();
				emit('slash-command-select', cmd);
			}
			return;
		}
	}

	// --- Formatting keyboard shortcuts ---
	if (metaOrCtrl && !event.shiftKey) {
		if (event.key === 'b') {
			event.preventDefault();
			richText.toggleBold();
			return;
		}
		if (event.key === 'i') {
			event.preventDefault();
			richText.toggleItalic();
			return;
		}
		if (event.key === 'u') {
			event.preventDefault();
			richText.toggleUnderline();
			return;
		}
		if (event.key === 'k') {
			event.preventDefault();
			emit('open-link-dialog');
			return;
		}
	}
	if (metaOrCtrl && event.shiftKey) {
		if (event.key === 's' || event.key === 'S') {
			event.preventDefault();
			document.execCommand('strikeThrough');
			return;
		}
	}

	// --- Enter at end of text → create new block ---
	if (event.key === 'Enter' && !event.shiftKey && !metaOrCtrl) {
		if (isCursorAtEnd()) {
			event.preventDefault();
			emit('insert-block-after');
			return;
		}
		// Otherwise, default contenteditable behavior (newline)
	}

	// --- Escape: exit inline edit ---
	if (event.key === 'Escape') {
		event.preventDefault();
		event.stopPropagation();
		emit('exit');
	}
}

// Initialize with block HTML content, sanitized before it enters the live
// contenteditable.
onMounted(() => {
	if (editorEl.value) {
		editorEl.value.innerHTML = showHostImages(
			sanitizeEditorHtml((props.block.content as TextBlockContent).html || ''),
			handlers?.imageUrl
		);
		nextTick(() => {
			editorEl.value?.focus();
			const selection = window.getSelection();
			if (selection && editorEl.value) {
				const range = document.createRange();
				range.selectNodeContents(editorEl.value);
				range.collapse(false);
				selection.removeAllRanges();
				selection.addRange(range);
			}
		});
	}
});

onUnmounted(() => {
	if (blurTimeout) {
		clearTimeout(blurTimeout);
	}
});

// Expose editor element for format commands
defineExpose({
	el: editorEl,
});
</script>

<template>
	<div ref="wrapperEl" class="relative z-[3]">
		<!-- Box and typography are inherited from the email's own HTML around it. -->
		<RenderedText :block="block" :theme="theme" :frame="frame" :html="EDITABLE_MARK">
			<div
				ref="editorEl"
				class="outline-none cursor-text min-h-[1lh]"
				data-inline-text
				:style="{
					'--eb-link-color': emailLinkColor(theme),
					'--eb-heading-font':
						innerHeadingFont(block.content as TextBlockContent, theme) ?? 'inherit',
				}"
				contenteditable="true"
				role="textbox"
				aria-multiline="true"
				:aria-label="t('builder.canvas.textEditor')"
				:aria-controls="
					slashCommands.isOpen.value
						? SLASH_MENU_ID
						: variableMenuOpen
							? VARIABLE_MENU_ID
							: undefined
				"
				:aria-activedescendant="
					slashCommands.isOpen.value && orderedSlashCommands.length > 0
						? `${SLASH_MENU_ID}-option-${slashCommands.state.selectedIndex}`
						: variableMenuOpen
							? `${VARIABLE_MENU_ID}-option-${variablePicker.selectedIndex.value}`
							: undefined
				"
				@blur="handleBlur"
				@focus="handleFocus"
				@keydown="handleKeydown"
				@input="handleInput"
				@copy="clipboard.onCopy"
				@cut="clipboard.onCopy"
				@paste="clipboard.onPaste"
			/>
		</RenderedText>
		<SlashCommandMenu
			v-if="slashCommands.isOpen.value"
			:commands="orderedSlashCommands"
			:selected-index="slashCommands.state.selectedIndex"
			:position="slashCommands.state.position"
			@select="handleSlashSelect"
		/>
		<VariablePickerMenu
			v-if="variableMenuOpen"
			:id="VARIABLE_MENU_ID"
			:variables="variablePicker.filteredVariables.value"
			:query="variablePicker.query.value"
			:selected-index="variablePicker.selectedIndex.value"
			:position="variablePicker.position.value"
			@select="variablePicker.select"
		/>
	</div>
</template>

<style>
/*
 * The text being edited is in the page, where the CSS reset removes paragraph
 * spacing and list markers. A mail client applies its browser defaults.
 */
[data-inline-text] :where(:not(.variable-tag, [data-variable])) {
	all: revert;
}
[data-inline-text] :is(h1, h2, h3, h4, h5, h6) {
	margin: 0;
	padding: 0;
	font-family: var(--eb-heading-font);
}
[data-inline-text] a {
	color: var(--eb-link-color);
}
</style>
