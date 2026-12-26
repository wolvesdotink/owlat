<script setup lang="ts">
/** How campaign emails divide between our own server and the fallback, as one bar. */
const props = defineProps<{
	own: number;
	fallback: number;
	provider: string | null;
	/** For emails already sent: a route can divide them, so the rest is not all our server's. */
	isSent?: boolean;
}>();

const { t } = useI18n();
const { formatNumber } = useFormat();

const total = computed(() => props.own + props.fallback);
const ownPercent = computed(() => (total.value > 0 ? (props.own / total.value) * 100 : 0));
const parts = computed(() => [
	{
		key: 'own',
		dot: 'bg-success',
		label: props.isSent
			? t('components.campaigns.sendSplitBar.planned')
			: t('components.campaigns.sendSplitBar.own'),
		count: formatNumber(props.own),
	},
	{
		key: 'fallback',
		dot: 'bg-brand',
		label: props.provider ?? t('components.campaigns.sendSplitBar.fallback'),
		count: formatNumber(props.fallback),
	},
]);
</script>

<template>
	<div data-testid="send-split-bar">
		<p v-if="isSent" class="mb-2 text-sm font-medium text-text-primary">
			{{ t('components.campaigns.sendSplitBar.sentTitle') }}
		</p>
		<div class="flex h-2 gap-0.5 overflow-hidden rounded-full bg-bg-surface" aria-hidden="true">
			<span v-if="own > 0" class="bg-success" :style="{ flexGrow: ownPercent }" />
			<span v-if="fallback > 0" class="bg-brand" :style="{ flexGrow: 100 - ownPercent }" />
		</div>
		<dl class="mt-2 flex flex-wrap gap-x-5 gap-y-1 text-xs">
			<div v-for="part in parts" :key="part.key" class="flex items-center gap-1.5">
				<span class="size-2 rounded-full" :class="part.dot" aria-hidden="true" />
				<dt class="text-text-secondary">{{ part.label }}</dt>
				<dd class="font-medium tabular-nums text-text-primary">{{ part.count }}</dd>
			</div>
		</dl>
	</div>
</template>
