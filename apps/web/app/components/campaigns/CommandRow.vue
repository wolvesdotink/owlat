<script setup lang="ts">
import type { ContextMenuItem } from '@owlat/ui/components/ui/ContextMenu.vue';
import type { DecoratedRow } from '~/utils/campaignCommandRow';
import { useLocalized } from '~/composables/useLocalized';
import { useFormat } from '~/composables/useFormat';
import { useNow } from '~/composables/useNow';
import { formatNumber } from '~/utils/formatters';
import { sendPlanLength } from '~/lib/campaignSendPlan';
import { blockerFromStartRefusal, type StoredStartRefusal } from '~/lib/campaignRefusal';
import {
	activeStartHold,
	startHoldGivesUpAt,
	startHoldRowMetaKey,
} from '~/utils/campaignStartHold';
import {
	ArrowRightIcon,
	CirclePauseIcon,
	CopyIcon,
	MoreVerticalIcon,
	PlayIcon,
	SplitIcon,
	TrashIcon,
} from '@coolicons/vue';

const props = defineProps<{ row: DecoratedRow }>();

const emit = defineEmits<{
	open: [];
	runAction: [];
	abResults: [];
	duplicate: [];
	pause: [];
	/** The start of the pause the row shows. */
	resume: [pausedAt: number];
	delete: [];
}>();

const dropdownOpen = ref(false);

const { t, te, locale } = useI18n();
const { isAdmin, canSendCampaigns } = usePermissions();
const { formatPercentage, formatRelativeTime } = useFormat();
// A held start counts down to when the wait gives up; minutes are enough.
const now = useNow({ intervalMs: 60_000 });
const pointsFormat = computed(
	() => new Intl.NumberFormat(locale.value, { minimumFractionDigits: 1, maximumFractionDigits: 1 })
);

/**
 * The row model is decorated by the page (and by `~/utils/campaignAttention`),
 * both of which are module scope: their labels arrive as catalog keys, and this
 * is the render boundary that turns them into words.
 */
const message = useLocalized();

/**
 * The one send control a sending row offers. A campaign that paused itself has
 * no Resume here: its numbers are on the report, where "Review" leads, and the
 * person should see them first. Cancelling the rest is there too, for it names
 * how many people it is about.
 */
const sendControl = computed(() => {
	const { status, sendPause, sendCancel } = props.row.campaign;
	if (!canSendCampaigns.value || status !== 'sending' || sendCancel) return null;
	if (!sendPause) {
		return {
			id: 'pause',
			label: t('shared.campaignPause.pause'),
			icon: CirclePauseIcon,
			run: () => emit('pause'),
		};
	}
	if (sendPause.reason !== 'manual') return null;
	return {
		id: 'resume',
		label: t('shared.campaignPause.resume'),
		icon: PlayIcon,
		run: () => emit('resume', sendPause.pausedAt),
	};
});

// Right-click menu — the same verbs as the row's overflow dropdown + primary
// action (one action source, two entry points; Delete is withheld mid-send,
// mirroring the dropdown).
const contextItems = computed<ContextMenuItem[]>(() => {
	const items: ContextMenuItem[] = [
		{ id: 'open', label: t('common.open'), icon: ArrowRightIcon, run: () => emit('open') },
		...(sendControl.value ? [sendControl.value] : []),
		{
			id: 'duplicate',
			label: t('common.duplicate'),
			icon: CopyIcon,
			run: () => emit('duplicate'),
		},
	];
	if (props.row.campaign.status !== 'sending') {
		items.push({
			id: 'delete',
			label: t('common.delete'),
			icon: TrashIcon,
			danger: true,
			separatorBefore: true,
			run: () => emit('delete'),
		});
	}
	return items;
});

/**
 * A refused scheduled start: the stored reason, and the page that fixes it,
 * exactly as the editor's in-place note (`EditNotices`) shows them. The fix
 * pages are admin-only, so a member gets the "Review" action instead.
 */
const startRefusal = computed(() => {
	const refusal = props.row.campaign.startRefusal;
	return props.row.reason === 'start_refused' && refusal
		? blockerFromStartRefusal(refusal as StoredStartRefusal, (key) => te(key))
		: null;
});
const startRefusalFix = computed(() => (isAdmin.value ? (startRefusal.value?.fix ?? null) : null));

/** Meta line under the campaign name — one human sentence per state. */
const metaLine = computed(() => {
	const row = props.row;
	const c = row.campaign;
	const meta = 'components.campaigns.commandRow.meta';
	if (startRefusal.value) return message(startRefusal.value.message);
	if (row.reason === 'send_paused' && c.sendPause) {
		const { reason, count, sent, pausedAt } = c.sendPause;
		if (reason === 'manual') return t(`${meta}.pausedManual`, { at: formatDateTime(pausedAt) });
		const numbers = { count: formatNumber(count), sent: formatNumber(sent) };
		return reason === 'complaints'
			? t(`${meta}.pausedComplaints`, numbers)
			: t(`${meta}.pausedRefusals`, numbers);
	}
	if (row.reason === 'ab_decision') {
		const a = row.variantA;
		const b = row.variantB;
		if (a != null && b != null) {
			const diff = Math.abs(a - b);
			const leader = b >= a ? 'B' : 'A';
			if (diff >= 0.1)
				return t(`${meta}.variantLeads`, {
					variant: leader,
					points: pointsFormat.value.format(diff),
				});
			return t(`${meta}.variantsEven`);
		}
		return t(`${meta}.abInProgress`);
	}
	if (c.status === 'scheduled') {
		const hold = activeStartHold(c);
		if (hold) {
			return t(startHoldRowMetaKey(hold), {
				when: formatRelativeTime(startHoldGivesUpAt(hold, now.value)),
			});
		}
		return c.scheduledAt
			? t(`${meta}.scheduledFor`, { at: formatDateTime(c.scheduledAt) })
			: t(`${meta}.scheduled`);
	}
	if (c.sendCancel) {
		return t(`${meta}.restCancelled`, { at: formatDateTime(c.sendCancel.cancelledAt) });
	}
	// The status chip already names these states; the meta line only adds
	// detail it does not carry.
	if (c.status === 'sending' && row.sendPlan) {
		return t(`${meta}.sendingDay.${sendPlanLength(row.sendPlan)}`, {
			day: row.sendPlan.day,
			totalDays: row.sendPlan.totalDays,
		});
	}
	if (c.status === 'sending' || c.status === 'cancelled') return '';
	if (c.status === 'sent') {
		const recipients = c.statsDelivered ?? c.statsSent ?? 0;
		// The counters can lag the send records the report counts; "0 recipients"
		// next to a report that shows five is wrong, so a zero says only when.
		if (recipients === 0) return t(`${meta}.sentAt`, { at: formatDate(c.sentAt) });
		return t(`${meta}.sent`, {
			at: formatDate(c.sentAt),
			count: recipients.toLocaleString(locale.value),
		});
	}
	return t(`${meta}.updated`, { updated: formatCompactRelativeTime(c.updatedAt) });
});

/** Unsent campaigns have no rates yet, so the metric columns stay blank. */
const hasMetrics = computed(() => props.row.openRate != null || props.row.clickRate != null);
</script>

<template>
	<UiContextMenu :items="contextItems">
		<template #default="{ onContextmenu, onKeydown }">
			<!-- The name is the keyboard control that opens the campaign; the row
			     click is a larger pointer target for it. The row keeps its list-item
			     role, and the buttons on the right stay siblings, not children of a link. -->
			<li
				class="group flex items-center gap-4 px-4 sm:px-6 py-4 density-compact:py-2 hover:bg-bg-surface transition-colors duration-(--motion-fast) ease-spring cursor-pointer has-[.campaign-open:focus-visible]:ring-2 has-[.campaign-open:focus-visible]:ring-brand has-[.campaign-open:focus-visible]:ring-inset"
				@click="emit('open')"
				@contextmenu="onContextmenu"
				@keydown="onKeydown"
			>
				<div class="min-w-0 flex-1">
					<!-- Phones: the name wraps and the badge flows inline after it;
					     wider screens keep one truncated line. -->
					<div class="min-w-0 sm:flex sm:items-center sm:gap-2">
						<!-- native-title: the full name of a campaign the button truncates -->
						<button
							type="button"
							role="link"
							:class="[
								'campaign-open min-w-0 sm:truncate text-left text-text-primary focus-visible:outline-none',
								row.needsAttention ? 'font-semibold' : 'font-medium',
							]"
							:title="row.campaign.name"
							:aria-label="
								t('components.campaigns.commandRow.openCampaign', { name: row.campaign.name })
							"
							@click.stop="emit('open')"
						>
							{{ row.campaign.name }}
						</button>
						<span
							v-if="row.campaign.isABTest"
							class="inline-flex items-center gap-1 ml-1.5 sm:ml-0 px-1.5 py-0.5 rounded text-xs font-medium text-text-secondary bg-bg-elevated shrink-0 align-middle"
							:title="t('components.campaigns.commandRow.abTest')"
						>
							<SplitIcon class="w-3 h-3" />
							{{ t('components.campaigns.commandRow.abBadge') }}
						</span>
					</div>

					<div class="flex items-center gap-2 mt-1 min-w-0">
						<!-- One roll-up chip: attention reason when present, else status -->
						<span
							v-if="row.reasonChip"
							class="inline-flex items-center gap-1.5 text-xs text-text-secondary shrink-0"
						>
							<span :class="['w-1.5 h-1.5 rounded-full', row.reasonChip.dot]" />
							{{ message(row.reasonChip.label) }}
						</span>
						<span
							v-else
							:class="[
								'inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-xs font-medium shrink-0',
								row.statusBadge.color,
							]"
						>
							<component
								:is="row.statusBadge.icon"
								:class="[
									'w-3 h-3',
									row.campaign.status === 'sending' && !row.campaign.sendCancel
										? 'animate-spin motion-reduce:animate-none'
										: '',
								]"
								size="1em"
							/>
							{{ message(row.statusBadge.label) }}
						</span>
						<!-- A scheduled row's line turns into the start gate's wait when it
						     holds the start, so it is a status region while scheduled. -->
						<!-- native-title: the full refusal reason the line truncates -->
						<span
							v-if="metaLine"
							:role="row.campaign.status === 'scheduled' ? 'status' : undefined"
							data-testid="campaign-row-meta"
							class="text-xs text-text-tertiary truncate"
							:title="startRefusal ? metaLine : undefined"
							>{{ metaLine }}</span
						>
					</div>
				</div>

				<!-- Sparkline (A/B variant open-rate trend; hidden otherwise). The wrapper
			 owns the breakpoint: the svg's own inline-block would override `hidden`. -->
				<div v-if="row.spark.length >= 2" class="hidden md:block shrink-0">
					<UiSparkline
						:data="row.spark"
						:ariaLabel="
							t('components.campaigns.commandRow.sparklineLabel', { name: row.campaign.name })
						"
					/>
				</div>

				<!-- Kept in layout (invisible) when there are no rates, so actions stay aligned -->
				<div :class="['hidden sm:flex items-center gap-6 shrink-0', hasMetrics ? '' : 'invisible']">
					<div class="text-right w-16">
						<p class="text-sm font-semibold tabular-nums text-text-primary">
							{{ row.openRate != null ? formatPercentage(row.openRate, 1, false) : '—' }}
						</p>
						<p class="text-2xs text-text-tertiary">
							{{ t('components.campaigns.commandRow.openRate') }}
						</p>
					</div>
					<div class="text-right w-16">
						<p class="text-sm font-semibold tabular-nums text-text-primary">
							{{ row.clickRate != null ? formatPercentage(row.clickRate, 1, false) : '—' }}
						</p>
						<p class="text-2xs text-text-tertiary">
							{{ t('components.campaigns.commandRow.clickRate') }}
						</p>
					</div>
				</div>

				<!-- Primary action (attention verb / A/B results / view) + overflow.
				     One fixed width from sm up, so the metric columns line up across
				     rows whatever the verb ("Review" vs "Pick winner"). -->
				<div
					class="shrink-0 flex items-center justify-end gap-1 sm:w-44"
					@click.stop
					@keydown.enter.stop
					@keydown.space.stop
				>
					<UiButton
						v-if="startRefusalFix"
						size="sm"
						variant="secondary"
						:to="startRefusalFix.to"
						data-testid="campaign-row-refusal-fix"
					>
						{{ t(startRefusalFix.labelKey) }}
					</UiButton>
					<UiButton
						v-else-if="row.actionLabel"
						size="sm"
						variant="secondary"
						@click="emit('runAction')"
					>
						{{ message(row.actionLabel) }}
					</UiButton>
					<!-- Completed A/B tests keep a discoverable path to their results -->
					<button
						v-else-if="row.campaign.isABTest"
						type="button"
						class="text-xs font-medium text-brand hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand rounded px-1 py-1 pointer-coarse:min-h-11"
						@click="emit('abResults')"
					>
						{{ t('components.campaigns.commandRow.abResults') }}
					</button>
					<UiTooltip v-else :text="t('components.campaigns.commandRow.viewCampaign')">
						<button
							type="button"
							class="ui-hover-reveal p-2 rounded-lg text-text-tertiary hover:text-brand transition-colors duration-(--motion-fast) ease-spring focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
							:aria-label="t('components.campaigns.commandRow.viewCampaign')"
							@click="emit('open')"
						>
							<ArrowRightIcon class="w-4 h-4" />
						</button>
					</UiTooltip>

					<!-- Row overflow: Pause or Resume while sending, Duplicate, Delete.
					     Touch screens never hover, so there it stays visible. -->
					<UiDropdownMenu v-model:open="dropdownOpen">
						<template #trigger>
							<button
								type="button"
								class="ui-hover-reveal pointer-coarse:opacity-100! pointer-coarse:pointer-events-auto! p-2 rounded-lg text-text-tertiary hover:text-text-primary hover:bg-bg-elevated transition-colors duration-(--motion-fast) ease-spring focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
								:aria-label="t('components.campaigns.commandRow.moreActions')"
							>
								<MoreVerticalIcon class="w-4 h-4" />
							</button>
						</template>
						<UiDropdownMenuItem
							v-if="sendControl"
							:icon="sendControl.icon"
							:data-testid="`campaign-row-${sendControl.id}`"
							@click="sendControl.run()"
						>
							{{ sendControl.label }}
						</UiDropdownMenuItem>
						<UiDropdownMenuItem :icon="CopyIcon" @click="emit('duplicate')">
							{{ t('common.duplicate') }}
						</UiDropdownMenuItem>
						<UiDropdownDivider v-if="row.campaign.status !== 'sending'" />
						<UiDropdownMenuItem
							v-if="row.campaign.status !== 'sending'"
							:icon="TrashIcon"
							danger
							@click="emit('delete')"
						>
							{{ t('common.delete') }}
						</UiDropdownMenuItem>
					</UiDropdownMenu>
				</div>
			</li>
		</template>
	</UiContextMenu>
</template>
