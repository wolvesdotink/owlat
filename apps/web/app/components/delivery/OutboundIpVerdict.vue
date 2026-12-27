<script setup lang="ts">
/**
 * What the mail server found out about one sending address, and the way to fix
 * it. Only a problem is tinted; a healthy address gets one quiet line, so a
 * server with many addresses is not a wall of green.
 */
import { DNSBL_LISTS, type DnsblListId } from '@owlat/shared/dnsbl';
import { outboundIpPresentation, type OutboundIpIdentityInput } from '~/utils/outboundIpStatus';
import { useLocalized } from '~/composables/useLocalized';
import { ArrowRightIcon, ExternalLinkIcon } from '@coolicons/vue';

const props = defineProps<{
	ip: OutboundIpIdentityInput & {
		dnsblListings?: DnsblListId[];
		fcrdns?: { ehlo: string } | null;
	};
}>();

const { t } = useI18n();
const localized = useLocalized();

const presentation = computed(() => outboundIpPresentation(props.ip));
const listings = computed(() => (props.ip.dnsblListings ?? []).map((id) => DNSBL_LISTS[id]));

const DOCS_BASE = 'https://docs.owlat.app';
</script>

<template>
	<div
		class="text-sm"
		:class="
			presentation.tone === 'error'
				? 'rounded-lg border px-3 py-2.5 border-error/20 bg-error/10 text-error'
				: presentation.tone === 'warning'
					? 'rounded-lg border px-3 py-2.5 border-warning/20 bg-warning/10 text-warning'
					: 'text-text-secondary'
		"
	>
		<p>
			{{ localized(presentation.detail) }}
			<template v-if="presentation.consequence">
				{{ localized(presentation.consequence) }}
			</template>
		</p>
		<p v-if="presentation.remediation" class="mt-1">
			{{ localized(presentation.remediation) }}
			<template v-if="ip.blockReasons?.includes('fcrdns')">
				<I18nT
					keypath="components.delivery.sendingDetails.ptrRemediation"
					tag="span"
					scope="global"
				>
					<template #ehlo>
						<code class="font-mono">{{ ip.fcrdns?.ehlo }}</code>
					</template>
				</I18nT>
			</template>
		</p>
		<NuxtLink
			v-if="presentation.linksBlocklistLookups"
			to="/dashboard/admin/delivery/transport#blocklist-lookups"
			class="mt-2 inline-flex items-center gap-1 font-medium underline underline-offset-2"
			data-testid="sending-details-blocklist-lookups"
		>
			{{ t('components.delivery.sendingDetails.openBlocklistLookups') }}
			<ArrowRightIcon class="w-3.5 h-3.5" />
		</NuxtLink>
		<div v-if="listings.length > 0" class="mt-2 flex flex-wrap gap-2">
			<a
				v-for="list in listings"
				:key="list.id"
				:href="`${DOCS_BASE}${list.runbookPath}`"
				target="_blank"
				rel="noopener"
				class="inline-flex items-center gap-1 font-medium underline underline-offset-2"
			>
				{{ t('components.delivery.sendingDetails.recoverySteps', { blocklist: list.name }) }}
				<ExternalLinkIcon class="w-3 h-3" />
			</a>
		</div>
	</div>
</template>
