<script setup lang="ts">
/**
 * One card of the saved-blocks grid: a click opens the block's content editor,
 * and the hover overlay and the overflow menu carry the same actions. Settings,
 * duplicate and delete are `templates:manage` writes, so both hide them unless
 * `canManage` — the two controls must never disagree on the gate.
 */
import type { api } from '@owlat/api';
import type { FunctionReturnType } from 'convex/server';
import { formatDate } from '~/utils/formatters';
import {
	BlocksIcon,
	ChartBarVerticalIcon,
	CopyIcon,
	FileEditIcon,
	MoreVerticalIcon,
	SettingsIcon,
	TrashIcon,
} from '@coolicons/vue';

type BlockRow = FunctionReturnType<typeof api.emailBlocks.blocks.listCards>[number];

defineProps<{
	block: BlockRow;
	canManage: boolean;
}>();

const emit = defineEmits<{
	open: [block: BlockRow];
	settings: [block: BlockRow];
	duplicate: [block: BlockRow];
	delete: [block: BlockRow];
}>();

const { t, locale } = useI18n();

const menuOpen = ref(false);

const overlayButton =
	'p-2 rounded-lg bg-bg-elevated text-text-primary hover:text-text-inverse transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand';
</script>

<template>
	<UiCard
		padding="none"
		overflow="hidden"
		hoverable
		clickable
		class="group"
		@click="emit('open', block)"
	>
		<div class="aspect-[4/3] bg-bg-surface flex items-center justify-center relative">
			<BlocksIcon class="w-12 h-12 text-text-tertiary/30" :stroke-width="1.5" />
			<!-- ui-hover-reveal: shown on hover and while focus is inside, and not
			     clickable while invisible. Without hover the actions are always shown,
			     so there they drop the dimming layer and sit in the corner: a dimmed
			     card on every phone would hide every thumbnail. -->
			<div
				class="ui-hover-reveal absolute inset-0 bg-bg-deep/80 flex items-center justify-center gap-2 [@media(hover:none)]:inset-auto [@media(hover:none)]:top-2 [@media(hover:none)]:right-2 [@media(hover:none)]:bg-transparent"
			>
				<UiTooltip :text="t('dashboard.send.blocks.index.editContent')">
					<button
						:class="[overlayButton, 'hover:bg-brand']"
						:aria-label="t('dashboard.send.blocks.index.editContent')"
						@click.stop="emit('open', block)"
					>
						<FileEditIcon class="w-4 h-4" />
					</button>
				</UiTooltip>
				<template v-if="canManage">
					<UiTooltip :text="t('dashboard.send.blocks.index.quickSettings')">
						<button
							:class="[overlayButton, 'hover:bg-brand']"
							:aria-label="t('dashboard.send.blocks.index.quickSettings')"
							@click.stop="emit('settings', block)"
						>
							<SettingsIcon class="w-4 h-4" />
						</button>
					</UiTooltip>
					<UiTooltip :text="t('common.duplicate')">
						<button
							:class="[overlayButton, 'hover:bg-brand']"
							:aria-label="t('common.duplicate')"
							@click.stop="emit('duplicate', block)"
						>
							<CopyIcon class="w-4 h-4" />
						</button>
					</UiTooltip>
					<UiTooltip :text="t('common.delete')">
						<button
							:class="[overlayButton, 'hover:bg-error']"
							:aria-label="t('common.delete')"
							@click.stop="emit('delete', block)"
						>
							<TrashIcon class="w-4 h-4" />
						</button>
					</UiTooltip>
				</template>
			</div>
		</div>

		<div class="p-4">
			<div class="flex items-start justify-between gap-2">
				<div class="min-w-0 flex-1">
					<!-- The name is the keyboard route into the block; the card click
					     is a larger pointer target for it. -->
					<h3 class="text-sm font-medium text-text-primary truncate">
						<!-- native-title: the full name of a block the button truncates -->
						<button
							type="button"
							class="max-w-full truncate rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
							:title="block.name"
							@click.stop="emit('open', block)"
						>
							{{ block.name }}
						</button>
					</h3>
					<p
						class="text-xs text-text-tertiary truncate mt-0.5"
						:title="block.description || undefined"
					>
						{{ block.description || t('dashboard.send.blocks.index.noDescription') }}
					</p>
				</div>
				<UiDropdownMenu v-model:open="menuOpen" @click.stop>
					<template #trigger>
						<UiButton
							variant="ghost"
							size="sm"
							:aria-label="t('shared.templateList.moreActionsFor', { name: block.name })"
						>
							<MoreVerticalIcon class="w-4 h-4" />
						</UiButton>
					</template>
					<UiDropdownMenuItem :icon="FileEditIcon" @click="emit('open', block)">
						{{ t('dashboard.send.blocks.index.editContent') }}
					</UiDropdownMenuItem>
					<template v-if="canManage">
						<UiDropdownMenuItem :icon="SettingsIcon" @click="emit('settings', block)">
							{{ t('common.settings') }}
						</UiDropdownMenuItem>
						<UiDropdownMenuItem :icon="CopyIcon" @click="emit('duplicate', block)">
							{{ t('common.duplicate') }}
						</UiDropdownMenuItem>
						<UiDropdownDivider />
						<UiDropdownMenuItem :icon="TrashIcon" danger @click="emit('delete', block)">
							{{ t('common.delete') }}
						</UiDropdownMenuItem>
					</template>
				</UiDropdownMenu>
			</div>

			<div class="flex items-center gap-2 mt-3">
				<span
					v-if="block.blockCount && block.blockCount > 1"
					class="inline-flex items-center gap-1 px-2 py-0.5 rounded text-xs font-medium bg-brand/10 text-brand"
				>
					{{ t('dashboard.send.blocks.index.blocksBadge', { count: block.blockCount }) }}
				</span>
				<span
					class="inline-flex items-center gap-1 px-2 py-0.5 rounded text-xs font-medium bg-bg-surface text-text-tertiary"
				>
					<ChartBarVerticalIcon class="w-3 h-3" />
					{{ t('dashboard.send.blocks.index.usesBadge', { count: block.usageCount }) }}
				</span>
			</div>

			<p class="text-xs text-text-tertiary mt-3">
				{{
					t('dashboard.send.blocks.index.updatedAt', {
						date: formatDate(block.updatedAt, 'medium', locale),
					})
				}}
			</p>
		</div>
	</UiCard>
</template>
