<script setup lang="ts">
import { useBuilderI18n } from '../../i18n/useBuilderI18n';

/** Fills a canvas without Blocks; a click adds the first one. */
const { t } = useBuilderI18n();
</script>

<template>
	<button
		type="button"
		class="flex flex-col items-center justify-center gap-2 w-full h-60 border-2 border-dashed border-border-subtle rounded-lg my-4 cursor-pointer transition-[border-color,background-color] duration-(--motion-fast) hover:border-brand hover:bg-brand/[0.02]"
		:aria-label="t('builder.canvas.emptyAction')"
	>
		<svg
			class="text-text-tertiary"
			aria-hidden="true"
			width="48"
			height="48"
			viewBox="0 0 48 48"
			fill="none"
			xmlns="http://www.w3.org/2000/svg"
		>
			<rect
				x="6"
				y="6"
				width="36"
				height="36"
				rx="4"
				stroke="currentColor"
				stroke-width="1.5"
				stroke-dasharray="4 3"
			/>
			<line
				x1="24"
				y1="16"
				x2="24"
				y2="32"
				stroke="currentColor"
				stroke-width="1.5"
				stroke-linecap="round"
			/>
			<line
				x1="16"
				y1="24"
				x2="32"
				y2="24"
				stroke="currentColor"
				stroke-width="1.5"
				stroke-linecap="round"
			/>
		</svg>
		<span class="block text-sm font-medium text-text-secondary">{{
			t('builder.canvas.emptyTitle')
		}}</span>
		<span class="block text-caption text-text-tertiary">{{ t('builder.canvas.emptyHint') }}</span>
	</button>
</template>
