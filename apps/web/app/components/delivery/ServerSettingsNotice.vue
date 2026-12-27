<script setup lang="ts">
/** How a save through `useServerSettings` went, in one line. */
import type { ServerSettingsNotice } from '~/composables/useServerSettings';

defineProps<{ notice: ServerSettingsNotice | null }>();

const TONE = {
	saved: 'text-success',
	attention: 'text-warning',
	unavailable: 'text-warning',
	error: 'text-error',
} as const;
</script>

<template>
	<p
		v-if="notice"
		class="text-sm"
		:class="TONE[notice.kind]"
		:role="notice.kind === 'saved' ? 'status' : 'alert'"
		data-testid="server-settings-notice"
	>
		{{ notice.message }}
	</p>
</template>
