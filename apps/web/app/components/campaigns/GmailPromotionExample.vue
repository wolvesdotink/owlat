<script setup lang="ts">
/**
 * A rough picture of an offer in Gmail's Promotions tab. Grey bars stand for the
 * sender and the subject, because Gmail draws the real one in its own way.
 */
defineProps<{
	description?: string;
	discountCode?: string;
	imageUrl?: string;
	logoUrl?: string;
}>();

const { t } = useI18n();
</script>

<template>
	<figure class="rounded-lg border border-border-subtle bg-bg-surface p-4">
		<div class="flex items-start gap-3">
			<!-- palette-ok: a brand logo is drawn for the light surface of an inbox -->
			<div
				class="h-10 w-10 shrink-0 overflow-hidden rounded-full border border-border-subtle bg-white p-1"
			>
				<img v-if="logoUrl" :src="logoUrl" alt="" class="h-full w-full object-contain" />
			</div>
			<div class="min-w-0 flex-1 space-y-2">
				<div class="h-2.5 w-24 rounded-full bg-text-tertiary/50" />
				<div class="h-2.5 w-3/4 rounded-full bg-text-tertiary/30" />
				<div class="flex flex-wrap gap-2 text-xs">
					<span
						v-if="description || !(discountCode || imageUrl)"
						class="max-w-full truncate rounded bg-success/15 px-2 py-0.5 font-medium text-success"
					>
						{{ description ?? t('components.campaigns.gmailPromotion.descriptionPlaceholder') }}
					</span>
					<span
						v-if="discountCode"
						class="max-w-full truncate rounded border border-border-default px-2 py-0.5 text-text-secondary"
					>
						{{ t('components.campaigns.gmailPromotion.code', { code: discountCode }) }}
					</span>
				</div>
				<img
					v-if="imageUrl"
					:src="imageUrl"
					alt=""
					class="aspect-[1.91] w-full max-w-60 rounded-lg object-cover"
				/>
			</div>
		</div>
		<figcaption class="mt-3 text-xs text-text-tertiary">
			{{ t('components.campaigns.gmailPromotion.example') }}
		</figcaption>
	</figure>
</template>
