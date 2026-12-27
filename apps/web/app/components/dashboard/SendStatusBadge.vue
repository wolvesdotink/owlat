<script setup lang="ts">
/**
 * Status pill for an email send (campaign or transactional). Single home for
 * the status icon/variant config that was duplicated across the campaign-send
 * and transactional-send detail pages; they differed only in the fallback
 * status used for unknown values. The pill itself is UiBadge.
 */
import {
	CircleCheckIcon,
	CircleCloseIcon,
	ClockIcon,
	CursorClickIcon,
	EyeIcon,
	PaperPlaneIcon,
	TriangleWarningIcon,
	type IconComponent,
} from '@coolicons/vue';
import type { SendState } from '~/composables/useSendStateCopy';

interface Props {
	status: string;
	/** Where a queued email is, so that one that waits does not read as one on its way. */
	stage?: SendState['stage'];
	/** Status config to fall back to when `status` is not in the map. */
	fallback?: string;
}

const props = withDefaults(defineProps<Props>(), {
	fallback: 'queued',
});

const { t } = useI18n();

type SendStatusVariant = 'default' | 'success' | 'warning' | 'error' | 'neutral';

const STATUS_CONFIG: Record<string, { icon: IconComponent; variant: SendStatusVariant }> = {
	queued: { icon: ClockIcon, variant: 'neutral' },
	sent: { icon: PaperPlaneIcon, variant: 'default' },
	delivered: { icon: CircleCheckIcon, variant: 'success' },
	opened: { icon: EyeIcon, variant: 'default' },
	clicked: { icon: CursorClickIcon, variant: 'warning' },
	bounced: { icon: CircleCloseIcon, variant: 'error' },
	complained: { icon: TriangleWarningIcon, variant: 'error' },
	failed: { icon: CircleCloseIcon, variant: 'error' },
	cancelled: { icon: CircleCloseIcon, variant: 'neutral' },
};

const QUEUED_STAGE_CONFIG: Partial<
	Record<SendState['stage'], { icon: IconComponent; variant: SendStatusVariant }>
> = {
	waiting: { icon: ClockIcon, variant: 'warning' },
	at_own_server: { icon: PaperPlaneIcon, variant: 'neutral' },
	awaiting_feedback: { icon: PaperPlaneIcon, variant: 'neutral' },
};
const queuedStage = computed(() =>
	props.status === 'queued' && props.stage && QUEUED_STAGE_CONFIG[props.stage]
		? props.stage
		: undefined
);

const config = computed(
	() =>
		(queuedStage.value && QUEUED_STAGE_CONFIG[queuedStage.value]) ??
		STATUS_CONFIG[props.status] ??
		STATUS_CONFIG[props.fallback] ??
		STATUS_CONFIG['queued']!
);

/**
 * Translated pill text. A status outside the map keeps the old behaviour — the
 * raw value, capitalized — rather than painting a missing key at a recipient.
 */
const STATUS_LABEL_KEYS: Record<string, string> = {
	queued: 'components.dashboard.sendStatusBadge.status.queued',
	sent: 'components.dashboard.sendStatusBadge.status.sent',
	delivered: 'components.dashboard.sendStatusBadge.status.delivered',
	opened: 'components.dashboard.sendStatusBadge.status.opened',
	clicked: 'components.dashboard.sendStatusBadge.status.clicked',
	bounced: 'components.dashboard.sendStatusBadge.status.bounced',
	complained: 'components.dashboard.sendStatusBadge.status.complained',
	failed: 'components.dashboard.sendStatusBadge.status.failed',
	cancelled: 'components.dashboard.sendStatusBadge.status.cancelled',
};

const label = computed(() => {
	if (queuedStage.value) return t(`shared.sendState.stage.${queuedStage.value}`);
	const key = STATUS_LABEL_KEYS[props.status];
	return key ? t(key) : capitalize(props.status);
});
</script>

<template>
	<UiBadge :variant="config.variant" size="md" pill class="shrink-0">
		<template #icon>
			<component :is="config.icon" class="w-3 h-3" />
		</template>
		{{ label }}
	</UiBadge>
</template>
