<script setup lang="ts">
/** This draft was not sent because of a file: which one, and why. */
import type { BlockedAttachment } from '~/composables/postbox/usePostboxComposeSendRefusals';
import { TriangleWarningIcon } from '@coolicons/vue';

defineProps<{ blocked: BlockedAttachment }>();

const { t } = useI18n();
</script>

<template>
	<div
		class="mx-3 mt-2 flex items-center gap-2 rounded border border-error/40 bg-error/10 px-3 py-2 text-xs"
		role="alert"
		data-testid="composer-blocked-attachment"
	>
		<TriangleWarningIcon class="w-4 h-4 flex-shrink-0 text-error" />
		<span class="min-w-0 flex-1 break-words text-text-secondary">{{
			t(`components.postbox.blockedAttachment.${blocked.reason}`, { filename: blocked.filename })
		}}</span>
	</div>
</template>
