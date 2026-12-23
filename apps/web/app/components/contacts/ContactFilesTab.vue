<script setup lang="ts">
import { api } from '@owlat/api';
import type { Id } from '@owlat/api/dataModel';
import {
	ArchiveIcon,
	FileIcon,
	FileSearchIcon,
	FileTextIcon,
	ImageIcon,
	MusicNoteIcon,
	PaperclipIcon,
	PresentationIcon,
	RobotIcon,
	TableIcon,
	UploadIcon,
	VideoIcon,
	type IconComponent,
} from '@coolicons/vue';

const props = defineProps<{
	contactId: Id<'contacts'>;
}>();

const { t } = useI18n();

const FILE_LIMIT = 50;
const {
	data: files,
	isLoading,
	error,
	refetch,
} = useConvexQuery(api.files.cards.listByContact, () => ({
	contactId: props.contactId,
	limit: FILE_LIMIT,
}));

const mimeIcon = (mimeType: string): IconComponent => {
	if (mimeType.startsWith('image/')) return ImageIcon;
	if (mimeType === 'application/pdf') return FileTextIcon;
	if (mimeType.includes('spreadsheet') || mimeType.includes('excel') || mimeType.includes('csv'))
		return TableIcon;
	if (mimeType.includes('presentation') || mimeType.includes('powerpoint')) return PresentationIcon;
	if (mimeType.includes('word') || mimeType.includes('document')) return FileTextIcon;
	if (mimeType.startsWith('text/')) return FileTextIcon;
	if (mimeType.startsWith('video/')) return VideoIcon;
	if (mimeType.startsWith('audio/')) return MusicNoteIcon;
	if (mimeType.includes('zip') || mimeType.includes('archive') || mimeType.includes('compressed'))
		return ArchiveIcon;
	return FileIcon;
};

const sourceLabel = (sourceType: string): string => {
	const map: Record<string, string> = {
		upload: 'components.contacts.contactFilesTab.sources.upload',
		email_attachment: 'components.contacts.contactFilesTab.sources.emailAttachment',
		agent_generated: 'components.contacts.contactFilesTab.sources.agentGenerated',
	};
	const key = map[sourceType];
	return key ? t(key) : sourceType;
};

const sourceIcon = (sourceType: string): IconComponent => {
	const map: Record<string, IconComponent> = {
		upload: UploadIcon,
		email_attachment: PaperclipIcon,
		agent_generated: RobotIcon,
	};
	return map[sourceType] || FileIcon;
};
</script>

<template>
	<div class="card">
		<div class="flex items-center justify-between mb-4">
			<h2 class="text-base font-medium text-text-primary">
				{{ t('components.contacts.contactFilesTab.title') }}
			</h2>
			<span v-if="files" class="text-xs text-text-tertiary">
				{{ t('components.contacts.contactFilesTab.count', { count: files.length }, files.length) }}
			</span>
		</div>

		<!-- A failed read is not an empty list. -->
		<UiQueryBoundary v-if="error" :error="error" @retry="refetch" />

		<!-- Loading -->
		<div v-else-if="isLoading" class="flex items-center justify-center py-8">
			<div class="flex flex-col items-center gap-3">
				<UiSpinner size="md" />
				<p class="text-text-tertiary text-sm">
					{{ t('components.contacts.contactFilesTab.loading') }}
				</p>
			</div>
		</div>

		<!-- Empty -->
		<div
			v-else-if="!files || files.length === 0"
			class="flex flex-col items-center justify-center py-8 text-center"
		>
			<UiIconBox :icon="FileSearchIcon" size="lg" variant="surface" rounded="full" class="mb-3" />
			<p class="text-text-secondary text-sm">
				{{ t('components.contacts.contactFilesTab.emptyTitle') }}
			</p>
			<p class="text-text-tertiary text-sm mt-1">
				{{ t('components.contacts.contactFilesTab.emptyBody') }}
			</p>
		</div>

		<!-- File list -->
		<div v-else class="space-y-2">
			<NuxtLink
				v-for="file in files"
				:key="file._id"
				:to="`/dashboard/files/${file._id}`"
				class="flex items-center gap-3 p-3 rounded-lg bg-bg-surface hover:bg-bg-surface-hover border border-border-subtle hover:border-brand/30 transition-colors"
			>
				<!-- File icon -->
				<div class="flex-shrink-0 p-2 rounded-lg bg-bg-elevated">
					<component :is="mimeIcon(file.mimeType)" class="w-5 h-5 text-text-tertiary" />
				</div>

				<!-- File info -->
				<div class="flex-1 min-w-0">
					<p
						class="text-sm font-medium text-text-primary truncate"
						:title="file.title || file.filename"
					>
						{{ file.title || file.filename }}
					</p>
					<div class="flex items-center gap-2 mt-0.5">
						<span class="text-xs text-text-tertiary">{{
							formatCompactFileSize(file.fileSize)
						}}</span>
						<span class="text-xs text-text-tertiary">·</span>
						<span class="text-xs text-text-tertiary">{{ formatDate(file.createdAt) }}</span>
					</div>
				</div>

				<!-- Source badge -->
				<div class="flex-shrink-0 flex items-center gap-1.5">
					<component :is="sourceIcon(file.sourceType)" class="w-3 h-3 text-text-tertiary" />
					<span class="text-xs text-text-tertiary">{{ sourceLabel(file.sourceType) }}</span>
				</div>

				<!-- Tags -->
				<div class="hidden sm:flex items-center gap-1">
					<span
						v-for="tag in (file.tags || file.autoTags || []).slice(0, 2)"
						:key="tag"
						class="inline-block px-1.5 py-0.5 rounded text-2xs bg-bg-elevated text-text-tertiary"
					>
						{{ tag }}
					</span>
				</div>
			</NuxtLink>
			<!-- The read stops at the limit; say so rather than imply that is all. -->
			<p v-if="files.length >= FILE_LIMIT" class="text-xs text-text-tertiary">
				{{ t('components.contacts.contactFilesTab.limitNote', { count: FILE_LIMIT }) }}
			</p>
		</div>
	</div>
</template>
