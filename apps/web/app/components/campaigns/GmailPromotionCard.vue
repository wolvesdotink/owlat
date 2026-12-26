<script setup lang="ts">
/**
 * The campaign's offer for Gmail's Promotions tab, as one closed row: what is
 * set, what is wrong with it, and the dialog that edits it. The dialog saves on
 * its own, so the page's Save and Send never miss an edit made here.
 */
import { defineAsyncComponent } from 'vue';
import { api } from '@owlat/api';
import type { Id } from '@owlat/api/dataModel';
import { CircleWarningIcon } from '@coolicons/vue';
import { formatDateTime } from '~/utils/formatters';

const props = defineProps<{
	campaignId: Id<'campaigns'>;
	/** When the campaign goes out, or null for a send right away. */
	startAt: number | null;
	disabled?: boolean;
}>();

const { t } = useI18n();

// Opens on a click, so it loads then and not with the page.
const GmailPromotionDialog = defineAsyncComponent({
	loader: () => import('./GmailPromotionDialog.vue'),
	suspensible: false,
});

const { data } = useConvexQuery(api.campaigns.gmailPromotion.get, () => ({
	campaignId: props.campaignId,
}));
const promotion = computed(() => data.value?.promotion ?? null);

const summary = computed(() => {
	const offer = promotion.value;
	if (!offer) return t('components.campaigns.gmailPromotion.off');
	return [
		offer.description,
		offer.discountCode &&
			t('components.campaigns.gmailPromotion.code', { code: offer.discountCode }),
		offer.endsAt !== undefined &&
			t('components.campaigns.gmailPromotion.ends', { date: formatDateTime(offer.endsAt) }),
		offer.image && t('components.campaigns.gmailPromotion.withImage'),
	]
		.filter(Boolean)
		.join(' · ');
});

const warnings = computed(() => {
	const offer = promotion.value;
	if (!offer) return [];
	const endsTooEarly = offer.endsAt !== undefined && offer.endsAt <= (props.startAt ?? Date.now());
	const isImageUnusable = offer.image && (!data.value?.image || data.value.image.problem);
	return [
		...(endsTooEarly ? [t('components.campaigns.gmailPromotion.endsBeforeSend')] : []),
		...(isImageUnusable ? [t('components.campaigns.gmailPromotion.imageUnusable')] : []),
	];
});

const isOpen = ref(false);
// Kept mounted after the first opening, so closing plays its transition.
const wasOpened = ref(false);
function open() {
	wasOpened.value = true;
	isOpen.value = true;
}
</script>

<template>
	<div class="card p-6" data-testid="gmail-promotion-card">
		<div class="flex flex-wrap items-center justify-between gap-4">
			<div class="min-w-0 flex-1 basis-64">
				<h3 class="text-base font-medium text-text-primary">
					{{ t('components.campaigns.gmailPromotion.title') }}
				</h3>
				<p v-if="data" class="text-sm text-text-secondary mt-1 break-words">{{ summary }}</p>
			</div>
			<UiButton
				variant="secondary"
				class="shrink-0"
				:disabled="disabled || !data"
				:aria-label="
					promotion
						? t('components.campaigns.gmailPromotion.edit')
						: t('components.campaigns.gmailPromotion.add')
				"
				@click="open"
			>
				{{ promotion ? t('common.edit') : t('common.add') }}
			</UiButton>
		</div>
		<p
			v-for="warning in warnings"
			:key="warning"
			class="flex items-start gap-2 mt-3 text-sm text-text-primary"
		>
			<CircleWarningIcon class="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
			{{ warning }}
		</p>
		<GmailPromotionDialog
			v-if="wasOpened && data"
			v-model:open="isOpen"
			:campaign-id="campaignId"
			:start-at="startAt"
			:promotion="promotion"
			:logo-url="data.logoUrl"
		/>
	</div>
</template>
