<script setup lang="ts">
/**
 * Postbox basic rich-text editor.
 *
 * `contenteditable` + Selection/Range plumbing shared with the campaign
 * builder via `useRichText` in @owlat/ui. Toolbar covers B / I / U, H1-H2,
 * bullet & ordered lists, blockquote, link. v-models raw HTML.
 *
 * For richer compositions (heroes, columns, tables, …) the composer's
 * "Designer" mode mounts the full @owlat/email-builder instead.
 *
 * The empty document is normalized to `<p><br></p>` so the cursor always
 * lives inside a real paragraph (avoids browser-quirky wrapping on first
 * keystroke).
 */

import { useRichText } from '@owlat/ui/composables/useRichText';
import { usePostboxEditorDocument } from '~/composables/postbox/usePostboxEditorDocument';
import { usePostboxGhostOverlay } from '~/composables/postbox/usePostboxGhostOverlay';
import { usePostboxRewriteController } from '~/composables/postbox/usePostboxRewriteController';
import { usePostboxFloatingFormatBar } from '~/composables/postbox/usePostboxFloatingFormatBar';
import {
	usePostboxInlineImages,
	type InlineImageSources,
} from '~/composables/postbox/usePostboxInlineImages';
import { usePostboxEmojiPicker } from '~/composables/postbox/usePostboxEmojiPicker';
import { usePostboxEditorInput } from '~/composables/postbox/usePostboxEditorInput';
import { usePostboxEditorSelectionSync } from '~/composables/postbox/usePostboxEditorSelectionSync';
import { matchAsciiSmiley } from '~/utils/postboxEmojiShortcodes';
import {
	usePostboxSnippetPicker,
	type EditorSnippet,
	type SnippetInsertOptions,
} from '~/composables/postbox/usePostboxSnippetPicker';
import type { Id } from '@owlat/api/dataModel';

export type { EditorSnippet };

const props = defineProps<{
	modelValue: string;
	placeholder?: string;
	/**
	 * Enable inline ghost-text autocomplete (Tab to accept). The parent passes
	 * `ai` flag AND the per-user "Writing suggestions" toggle. Off by default so
	 * the editor's other mount sites (e.g. signatures) never call out.
	 */
	suggestionsEnabled?: boolean;
	/** Bounded thread context for the completion prompt (untrusted data). */
	ghostThreadContext?: string;
	/**
	 * Enable the AI selection-rewrite pill (Shorter / Friendlier / …). Gated on
	 * the `ai` flag ONLY (unlike ghost text, no per-user toggle). Off by default.
	 */
	rewriteEnabled?: boolean;
	/** Mailbox whose voice profile personalizes rewrites (optional). */
	rewriteMailboxId?: Id<'mailboxes'>;
	/**
	 * Show the classic persistent formatting toolbar bolted to the top of the
	 * editor. Default (false) is the Apple-minimal mode: the toolbar is hidden
	 * and a floating format bar appears above a non-empty text selection instead.
	 * Keyboard shortcuts work in both modes.
	 */
	persistentToolbar?: boolean;
	/**
	 * Enable pasting/dropping images INTO the body as inline (cid-embedded)
	 * images. The parent supplies `embedImage` (downscale + upload → contentId +
	 * preview URL); off by default so the signature editor never embeds.
	 */
	inlineImagesEnabled?: boolean;
	/** Upload an image and return the contentId + ephemeral preview URL to insert. */
	embedImage?: (file: File) => Promise<{ contentId: string; previewUrl: string } | null>;
	/** Called with the contentId of an inline image removed from the body. */
	onRemoveEmbeddedImage?: (contentId: string) => void;
	/**
	 * Display URLs of the inline images already on the draft, by Content-ID. The
	 * saved body keeps no src for them, so a reopened draft shows them from here.
	 */
	inlineImageSources?: InlineImageSources;
	/** Enable the `:shortcode:` emoji picker + ASCII-smiley conversion (opt-in). */
	emojiShortcodesEnabled?: boolean;
	/**
	 * Saved replies offered by the `;` trigger. Empty/undefined disables it
	 * (the editor's other mount sites don't wire replies, so `;` stays literal).
	 */
	snippets?: EditorSnippet[];
	/** What a reply's variables resolve from at insert time, and what follows an insert. */
	snippetInsert?: SnippetInsertOptions;
}>();

const emit = defineEmits<{
	(e: 'update:modelValue', value: string): void;
}>();

const { t } = useI18n();

// A contenteditable div is not labelable and its "placeholder" is a sibling
// <div>: nothing names the textbox unless this does. A caller's placeholder
// ("Your signature…") names it better than the fallback, so it wins.
const editorLabel = computed(
	() => props.placeholder ?? t('components.postbox.postboxBasicEditor.label')
);

const editorRef = ref<HTMLDivElement | null>(null);
const surfaceRef = ref<HTMLDivElement | null>(null);

// Document lifecycle (empty/marks state, scaffold, modelValue mirroring) lives in
// a composable so this component stays under the file-size ratchet.
const { isEmpty, activeMarks, syncActiveMarks, emitContent } = usePostboxEditorDocument({
	editorRef,
	modelValue: () => props.modelValue,
	// `richText` is defined just below; the getter defers the read past its TDZ.
	readActiveMarks: () => richText.readActiveMarks(),
	emit: (value) => emit('update:modelValue', value),
	// The stored body has no src for an inline image; put one back.
	onWritten: () => inlineImages.fillSources(),
});

const richText = useRichText({
	editorRef,
	onChange: () => emitContent(),
	// Notion-style markdown typing shortcuts are a Postbox-only affordance.
	patternShortcuts: true,
	// ASCII-smiley conversion on space (`:)` -> 🙂) rides the shared one-shot-undo
	// plumbing; only active when the emoji shortcodes affordance is opted in.
	asciiReplace: (before) => {
		if (props.emojiShortcodesEnabled !== true) return null;
		const m = matchAsciiSmiley(before);
		return m ? { spanLen: m.ascii.length, replacement: m.char, literal: m.ascii } : null;
	},
});

const {
	toggleBold,
	toggleItalic,
	toggleUnderline,
	toggleHeading,
	toggleBlockquote,
	toggleList,
	setLink,
	pasteAsPlainText,
	handleFormatKeydown,
	handleBeforeInput,
	handleShortcutUndoKeydown,
	resetShortcutUndo,
} = richText;

// The editor input path must NEVER await the network: `onInput` only emits and
// arms the debounce timer; the completion resolves (or is dropped) out of band.
function onInput() {
	emitContent();
	snippetPicker.update();
	// While the snippet picker is open the caret sits in a ";token" run; don't
	// also fire ghost-text requests over it.
	if (!snippetPicker.open.value) scheduleGhost();
	emoji.refresh(); // re-evaluate the `:shortcode:` trigger at the caret
	// Typing invalidates any pending/previewed rewrite anchored to old text.
	rewriteCtl.invalidateOnEdit();
	// An edit may have removed an inline image — drop its pending part.
	inlineImages.reconcile();
}

// ── Inline ghost-text autocomplete ─────────────────────────────────────
// A muted suggestion at the caret, requested after a typing pause and accepted
// with Tab. The caret sampling + overlay placement live in the composable (so
// this component stays under the file-size ratchet); the overlay is a
// non-editable sibling of the contenteditable — NEVER part of the DOM the draft
// serializes from, so an un-accepted ghost can't leak into the sent message.
const {
	ghost,
	ghostStyle,
	schedule: scheduleGhost,
} = usePostboxGhostOverlay({
	editorRef,
	surfaceRef,
	enabled: () => props.suggestionsEnabled === true,
	threadContext: () => props.ghostThreadContext ?? '',
	emitContent,
});

// ── Saved-reply `;` trigger ─────────────────────────────────────────────
// Typing `;` at the start of a line (or after whitespace) opens a compact
// saved-reply picker. All of the trigger/positioning/keyboard/insert wiring
// lives in the controller composable (mirroring the ghost-text and rewrite
// seams); the editor just hands it refs + input hooks.

const snippetPicker = usePostboxSnippetPicker({
	editorRef,
	snippets: () => props.snippets,
	insertOptions: () => props.snippetInsert,
	emitContent,
});

// ── AI selection rewrite (Shorter / Friendlier / … / Translate) ─────────
// A tiny floating pill over a >=3-word selection offers one-tap rewrites; the
// result is shown as an original-vs-rewritten preview the user must Apply. The
// whole lifecycle (placement, saved range, Apply/Discard/Undo) lives in the
// controller composable; the editor just wires its refs + input hooks to it.

const rewriteCtl = usePostboxRewriteController({
	editorRef,
	surfaceRef,
	richText,
	enabled: () => props.rewriteEnabled === true,
	// The standalone pill only shows in the classic persistent-toolbar mode. In
	// the default floating mode the AI actions render inside the combined format
	// bar (see `showAiActions` below), so the pill stays suppressed.
	pillEnabled: () => props.persistentToolbar === true,
	mailboxId: () => props.rewriteMailboxId,
	emitContent,
});

// Whether the combined floating bar should render the AI rewrite actions: only
// in floating mode, when the rewrite feature is on and the selection is eligible.
const showAiActions = computed(
	() =>
		props.persistentToolbar !== true && props.rewriteEnabled === true && rewriteCtl.eligible.value
);

// ── Floating format bar (minimal mode) ──────────────────────────────────
// Above a non-empty selection inside the editor; flips below near the top,
// clamped to the surface, hidden on scroll/blur/collapse. Never steals focus
// (the bar container uses `mousedown.prevent`). The placement math + scroll-hide
// live in the composable so this component stays under the file-size ratchet.
const {
	formatBarStyle,
	formatBarRef,
	refresh: refreshFormatBar,
	hide: hideFormatBar,
} = usePostboxFloatingFormatBar({
	editorRef,
	surfaceRef,
	enabled: () => props.persistentToolbar !== true,
});

// ── Inline images (paste / drop into the body) ─────────────────────────────
// Insert-at-caret, reconcile-on-delete, and the paste/drop handling live in the
// composable so this component stays under the file-size ratchet.
const inlineImages = usePostboxInlineImages({
	editorRef,
	enabled: () => props.inlineImagesEnabled === true,
	embedImage: () => props.embedImage,
	onRemoveEmbeddedImage: () => props.onRemoveEmbeddedImage,
	emitContent,
	sources: () => props.inlineImageSources,
});

// `:shortcode:` emoji picker; logic in composable. The sibling ASCII-smiley
// conversion rides `useRichText`'s `asciiReplace` (shared one-shot-undo), above.
const emoji = usePostboxEmojiPicker({
	editorRef,
	enabled: () => props.emojiShortcodesEnabled === true,
	replaceSelection: richText.replaceSelection,
	emitContent,
});

// One linear keyboard/beforeinput pathway multiplexed across the emoji picker,
// ghost text, the AI rewrite pill, the shared undo, and format shortcuts.
const { onBeforeInput, onKeydown: baseOnKeydown } = usePostboxEditorInput({
	handleBeforeInput,
	handleShortcutUndoKeydown,
	handleFormatKeydown,
	emitContent,
	emoji,
	ghost,
	rewrite: rewriteCtl,
});

function onKeydown(event: KeyboardEvent) {
	// The snippet picker owns navigation keys while it's open; otherwise the key
	// event flows to the multiplexed editor-input pathway (emoji / ghost / rewrite
	// / format shortcuts).
	if (snippetPicker.handleKeydown(event)) return;
	baseOnKeydown(event);
}

function onPaste(event: ClipboardEvent) {
	// When the clipboard carries images and inline embedding is on, the composable
	// consumes the event; otherwise fall back to the plain-text paste path.
	if (inlineImages.handlePaste(event)) return;
	pasteAsPlainText(event);
}

function onDrop(event: DragEvent) {
	// Image drops embed inline; non-image drops fall through to the composer's
	// drop-to-attach handler.
	inlineImages.handleDrop(event);
}

// Blur, focus-out and caret moves re-place or dismiss every caret-anchored overlay.
const { onBlur, onFormatBarFocusOut } = usePostboxEditorSelectionSync({
	editorRef,
	formatBarRef,
	emitContent,
	getSelection: () => richText.getSelection(),
	resetShortcutUndo,
	syncActiveMarks,
	refreshFormatBar,
	hideFormatBar,
	ghost,
	emoji,
	snippetPicker,
	rewrite: rewriteCtl,
});

function focusEditor() {
	editorRef.value?.focus();
}

// Toolbar buttons must not steal focus from the editor — `mousedown.prevent`
// in the template handles that. Define guarded handlers that re-focus first.
function withFocus(fn: () => void | Promise<void>) {
	return () => {
		focusEditor();
		void fn();
	};
}

// A reply picked, or speech dictated, outside the text goes in at the caret.
const { insertAtCaret: insertSnippet, insertTextAtCaret: insertText } = snippetPicker;
defineExpose({ focus: focusEditor, insertSnippet, insertText });
</script>

<template>
	<div class="flex flex-col h-full">
		<!-- Classic persistent toolbar: only when the user opts back in via "Aa". -->
		<PostboxEditorToolbar
			v-if="persistentToolbar"
			:active-marks="activeMarks"
			@bold="withFocus(toggleBold)()"
			@italic="withFocus(toggleItalic)()"
			@underline="withFocus(toggleUnderline)()"
			@heading="(level) => withFocus(() => toggleHeading(level))()"
			@list="(ordered) => withFocus(() => toggleList(ordered))()"
			@blockquote="withFocus(toggleBlockquote)()"
			@link="withFocus(setLink)()"
		/>
		<div ref="surfaceRef" class="flex-1 overflow-auto relative">
			<div
				ref="editorRef"
				role="textbox"
				:aria-label="editorLabel"
				aria-multiline="true"
				contenteditable="true"
				spellcheck="true"
				class="postbox-basic-editor outline-none p-3 min-h-full"
				v-bind="snippetPicker.list.value?.fieldAttrs ?? emoji.list.value?.fieldAttrs"
				@beforeinput="onBeforeInput"
				@input="onInput"
				@keydown="onKeydown"
				@paste="onPaste"
				@drop="onDrop"
				@blur="onBlur"
			/>
			<div
				v-if="isEmpty"
				aria-hidden="true"
				class="absolute top-3 left-3 text-text-tertiary text-sm pointer-coarse:text-base pointer-events-none select-none"
			>
				{{ placeholder ?? t('components.postbox.postboxBasicEditor.placeholder') }}
			</div>
			<!--
				Ghost text: non-editable, positioned at the caret. Lives OUTSIDE the
				contenteditable so it can never be serialized into the draft; aria-hidden
				because it's advisory chrome, not committed content.
			-->
			<div
				v-if="ghost.ghost.value && ghostStyle"
				class="postbox-ghost-text pointer-events-none absolute whitespace-pre select-none"
				:style="ghostStyle"
				aria-hidden="true"
			>
				{{ ghost.ghost.value }}
			</div>
			<PostboxEmojiPicker
				v-if="emojiShortcodesEnabled && emoji.open.value"
				:ref="emoji.bindList"
				:items="emoji.items.value"
				:anchor="emoji.anchor.value"
				:field="editorRef"
				@select="emoji.insert"
				@dismiss="emoji.close"
			/>
			<!--
				Floating format bar (minimal mode): above the current selection. When
				the AI rewrite pill would also show it merges in here as ONE combined
				bar (format left, AI right) instead of a second stacked popover.
			-->
			<PostboxFloatingFormatBar
				v-if="!persistentToolbar"
				ref="formatBarRef"
				:bar-style="formatBarStyle"
				:active-marks="activeMarks"
				:show-ai-actions="showAiActions"
				:ai-loading="rewriteCtl.rewrite.isLoading()"
				:ai-active-intent="rewriteCtl.rewrite.activeIntent.value"
				:ai-languages="rewriteCtl.languages.value"
				@bold="withFocus(toggleBold)()"
				@italic="withFocus(toggleItalic)()"
				@underline="withFocus(toggleUnderline)()"
				@heading="(level) => withFocus(() => toggleHeading(level))()"
				@list="(ordered) => withFocus(() => toggleList(ordered))()"
				@blockquote="withFocus(toggleBlockquote)()"
				@link="withFocus(setLink)()"
				@ai-select="rewriteCtl.onSelect"
				@focusout="onFormatBarFocusOut"
			/>
			<!-- Saved-reply `;` dropdown + the prompt-on-insert dialog behind it. -->
			<PostboxSnippetSurface :picker="snippetPicker" :field="editorRef" />
			<!-- AI rewrite pill + preview + undo affordance (all flag-gated). -->
			<PostboxRewriteLayer v-if="rewriteEnabled" :controller="rewriteCtl" />
		</div>
	</div>
</template>

<style scoped>
.postbox-basic-editor {
	/* The type token, so the Text size setting reaches the body like its placeholder. */
	font-size: var(--text-sm);
	line-height: 1.55;
	color: var(--color-text-primary, #1a1a1a);
}
.postbox-basic-editor :deep(h1) {
	font-size: 1.5rem;
	font-weight: 600;
	margin: 0.5em 0 0.3em;
}
.postbox-basic-editor :deep(h2) {
	font-size: 1.25rem;
	font-weight: 600;
	margin: 0.5em 0 0.3em;
}
.postbox-basic-editor :deep(p) {
	margin: 0 0 0.6em;
}
.postbox-basic-editor :deep(ul) {
	list-style: disc;
	padding-left: 1.5em;
	margin: 0 0 0.6em;
}
.postbox-basic-editor :deep(ol) {
	list-style: decimal;
	padding-left: 1.5em;
	margin: 0 0 0.6em;
}
.postbox-basic-editor :deep(blockquote) {
	border-left: 3px solid var(--color-border-subtle, #ddd);
	padding-left: 0.75em;
	/* Over the grey a quoted mail is sent with, which is too dark in dark mode. */
	color: var(--color-text-secondary, #555) !important;
	margin: 0 0 0.6em;
}
.postbox-basic-editor :deep(a) {
	color: var(--color-brand, #0a6cdd);
	text-decoration: underline;
}
.postbox-basic-editor :deep(img) {
	max-width: 100%;
	height: auto;
	border-radius: 4px;
	margin: 0.25em 0;
}
.postbox-basic-editor :deep(code) {
	font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
	font-size: 0.9em;
	/* `--color-bg-subtle` is not a token — the fallback painted light gray in
	   dark mode too. `-surface` is the real one, and it themes. */
	background: var(--color-bg-surface, #f2f2f2);
	border: 1px solid var(--color-border-subtle, #e0e0e0);
	border-radius: 3px;
	padding: 0.1em 0.3em;
}
/*
 * In dark mode, a quoted mail or signature that brings colours of its own lies on
 * light paper, as it goes out: its colours were chosen for a light page. A class
 * or attribute would be sent with the HTML. So would a `background-color`, which
 * Chrome copies onto text joined with the line above, so the paper is a gradient.
 * The values are the light theme's.
 */
.dark
	.postbox-basic-editor
	> :deep(
		:is(
			[style*='color']:not(blockquote),
			[style*='background'],
			[bgcolor],
			:has([style*='color']:not(blockquote), [style*='background'], [bgcolor])
		)
	) {
	--color-text-primary: #171717;
	--color-text-secondary: #525252;
	--color-brand: #b86b4d;
	--color-border-subtle: #f0f0f0;
	--color-bg-surface: #f4f4f4;
	color: var(--color-text-primary);
	background-image: linear-gradient(#fcfcfc, #fcfcfc);
	box-shadow: 0 0 0 0.375rem #fcfcfc;
}
.postbox-ghost-text {
	font-size: var(--text-sm);
	line-height: 1.55;
	color: var(--color-text-tertiary, #9aa0a6);
	opacity: 0.75;
}
/* Below 16px a mobile browser zooms the page when the field takes focus (as .input-bare). */
@media (pointer: coarse) {
	.postbox-basic-editor,
	.postbox-ghost-text {
		font-size: 16px;
	}
}
</style>
