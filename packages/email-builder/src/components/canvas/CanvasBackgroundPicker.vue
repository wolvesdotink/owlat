<script setup lang="ts">
import UiTooltip from '@owlat/ui/components/ui/Tooltip.vue';
import { nextTick, onMounted, onUnmounted, ref } from 'vue';
import ColorField from '../panel/fields/ColorField.vue';
import { useBuilderI18n } from '../../i18n/useBuilderI18n';

/** The bubble on the sheet's top-right border that sets the email's background colour. */
defineProps<{ color?: string }>();

const emit = defineEmits<{ (e: 'update', value: string): void }>();

const { t } = useBuilderI18n();

const isOpen = ref(false);
const bubbleRef = ref<HTMLElement | null>(null);
const popoverRef = ref<HTMLElement | null>(null);

function toggle(event: MouseEvent) {
	event.stopPropagation();
	isOpen.value = !isOpen.value;
	// Teleported to body, so Tab from the bubble skips it: focus moves in on open.
	if (isOpen.value) nextTick(() => popoverRef.value?.querySelector('input')?.focus());
}

function handleClickOutside(event: MouseEvent) {
	if (!isOpen.value) return;
	const target = event.target as Node;
	if (bubbleRef.value?.contains(target) || popoverRef.value?.contains(target)) return;
	isOpen.value = false;
}

onMounted(() => document.addEventListener('mousedown', handleClickOutside));
onUnmounted(() => document.removeEventListener('mousedown', handleClickOutside));
</script>

<template>
	<UiTooltip :text="t('builder.canvas.backgroundColor')">
		<button
			ref="bubbleRef"
			type="button"
			class="absolute -top-3 right-4 z-10 flex items-center gap-1.5 h-6 pl-1 pr-2 rounded-full bg-bg-elevated border border-border-subtle shadow-sm cursor-pointer transition-shadow hover:shadow-md"
			:aria-label="t('builder.canvas.backgroundColor')"
			aria-haspopup="dialog"
			:aria-expanded="isOpen"
			@click="toggle"
		>
			<span
				class="w-4 h-4 rounded-full border border-border-default shrink-0"
				:style="{ backgroundColor: color || '#ffffff' }"
			/>
			<span class="text-2xs font-medium text-text-secondary leading-none">{{
				t('builder.canvas.background')
			}}</span>
		</button>
	</UiTooltip>

	<Teleport to="body">
		<div
			v-if="isOpen"
			ref="popoverRef"
			role="dialog"
			:aria-label="t('builder.canvas.emailBackground')"
			data-eb-popup
			class="light fixed z-(--z-menu) bg-bg-elevated border border-border-subtle rounded-xl shadow-lg p-3 w-[240px]"
			:style="{
				top: (bubbleRef?.getBoundingClientRect().bottom ?? 0) + 6 + 'px',
				left: Math.max(8, (bubbleRef?.getBoundingClientRect().right ?? 0) - 240) + 'px',
			}"
			@keydown.esc.stop.prevent="
				isOpen = false;
				bubbleRef?.focus();
			"
		>
			<div
				class="text-2xs font-medium text-text-secondary uppercase tracking-wide mb-2"
				aria-hidden="true"
			>
				{{ t('builder.canvas.emailBackground') }}
			</div>
			<ColorField
				:label="t('builder.canvas.emailBackgroundField')"
				:value="color || '#ffffff'"
				@update="emit('update', $event)"
			/>
		</div>
	</Teleport>
</template>
