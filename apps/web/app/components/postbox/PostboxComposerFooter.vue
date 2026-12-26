<script setup lang="ts">
/**
 * The composer's footer: Send, then what the composer target allows beside it
 * (`capabilities`, from `utils/composerTarget`). A mailbox draft gets the
 * paperclip, scheduling, the reply reminder, the signature picker, "Preview as
 * sent" and the editor modes; a Team inbox reply gets Send, the pre-send checks
 * and its own ⋯ items (the `menu` slot). Props only a mailbox draft uses are
 * optional.
 *
 * A reply's Send is a split button (`sendActions`): Send does what the "after
 * replying" setting says, its menu offers both ways (PostboxComposerSendButton).
 *
 * Slots: `send-hint` (beside Send), `menu` (first in ⋯, receives `close`),
 * `notes` (under the pre-send checks). Both composers pass `savedReplies`, which
 * puts the saved-reply picker beside the paperclip, and `dictationTarget`, the
 * microphone beside it.
 */
import type { Id } from '@owlat/api/dataModel';
import type { EditorBlock } from '@owlat/email-builder';
import type { ComposerMode } from '~/composables/postbox/usePostboxCompose';
import type { ComposerTargetCapabilities } from '~/utils/composerTarget';
import type { ComposerSavedReplies } from '~/composables/useComposerSavedReplyPicker';
import type { InlineImageSources } from '~/composables/postbox/usePostboxInlineImages';
import SavedReplyComposerTools from '~/components/savedReply/SavedReplyComposerTools.vue';
import DictationButton from '~/components/DictationButton.vue';
import type { PreflightFinding } from '~/utils/postboxPreflight';
import type { DictationTarget } from '~/utils/dictation';
import { usePostboxInsertAvailability } from '~/composables/postbox/usePostboxInsertAvailability';
import type { ComposerSendActions, PostboxAfterReply } from '~/utils/postboxAfterReply';
import { POSTBOX_SEND_AND_LABELS } from '~/utils/postboxAfterReply';
import PostboxComposerSendButton from './PostboxComposerSendButton.vue';
import {
	CalendarCheckIcon,
	ClockIcon,
	PaperPlaneIcon,
	PaperclipIcon,
	PencilIcon,
	ScanEyeIcon,
	SparklesIcon,
	TrashIcon,
	type IconComponent,
} from '@coolicons/vue';

const props = defineProps<{
	/** What the composer's target allows; hides the controls it cannot use. */
	capabilities: ComposerTargetCapabilities;
	canSend: boolean;
	sending: boolean;
	/** Send's own label (who holds it, a target's wording); spins while `sending`. */
	sendLabel?: string;
	/** Send's icon when not sending. Default `PaperPlaneIcon`. */
	sendIcon?: IconComponent;
	/** The ⋯ menu's accessible name, when the target words it ("More for this reply"). */
	menuLabel?: string;
	isUploading?: boolean;
	isScheduled?: boolean;
	sendShortcutHint?: string;
	scheduleShortcutHint?: string;
	/** A reply's two ways to send (keep in Inbox / mark done); unset is a plain Send. */
	sendActions?: ComposerSendActions;
	showSignaturePicker?: boolean;
	signatures?: { _id: Id<'mailSignatures'>; name: string }[];
	activeSignatureId?: Id<'mailSignatures'> | null;
	composerMode?: ComposerMode;
	/** A reopened draft's body has not loaded: mode and signature wait for it. */
	bodyPending?: boolean;
	/** Live subject + blocks, for the read-only "Preview as sent" dialog below. */
	subject?: string;
	bodyBlocks?: EditorBlock[];
	/** The URLs the editor shows pasted images from; the preview shows them too. */
	inlineImageSources?: InlineImageSources;
	persistentToolbar?: boolean;
	/** Deterministic pre-send findings (plan idea 6); empty means nothing to say. */
	preflight?: PreflightFinding[];
	/** The save state, or what stands in its place (gaps left, asks covered). */
	lastSavedLabel: string;
	/** The identity Send goes out as — named beside the button ("Send · as Support"). */
	sendAs?: { mailboxId: string; label: string } | null;
	/** The body carries a quoted original ("Show quoted text" unfolds it). */
	hasQuote?: boolean;
	quoteFolded?: boolean;
	/** Coach and Revise are available (AI on) — listed in ⋯. */
	advisoryAvailable?: boolean;
	advisoryOpen?: boolean;
	/** The composer's saved replies (picker button, "Save as reply"). */
	savedReplies?: ComposerSavedReplies;
	/** Where dictation writes: the body field, or nothing while it can't be written. */
	dictationTarget?: DictationTarget | null;
}>();

const followUpRemindAt = defineModel<number | null>('followUpRemindAt', {
	default: null,
});
/**
 * The live body: read by "Preview as sent", written by "Insert availability"
 * (which adds the sender's open times above the signature and the quote).
 */
const bodyHtml = defineModel<string>('bodyHtml', { default: '' });

const emit = defineEmits<{
	/** `action`: a Send menu entry's explicit choice; the button sends none. */
	(e: 'send', action?: PostboxAfterReply): void;
	(e: 'schedule'): void;
	(e: 'add-files', files: File[]): void;
	(e: 'signature-change', event: Event): void;
	(e: 'toggle-toolbar'): void;
	(e: 'switch-mode', mode: ComposerMode): void;
	(e: 'toggle-quote'): void;
	(e: 'toggle-advisory'): void;
	(e: 'discard'): void;
}>();

const { t } = useI18n();

const availability = usePostboxInsertAvailability(bodyHtml);
// The rich body's tools (Preview as sent, editor mode, toolbar) and the draft
// row's own Discard only exist where the target writes an HTML draft row.
const richBody = computed(() => props.capabilities.body === 'html');
const draftRow = computed(() => props.capabilities.persistence === 'autosave');

// Name the inbox beside the Send button, so it is never a guess whose name a
// reply goes out under. The short inbox name (the chip's) when known, else the
// label. Beside, not on: a long name inside the button wrapped it onto two
// lines in the narrow floating composer.
const { byId: inboxById } = useInboxes();
const sendAsName = computed(() => {
	const identity = props.sendAs;
	if (!identity || !props.capabilities.sendAs) return null;
	return inboxById.value.get(identity.mailboxId as Id<'mailboxes'>)?.name ?? identity.label ?? null;
});

// While an upload is in flight the Send button is disabled (canSend is false);
// explain the wait in its tooltip instead of showing the keyboard hint. A
// reply's Send says what it does with the conversation.
const sendTitle = computed(() => {
	if (props.isUploading) return t('components.postbox.postboxComposerFooter.uploadingTitle');
	const actions = props.sendActions;
	if (!actions) return props.sendShortcutHint;
	return `${t(POSTBOX_SEND_AND_LABELS[actions.primary])} (${actions.chords[actions.primary]})`;
});

// The file input lives here alongside the attach button that triggers it; the
// selected files are emitted to the composer, which owns the upload state. On
// desktop the attach button opens the native OS picker instead of the hidden
// input, but the same files flow to the same upload path.
const fileInput = ref<HTMLInputElement | null>(null);
const { isDesktop, pickNativeFiles } = useNativeFilePicker();

// The follow-up toggle sits inside the ⋯ panel, but the picker dialog it opens
// is rendered here, outside the panel: the panel is `v-if`-ed and closes on the
// first click outside it — which includes clicks inside the teleported dialog —
// so a dialog owned by the slot would be unmounted mid-interaction.
const followUpPickerOpen = ref(false);
// Same reason as followUpPickerOpen: the ⋯ panel unmounts on the first click
// outside it, so the preview dialog it opens is rendered as its sibling below.
const previewOpen = ref(false);

async function onAttachClick() {
	if (isDesktop.value) {
		const files = await pickNativeFiles({
			title: t('components.postbox.postboxComposerFooter.attachFiles'),
			multiple: true,
		});
		if (files.length > 0) emit('add-files', files);
		return;
	}
	fileInput.value?.click();
}

// Copy the files out before resetting the input: `input.files` is a live
// list that Chrome empties when the value is reset, and the composer reads it
// only after awaiting the draft row.
function onPickFiles(event: Event) {
	const target = event.target as HTMLInputElement;
	const files = Array.from(target.files ?? []);
	target.value = '';
	if (files.length > 0) emit('add-files', files);
}
</script>

<template>
	<footer class="px-3 py-2 border-t border-border-subtle flex flex-col gap-1.5">
		<!-- Send, attach, schedule, the follow-up chip, ⋯ and the save state on
		     one row. It does not fit a phone (or the narrowest split
		     column) beside "Show quoted text" and the status: the status group
		     wraps to its own line, right-aligned, instead of the buttons painting
		     over it. Coach/Revise and Discard live in ⋯. -->
		<div
			class="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 min-w-0"
			data-testid="composer-footer-row"
		>
			<!-- Wraps: Send plus up to seven 44px icon buttons on a coarse pointer
			     are wider than a phone. -->
			<div class="flex flex-wrap items-center gap-2 min-w-0">
				<PostboxComposerSendButton
					:disabled="!canSend || sending || isScheduled"
					:sending="sending"
					:title="sendTitle"
					:label="sendLabel"
					:icon="sendIcon"
					:actions="sendActions"
					@send="(action) => emit('send', action)"
				/>
				<slot name="send-hint" />
				<span
					v-if="sendAsName"
					class="min-w-0 truncate text-xs text-text-tertiary"
					:title="t('components.postbox.postboxComposerFooter.sendAs', { name: sendAsName })"
					data-testid="postbox-send-as"
					>{{ t('components.postbox.postboxComposerFooter.sendAs', { name: sendAsName }) }}</span
				>
				<!-- The composer uploads its own files only onto a draft row; a team
				     reply's files go through the host's panel under the editor. -->
				<template v-if="capabilities.attachments === 'draft'">
					<UiTooltip :text="t('components.postbox.postboxComposerFooter.attachFiles')">
						<UiButton
							variant="ghost"
							type="button"
							class="shrink-0"
							:aria-label="t('components.postbox.postboxComposerFooter.attachFiles')"
							@click="onAttachClick"
						>
							<PaperclipIcon class="w-4 h-4" />
						</UiButton>
					</UiTooltip>
					<!-- A proxy for the paperclip button above, opened by `.click()` and
				     never seen or tabbed to. Out of the accessibility tree explicitly:
				     `class="hidden"` is a stylesheet away from being an unlabelled,
				     focusable file field a screen reader would announce. -->
					<input
						ref="fileInput"
						type="file"
						multiple
						class="hidden"
						aria-hidden="true"
						tabindex="-1"
						@change="onPickFiles"
					/>
				</template>
				<SavedReplyComposerTools v-if="savedReplies" :api="savedReplies" />
				<DictationButton :target="dictationTarget" :disabled="isScheduled || bodyPending" />
				<!-- Schedule and the follow-up chip sit on the row itself. -->
				<UiTooltip v-if="capabilities.schedule" :text="scheduleShortcutHint">
					<UiButton
						variant="ghost"
						type="button"
						class="shrink-0"
						:aria-label="t('components.postbox.postboxComposerFooter.scheduleSend')"
						:disabled="!canSend || sending || isScheduled"
						data-testid="composer-schedule"
						@click="emit('schedule')"
					>
						<ClockIcon class="w-4 h-4" />
					</UiButton>
				</UiTooltip>
				<PostboxComposerFollowUp
					v-if="capabilities.replyReminder"
					v-model:remind-at="followUpRemindAt"
					v-model:picker-open="followUpPickerOpen"
					:disabled="isScheduled"
				/>
				<!-- Secondary controls collapse behind ⋯ to keep the footer
			     lean; the schedule shortcut (Cmd/Ctrl+Shift+Enter) still works. -->
				<PostboxOverflowMenu
					:label="menuLabel ?? t('components.postbox.postboxComposerFooter.moreOptions')"
					align="left"
					direction="up"
				>
					<template #default="{ close }">
						<slot name="menu" :close="close" />
						<label
							v-if="showSignaturePicker && capabilities.signatures"
							class="flex items-center gap-2 px-3 py-1.5 text-sm text-text-secondary"
						>
							<PencilIcon class="w-4 h-4 text-text-tertiary" />
							<span>{{ t('components.postbox.postboxComposerFooter.signature') }}</span>
							<select
								:value="activeSignatureId ?? ''"
								:disabled="bodyPending || isScheduled"
								class="input input-sm ml-auto w-auto"
								:aria-label="t('components.postbox.postboxComposerFooter.signature')"
								@change="emit('signature-change', $event)"
							>
								<option value="">{{ t('common.none') }}</option>
								<option v-for="sig in signatures ?? []" :key="sig._id" :value="sig._id">
									{{ sig.name }}
								</option>
							</select>
						</label>
						<template v-if="richBody">
							<div class="border-t border-border-subtle my-1" />
							<!-- Plan idea 14: the HTML, the REAL text/plain alternative and a
						     dark rendering, from the same builder the send path uses. -->
							<button
								type="button"
								role="menuitem"
								class="w-full flex items-center gap-2 px-3 py-1.5 text-sm text-left hover:bg-bg-surface"
								@click="
									previewOpen = true;
									close();
								"
							>
								<ScanEyeIcon class="w-4 h-4 text-text-tertiary" />
								{{ t('components.postbox.postboxComposerFooter.previewAsSent') }}
							</button>
							<!-- The booking page's next open times and link, into the body. -->
							<button
								v-if="availability.isAvailable.value && composerMode !== 'full'"
								type="button"
								role="menuitem"
								class="w-full flex items-center gap-2 px-3 py-1.5 text-sm text-left hover:bg-bg-surface disabled:opacity-50"
								:disabled="bodyPending || isScheduled || availability.isInserting.value"
								data-testid="composer-insert-availability"
								@click="
									availability.insertAvailability();
									close();
								"
							>
								<CalendarCheckIcon class="w-4 h-4 text-text-tertiary" />
								{{ t('components.postbox.postboxInsertAvailability.menuItem') }}
							</button>
						</template>
						<!-- Coach and Revise leave the editor's way and wait here;
						     Discard has no title bar to live in. -->
						<button
							v-if="advisoryAvailable"
							type="button"
							role="menuitem"
							class="w-full flex items-center gap-2 px-3 py-1.5 text-sm text-left hover:bg-bg-surface"
							:aria-pressed="advisoryOpen"
							data-testid="composer-toggle-advisory"
							@click="
								emit('toggle-advisory');
								close();
							"
						>
							<SparklesIcon class="w-4 h-4 text-text-tertiary" />
							{{
								advisoryOpen
									? t('components.postbox.postboxComposerFooter.hideCoach')
									: t('components.postbox.postboxComposerFooter.showCoach')
							}}
						</button>
						<button
							v-if="draftRow"
							type="button"
							role="menuitem"
							class="w-full flex items-center gap-2 px-3 py-1.5 text-sm text-left text-error hover:bg-error/10"
							data-testid="composer-discard"
							@click="
								emit('discard');
								close();
							"
						>
							<TrashIcon class="w-4 h-4" />
							{{ t('components.postbox.postboxComposerFooter.discardDraft') }}
						</button>
						<template v-if="richBody">
							<div class="border-t border-border-subtle my-1" />
							<div class="px-3 py-1.5">
								<PostboxComposerModeControls
									:mode="composerMode ?? 'simple'"
									:persistent-toolbar="persistentToolbar"
									:switch-disabled="bodyPending"
									@toggle-toolbar="emit('toggle-toolbar')"
									@switch-mode="
										emit('switch-mode', $event);
										close();
									"
								/>
							</div>
						</template>
					</template>
				</PostboxOverflowMenu>
				<!-- Deliberately a sibling of the ⋯ menu, not slot content: the dialog
			     must survive the panel closing (see followUpPickerOpen above). -->
				<!-- Plan idea 14: read-only, derived from the send path's own builder. -->
				<PostboxPreviewAsSent
					v-if="richBody"
					:open="previewOpen"
					:subject="subject ?? ''"
					:body-html="bodyHtml"
					:body-blocks="bodyBlocks ?? []"
					:composer-mode="composerMode ?? 'simple'"
					:inline-image-sources="inlineImageSources"
					@update:open="previewOpen = $event"
				/>
				<PostboxFollowUpDialog
					v-if="capabilities.replyReminder"
					:open="followUpPickerOpen"
					@update:open="followUpPickerOpen = $event"
					@confirm="(ts) => (followUpRemindAt = ts)"
				/>
			</div>
			<div class="ml-auto flex shrink-0 items-center gap-3 text-xs text-text-tertiary">
				<button
					v-if="hasQuote"
					type="button"
					class="hover:text-text-primary hover:underline"
					:aria-pressed="!quoteFolded"
					data-testid="composer-toggle-quote"
					@click="emit('toggle-quote')"
				>
					{{
						quoteFolded
							? t('components.postbox.postboxComposerFooter.showQuote')
							: t('components.postbox.postboxComposerFooter.hideQuote')
					}}
				</button>
				<span data-testid="composer-save-state">{{ lastSavedLabel }}</span>
			</div>
		</div>
		<!-- Plan idea 6: the always-on checks, on their own line under Send so a
		     long list wraps instead of being cut off. Advisory — Send stays
		     enabled, except for an AI draft's gap, which this line explains. -->
		<PostboxComposerPreflightChip :findings="preflight ?? []" />
		<slot name="notes" />
	</footer>
</template>
