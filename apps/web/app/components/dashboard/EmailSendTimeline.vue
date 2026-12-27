<script setup lang="ts">
import { defineAsyncComponent } from 'vue';
import {
	BracesIcon,
	CheckIcon,
	ChevronDownIcon,
	CircleCheckIcon,
	CircleCloseIcon,
	ClockIcon,
	CopyIcon,
	CursorClickIcon,
	ExternalLinkIcon,
	EyeIcon,
	HashIcon,
	PaperPlaneIcon,
	TriangleWarningIcon,
	type IconComponent,
} from '@coolicons/vue';
import type { SendState } from '~/composables/useSendStateCopy';

interface TimelineEvent {
	key: string;
	label: string;
	icon: IconComponent;
	colorClasses: string;
	timestamp: number | undefined;
	reached: boolean;
	delta?: string;
	extra?: string;
}

interface ClickedLink {
	url: string;
	clickedAt: number;
}

const props = defineProps<{
	status: string;
	/** Where the email is now; the caller's query carries it. */
	state?: SendState;
	queuedAt?: number;
	sentAt?: number;
	deliveredAt?: number;
	openedAt?: number;
	clickedAt?: number;
	bouncedAt?: number;
	complainedAt?: number;
	failedAt?: number;
	/** Withdrawn with the rest of its campaign. */
	cancelledAt?: number;
	openCount?: number;
	clickedLinks?: ClickedLink[];
	errorMessage?: string;
	errorCode?: string;
	/** A bounced send's class; its sentence says what Owlat already did about it. */
	bounceType?: 'hard' | 'soft';
	providerMessageId?: string;
	dataVariables?: Record<string, unknown>;
	/** The names the caller supplied; kept after the values are removed. */
	dataVariableNames?: string[];
	/** Whether this viewer gets the values: `hidden` without the role, `redacted` once removed. */
	dataVariablesAccess?: 'visible' | 'hidden' | 'redacted';
	/** When the stored values will be removed (the send's retention window). */
	dataVariablesRemovedAfter?: number;
	showQueued?: boolean;
}>();

const statusConfig: Record<string, { icon: IconComponent; color: string }> = {
	queued: { icon: ClockIcon, color: 'bg-bg-surface text-text-secondary' },
	sent: { icon: PaperPlaneIcon, color: 'bg-brand/10 text-brand' },
	delivered: { icon: CircleCheckIcon, color: 'bg-success/10 text-success' },
	opened: { icon: EyeIcon, color: 'bg-brand/10 text-brand' },
	clicked: { icon: CursorClickIcon, color: 'bg-warning/10 text-warning' },
	bounced: { icon: CircleCloseIcon, color: 'bg-error/10 text-error' },
	complained: { icon: TriangleWarningIcon, color: 'bg-error/10 text-error' },
	failed: { icon: CircleCloseIcon, color: 'bg-error/10 text-error' },
	cancelled: { icon: CircleCloseIcon, color: 'bg-bg-surface text-text-secondary' },
};

const { t, locale } = useI18n();

const formatTimestamp = (ts: number) => {
	return new Intl.DateTimeFormat(locale.value, {
		month: 'short',
		day: 'numeric',
		year: 'numeric',
		hour: 'numeric',
		minute: '2-digit',
		second: '2-digit',
	}).format(new Date(ts));
};

const formatDelta = (fromTs: number, toTs: number): string => {
	const diff = toTs - fromTs;
	if (diff < 0) return '';
	const seconds = Math.floor(diff / 1000);
	if (seconds < 60)
		return t('components.dashboard.emailSendTimeline.duration.seconds', { seconds });
	const minutes = Math.floor(seconds / 60);
	const remainSec = seconds % 60;
	if (minutes < 60)
		return remainSec > 0
			? t('components.dashboard.emailSendTimeline.duration.minutesSeconds', {
					minutes,
					seconds: remainSec,
				})
			: t('components.dashboard.emailSendTimeline.duration.minutes', { minutes });
	const hours = Math.floor(minutes / 60);
	const remainMin = minutes % 60;
	if (hours < 24)
		return remainMin > 0
			? t('components.dashboard.emailSendTimeline.duration.hoursMinutes', {
					hours,
					minutes: remainMin,
				})
			: t('components.dashboard.emailSendTimeline.duration.hours', { hours });
	const days = Math.floor(hours / 24);
	const remainHours = hours % 24;
	return remainHours > 0
		? t('components.dashboard.emailSendTimeline.duration.daysHours', { days, hours: remainHours })
		: t('components.dashboard.emailSendTimeline.duration.days', { days });
};

// Status progression order — bounced/complained/failed/cancelled branch off
const progressionOrder = ['queued', 'sent', 'delivered', 'opened', 'clicked'];
const errorStatuses = ['bounced', 'complained', 'failed', 'cancelled'];

const timelineEvents = computed<TimelineEvent[]>(() => {
	const events: TimelineEvent[] = [];
	const timestamps: Record<string, number | undefined> = {
		queued: props.queuedAt,
		sent: props.sentAt,
		delivered: props.deliveredAt,
		opened: props.openedAt,
		clicked: props.clickedAt,
		bounced: props.bouncedAt,
		complained: props.complainedAt,
		failed: props.failedAt,
		cancelled: props.cancelledAt,
	};

	// Determine the highest reached status in the progression
	const currentStatusIndex = progressionOrder.indexOf(props.status);
	// A failed, bounced or complained send has ended, so the timeline lists only
	// the steps that carry a timestamp and ends at that state instead of showing
	// the rest as not yet reached. A soft bounce ends it too: the MTA reports one
	// only after its own retries ran out, and Owlat never sends that row again.
	// Evidence recorded later (a late delivery callback, an open or click on a
	// soft-bounced or complained send) sets its timestamp and is shown then.
	const isError = errorStatuses.includes(props.status);

	// Build normal progression events
	const startIndex = props.showQueued ? 0 : 1;
	let prevTimestamp: number | undefined;

	for (let i = startIndex; i < progressionOrder.length; i++) {
		const key = progressionOrder[i]!;
		const ts = timestamps[key];
		const reached = isError ? ts != null : i <= currentStatusIndex && ts != null;
		if (isError && !reached) continue;
		const cfg = statusConfig[key]!;

		let delta: string | undefined;
		if (reached && ts && prevTimestamp) {
			const d = formatDelta(prevTimestamp, ts);
			if (d)
				delta = t('components.dashboard.emailSendTimeline.afterEvent', {
					duration: d,
					event:
						progressionOrder[i - 1] === 'queued'
							? t('components.dashboard.emailSendTimeline.events.queued')
							: (events[events.length - 1]?.label ?? ''),
				});
		}

		let extra: string | undefined;
		if (key === 'opened' && reached && props.openCount && props.openCount > 1) {
			extra = t('components.dashboard.emailSendTimeline.opensTotal', { count: props.openCount });
		}

		events.push({
			key,
			label: t(`components.dashboard.emailSendTimeline.events.${key}`),
			icon: cfg.icon,
			colorClasses: cfg.color,
			timestamp: ts,
			reached,
			delta,
			extra,
		});

		if (reached && ts) {
			prevTimestamp = ts;
		}
	}

	// Add error events if they occurred
	for (const errKey of errorStatuses) {
		const ts = timestamps[errKey];
		if (ts || errKey === props.status) {
			const cfg = statusConfig[errKey]!;
			let delta: string | undefined;
			if (prevTimestamp && ts) {
				const d = formatDelta(prevTimestamp, ts);
				if (d)
					delta = t('components.dashboard.emailSendTimeline.afterEvent', {
						duration: d,
						event:
							events[events.length - 1]?.label ||
							t('components.dashboard.emailSendTimeline.previousEvent'),
					});
			}
			events.push({
				key: errKey,
				label: t(`components.dashboard.emailSendTimeline.events.${errKey}`),
				icon: cfg.icon,
				colorClasses: cfg.color,
				timestamp: ts,
				reached: true,
				delta,
			});
		}
	}

	return events;
});

// The reason leads with a sentence; the raw code and error text stay one click
// away inside it. Loaded only for a send that did not arrive, so the reason
// catalog stays off the send page's first load.
const SendFailureReason = defineAsyncComponent(
	() => import('~/components/dashboard/SendFailureReason.vue')
);
const hasFailure = computed(
	() => Boolean(props.errorMessage || props.errorCode) || props.status === 'bounced'
);

const showDataVariables = ref(false);
const variableNames = computed(
	() => props.dataVariableNames ?? Object.keys(props.dataVariables ?? {})
);
const hasVariableValues = computed(
	() => props.dataVariablesAccess !== 'hidden' && props.dataVariablesAccess !== 'redacted'
);
const dataVariablesNote = computed(() => {
	if (props.dataVariablesAccess === 'redacted')
		return t('components.dashboard.emailSendTimeline.dataVariablesRedacted');
	if (props.dataVariablesAccess === 'hidden')
		return t('components.dashboard.emailSendTimeline.dataVariablesHidden');
	if (props.dataVariablesRemovedAfter)
		return t('components.dashboard.emailSendTimeline.dataVariablesRemovedAfter', {
			date: formatTimestamp(props.dataVariablesRemovedAfter),
		});
	return null;
});
const { copy, copiedKey } = useCopyToClipboard();
const messageIdCopied = computed(() => copiedKey.value === 'message-id');

const copyMessageId = async () => {
	if (!props.providerMessageId) return;
	await copy(props.providerMessageId, 'message-id');
};
</script>

<template>
	<div class="space-y-6">
		<LazyDashboardSendStateNote v-if="state" :state="state" />

		<!-- Timeline -->
		<div class="card p-6">
			<h3 class="text-base font-medium text-text-primary mb-6">
				{{ t('components.dashboard.emailSendTimeline.title') }}
			</h3>

			<div class="space-y-1">
				<div
					v-for="(event, index) in timelineEvents"
					:key="event.key"
					class="relative"
					data-testid="timeline-event"
					:data-key="event.key"
				>
					<!-- Timeline connector line -->
					<div
						v-if="index < timelineEvents.length - 1"
						class="absolute left-5 top-10 bottom-0 w-px"
						:class="
							event.reached && timelineEvents[index + 1]?.reached
								? 'bg-border-subtle'
								: 'border-l border-dashed border-border-subtle'
						"
					/>

					<!-- Event item -->
					<div class="flex items-start gap-4 py-3">
						<!-- Icon -->
						<div
							class="flex-shrink-0 w-10 h-10 rounded-full flex items-center justify-center"
							:class="event.reached ? event.colorClasses : 'bg-bg-surface text-text-tertiary'"
						>
							<component :is="event.icon" class="w-5 h-5" />
						</div>

						<!-- Content -->
						<div class="flex-1 min-w-0">
							<div class="flex items-center gap-2">
								<p
									class="text-sm font-medium"
									:class="event.reached ? 'text-text-primary' : 'text-text-tertiary'"
								>
									{{ event.label }}
								</p>
								<span
									v-if="event.delta"
									class="text-xs text-text-tertiary bg-bg-surface px-1.5 py-0.5 rounded"
								>
									{{ event.delta }}
								</span>
							</div>
							<p v-if="event.reached && event.timestamp" class="text-text-secondary text-xs mt-0.5">
								{{ formatTimestamp(event.timestamp) }}
							</p>
							<p v-else-if="!event.reached" class="text-text-tertiary text-xs mt-0.5">
								{{ t('components.dashboard.emailSendTimeline.notReached') }}
							</p>
							<p v-if="event.extra" class="text-text-tertiary text-xs mt-0.5">
								{{ event.extra }}
							</p>
						</div>
					</div>
				</div>
			</div>
		</div>

		<!-- Clicked Links -->
		<div v-if="clickedLinks && clickedLinks.length > 0" class="card p-6">
			<h3 class="text-base font-medium text-text-primary mb-4">
				{{ t('components.dashboard.emailSendTimeline.clickedLinks') }}
			</h3>
			<div class="space-y-3">
				<div
					v-for="(link, index) in clickedLinks"
					:key="index"
					class="flex items-start gap-3 text-sm"
				>
					<ExternalLinkIcon class="w-4 h-4 text-text-tertiary mt-0.5 flex-shrink-0" />
					<div class="min-w-0">
						<a
							:href="link.url"
							target="_blank"
							rel="noopener noreferrer"
							class="text-brand hover:underline break-all"
						>
							{{ link.url }}
						</a>
						<p class="text-text-tertiary text-xs mt-0.5">
							{{ formatTimestamp(link.clickedAt) }}
						</p>
					</div>
				</div>
			</div>
		</div>

		<!-- Error Details -->
		<div v-if="hasFailure" class="card p-6 bg-error-subtle border-error/20">
			<div class="flex items-center gap-3 mb-3">
				<TriangleWarningIcon class="w-5 h-5 text-error" />
				<h3 class="text-base font-medium text-error">
					{{ t('components.dashboard.emailSendTimeline.errorDetails') }}
				</h3>
			</div>
			<SendFailureReason
				:status="status"
				:bounce-type="bounceType"
				:error-code="errorCode"
				:provider-text="errorMessage"
			/>
		</div>

		<!-- Provider Message ID -->
		<div v-if="providerMessageId" class="card p-4">
			<div class="flex items-center justify-between">
				<div class="flex items-center gap-3 min-w-0">
					<HashIcon class="w-4 h-4 text-text-tertiary flex-shrink-0" />
					<div class="min-w-0">
						<p class="text-xs text-text-tertiary">
							{{ t('components.dashboard.emailSendTimeline.providerMessageId') }}
						</p>
						<p class="text-sm text-text-secondary font-mono truncate">{{ providerMessageId }}</p>
					</div>
				</div>
				<UiButton
					variant="secondary"
					size="sm"
					class="gap-1.5 flex-shrink-0"
					@click="copyMessageId"
				>
					<component :is="messageIdCopied ? CheckIcon : CopyIcon" class="w-3.5 h-3.5" />
					{{ messageIdCopied ? t('common.copied') : t('common.copy') }}
				</UiButton>
			</div>
		</div>

		<!-- Data Variables (transactional only) -->
		<div v-if="variableNames.length > 0" class="card p-6">
			<!-- The heading wraps the disclosure button: a heading inside a button
			     is not announced as a heading. -->
			<h3 v-if="hasVariableValues" class="text-base font-medium text-text-primary">
				<button
					type="button"
					class="flex items-center justify-between w-full text-left rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
					:aria-expanded="showDataVariables"
					@click="showDataVariables = !showDataVariables"
				>
					<span class="flex items-center gap-3">
						<BracesIcon class="w-5 h-5 text-text-tertiary" aria-hidden="true" />
						{{ t('components.dashboard.emailSendTimeline.dataVariables') }}
					</span>
					<ChevronDownIcon
						class="w-5 h-5 text-text-tertiary transition-transform"
						:class="{ 'rotate-180': showDataVariables }"
						aria-hidden="true"
					/>
				</button>
			</h3>
			<h3 v-else class="flex items-center gap-3 text-base font-medium text-text-primary">
				<BracesIcon class="w-5 h-5 text-text-tertiary" aria-hidden="true" />
				{{ t('components.dashboard.emailSendTimeline.dataVariables') }}
			</h3>
			<p
				v-if="dataVariablesNote"
				class="mt-2 text-sm text-text-tertiary"
				data-testid="data-variables-note"
			>
				{{ dataVariablesNote }}
			</p>
			<div v-if="hasVariableValues && showDataVariables" class="mt-4">
				<pre
					class="text-sm text-text-secondary bg-bg-surface rounded-lg p-4 overflow-x-auto font-mono"
					>{{ JSON.stringify(dataVariables, null, 2) }}</pre>
			</div>
			<ul v-else-if="!hasVariableValues" class="mt-4 flex flex-wrap gap-2">
				<li
					v-for="name in variableNames"
					:key="name"
					class="font-mono text-xs text-text-secondary bg-bg-surface rounded px-2 py-1"
				>
					{{ name }}
				</li>
			</ul>
		</div>
	</div>
</template>
