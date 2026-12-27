<script setup lang="ts">
/**
 * Settings → Sending IPs: which addresses the built-in mail server sends from,
 * and which kind of mail leaves from which.
 *
 * Edits collect in a draft, because applying them restarts the mail server.
 */
import { api } from '@owlat/api';
import type { OutboundIpPool } from '@owlat/shared/outboundIpPools';
import { useIpPools } from '~/composables/useIpPools';
import { isDesktopRuntime } from '~/lib/desktop/activeWorkspace';
import { useLocalized } from '~/composables/useLocalized';
import type { HealthTone } from '~/utils/healthTone';
import { poolLinks } from '~/utils/ipPools';
import { outboundIpPresentation } from '~/utils/outboundIpStatus';
import IpPoolAddDialog from '~/components/delivery/IpPoolAddDialog.vue';
import IpPoolAddress from '~/components/delivery/IpPoolAddress.vue';
import IpPoolMap from '~/components/delivery/IpPoolMap.vue';
import IpPoolReviewDialog from '~/components/delivery/IpPoolReviewDialog.vue';
import { NetworkIcon, PlusIcon, RedoIcon } from '@coolicons/vue';
import { SpinnerIcon } from '@owlat/ui/icons/SpinnerIcon';

const { t } = useI18n();
const localized = useLocalized();
const { formatNumber } = useFormat();

useHead({ title: () => t('dashboard.admin.delivery.ipPools.pageTitle') });
definePageMeta({ layout: 'admin', middleware: ['auth', 'admin'] });

const {
	overview,
	warming,
	reported,
	current,
	rows,
	pools,
	changes,
	problems,
	settling,
	setPools,
	reset,
	apply,
	isSaving,
	notice,
	refresh,
	isRefreshing,
} = useIpPools();
const { data, isLoading, error, refetch } = overview;

// Applying restarts a container, which only the platform admin may do.
const { data: isPlatformAdmin } = useConvexQuery(
	api.platformAdmin.platformAdmin.isPlatformAdmin,
	() => ({})
);
const canEdit = computed(() => current.value !== null && isPlatformAdmin.value === true);
// The desktop app has no server routes to save through.
const canSave = !isDesktopRuntime();

const states = computed(() => new Map(warming.value?.ips.map((ip) => [ip.ip, ip])));
const links = computed(() =>
	current.value
		? poolLinks(rows.value, current.value, (ip) => states.value.get(ip)?.active === true)
		: []
);
const notes = computed(() =>
	Object.fromEntries(
		rows.value.map((row): [string, { tone: HealthTone; text: string }] => {
			const state = states.value.get(row.ip);
			if (row.change === 'removed' || !state) {
				const key = row.change === 'added' || row.change === 'removed' ? row.change : 'waiting';
				return [row.ip, { tone: 'neutral', text: t(`components.delivery.ipPools.note.${key}`) }];
			}
			const { tone, label } = outboundIpPresentation(state);
			const text = state.active
				? t('components.delivery.ipPools.note.sent', { count: formatNumber(state.sentToday) })
				: localized(label);
			return [row.ip, { tone, text }];
		})
	)
);

const isAdding = ref(false);
const isReviewing = ref(false);

function openReview() {
	notice.value = null;
	isReviewing.value = true;
}
// Applied here, or by another admin while the review was open.
watch(
	() => changes.value.length,
	(count) => {
		if (count === 0) isReviewing.value = false;
	}
);
function add(ip: string, wanted: OutboundIpPool[]) {
	setPools(ip, wanted);
}

// The stored state is up to five minutes old, and edits are measured against it.
onMounted(() => refresh(false));

const {
	showDialog: showUnsavedDialog,
	confirmDiscard,
	cancelNavigation,
	setHasChanges,
} = useUnsavedChanges();
watch(
	() => changes.value.length > 0,
	(isDirty) => setHasChanges(isDirty),
	{ immediate: true }
);
function reviewInstead() {
	cancelNavigation();
	if (problems.value.length === 0) openReview();
}
</script>

<template>
	<div>
		<UiPageHeader
			class="mb-6"
			:title="t('dashboard.admin.delivery.ipPools.title')"
			:description="t('dashboard.admin.delivery.ipPools.lede')"
		>
			<template v-if="warming" #actions>
				<UiButton
					variant="secondary"
					:loading="isRefreshing && settling !== 'waiting'"
					data-testid="ip-pools-recheck"
					@click="refresh(true)"
				>
					<RedoIcon class="h-4 w-4" />
					{{ t('dashboard.admin.delivery.ipPools.recheck') }}
				</UiButton>
				<UiButton v-if="canEdit" data-testid="ip-pools-add" @click="isAdding = true">
					<PlusIcon class="h-4 w-4" />
					{{ t('dashboard.admin.delivery.ipPools.add') }}
				</UiButton>
			</template>
		</UiPageHeader>

		<UiQueryBoundary
			:loading="isLoading && !data"
			:error="error"
			:empty="!warming"
			:error-title="t('dashboard.admin.delivery.ipPools.errorTitle')"
			@retry="refetch"
		>
			<template #loading>
				<div class="space-y-6" role="status" aria-busy="true" :aria-label="t('common.loading')">
					<UiSkeleton class="h-72 rounded-(--radius-card)" />
					<UiSkeleton v-for="card in 2" :key="card" class="h-56 rounded-(--radius-card)" />
				</div>
			</template>
			<template #empty>
				<UiEmptyState
					:icon="NetworkIcon"
					:eyebrow="t('dashboard.admin.delivery.ipPools.title')"
					:title="t('dashboard.admin.delivery.ipPools.empty.title')"
					:description="t('dashboard.admin.delivery.ipPools.empty.description')"
				>
					<template #action>
						<UiButton to="/dashboard/admin/delivery/transport">
							{{ t('dashboard.admin.delivery.ipPools.empty.action') }}
						</UiButton>
					</template>
				</UiEmptyState>
			</template>

			<div class="space-y-6">
				<UiErrorAlert
					v-if="!reported"
					variant="warning"
					:message="t('dashboard.admin.delivery.ipPools.tooOld')"
				/>
				<UiErrorAlert
					v-else-if="isPlatformAdmin === false"
					variant="info"
					:message="t('dashboard.admin.delivery.ipPools.platformAdminOnly')"
				/>

				<div
					v-if="settling"
					class="flex items-start gap-3 rounded-lg border px-4 py-3 text-sm"
					:class="
						settling === 'waiting'
							? 'border-border-default bg-bg-elevated'
							: 'border-warning/30 bg-warning/5'
					"
					role="status"
					data-testid="ip-pools-settling"
				>
					<SpinnerIcon v-if="settling === 'waiting'" class="mt-0.5 h-4 w-4 shrink-0" />
					<div>
						<p class="font-medium text-text-primary">
							{{ t(`dashboard.admin.delivery.ipPools.settling.${settling}.title`) }}
						</p>
						<p class="text-text-secondary">
							{{
								settling === 'manual' && notice
									? notice.message
									: t(`dashboard.admin.delivery.ipPools.settling.${settling}.body`)
							}}
						</p>
					</div>
				</div>

				<template v-if="current">
					<UiCard class="hidden md:block">
						<h2 class="text-base font-medium text-text-primary">
							{{ t('dashboard.admin.delivery.ipPools.mapTitle') }}
						</h2>
						<p class="mb-6 text-sm text-text-secondary">
							{{ t('dashboard.admin.delivery.ipPools.mapSubtitle') }}
						</p>
						<IpPoolMap :rows="rows" :links="links" :notes="notes" />
					</UiCard>

					<h2 class="sr-only">{{ t('dashboard.admin.delivery.ipPools.addressesTitle') }}</h2>
					<IpPoolAddress
						v-for="row in rows"
						:key="row.ip"
						:row="row"
						:state="states.get(row.ip)"
						:can-edit="canEdit"
						@update:pools="setPools(row.ip, $event)"
						@remove="setPools(row.ip, [])"
						@undo="reset(row.ip)"
					/>
				</template>
				<DeliverySendingDetails
					v-else-if="data"
					:warming="warming"
					:volume="data.volume"
					hide-manage-link
				/>
			</div>
		</UiQueryBoundary>

		<Transition
			enter-active-class="transition duration-(--motion-moderate) ease-spring"
			enter-from-class="translate-y-4 opacity-0"
			leave-active-class="transition duration-(--motion-fast)"
			leave-to-class="opacity-0"
		>
			<div
				v-if="changes.length > 0"
				class="sticky bottom-[calc(var(--ui-bottom-chrome-height,0px)+1rem)] z-10 mt-6 flex flex-wrap items-center justify-end gap-3 rounded-xl border border-border-default bg-bg-elevated px-5 py-3 shadow-lg"
				data-testid="ip-pools-changes"
			>
				<div class="min-w-0 basis-full text-sm sm:flex-1" role="status">
					<p class="font-medium text-text-primary">
						{{
							t(
								'dashboard.admin.delivery.ipPools.changes',
								{ count: changes.length },
								changes.length
							)
						}}
					</p>
					<p v-if="problems.length === 0" class="hidden text-text-secondary sm:block">
						{{ t('dashboard.admin.delivery.ipPools.changesHint') }}
					</p>
					<p v-for="problem in problems" :key="problem.pool" class="text-error">
						{{ t(`components.delivery.ipPools.problem.${problem.reason}.${problem.pool}`) }}
					</p>
				</div>
				<UiButton variant="ghost" @click="reset()">{{ t('common.discard') }}</UiButton>
				<UiButton :disabled="problems.length > 0" data-testid="ip-pools-review" @click="openReview">
					{{ t('dashboard.admin.delivery.ipPools.review') }}
				</UiButton>
			</div>
		</Transition>

		<IpPoolAddDialog v-model:open="isAdding" :existing="rows.map((row) => row.ip)" @add="add" />
		<IpPoolReviewDialog
			v-model:open="isReviewing"
			:changes="changes"
			:pools="pools"
			:problems="problems"
			:is-saving="isSaving"
			:notice="notice"
			:can-save="canSave"
			@apply="apply"
		/>
		<UiUnsavedChangesDialog
			:show="showUnsavedDialog"
			@close="cancelNavigation"
			@discard="confirmDiscard"
			@save="reviewInstead"
		/>
	</div>
</template>
