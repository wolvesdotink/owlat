<script setup lang="ts">
// The campaign editor's public archive switch.
defineProps<{ disabled: boolean }>();

const isEnabled = defineModel<boolean>({ required: true });
const { t } = useI18n();
</script>

<template>
	<div class="card p-6">
		<div class="flex items-center justify-between gap-4">
			<div class="min-w-0">
				<h3 class="text-base font-medium text-text-primary">
					{{ t('dashboard.campaigns.detail.edit.archive.title') }}
				</h3>
				<p class="text-sm text-text-secondary mt-1">
					{{ t('dashboard.campaigns.detail.edit.archive.description') }}
				</p>
			</div>
			<UiSwitch
				v-model="isEnabled"
				class="shrink-0"
				:disabled="disabled"
				:label="t('dashboard.campaigns.detail.edit.archive.switchLabel')"
			/>
		</div>
	</div>
</template>
