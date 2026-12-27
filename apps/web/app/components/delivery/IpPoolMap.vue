<script setup lang="ts">
/**
 * Which mail leaves from which address: the two kinds of mail on the left, the
 * addresses on the right, and a line for every pair. Follows the draft, so an
 * edit shows here before it is applied.
 *
 * Hidden from assistive technology and on narrow screens: the address cards
 * below carry the same pairs as switches. Rows have a fixed height, which is
 * what lets the lines be computed instead of measured.
 */
import { CircleMinusIcon, MailIcon, MegaphoneIcon } from '@coolicons/vue';
import type { OutboundIpPool } from '@owlat/shared/outboundIpPools';
import { healthDotClass, type HealthTone } from '~/utils/healthTone';
import { POOL_LINK_KINDS, type PoolLink, type PoolLinkKind, type PoolRow } from '~/utils/ipPools';

const props = defineProps<{
	rows: readonly PoolRow[];
	links: readonly PoolLink[];
	/** State and the line under each address. */
	notes: Readonly<Record<string, { tone: HealthTone; text: string }>>;
}>();

const { t } = useI18n();

const ROW = 60;
const GAP = 12;
const STREAM = 84;

const streams = [
	{ pool: 'transactional', icon: MailIcon },
	{ pool: 'campaign', icon: MegaphoneIcon },
] as const;

/** Transactional addresses on top, shared ones between, so few lines cross. */
const order = (row: PoolRow) =>
	row.pools.length === 2 ? 1 : row.pools.includes('transactional') ? 0 : 2;
const sorted = computed(() => props.rows.toSorted((a, b) => order(a) - order(b)));

const rowsHeight = computed(() => sorted.value.length * (ROW + GAP) - GAP);
const height = computed(() => Math.max(rowsHeight.value, 2 * STREAM + 2 * GAP));
const rowTop = (index: number) => (height.value - rowsHeight.value) / 2 + index * (ROW + GAP);
const streamCenter = (index: number) => (height.value * (index * 2 + 1)) / 4;

const paths = computed(() =>
	props.links.flatMap((link) => {
		const row = sorted.value.findIndex((entry) => entry.ip === link.ip);
		if (row < 0) return [];
		const from = streamCenter(link.pool === 'transactional' ? 0 : 1);
		const to = rowTop(row) + ROW / 2;
		return [{ ...link, d: `M0,${from} C50,${from} 50,${to} 100,${to}` }];
	})
);

const STROKE: Record<PoolLinkKind, { class: string; dash?: string }> = {
	sending: { class: 'stroke-success' },
	held: { class: 'stroke-error/70', dash: '2 6' },
	planned: { class: 'stroke-text-secondary', dash: '7 5' },
	borrowed: { class: 'stroke-warning', dash: '12 4 2 4' },
};
const legend = computed(() =>
	POOL_LINK_KINDS.filter((kind) => props.links.some((link) => link.kind === kind))
);

const focus = ref<{ pool?: OutboundIpPool; ip?: string } | null>(null);
function isDimmed(link: PoolLink): boolean {
	return focus.value !== null && link.pool !== focus.value.pool && link.ip !== focus.value.ip;
}
</script>

<template>
	<div aria-hidden="true" class="hidden md:block" data-testid="ip-pool-map">
		<div
			class="grid grid-cols-[14rem_minmax(5rem,1fr)_17rem]"
			:style="{ height: `${height}px` }"
			@pointerleave="focus = null"
		>
			<div class="relative">
				<div
					v-for="(stream, index) in streams"
					:key="stream.pool"
					class="absolute inset-x-0 flex items-center gap-3 rounded-lg border border-border-default bg-bg-elevated px-4"
					:style="{ height: `${STREAM}px`, top: `${streamCenter(index) - STREAM / 2}px` }"
					@pointerenter="focus = { pool: stream.pool }"
					@pointerleave="focus = null"
				>
					<UiIconBox :icon="stream.icon" size="sm" variant="surface" rounded="lg" />
					<div class="min-w-0">
						<p class="text-sm font-medium text-text-primary">
							{{ t(`components.delivery.ipPools.stream.${stream.pool}.name`) }}
						</p>
						<p class="text-xs text-text-secondary">
							{{ t(`components.delivery.ipPools.stream.${stream.pool}.short`) }}
						</p>
					</div>
				</div>
			</div>

			<svg
				:viewBox="`0 0 100 ${height}`"
				preserveAspectRatio="none"
				class="h-full w-full"
				fill="none"
			>
				<path
					v-for="path in paths"
					:key="`${path.pool}-${path.ip}-${path.kind}`"
					:d="path.d"
					class="transition-opacity duration-(--motion-moderate)"
					:class="[STROKE[path.kind].class, isDimmed(path) ? 'opacity-15' : '']"
					stroke-width="2"
					:stroke-dasharray="STROKE[path.kind].dash"
					vector-effect="non-scaling-stroke"
					:data-link="path.kind"
				/>
			</svg>

			<div class="relative">
				<div
					v-for="(row, index) in sorted"
					:key="row.ip"
					class="absolute inset-x-0 flex items-center gap-3 rounded-lg border px-4 transition-[top] duration-(--motion-moderate) ease-spring motion-reduce:transition-none"
					:class="
						row.change === 'none'
							? 'border-border-default bg-bg-elevated'
							: row.change === 'removed'
								? 'border-dashed border-border-default bg-transparent opacity-60'
								: 'border-dashed border-text-tertiary bg-bg-elevated'
					"
					:style="{ height: `${ROW}px`, top: `${rowTop(index)}px` }"
					@pointerenter="focus = { ip: row.ip }"
					@pointerleave="focus = null"
				>
					<CircleMinusIcon
						v-if="row.change === 'removed'"
						class="h-4 w-4 shrink-0 text-text-tertiary"
					/>
					<span
						v-else
						class="h-2.5 w-2.5 shrink-0 rounded-full"
						:class="healthDotClass[notes[row.ip]?.tone ?? 'neutral']"
					/>
					<div class="min-w-0">
						<p
							class="truncate font-mono text-sm text-text-primary"
							:class="row.change === 'removed' ? 'line-through' : ''"
						>
							{{ row.ip }}
						</p>
						<p class="truncate text-xs tabular-nums text-text-secondary">
							{{ notes[row.ip]?.text }}
						</p>
					</div>
				</div>
			</div>
		</div>

		<ul class="mt-5 flex flex-wrap gap-x-6 gap-y-2 text-xs text-text-secondary">
			<li v-for="kind in legend" :key="kind" class="flex items-center gap-2">
				<svg width="28" height="4" viewBox="0 0 28 4" class="shrink-0">
					<line
						x1="0"
						x2="28"
						y1="2"
						y2="2"
						stroke-width="2"
						:class="STROKE[kind].class"
						:stroke-dasharray="STROKE[kind].dash"
					/>
				</svg>
				{{ t(`components.delivery.ipPools.link.${kind}`) }}
			</li>
		</ul>
	</div>
</template>
