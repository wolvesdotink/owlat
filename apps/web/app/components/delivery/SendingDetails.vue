<script setup lang="ts">
/** Operator-facing outbound identity, pool, warming, and DNSBL status. */
import type { FunctionReturnType } from 'convex/server';
import { api } from '@owlat/api';
import { DNSBL_LISTS } from '@owlat/shared/dnsbl';
import { formatNumber, formatCompactRelativeTime } from '~/utils/formatters';
import { healthChipClass, healthDotClass } from '~/utils/healthTone';
import { outboundIpPresentation } from '~/utils/outboundIpStatus';
import { useLocalized } from '~/composables/useLocalized';
import OutboundIpVerdict from './OutboundIpVerdict.vue';
import { ArrowRightIcon } from '@coolicons/vue';

type Overview = NonNullable<
	FunctionReturnType<typeof api.analytics.reputationQueries.getSendingOverview>
>;

const props = defineProps<{
	warming: Overview['warming'];
	volume: Overview['volume'];
	/** Set on the page the "Manage IPs" link leads to. */
	hideManageLink?: boolean;
}>();

const { t } = useI18n();

/**
 * The per-IP verdict comes out of `utils/outboundIpStatus`, a module-scope
 * definition set that carries i18n keys rather than sentences (the registry
 * convention); a plain string is still accepted so a value with nothing to
 * translate reads as itself.
 */
const localized = useLocalized();

const ips = computed(() =>
	(props.warming?.ips ?? []).map((ip) => ({
		...ip,
		presentation: outboundIpPresentation(ip),
		dnsblDefinitions: (ip.dnsblListings ?? []).map((id) => DNSBL_LISTS[id]),
	}))
);
const lastSynced = computed(() =>
	props.warming ? formatCompactRelativeTime(props.warming.syncedAt) : null
);

/**
 * The blocklist verdict is a STORED ENUM, so the word beside "Blocklists" is a
 * message rather than the value itself — the value is what the sweep wrote and
 * what code compares, and printing it made this one line the only English on an
 * otherwise translated card. A status the catalog does not know falls back to
 * the same sentence a missing one gets.
 */
const DNSBL_STATUS_KEYS: Readonly<Record<string, string>> = {
	unknown: 'components.delivery.sendingDetails.dnsblStatus.unknown',
	clean: 'components.delivery.sendingDetails.dnsblStatus.clean',
	degraded: 'components.delivery.sendingDetails.dnsblStatus.degraded',
	critical: 'components.delivery.sendingDetails.dnsblStatus.critical',
};
function dnsblLabel(status: string | null | undefined): string {
	const key = status === null || status === undefined ? undefined : DNSBL_STATUS_KEYS[status];
	return key === undefined ? t('common.unknown') : t(key);
}
</script>

<template>
	<UiCard padding="none" overflow="hidden">
		<div class="flex items-start justify-between gap-4 px-5 py-4 border-b border-border-subtle">
			<div>
				<h2 class="text-base font-medium text-text-primary">
					{{ t('components.delivery.sendingDetails.title') }}
				</h2>
				<p class="text-sm text-text-secondary mt-0.5">
					{{ t('components.delivery.sendingDetails.subtitle') }}
				</p>
			</div>
			<div class="flex shrink-0 flex-col items-end gap-1">
				<NuxtLink
					v-if="!hideManageLink"
					to="/dashboard/admin/delivery/ip-pools"
					class="inline-flex items-center gap-1 text-sm font-medium text-brand hover:text-brand-hover"
					data-testid="sending-details-manage"
				>
					{{ t('components.delivery.sendingDetails.manage') }}
					<ArrowRightIcon class="h-3.5 w-3.5" />
				</NuxtLink>
				<span v-if="lastSynced" class="text-xs text-text-tertiary">
					{{ t('components.delivery.sendingDetails.synced', { relativeTime: lastSynced }) }}
				</span>
			</div>
		</div>

		<div v-if="ips.length === 0" class="px-5 py-5 text-sm text-text-secondary">
			{{ t('components.delivery.sendingDetails.empty') }}
		</div>

		<div v-else class="divide-y divide-border-subtle">
			<section v-for="ip in ips" :key="ip.ip" class="px-5 py-4 space-y-3">
				<div class="flex items-start justify-between gap-4">
					<div class="flex items-start gap-2.5 min-w-0">
						<span
							class="w-2.5 h-2.5 rounded-full mt-1.5 shrink-0"
							:class="healthDotClass[ip.presentation.tone]"
							aria-hidden="true"
						/>
						<div class="min-w-0">
							<p class="font-mono text-sm text-text-primary truncate">{{ ip.ip }}</p>
							<p class="text-xs text-text-tertiary mt-0.5">
								{{
									t('components.delivery.sendingDetails.ipMeta', {
										pool: ip.pool,
										day: ip.currentDay,
										sent: formatNumber(ip.sentToday),
										cap: formatNumber(ip.dailyCap),
									})
								}}
							</p>
						</div>
					</div>
					<span
						class="px-2.5 py-1 rounded-full text-xs font-medium shrink-0"
						:class="healthChipClass[ip.presentation.tone]"
					>
						{{ localized(ip.presentation.label) }}
					</span>
				</div>

				<div class="grid grid-cols-1 md:grid-cols-3 gap-2 text-sm">
					<div class="rounded-lg bg-bg-surface px-3 py-2">
						<p class="text-xs text-text-tertiary">
							{{ t('components.delivery.sendingDetails.ptrRecord') }}
						</p>
						<p class="font-mono text-text-primary break-all mt-0.5">
							{{
								ip.fcrdns?.ptrNames.join(', ') || t('components.delivery.sendingDetails.notFound')
							}}
						</p>
					</div>
					<div class="rounded-lg bg-bg-surface px-3 py-2">
						<p class="text-xs text-text-tertiary">
							{{ t('components.delivery.sendingDetails.ehloHostname') }}
						</p>
						<p class="font-mono text-text-primary break-all mt-0.5">
							{{ ip.fcrdns?.ehlo || t('components.delivery.sendingDetails.notReported') }}
						</p>
					</div>
					<div class="rounded-lg bg-bg-surface px-3 py-2">
						<p class="text-xs text-text-tertiary">
							{{ t('components.delivery.sendingDetails.blocklists') }}
						</p>
						<p class="text-text-primary mt-0.5">
							{{ dnsblLabel(ip.dnsbl) }}
							<span v-if="ip.dnsblDefinitions.length > 0">
								·
								{{ ip.dnsblDefinitions.map((list) => list.name).join(', ') }}
							</span>
						</p>
					</div>
				</div>

				<OutboundIpVerdict :ip="ip" />
			</section>
		</div>

		<div
			class="flex items-center justify-between gap-3 px-5 py-3 bg-bg-surface border-t border-border-subtle"
		>
			<p class="text-sm text-text-secondary">
				{{ t('components.delivery.sendingDetails.totalSentToday') }}
			</p>
			<p class="text-sm font-medium text-text-primary tabular-nums">
				{{ formatNumber(volume.dailySendCount) }}
			</p>
		</div>
	</UiCard>
</template>
