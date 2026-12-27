<script setup lang="ts">
/**
 * The 30-day warm-up of one sending address: the daily limit per day, the part
 * already behind it filled, and a dot at its limit today. The dot leaves the
 * line when the mail server slowed an address down or let it go faster.
 *
 * The line below the chart says the same in words. Pointing at a day swaps it
 * for that day's limit.
 */
import { getWarmingCapForDay } from '@owlat/shared/warming';
import { WARMUP_CURVE, WARMUP_LAST_DAY, warmupPoint } from '~/utils/ipPools';

const props = defineProps<{
	day: number;
	dailyCap: number;
	/** Past the schedule: no limit applies. */
	isWarm: boolean;
	/** Not sending yet: the whole curve is still ahead. */
	isPlanned?: boolean;
}>();

const { t } = useI18n();
const { formatNumber } = useFormat();

const WIDTH = 240;
const HEIGHT = 64;
/** Room for the dot at the ends of the line. */
const INSET = 6;

const place = (point: { x: number; y: number }) => ({
	x: INSET + point.x * (WIDTH - 2 * INSET),
	y: INSET + point.y * (HEIGHT - 2 * INSET),
});
/** A staircase, because a limit holds until the schedule's next step. */
const line = WARMUP_CURVE.map(place)
	.map(({ x, y }, index) => (index === 0 ? `M${x},${y}` : `H${x} V${y}`))
	.join(' ');
const baseline = HEIGHT - INSET;
const area = `${line} V${baseline} H${INSET} Z`;

const today = computed(() => place(warmupPoint(props.day, props.dailyCap)));
const progress = computed(() => {
	if (props.isPlanned) return 0;
	return props.isWarm ? WIDTH : today.value.x;
});
const clipId = useId();

const hoveredDay = ref<number | null>(null);
function point(event: PointerEvent) {
	const box = (event.currentTarget as Element).getBoundingClientRect();
	const share = (((event.clientX - box.left) / box.width) * WIDTH - INSET) / (WIDTH - 2 * INSET);
	hoveredDay.value = 1 + Math.round(Math.min(Math.max(share, 0), 1) * (WARMUP_LAST_DAY - 1));
}
const hoveredX = computed(() =>
	hoveredDay.value === null ? 0 : place(warmupPoint(hoveredDay.value, 0)).x
);

const caption = computed(() => {
	if (hoveredDay.value !== null) {
		const cap = getWarmingCapForDay(hoveredDay.value);
		return Number.isFinite(cap)
			? t('components.delivery.ipPools.warmup.onDay', {
					day: hoveredDay.value,
					cap: formatNumber(cap),
				})
			: t('components.delivery.ipPools.warmup.lastDay', { day: hoveredDay.value });
	}
	if (props.isPlanned) {
		return t('components.delivery.ipPools.warmup.planned', {
			cap: formatNumber(props.dailyCap),
			days: WARMUP_LAST_DAY,
		});
	}
	return props.isWarm
		? t('components.delivery.ipPools.warmup.done')
		: t('components.delivery.ipPools.warmup.today', {
				day: props.day,
				days: WARMUP_LAST_DAY,
				cap: formatNumber(props.dailyCap),
			});
});
</script>

<template>
	<div data-testid="warmup-curve">
		<svg
			:viewBox="`0 0 ${WIDTH} ${HEIGHT}`"
			class="block h-16 w-full touch-pan-y"
			preserveAspectRatio="none"
			aria-hidden="true"
			@pointermove="point"
			@pointerleave="hoveredDay = null"
		>
			<defs>
				<clipPath :id="clipId">
					<rect x="0" y="0" :width="progress" :height="HEIGHT" />
				</clipPath>
			</defs>
			<line
				:x1="INSET"
				:x2="WIDTH - INSET"
				:y1="baseline"
				:y2="baseline"
				class="stroke-border-default"
				vector-effect="non-scaling-stroke"
			/>
			<path
				:d="line"
				fill="none"
				class="stroke-text-tertiary/60"
				stroke-width="1.5"
				stroke-dasharray="3 4"
				vector-effect="non-scaling-stroke"
			/>
			<g :clip-path="`url(#${clipId})`">
				<path :d="area" class="fill-success/15" />
				<path
					:d="line"
					fill="none"
					class="stroke-success"
					stroke-width="2"
					stroke-linejoin="round"
					vector-effect="non-scaling-stroke"
				/>
			</g>
			<line
				v-if="hoveredDay !== null"
				:x1="hoveredX"
				:x2="hoveredX"
				:y1="0"
				:y2="baseline"
				class="stroke-text-tertiary"
				vector-effect="non-scaling-stroke"
			/>
			<!-- A round-capped line of no length stays a circle however the box is stretched. -->
			<template v-if="!isPlanned && !isWarm">
				<path
					v-for="dot in [
						{ width: 13, tone: 'stroke-bg-elevated' },
						{ width: 9, tone: 'stroke-success' },
					]"
					:key="dot.width"
					:d="`M${today.x},${today.y} l0.001,0`"
					:class="dot.tone"
					:stroke-width="dot.width"
					stroke-linecap="round"
					vector-effect="non-scaling-stroke"
				/>
			</template>
		</svg>
		<p class="mt-1.5 text-xs tabular-nums text-text-secondary">{{ caption }}</p>
	</div>
</template>
