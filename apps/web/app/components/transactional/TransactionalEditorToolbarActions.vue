<script setup lang="ts">
/**
 * Toolbar actions for the transactional email editor — the lifecycle cluster
 * that lives in the builder's `#toolbar-actions` slot: the status pill, the
 * share-links popover, the email check, the translations jump, and the publish
 * affordance.
 *
 * `pending_review` is a first-class state here, not a variant of draft: the
 * content scanner flagged the publish, so the template is NOT sendable until an
 * admin approves it. That is why the pill has its own tone and the primary
 * action becomes an unavailable, honest control rather than "Publish" — there
 * is no author-side action that moves it forward.
 *
 * An unavailable publish control is `aria-disabled`, not `disabled`. A
 * `disabled` button leaves the tab order and (through `.btn`'s
 * `pointer-events: none`) never shows its `title` either, so nobody learned
 * why Publish was held. Focusable + `aria-describedby` makes the reason
 * arrive with the control; the click handler is what keeps it inert.
 */
import type { Id } from '@owlat/api/dataModel';
import {
	CircleCheckIcon,
	ClockIcon,
	ListChecklistIcon,
	PencilIcon,
	RocketIcon,
	RotateLeftIcon,
	TranslateIcon,
} from '@coolicons/vue';

const props = defineProps<{
	/** The email being edited; the share-links popover scopes itself to it. */
	emailId: Id<'transactionalEmails'>;
	/** Published — sendable; the publish control flips to Unpublish. */
	isPublished: boolean;
	/** Awaiting admin review after a flagged publish — NOT sendable. */
	isPendingReview: boolean;
	/** A publish/unpublish round-trip is in flight. */
	isPublishing: boolean;
	/**
	 * Unsaved editor changes. Share links warn before handing out a URL, and
	 * Publish waits for a save: publishing renders the canvas, so it would put
	 * unsaved content live while the saved email stayed behind. Unpublish stays
	 * available: it renders nothing, and a published email refuses saves until
	 * it is unpublished, so holding it too would leave the edits unsaveable.
	 */
	hasChanges: boolean;
}>();

const emit = defineEmits<{
	/** Publish, or unpublish when already published. */
	'toggle-publish': [];
	/** Run the pre-send checks on the canvas. */
	check: [];
	/** Open the per-language translation manager for this email. */
	translations: [];
}>();

const { t } = useI18n();

/** Publish is held until the unsaved edits are saved. */
const isPublishHeld = computed(() => props.hasChanges && !props.isPublished);

/** Why the publish control does nothing right now, or null when it is live. */
const unavailableReason = computed(() =>
	props.isPendingReview
		? t('dashboard.send.transactional.detail.edit.pendingReviewButtonHint')
		: isPublishHeld.value
			? t('dashboard.send.transactional.detail.edit.publishHint.saveFirst')
			: null
);
const unavailableReasonId = useId();

/**
 * The unavailable look, with no press/hover feedback. The fill and label fade
 * through colour alpha, not `opacity`: `opacity` would fade the focus ring with
 * them, and this control is meant to be reached by keyboard. The fill at 50%
 * matches `.btn`'s `disabled:opacity-50` composite.
 */
const unavailableClass = 'cursor-not-allowed active:scale-100';
const heldPublishClass = `${unavailableClass} bg-text-primary/50 hover:bg-text-primary/50`;
const pendingReviewClass = `${unavailableClass} bg-surface-3/50 hover:bg-surface-3/50 text-text-primary/50`;

/**
 * Unpublishing takes a live template offline at once: the send API rejects
 * every request for it (password resets, receipts) until it is published
 * again. That is asked first; publishing is not.
 */
const confirmUnpublishOpen = ref(false);

function onTogglePublish() {
	if (isPublishHeld.value) return;
	if (props.isPublished) {
		confirmUnpublishOpen.value = true;
		return;
	}
	emit('toggle-publish');
}

function onConfirmUnpublish() {
	confirmUnpublishOpen.value = false;
	emit('toggle-publish');
}
</script>

<template>
	<!-- Current lifecycle status — draft / awaiting review / published.
	     `pending_review` is shown distinctly so the author knows the
	     template is NOT sendable yet (the send API rejects it). -->
	<span
		:class="[
			'inline-flex items-center gap-1.5 px-2 py-1 rounded-md text-xs font-medium',
			isPublished
				? 'bg-success/10 text-success'
				: isPendingReview
					? 'bg-warning/10 text-warning'
					: 'bg-text-tertiary/10 text-text-tertiary',
		]"
		:title="
			isPublished
				? t('dashboard.send.transactional.detail.edit.statusHint.published')
				: isPendingReview
					? t('dashboard.send.transactional.detail.edit.statusHint.pendingReview')
					: t('dashboard.send.transactional.detail.edit.statusHint.draft')
		"
	>
		<component
			:is="isPublished ? CircleCheckIcon : isPendingReview ? ClockIcon : PencilIcon"
			class="w-3.5 h-3.5"
		/>
		{{
			isPublished
				? t('dashboard.send.transactional.detail.edit.status.published')
				: isPendingReview
					? t('dashboard.send.transactional.detail.edit.status.pendingReview')
					: t('dashboard.send.transactional.detail.edit.status.draft')
		}}
	</span>
	<ShareLinksPopover :transactional-email-id="emailId" :has-unsaved-changes="hasChanges" />
	<UiTooltip :text="t('dashboard.send.transactional.detail.edit.checkEmail')">
		<UiButton variant="outline" size="sm" data-testid="editor-check-email" @click="emit('check')">
			<template #iconLeft>
				<ListChecklistIcon class="w-4 h-4" />
			</template>
			<!-- Icon-only below 2xl, where the builder toolbar is short of room. -->
			<span class="max-2xl:sr-only">{{
				t('dashboard.send.transactional.detail.edit.checkEmail')
			}}</span>
		</UiButton>
	</UiTooltip>
	<UiTooltip :text="t('dashboard.send.transactional.detail.edit.manageTranslations')">
		<UiButton variant="outline" size="sm" @click="emit('translations')">
			<template #iconLeft>
				<TranslateIcon class="w-4 h-4" />
			</template>
			<!-- Icon-only below 2xl, where the builder toolbar is short of room. -->
			<span class="max-2xl:sr-only">{{
				t('dashboard.send.transactional.detail.edit.translations')
			}}</span>
		</UiButton>
	</UiTooltip>
	<!-- Awaiting review — no author-side action moves this forward, so the
	     primary action is an unavailable, honest state rather than "Publish". -->
	<UiTooltip v-if="isPendingReview" :text="unavailableReason ?? undefined">
		<UiButton
			variant="secondary"
			size="sm"
			aria-disabled="true"
			:aria-describedby="unavailableReasonId"
			:class="pendingReviewClass"
		>
			<template #iconLeft>
				<ClockIcon class="w-4 h-4" />
			</template>
			{{ t('dashboard.send.transactional.detail.edit.status.pendingReview') }}
		</UiButton>
	</UiTooltip>
	<!-- Publish / Unpublish — the only affordance that makes a transactional
	     email sendable; without it the send API rejects every request. -->
	<UiTooltip
		v-else
		:text="
			isPublished
				? t('dashboard.send.transactional.detail.edit.publishHint.unpublish')
				: hasChanges
					? t('dashboard.send.transactional.detail.edit.publishHint.saveFirst')
					: t('dashboard.send.transactional.detail.edit.publishHint.publish')
		"
	>
		<UiButton
			:variant="isPublished ? 'secondary' : 'primary'"
			size="sm"
			:loading="isPublishing"
			:aria-disabled="isPublishHeld ? 'true' : undefined"
			:aria-describedby="isPublishHeld ? unavailableReasonId : undefined"
			:class="isPublishHeld ? heldPublishClass : undefined"
			@click="onTogglePublish"
		>
			<template v-if="!isPublishing" #iconLeft>
				<component :is="isPublished ? RotateLeftIcon : RocketIcon" class="w-4 h-4" />
			</template>
			{{
				isPublished
					? t('dashboard.send.transactional.detail.edit.unpublish')
					: t('dashboard.send.transactional.detail.edit.publish')
			}}
		</UiButton>
	</UiTooltip>
	<UiConfirmationDialog
		v-model:open="confirmUnpublishOpen"
		variant="warning"
		:title="t('dashboard.send.transactional.detail.edit.unpublishConfirm.title')"
		:description="t('dashboard.send.transactional.detail.edit.unpublishConfirm.description')"
		:confirm-text="t('dashboard.send.transactional.detail.edit.unpublish')"
		@confirm="onConfirmUnpublish"
	/>
	<!-- The unavailable reason, for the control's accessible description. -->
	<span v-if="unavailableReason" :id="unavailableReasonId" class="sr-only">{{
		unavailableReason
	}}</span>
</template>
