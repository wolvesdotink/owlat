<script setup lang="ts">
/** Edits a campaign's offer for Gmail's Promotions tab and saves it. */
import { api } from '@owlat/api';
import type { Id } from '@owlat/api/dataModel';
import type { FunctionArgs } from 'convex/server';
import {
	gmailPromotionIssue,
	type GmailImageProblem,
	type GmailPromotionField,
	type GmailPromotionProblem,
} from '@owlat/shared/gmailPromotion';
import GmailPromotionExample from './GmailPromotionExample.vue';
import { toLocalInputValue } from '~/utils/localDateTimeInput';

type Promotion = NonNullable<FunctionArgs<typeof api.campaigns.gmailPromotion.update>['promotion']>;

const props = defineProps<{
	campaignId: Id<'campaigns'>;
	/** When the campaign goes out, or null for a send right away. */
	startAt: number | null;
	promotion: Promotion | null;
	/** The brand kit's logo, when Gmail can load it. */
	logoUrl: string | null;
}>();

const isOpen = defineModel<boolean>('open', { required: true });
const { t } = useI18n();

const form = reactive({ description: '', discountCode: '', startsAt: '', endsAt: '', link: '' });
const assetId = ref<Id<'mediaAssets'> | null>(null);
/** Errors wait for the first try to save, then follow the fields. */
const isChecked = ref(false);

// Only on opening: a delivery of the stored offer meanwhile must not replace
// what is being typed.
watch(
	isOpen,
	(open) => {
		if (!open) return;
		const stored = props.promotion;
		Object.assign(form, {
			description: stored?.description ?? '',
			discountCode: stored?.discountCode ?? '',
			startsAt: stored?.startsAt === undefined ? '' : toLocalInputValue(stored.startsAt),
			endsAt: stored?.endsAt === undefined ? '' : toLocalInputValue(stored.endsAt),
			link: stored?.image?.link ?? '',
		});
		assetId.value = stored?.image?.mediaAssetId ?? null;
		isChecked.value = false;
	},
	{ immediate: true }
);

/** The zone the browser reads a `datetime-local` value in. */
const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const toInstant = (value: string) => (value ? new Date(value).getTime() : undefined);

const fields = computed(() => ({
	description: form.description.trim() || undefined,
	discountCode: form.discountCode.trim().toUpperCase() || undefined,
	startsAt: toInstant(form.startsAt),
	endsAt: toInstant(form.endsAt),
	// Without a picture the field is hidden, so nothing in it may hold up a save.
	imageLink: (assetId.value && form.link.trim()) || undefined,
}));

const { data: image, isLoading: isImageLoading } = useConvexQuery(
	api.campaigns.gmailPromotion.checkImage,
	() => (assetId.value ? { mediaAssetId: assetId.value } : 'skip')
);
const isPickerOpen = ref(false);

const IMAGE_PROBLEMS: Record<GmailImageProblem, string> = {
	notHttps: 'components.campaigns.gmailPromotion.problems.imageNotHttps',
	format: 'components.campaigns.gmailPromotion.problems.imageFormat',
	unknownSize: 'components.campaigns.gmailPromotion.problems.imageUnknownSize',
	ratio: 'components.campaigns.gmailPromotion.problems.imageRatio',
};
const PROBLEMS: Record<GmailPromotionProblem, string> = {
	empty: 'components.campaigns.gmailPromotion.problems.empty',
	mergeVariable: 'components.campaigns.gmailPromotion.problems.mergeVariable',
	descriptionTooLong: 'components.campaigns.gmailPromotion.problems.descriptionTooLong',
	invalidCode: 'components.campaigns.gmailPromotion.problems.invalidCode',
	invalidDate: 'components.campaigns.gmailPromotion.problems.invalidDate',
	endsBeforeStart: 'components.campaigns.gmailPromotion.problems.endsBeforeStart',
	linkMissing: 'components.campaigns.gmailPromotion.problems.linkMissing',
	invalidLink: 'components.campaigns.gmailPromotion.problems.invalidLink',
	linkTooLong: 'components.campaigns.gmailPromotion.problems.linkTooLong',
};

const issue = computed(() => gmailPromotionIssue(fields.value, assetId.value !== null));
/** The message under `field`, or without one the message about the whole offer. */
function errorOf(field?: GmailPromotionField): string | undefined {
	const found = isChecked.value ? issue.value : null;
	return found && found.field === field ? t(PROBLEMS[found.problem]) : undefined;
}
// Shown at once: the picture was picked, and only another one helps.
const imageError = computed(() => {
	if (!assetId.value || isImageLoading.value) return undefined;
	if (image.value === null) return t('components.campaigns.gmailPromotion.problems.imageGone');
	const problem = image.value?.problem;
	return problem ? t(IMAGE_PROBLEMS[problem]) : undefined;
});
const endsBeforeSend = computed(() => {
	const endsAt = fields.value.endsAt;
	return endsAt !== undefined && endsAt <= (props.startAt ?? Date.now());
});

const { run: update, isLoading: isSaving } = useBackendOperation(
	api.campaigns.gmailPromotion.update,
	{ label: () => t('components.campaigns.gmailPromotion.title') }
);

async function store(promotion: Promotion | null) {
	const result = await update({ campaignId: props.campaignId, promotion });
	if (result.ok) isOpen.value = false;
}

async function save() {
	isChecked.value = true;
	if (issue.value || imageError.value) return;
	const { imageLink, ...offer } = fields.value;
	await store({
		...offer,
		timeZone,
		...(assetId.value && imageLink
			? { image: { mediaAssetId: assetId.value, link: imageLink } }
			: {}),
	});
}
</script>

<template>
	<UiModal
		:open="isOpen"
		size="lg"
		:title="t('components.campaigns.gmailPromotion.title')"
		initial-focus="input"
		:persistent="isSaving"
		@update:open="isOpen = $event"
	>
		<!-- Not novalidate: a half-typed date reads as empty, and only the browser
		     can tell the two apart. -->
		<form id="gmail-promotion-form" class="space-y-5" @submit.prevent="save">
			<p class="text-sm text-text-secondary">
				{{ t('components.campaigns.gmailPromotion.intro') }}
			</p>

			<GmailPromotionExample
				:description="fields.description"
				:discount-code="fields.discountCode"
				:image-url="assetId && !imageError ? image?.url : undefined"
				:logo-url="logoUrl ?? undefined"
			/>

			<UiInput
				v-model="form.description"
				:label="t('components.campaigns.gmailPromotion.description')"
				:placeholder="t('components.campaigns.gmailPromotion.descriptionPlaceholder')"
				:help-text="t('components.campaigns.gmailPromotion.descriptionHelp')"
				:error="errorOf('description')"
			/>
			<UiInput
				v-model="form.discountCode"
				autocomplete="off"
				:label="t('components.campaigns.gmailPromotion.discountCode')"
				:help-text="t('components.campaigns.gmailPromotion.discountCodeHelp')"
				:error="errorOf('discountCode')"
			/>

			<div>
				<div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
					<UiInput
						v-model="form.startsAt"
						type="datetime-local"
						:label="t('components.campaigns.gmailPromotion.startsAt')"
						:error="errorOf('startsAt')"
					/>
					<UiInput
						v-model="form.endsAt"
						type="datetime-local"
						:label="t('components.campaigns.gmailPromotion.endsAt')"
						:error="errorOf('endsAt')"
					/>
				</div>
				<p class="text-sm text-text-tertiary mt-1">
					{{ t('components.campaigns.gmailPromotion.timeZone', { zone: timeZone }) }}
				</p>
				<p v-if="endsBeforeSend" role="status" class="text-sm text-warning mt-1">
					{{ t('components.campaigns.gmailPromotion.endsBeforeSend') }}
				</p>
			</div>

			<div>
				<p class="text-sm font-medium text-text-secondary mb-2">
					{{ t('components.campaigns.gmailPromotion.image') }}
				</p>
				<div class="flex flex-wrap items-center gap-2">
					<img
						v-if="assetId && image"
						:src="image.url"
						alt=""
						class="h-12 w-24 rounded border border-border-subtle object-cover"
					/>
					<UiButton type="button" variant="secondary" size="sm" @click="isPickerOpen = true">
						{{
							assetId
								? t('components.campaigns.gmailPromotion.replaceImage')
								: t('components.campaigns.gmailPromotion.chooseImage')
						}}
					</UiButton>
					<UiButton v-if="assetId" type="button" variant="ghost" size="sm" @click="assetId = null">
						{{ t('components.campaigns.gmailPromotion.removeImage') }}
					</UiButton>
				</div>
				<p v-if="imageError" role="alert" class="text-sm text-error mt-1">{{ imageError }}</p>
				<p v-else class="text-sm text-text-tertiary mt-1">
					{{ t('components.campaigns.gmailPromotion.imageHelp') }}
				</p>
			</div>
			<UiInput
				v-if="assetId"
				v-model="form.link"
				inputmode="url"
				placeholder="https://example.com/sale"
				:label="t('components.campaigns.gmailPromotion.link')"
				:help-text="t('components.campaigns.gmailPromotion.linkHelp')"
				:error="errorOf('imageLink')"
			/>

			<p class="text-sm text-text-tertiary">
				{{
					logoUrl
						? t('components.campaigns.gmailPromotion.logo')
						: t('components.campaigns.gmailPromotion.noLogo')
				}}
			</p>
			<p v-if="errorOf()" role="alert" class="text-sm text-error">{{ errorOf() }}</p>
		</form>

		<MediaPickerModal
			v-model:open="isPickerOpen"
			accept="image/png,image/jpeg"
			@select="assetId = $event.mediaAssetId as Id<'mediaAssets'>"
		/>

		<template #footer>
			<UiModalFooter>
				<UiButton
					v-if="promotion"
					variant="danger-ghost"
					class="mr-auto"
					:disabled="isSaving"
					@click="store(null)"
				>
					{{ t('components.campaigns.gmailPromotion.remove') }}
				</UiButton>
				<UiButton variant="secondary" :disabled="isSaving" @click="isOpen = false">
					{{ t('common.cancel') }}
				</UiButton>
				<UiButton type="submit" form="gmail-promotion-form" :loading="isSaving">
					{{ t('common.save') }}
				</UiButton>
			</UiModalFooter>
		</template>
	</UiModal>
</template>
