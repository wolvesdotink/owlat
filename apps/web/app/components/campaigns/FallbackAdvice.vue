<script setup lang="ts">
/**
 * What a fallback provider would change about this send: with none, or with one that
 * cannot take the mail yet, the audience waits for our own server's daily amount. Its
 * own component, so that only a send that waits asks how long.
 */
import { api } from '@owlat/api';

const props = defineProps<{
	advice: 'choose' | 'finish';
	provider: string | null;
	/** Eligible recipients, when this surface knows them. */
	audienceSize: number | null;
}>();

const { t } = useI18n();
const { formatNumber } = useFormat();
const { isAdmin } = usePermissions();

const { data: estimate } = useOrganizationQuery(
	api.analytics.reputationQueries.getCampaignSendEstimate,
	() => (props.audienceSize ? { recipientCount: props.audienceSize } : undefined)
);

const line = computed(() => {
	const key = 'components.campaigns.fallbackAdvice';
	if (props.advice === 'finish') return t(`${key}.finish`, { provider: props.provider ?? '' });
	const days = estimate.value?.estimatedDays ?? 0;
	if (days <= 1) return t(`${key}.choose`);
	return t(estimate.value?.isTruncated ? `${key}.moreThanDays` : `${key}.days`, {
		days: formatNumber(days),
	});
});
</script>

<template>
	<p class="mt-1.5 text-sm text-text-secondary" data-testid="fallback-advice">
		{{ line }}
		<NuxtLink
			v-if="isAdmin"
			to="/dashboard/admin/delivery/provider-routing"
			class="link font-medium"
			>{{ t(`components.campaigns.fallbackAdvice.link.${advice}`) }}</NuxtLink
		>
	</p>
</template>
