<script setup lang="ts">
import { fetchPublicToken } from '~/lib/publicTokenClient';
import { useRecipientTokenFlow } from '~/composables/useRecipientTokenFlow';
import RecipientStateCard from '~/components/recipient/RecipientStateCard.vue';
import PublicEmailFrame from '~/components/recipient/PublicEmailFrame.vue';

const { t, locale } = useI18n();

useHead({ title: () => t('recipient.archive.pageTitle') });

definePageMeta({
	layout: false,
});

interface ArchiveData {
	html: string;
	subject: string;
	/** The language the email is in; absent for a campaign's default copy. */
	language?: string;
	sentAt: number;
	organizationName: string;
}

// Which of the campaign's versions (language, A/B variant) this reader got.
// Not a credential, so it stays in the address, where a reload finds it.
const { v } = useRoute().query;
const version = typeof v === 'string' ? { v } : undefined;

// `archive_not_found` (a bad token, or archiving switched off) is the one
// reason the endpoint sends; anything else is a failed load.
const {
	state,
	data: archiveData,
	errorKey,
} = useRecipientTokenFlow({
	verify: (token) => fetchPublicToken<ArchiveData>('archive', token, undefined, version),
	missingTokenKey: 'recipient.archive.errors.missingToken',
	reasons: { archive_not_found: 'recipient.archive.errors.unavailable' },
	fallbackKey: 'recipient.archive.errors.loadFailed',
});

/** The email's language, when it is a tag `Intl` takes: templates accept any code. */
const language = computed(() => {
	try {
		return Intl.getCanonicalLocales(archiveData.value?.language)[0];
	} catch {
		return undefined;
	}
});

// The sent date sits next to the subject and reads in the email's language,
// else in the active UI locale.
const formattedDate = computed(() => {
	if (!archiveData.value?.sentAt) return '';
	return new Intl.DateTimeFormat(language.value ?? locale.value, {
		month: 'long',
		day: 'numeric',
		year: 'numeric',
	}).format(new Date(archiveData.value.sentAt));
});

// SEO
useSeoMeta({
	title: () =>
		archiveData.value
			? t('recipient.archive.seoTitleLoaded', {
					subject: archiveData.value.subject,
					organization: archiveData.value.organizationName,
				})
			: t('recipient.archive.seoTitle'),
	ogTitle: () => archiveData.value?.subject ?? t('recipient.archive.seoTitle'),
	ogDescription: () =>
		archiveData.value
			? t('recipient.archive.ogDescription', { organization: archiveData.value.organizationName })
			: undefined,
});
</script>

<template>
	<div class="min-h-dvh bg-bg-deep text-text-primary">
		<div v-if="state !== 'ready'" class="flex min-h-dvh items-center justify-center px-5">
			<RecipientStateCard
				v-if="state === 'loading'"
				bare
				variant="loading"
				:message="t('recipient.archive.loading')"
			/>
			<RecipientStateCard
				v-else
				bare
				variant="error"
				:heading="t('recipient.archive.errorHeading')"
				:message="errorKey ? t(errorKey) : undefined"
			/>
		</div>

		<PublicEmailFrame
			v-else-if="archiveData"
			:subject="archiveData.subject"
			:html="archiveData.html"
			:lang="language"
			:frame-title="t('recipient.archive.frameTitle')"
		>
			<template #meta>
				<p class="mt-1 text-sm break-words text-text-secondary">
					{{ archiveData.organizationName }}
					<span v-if="formattedDate"> &middot; {{ formattedDate }}</span>
				</p>
			</template>
		</PublicEmailFrame>
	</div>
</template>
