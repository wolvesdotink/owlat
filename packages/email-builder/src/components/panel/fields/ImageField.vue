<script setup lang="ts">
import UiTooltip from '@owlat/ui/components/ui/Tooltip.vue';
import { ref, computed } from 'vue';
import { ImageIcon } from '@coolicons/vue';
import { SpinnerIcon } from '@owlat/ui/icons/SpinnerIcon';
import { useEmailBuilderHandlers } from '../../../composables/useEmailBuilderHandlers';
import type { ImageUploadResult } from '../../../types';
import { useBuilderI18n } from '../../../i18n/useBuilderI18n';

const { t } = useBuilderI18n();

const props = defineProps<{ value: string }>();

const handlers = useEmailBuilderHandlers();
const hasMediaLibrary = computed(() => !!handlers.pickFromMediaLibrary);
const canUpload = computed(() => !!handlers.uploadImage);

const emit = defineEmits<{
	(e: 'update', value: string): void;
	(e: 'select', value: ImageUploadResult): void;
}>();

const fileInputRef = ref<HTMLInputElement | null>(null);
const isUploading = ref(false);
const uploadError = ref('');

function handleBrowse() {
	if (!handlers.pickFromMediaLibrary) return;
	// Callback-based: the edit page will call onSelect when the user picks an image.
	// This doesn't require the component to stay mounted.
	handlers.pickFromMediaLibrary((result) => {
		emit('select', result);
	});
}

const hasPreview = computed(() => {
	return props.value && (props.value.startsWith('http') || props.value.startsWith('data:'));
});

function handleTextInput(event: Event) {
	emit('update', (event.target as HTMLInputElement).value);
}

function openFilePicker() {
	fileInputRef.value?.click();
}

const uploadLabel = computed(() =>
	isUploading.value ? t('builder.panel.image.uploading') : t('builder.panel.image.upload')
);

async function handleFileSelect(event: Event) {
	const file = (event.target as HTMLInputElement).files?.[0];
	if (!file || !handlers.uploadImage) return;
	isUploading.value = true;
	uploadError.value = '';
	try {
		const result = await handlers.uploadImage(file);
		emit('select', result);
	} catch (error) {
		uploadError.value =
			error instanceof Error ? error.message : t('builder.panel.image.uploadFailed');
	} finally {
		isUploading.value = false;
	}
}
</script>

<template>
	<div class="flex flex-col gap-1.5">
		<!-- Thumbnail preview -->
		<div
			v-if="hasPreview"
			class="relative w-full h-16 border border-border-subtle rounded-lg overflow-hidden bg-checker"
		>
			<img :src="value" alt="" class="w-full h-full object-contain" />
		</div>

		<!-- URL + browse row -->
		<div class="flex gap-1">
			<input
				type="text"
				:aria-label="t('builder.panel.image.url')"
				class="flex-1 py-2 px-2.5 text-caption pointer-coarse:text-base border border-border-strong rounded-lg bg-bg-surface text-text-primary outline-none eb-input-ring"
				:value="value"
				:placeholder="t('builder.panel.image.url')"
				@input="handleTextInput"
			/>
			<UiTooltip v-if="hasMediaLibrary" :text="t('builder.panel.image.browse')">
				<button
					class="flex items-center gap-1 py-2 px-2.5 text-xs font-medium border border-border-strong rounded-lg bg-bg-surface text-text-secondary cursor-pointer whitespace-nowrap pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:justify-center transition-[color,background-color,opacity] duration-(--motion-moderate) hover:not-disabled:bg-bg-overlay hover:not-disabled:text-text-primary disabled:opacity-60 disabled:cursor-not-allowed"
					type="button"
					:aria-label="t('builder.panel.image.browse')"
					@click="handleBrowse"
				>
					<ImageIcon :size="14" />
				</button>
			</UiTooltip>
			<UiTooltip v-else-if="canUpload" :text="uploadLabel">
				<button
					class="flex items-center gap-1 py-2 px-2.5 text-xs font-medium border border-border-strong rounded-lg bg-bg-surface text-text-secondary cursor-pointer whitespace-nowrap pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:justify-center transition-[color,background-color,opacity] duration-(--motion-moderate) hover:not-disabled:bg-bg-overlay hover:not-disabled:text-text-primary disabled:opacity-60 disabled:cursor-not-allowed"
					type="button"
					:aria-label="uploadLabel"
					:disabled="isUploading"
					:aria-busy="isUploading || undefined"
					@click="openFilePicker"
				>
					<SpinnerIcon v-if="isUploading" :size="14" />
					<ImageIcon v-else :size="14" />
				</button>
			</UiTooltip>
			<input
				ref="fileInputRef"
				type="file"
				aria-hidden="true"
				tabindex="-1"
				class="hidden"
				accept="image/jpeg,image/png,image/gif,image/webp,image/svg+xml"
				@change="handleFileSelect"
			/>
		</div>

		<!-- Upload error -->
		<div
			v-if="uploadError"
			role="alert"
			class="flex items-center gap-1.5 p-2 border border-error/20 rounded-lg bg-error-subtle text-error text-xs"
		>
			<span>{{ uploadError }}</span>
		</div>

		<!-- Drop zone hint -->
		<div
			v-if="!hasPreview"
			class="flex items-center justify-center gap-1.5 p-3 border border-dashed border-border-strong rounded-lg text-text-tertiary text-xs"
		>
			<ImageIcon :size="16" />
			<span>{{ t('builder.panel.image.hint') }}</span>
		</div>
	</div>
</template>
