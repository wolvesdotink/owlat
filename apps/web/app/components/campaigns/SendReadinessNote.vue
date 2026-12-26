<script setup lang="ts">
/**
 * "You can send to about N contacts today" — the ramp cap, shown WHERE THE
 * OPERATOR ACTS rather than discovered as a pre-flight refusal.
 *
 * The number comes from the same paced warming projection the binding gate and
 * the multi-day walker meter against (`campaigns/sendingReadiness.ts`), so this
 * line and the capacity schedule panel beside it can never disagree. The copy
 * itself is derived once in `~/lib/sendReadiness` because both surfaces that
 * render this note do (the campaign editor and the wizard's review step).
 *
 * Informational treatment, never the error one: a capped day is a normal state
 * for a warming deployment. Nothing renders at all
 * when capacity could not be measured — a readiness line nobody can stand behind
 * is worse than no line.
 */
import { fallbackAdvice, sendReadinessNote, type SendingReadiness } from '~/lib/sendReadiness';
import { useLocalized } from '~/composables/useLocalized';
import {
	CalendarClockCornerIcon,
	CircleCheckIcon,
	ClockIcon,
	TriangleWarningIcon,
} from '@coolicons/vue';

// The caller's class (spacing) belongs on the note, not on the live region
// that stays in the DOM while there is no note.
defineOptions({ inheritAttrs: false });

const props = defineProps<{
	readiness: SendingReadiness | null | undefined;
	/** Eligible recipients, when this surface knows them. */
	audienceSize?: number | null;
	/** Clock override for tests; defaults to the render-time wall clock. */
	now?: number;
}>();

const { locale } = useI18n();

/**
 * The copy is derived in `~/lib/sendReadiness`, which is module scope and so
 * never calls `useI18n`: it hands back a catalog key (with its parameters when
 * it has any), and this render boundary turns that into words. The numbers and
 * dates inside those parameters are formatted here too, which is why the active
 * locale travels down with them.
 */
const message = useLocalized();

const note = computed(() =>
	sendReadinessNote(props.readiness, {
		audienceSize: props.audienceSize ?? null,
		now: props.now ?? Date.now(),
		locale: locale.value,
	})
);

const advice = computed(() => fallbackAdvice(props.readiness, note.value?.tone));

const TONE = {
	ready: {
		box: 'bg-success/10 border-success/20',
		icon: 'text-success',
		name: CircleCheckIcon,
	},
	paced: {
		box: 'bg-accent/5 border-accent/20',
		icon: 'text-accent',
		name: CalendarClockCornerIcon,
	},
	waiting: {
		box: 'bg-warning/10 border-warning/20',
		icon: 'text-warning',
		name: ClockIcon,
	},
	caution: {
		box: 'bg-warning/10 border-warning/20',
		icon: 'text-warning',
		name: TriangleWarningIcon,
	},
} as const;

const tone = computed(() => TONE[note.value?.tone ?? 'ready']);
</script>

<template>
	<!-- Always in the DOM, so a note that changes as the audience or sender is
	     edited is announced. Empty, it takes no space. -->
	<div role="status" class="empty:hidden">
		<div
			v-if="note"
			v-bind="$attrs"
			class="flex items-start gap-3 p-3 border rounded-lg"
			:class="tone.box"
			data-testid="send-readiness-note"
		>
			<component :is="tone.name" class="w-5 h-5 shrink-0 mt-0.5" :class="tone.icon" />
			<div class="min-w-0">
				<p class="text-sm font-medium text-text-primary">{{ message(note.headline) }}</p>
				<p v-if="note.detail" class="text-sm text-text-secondary mt-0.5">
					{{ message(note.detail) }}
				</p>
				<LazyCampaignsFallbackAdvice
					v-if="advice"
					:advice="advice"
					:provider="readiness?.fallback?.label ?? null"
					:audience-size="audienceSize ?? null"
				/>
			</div>
		</div>
	</div>
</template>
