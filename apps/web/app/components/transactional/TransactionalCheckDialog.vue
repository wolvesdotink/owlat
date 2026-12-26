<script setup lang="ts">
/**
 * "Check email" of the transactional editor: the pre-send checks on a snapshot
 * of the canvas. Mounted while it is open, and run again for every snapshot.
 */
import type { PresendSource } from '~/composables/usePresendChecks';

const props = defineProps<{ source: PresendSource }>();

const emit = defineEmits<{
	/** Asks for a new snapshot of the canvas. */
	recheck: [];
	showBlock: [blockId: string];
	close: [];
}>();

const { t } = useI18n();
const { checks, summary, isChecking, run } = usePresendChecks(() => props.source);

watch(
	() => props.source,
	() => void run(),
	{ immediate: true }
);
</script>

<template>
	<UiModal
		open
		size="2xl"
		:title="t('dashboard.send.transactional.detail.edit.checkEmail')"
		@update:open="(open: boolean) => !open && emit('close')"
	>
		<CampaignsPresendChecksPanel
			embedded
			:checks="checks"
			:summary="summary"
			:is-checking="isChecking"
			@retry="emit('recheck')"
			@show-block="emit('showBlock', $event)"
		/>
	</UiModal>
</template>
