<script setup lang="ts">
import { api } from '@owlat/api';
import type { Id } from '@owlat/api/dataModel';
import { holdPendingWork } from '~/lib/pendingOperations';
import { getImageDimensions } from '~/utils/getImageDimensions';
import { tabPanelAttrs } from '@owlat/ui/utils/tabs';
import {
	registerUploadedMediaReference,
	type StoredMediaReference,
} from '~/utils/mediaAssetReference';
import { CloudUploadIcon, FileIcon, FileTextIcon, FilmIcon, MusicNoteIcon } from '@coolicons/vue';

const props = withDefaults(
	defineProps<{
		open: boolean;
		/** Title override for the modal. Defaults to the "Select Image" message. */
		title?: string;
		/** Accepted file types. Default: images only */
		accept?: string;
		/** Whether to allow any file type (overrides accept) */
		allowAllFiles?: boolean;
		/** What to know before uploading, shown under the upload field. */
		uploadNote?: string;
	}>(),
	{
		accept: 'image/jpeg,image/png,image/gif,image/webp,image/svg+xml',
		allowAllFiles: false,
	}
);

const emit = defineEmits<{
	(e: 'update:open', value: boolean): void;
	(
		e: 'select',
		value: StoredMediaReference & {
			width?: number;
			height?: number;
			filename?: string;
			contentType?: string;
			fileSize?: number;
		}
	): void;
}>();

const { t } = useI18n();
// Every member picks from the library; adding to it is refused without this.
const { can } = usePermissions();
const canUpload = computed(() => can('media:manage'));

const resolvedAccept = computed(() => (props.allowAllFiles ? '*/*' : props.accept));
// The default title is a message, so it is resolved here rather than frozen as
// a prop default (which would keep the locale that was active at mount).
const resolvedTitle = computed(() => props.title ?? t('components.mediaPickerModal.defaultTitle'));

// Debounced so each keystroke doesn't re-subscribe the paginated query.
const { searchQuery, debouncedSearch } = useDebouncedSearch(300);
const activeTab = ref<'library' | 'upload'>('library');
const tabPanelId = useId();
const tabOptions = computed(() => [
	{ value: 'library', label: t('components.mediaPickerModal.tabs.library') },
	{ value: 'upload', label: t('components.mediaPickerModal.tabs.upload') },
]);

const PAGE_SIZE = 20;
const {
	results: assets,
	status,
	loadMore,
	isLoading,
} = usePaginatedQuery(
	api.workspaces.mediaAssets.list,
	() => ({
		search: debouncedSearch.value || undefined,
		mimeTypePrefixes: props.allowAllFiles ? undefined : ['image/'],
	}),
	{ initialNumItems: PAGE_SIZE }
);

// mimeTypePrefixes is a POST-pagination filter, so an image-only picker can get
// a page that's all non-image attachments and render "No media found" while
// images exist on later pages. Auto-load further pages until the grid fills or
// the list is exhausted (capped so a sparse match can't scan the whole table).
const MAX_AUTO_LOADS = 8;
let autoLoadCount = 0;
watch([() => assets.value.length, status], () => {
	if (
		!props.allowAllFiles &&
		status.value === 'CanLoadMore' &&
		assets.value.length < PAGE_SIZE &&
		autoLoadCount < MAX_AUTO_LOADS
	) {
		autoLoadCount += 1;
		loadMore(PAGE_SIZE);
	}
});
watch(debouncedSearch, () => {
	autoLoadCount = 0;
});

// Upload
const { run: generateUploadUrl } = useBackendOperation(api.storage.files.generateUploadUrl, {
	label: () => t('components.mediaPickerModal.getUploadUrlOperation'),
});
const { run: createMediaAsset } = useBackendOperation(api.workspaces.mediaAssets.create, {
	label: () => t('components.mediaPickerModal.uploadMediaOperation'),
});
const isUploading = ref(false);
const fileInputRef = ref<HTMLInputElement | null>(null);
const { isDragOver, handleDragOver, handleDragLeave, handleDrop } = useDropZone((files) => {
	void handleUploadAndSelect(files);
});

const selectAsset = (asset: (typeof assets.value)[0]) => {
	emit('select', {
		url: asset.url,
		storageId: asset.storageId as Id<'_storage'>,
		mediaAssetId: asset._id,
		width: asset.width,
		height: asset.height,
		filename: asset.filename,
		contentType: asset.mimeType,
		fileSize: asset.fileSize,
	});
	emit('update:open', false);
};

const handleUploadAndSelect = async (files: File[]) => {
	if (files.length === 0) return;
	isUploading.value = true;
	// Upload, measure, register, resolve the URL and hand it over are one save:
	// hold any slow-save episode open until the picked file is emitted.
	const release = holdPendingWork();
	let handedOver = false;
	try {
		const file = files[0]!;
		const upload = await uploadFileToStorage(file, () => generateUploadUrl({}));
		if (!upload.ok) {
			if (upload.reason === 'upload-failed') throw new Error('Upload failed');
			return;
		}
		const storageId = upload.storageId;
		const isImage = file.type.startsWith('image/');
		const dimensions = isImage ? await getImageDimensions(file) : null;

		const registered = await registerUploadedMediaReference(
			{
				createMediaAsset: async (metadata) => {
					const created = await createMediaAsset(metadata);
					return created.ok ? created.result : undefined;
				},
				getUrl: (registeredStorageId) =>
					requireConvex().query(api.storage.files.getUrl, { storageId: registeredStorageId }),
			},
			{
				storageId,
				filename: file.name,
				mimeType: file.type,
				fileSize: file.size,
				width: dimensions?.width,
				height: dimensions?.height,
			}
		);
		if (registered.ok) {
			emit('select', {
				...registered.reference,
				width: dimensions?.width,
				height: dimensions?.height,
				filename: file.name,
				contentType: file.type,
				fileSize: file.size,
			});
			emit('update:open', false);
			handedOver = true;
		}
	} finally {
		release(handedOver);
		isUploading.value = false;
	}
};

const handleFileInput = (event: Event) => {
	const input = event.target as HTMLInputElement;
	if (input.files?.length) {
		handleUploadAndSelect(Array.from(input.files));
		input.value = '';
	}
};

const getFileIcon = (mimeType: string) => {
	if (mimeType === 'application/pdf') return FileTextIcon;
	if (mimeType.startsWith('video/')) return FilmIcon;
	if (mimeType.startsWith('audio/')) return MusicNoteIcon;
	return FileIcon;
};
</script>

<template>
	<UiModal :open="open" :title="resolvedTitle" size="xl" @update:open="emit('update:open', $event)">
		<!-- Tabs -->
		<UiTabs
			v-if="canUpload"
			class="mb-4"
			:model-value="activeTab"
			:tabs="tabOptions"
			:panel-id="tabPanelId"
			@update:model-value="activeTab = $event as 'library' | 'upload'"
		/>

		<!-- Library tab -->
		<div
			v-if="!canUpload || activeTab === 'library'"
			v-bind="canUpload ? tabPanelAttrs(tabPanelId, tabOptions, activeTab) : {}"
		>
			<!-- Search -->
			<div class="mb-4">
				<UiInput
					v-model="searchQuery"
					:placeholder="t('components.mediaPickerModal.searchPlaceholder')"
					:aria-label="t('components.mediaPickerModal.searchPlaceholder')"
				/>
			</div>

			<!-- Loading -->
			<div v-if="isLoading && assets.length === 0" class="flex items-center justify-center py-12">
				<UiSpinner size="md" delay />
			</div>

			<!-- Empty -->
			<div v-else-if="assets.length === 0" class="text-center py-12 text-text-secondary text-sm">
				{{
					searchQuery
						? t('components.mediaPickerModal.emptySearch')
						: canUpload
							? t('components.mediaPickerModal.empty')
							: t('components.mediaPickerModal.emptyReadOnly')
				}}
			</div>

			<!-- Grid -->
			<div v-else class="grid grid-cols-3 sm:grid-cols-4 gap-3 max-h-[400px] overflow-y-auto">
				<button
					v-for="asset in assets"
					:key="asset._id"
					type="button"
					class="group relative aspect-square bg-checker border border-border-subtle rounded-lg overflow-hidden cursor-pointer transition-[border-color,box-shadow] hover:border-brand hover:ring-2 hover:ring-brand/30 focus-visible:outline-none focus-visible:border-brand focus-visible:ring-2 focus-visible:ring-brand"
					@click="selectAsset(asset)"
				>
					<img
						v-if="asset.mimeType?.startsWith('image/')"
						:src="asset.url"
						:alt="asset.alt || asset.filename"
						class="w-full h-full object-contain"
						loading="lazy"
					/>
					<div
						v-else
						class="w-full h-full flex flex-col items-center justify-center gap-2 bg-bg-surface p-3"
					>
						<component
							:is="getFileIcon(asset.mimeType || '')"
							class="w-8 h-8 text-text-tertiary"
							:stroke-width="1.5"
						/>
						<span class="text-2xs text-text-secondary text-center truncate max-w-full px-1">{{
							asset.filename
						}}</span>
					</div>
					<!-- palette-ok-start: the caption sits on a black gradient painted over
					     the asset thumbnail, not on an app surface, so it stays white in
					     both themes — a text token would go unreadable in light mode. -->
					<div
						class="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/60 to-transparent p-2 opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100 transition-opacity"
					>
						<p class="text-2xs text-white truncate">{{ asset.filename }}</p>
						<p class="text-2xs text-white/70">{{ formatCompactFileSize(asset.fileSize) }}</p>
					</div>
					<!-- palette-ok-end -->
				</button>
			</div>

			<!-- Load more -->
			<div v-if="status === 'CanLoadMore'" class="flex justify-center mt-4">
				<UiButton variant="outline" size="sm" @click="loadMore(20)">{{
					t('components.mediaPickerModal.loadMore')
				}}</UiButton>
			</div>
		</div>

		<!-- Upload tab -->
		<div v-else v-bind="tabPanelAttrs(tabPanelId, tabOptions, activeTab)">
			<div
				class="flex flex-col items-center justify-center gap-4 p-12 border-2 border-dashed rounded-xl transition-colors"
				:class="isDragOver ? 'border-brand bg-brand-subtle' : 'border-border-subtle'"
				@dragover="handleDragOver"
				@dragleave="handleDragLeave"
				@drop="handleDrop"
			>
				<CloudUploadIcon class="w-10 h-10 text-text-tertiary" :stroke-width="1.5" />
				<p class="text-sm text-text-secondary">
					{{
						allowAllFiles
							? t('components.mediaPickerModal.dropAnyFile')
							: t('components.mediaPickerModal.dropImage')
					}}
				</p>
				<UiButton variant="outline" size="sm" :loading="isUploading" @click="fileInputRef?.click()">
					{{ t('components.mediaPickerModal.browseFiles') }}
				</UiButton>
				<input
					ref="fileInputRef"
					type="file"
					class="hidden"
					:accept="resolvedAccept"
					@change="handleFileInput"
				/>
			</div>
			<p v-if="uploadNote" class="mt-3 text-xs text-text-tertiary">{{ uploadNote }}</p>
		</div>
	</UiModal>
</template>
