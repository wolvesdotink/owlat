<script setup lang="ts">
/**
 * Per-language subject / preview-text editor for an email template.
 *
 * The card owns only the picking: which languages are offered (everything in
 * the catalog that is neither already supported nor the default), and which one
 * is currently open. The template's own state stays with the settings page,
 * which also holds the untouched rest of each language's payload — so adding or
 * removing a language is a REQUEST here (`add-language` / `remove-language`),
 * not a local edit.
 *
 * `translations` is a model rather than a prop because the two fields this card
 * edits are written straight into the page's per-language map, whose deep watch
 * is what marks the settings page dirty.
 */
import { languageOptions } from '~/data/languageOptions';
import { GlobeIcon, PlusIcon, TranslateIcon, TrashIcon } from '@coolicons/vue';

const props = defineProps<{
	/** Language codes the template currently carries overlays for. */
	supportedLanguages: string[];
	/** The template's default language — its copy lives on the template itself. */
	defaultLanguage: string;
}>();

/** The editable slice of each overlay, keyed by language code. */
const translations = defineModel<Record<string, { subject: string; previewText: string }>>(
	'translations',
	{ required: true }
);

const emit = defineEmits<{
	/** Add an overlay for this language (the page seeds its payload). */
	'add-language': [code: string];
	/** Drop this language's overlay entirely. */
	'remove-language': [code: string];
}>();

const { t } = useI18n();
const askConfirm = useConfirm();

/** Currently open language tab; null until one is picked. */
const selectedLanguage = ref<string | null>(null);

// UiDropdownMenu opens only through its `open` model; unbound, it never opens.
const addMenuOpen = ref(false);

// Languages still available to add: not already supported, and not the default
// (whose copy is edited on the template itself, not as an overlay).
const availableLanguages = computed(() =>
	languageOptions.filter(
		(lang) => !props.supportedLanguages.includes(lang.value) && lang.value !== props.defaultLanguage
	)
);

const selectedTranslation = computed(() => {
	if (!selectedLanguage.value) return null;
	return translations.value[selectedLanguage.value] || null;
});

const getLanguageLabel = (code: string) => {
	const lang = languageOptions.find((l) => l.value === code);
	return lang
		? t('dashboard.send.emails.detail.settings.languageWithNative', {
				label: t(lang.label),
				native: lang.nativeLabel,
			})
		: code;
};

const getLanguageNativeLabel = (code: string) => {
	const lang = languageOptions.find((l) => l.value === code);
	return lang?.nativeLabel || code;
};

// Opening the language just added is the point of adding it.
const addLanguage = (langCode: string) => {
	emit('add-language', langCode);
	selectedLanguage.value = langCode;
};

// Removal drops the whole overlay, translated body included, and saving
// persists that, so it is asked first like on the Translations page.
const removeLanguage = async (langCode: string) => {
	const confirmed = await askConfirm({
		title: t('dashboard.send.emails.detail.settings.translations.removeConfirmTitle', {
			language: getLanguageNativeLabel(langCode),
		}),
		body: t('dashboard.send.emails.detail.settings.translations.removeConfirmBody'),
		confirmText: t('dashboard.send.emails.detail.settings.translations.removeLanguage'),
		variant: 'danger',
	});
	if (!confirmed) return;
	emit('remove-language', langCode);
	if (selectedLanguage.value === langCode) {
		selectedLanguage.value = null;
	}
};
</script>

<template>
	<UiCard>
		<!-- Wraps on phones: "Add language" drops under the title rather than
		     squeezing the description into a narrow column. -->
		<div class="flex flex-wrap items-center justify-between gap-4 mb-6">
			<div class="flex min-w-0 flex-1 basis-64 items-center gap-3">
				<div class="p-2 shrink-0 rounded-lg bg-brand/10 flex items-center justify-center">
					<TranslateIcon class="w-5 h-5 text-brand" />
				</div>
				<div class="min-w-0">
					<h2 class="text-base font-medium text-text-primary">
						{{ t('dashboard.send.emails.detail.settings.translations.title') }}
					</h2>
					<p class="text-sm text-text-secondary">
						{{ t('dashboard.send.emails.detail.settings.translations.description') }}
					</p>
				</div>
			</div>

			<!-- Add Language Dropdown -->
			<UiDropdownMenu v-if="availableLanguages.length > 0" v-model:open="addMenuOpen">
				<template #trigger>
					<UiButton variant="secondary" size="sm">
						<template #iconLeft>
							<PlusIcon class="w-4 h-4" />
						</template>
						{{ t('dashboard.send.emails.detail.settings.translations.addLanguage') }}
					</UiButton>
				</template>

				<UiDropdownMenuItem
					v-for="lang in availableLanguages"
					:key="lang.value"
					@click="addLanguage(lang.value)"
				>
					<GlobeIcon class="w-4 h-4" />
					{{
						t('dashboard.send.emails.detail.settings.languageWithNative', {
							label: t(lang.label),
							native: lang.nativeLabel,
						})
					}}
				</UiDropdownMenuItem>
			</UiDropdownMenu>
		</div>

		<!-- Empty State -->
		<div
			v-if="supportedLanguages.length === 0"
			class="text-center py-8 border border-dashed border-border-subtle rounded-xl"
		>
			<GlobeIcon class="w-8 h-8 text-text-tertiary mx-auto mb-3" :stroke-width="1.5" />
			<p class="text-text-secondary mb-1">
				{{ t('dashboard.send.emails.detail.settings.translations.emptyTitle') }}
			</p>
			<p class="text-sm text-text-tertiary">
				{{ t('dashboard.send.emails.detail.settings.translations.emptyDescription') }}
			</p>
		</div>

		<!-- Language Tabs -->
		<div v-else>
			<!-- Language Pills -->
			<div class="flex flex-wrap gap-2 mb-6">
				<div
					v-for="langCode in supportedLanguages"
					:key="langCode"
					:class="[
						'flex items-center rounded-lg border transition-colors',
						selectedLanguage === langCode
							? 'bg-brand/10 border-brand text-brand'
							: 'bg-bg-surface border-border-default text-text-secondary hover:border-border-strong',
					]"
				>
					<button
						type="button"
						class="rounded-l-lg py-1.5 pl-3 pr-1.5 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand pointer-coarse:min-h-11"
						:aria-pressed="selectedLanguage === langCode"
						@click="selectedLanguage = langCode"
					>
						{{ getLanguageNativeLabel(langCode) }}
					</button>
					<UiTooltip :text="t('dashboard.send.emails.detail.settings.translations.removeLanguage')">
						<button
							type="button"
							class="mr-1 flex size-6 items-center justify-center rounded hover:bg-error/20 hover:text-error transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand pointer-coarse:size-11"
							:aria-label="
								t('dashboard.send.emails.detail.settings.translations.removeLanguageNamed', {
									language: getLanguageNativeLabel(langCode),
								})
							"
							@click="removeLanguage(langCode)"
						>
							<TrashIcon class="w-3.5 h-3.5" />
						</button>
					</UiTooltip>
				</div>
			</div>

			<!-- Selected Language Editor -->
			<Transition name="fade" mode="out-in">
				<div
					v-if="selectedLanguage && selectedTranslation"
					:key="selectedLanguage"
					class="border border-border-subtle rounded-xl p-6 bg-bg-surface/50"
				>
					<div class="flex items-center gap-2 mb-4">
						<GlobeIcon class="w-4 h-4 text-brand" />
						<h3 class="text-sm font-medium text-text-primary">
							{{ getLanguageLabel(selectedLanguage) }}
						</h3>
					</div>

					<div class="space-y-4">
						<UiInput
							v-model="selectedTranslation.subject"
							:label="t('dashboard.send.emails.detail.settings.translations.subjectLabel')"
							:placeholder="
								t('dashboard.send.emails.detail.settings.translations.subjectPlaceholder', {
									language: getLanguageNativeLabel(selectedLanguage),
								})
							"
							:help-text="t('dashboard.send.emails.detail.settings.translations.subjectHelp')"
						/>

						<UiTextarea
							v-model="selectedTranslation.previewText"
							:label="t('dashboard.send.emails.detail.settings.translations.previewLabel')"
							:placeholder="
								t('dashboard.send.emails.detail.settings.translations.previewPlaceholder', {
									language: getLanguageNativeLabel(selectedLanguage),
								})
							"
							:rows="2"
							:max-length="150"
							:help-text="t('dashboard.send.emails.detail.settings.translations.previewHelp')"
						/>
					</div>
				</div>

				<div v-else class="border border-dashed border-border-subtle rounded-xl p-8 text-center">
					<p class="text-text-secondary">
						{{ t('dashboard.send.emails.detail.settings.translations.selectPrompt') }}
					</p>
				</div>
			</Transition>
		</div>
	</UiCard>
</template>

<style scoped>
.fade-enter-active,
.fade-leave-active {
	transition: opacity var(--motion-fast) var(--ease-spring);
}

.fade-enter-from,
.fade-leave-to {
	opacity: 0;
}
</style>
