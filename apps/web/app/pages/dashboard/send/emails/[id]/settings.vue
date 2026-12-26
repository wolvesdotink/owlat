<script setup lang="ts">
import { api } from '@owlat/api';
import { languageOptions } from '~/data/languageOptions';
import { emailSettingsSave } from '~/composables/emailSettingsSave';
import { readTranslationOverlays } from '~/utils/translationOverlays';
import { useEditorDirtyTracking } from '~/composables/useEditorDirtyTracking';
import {
	ArrowLeftIcon,
	CheckIcon,
	CircleWarningIcon,
	GlobeIcon,
	SettingsIcon,
	TriangleWarningIcon,
} from '@coolicons/vue';

const { t } = useI18n();

useHead({ title: () => t('dashboard.send.emails.detail.settings.pageTitle') });

definePageMeta({
	layout: 'dashboard',
	middleware: 'auth',
});

const router = useRouter();
const templateId = useRouteId<'emailTemplates'>();
const { showToast } = useToast();
const { showOperationError } = useOperationErrorToast();
const { renderSettings } = useEmailTheme();

// Fetch template data
const {
	data: template,
	isLoading: templateLoading,
	error: templateError,
	refetch: refetchTemplate,
} = useConvexQuery(api.emailTemplates.emails.get, () => ({ templateId: templateId.value }));

// Mutations
const { run: updateTemplate } = useBackendOperation(api.emailTemplates.emails.update, {
	label: () => t('dashboard.send.emails.detail.settings.operations.save'),
});
const { run: changeTemplateType } = useBackendOperation(api.emailTemplates.emails.changeType, {
	label: () => t('dashboard.send.emails.detail.settings.operations.changeType'),
});
// Changing the default language re-keys subject/preview/body — it must route
// through `setDefaultLanguage`, not a plain field patch.
const { run: promoteDefaultLanguage } = useBackendOperation(
	api.emailTemplates.i18n.setDefaultLanguage,
	{ label: () => t('dashboard.send.emails.detail.settings.operations.changeDefaultLanguage') }
);

// Form state
const form = reactive({
	type: 'marketing' as 'marketing' | 'transactional',
	subject: '',
	previewText: '',
	defaultLanguage: 'en',
	supportedLanguages: [] as string[],
	/** `null` follows the brand kit. */
	isLightOnly: null as boolean | null,
});

// Translations keyed by language code (only the fields this page edits)
const translations = ref<Record<string, { subject: string; previewText: string }>>({});

// Full per-language translation payload as last persisted, incl. fields this
// page does not edit (e.g. `blocks`). Retained so saving here never drops them.
const rawTranslations = ref<Record<string, Record<string, unknown>>>({});

// The row's stored translations could not be read. The page then shows none
// and does not save: a save writes the whole blob, so it would replace text
// the row still holds with what this read could not see.
const storedTranslationsUnreadable = ref(false);

const isSaving = ref(false);

// The default language as last persisted. Changing the form's defaultLanguage
// away from this triggers the content-swapping `setDefaultLanguage` path.
const persistedDefaultLanguage = ref('en');
const persistedType = ref<'marketing' | 'transactional'>('marketing');

// Get language native label
const getLanguageNativeLabel = (code: string) => {
	const lang = languageOptions.find((l) => l.value === code);
	return lang?.nativeLabel || code;
};

// Unsaved-changes guard; `onSave` (late-bound) throws on a failed save so the
// user stays on the page with their edits.
const {
	showDialog: showUnsavedDialog,
	isSavingBeforeLeave,
	confirmDiscard,
	confirmSave,
	cancelNavigation,
	setHasChanges,
} = useUnsavedChanges({
	onSave: async () => {
		if (!(await handleSave())) throw new Error('Save failed');
	},
});

// Load → dirty loop via the shared tracker, whose deferred "initialized" flag
// keeps the writes `initialize` makes on load from tripping the change watcher
// (the old hand-rolled deep watch fired during init → false-positive "Unsaved").
const { hasChanges, markClean } = useEditorDirtyTracking({
	source: template,
	initialize: (t) => {
		form.type = t.type;
		persistedType.value = t.type;
		form.subject = t.subject || '';
		form.previewText = t.previewText || '';
		form.defaultLanguage = t.defaultLanguage || 'en';
		persistedDefaultLanguage.value = t.defaultLanguage || 'en';
		form.supportedLanguages = [...(t.supportedLanguages || [])];
		form.isLightOnly = t.isLightOnly ?? null;

		const overlays = readTranslationOverlays(t.translations);
		storedTranslationsUnreadable.value = overlays === null;
		const edited: Record<string, { subject: string; previewText: string }> = {};
		const retained: Record<string, Record<string, unknown>> = {};
		for (const [lang, entry] of Object.entries(overlays ?? {})) {
			// Retain the full per-language payload so non-edited fields survive a save.
			retained[lang] = { ...entry };
			edited[lang] = { subject: entry.subject || '', previewText: entry.previewText || '' };
		}
		translations.value = edited;
		rawTranslations.value = retained;
	},
	watchSources: [() => form, () => translations.value],
	onDirtyChange: setHasChanges,
});

// Add language
const addLanguage = (langCode: string) => {
	if (!form.supportedLanguages.includes(langCode)) {
		form.supportedLanguages.push(langCode);
		translations.value[langCode] = { subject: '', previewText: '' };
		rawTranslations.value[langCode] = {};
	}
};

// Remove language
const removeLanguage = (langCode: string) => {
	form.supportedLanguages = form.supportedLanguages.filter((l) => l !== langCode);
	delete translations.value[langCode];
	delete rawTranslations.value[langCode];
};

// Build translations JSON for saving
const buildTranslationsJson = () => {
	const result: Record<string, Record<string, unknown>> = {};
	for (const lang of form.supportedLanguages) {
		if (translations.value[lang]) {
			// Merge the editable fields onto the retained payload so per-block
			// translations (and any other fields) are preserved, not overwritten.
			result[lang] = {
				...rawTranslations.value[lang],
				subject: translations.value[lang].subject,
				previewText: translations.value[lang].previewText,
			};
		}
	}
	return JSON.stringify(result);
};

// Save handler. Resolves to whether the save succeeded so the unsaved-changes
// guard keeps the user on the page (with their edits) when it fails.
const handleSave = async (): Promise<boolean> => {
	// The row the writes and their delivery HTML are built on.
	const row = template.value;
	if (!row || storedTranslationsUnreadable.value) return false;
	isSaving.value = true;
	try {
		const outcome = await emailSettingsSave({
			persistedDefaultLanguage: persistedDefaultLanguage.value,
			selectedDefaultLanguage: form.defaultLanguage,
			// Promotable targets: `emailSettingsSave` persists this payload before
			// the swap, so a just-added overlay is valid without a prior save.
			overlayLanguages: Object.keys(translations.value),
			updatePayload: {
				subject: form.subject,
				// '' clears a stored preview text; leaving it out would keep it.
				previewText: form.previewText,
				defaultLanguage: form.defaultLanguage,
				supportedLanguages: form.supportedLanguages,
				translations: buildTranslationsJson(),
				isLightOnly: form.isLightOnly,
			},
			base: {
				content: row.content,
				translations: row.translations,
				revision: row.contentRevision ?? 0,
			},
			renderOptions: {
				organization: renderSettings.value,
				variableType: 'personalization',
				isLightOnly: form.isLightOnly ?? undefined,
			},
			update: (payload) => updateTemplate({ templateId: templateId.value, ...payload }),
			setDefaultLanguage: (payload) =>
				promoteDefaultLanguage({ templateId: templateId.value, ...payload }),
		});

		switch (outcome.status) {
			case 'failed':
				// The mutation already surfaced its own error toast.
				return false;
			case 'render-failed':
				showOperationError(outcome.error);
				return false;
			case 'no-overlay':
				showToast(
					t('dashboard.send.emails.detail.settings.toasts.missingOverlay', {
						language: getLanguageNativeLabel(outcome.language),
					}),
					'error'
				);
				return false;
			case 'language-promoted':
				if (form.type !== persistedType.value) {
					if (!(await changeTemplateType({ templateId: templateId.value, type: form.type })).ok) {
						return false;
					}
					persistedType.value = form.type;
				}
				// `setDefaultLanguage` re-keyed subject/preview/body; the live query
				// reloads the form. Reflect the new default so a follow-up save is a
				// plain patch, not another (now no-op) swap attempt.
				persistedDefaultLanguage.value = form.defaultLanguage;
				markClean();
				// A hand-written text version stays with the language it is in, so the
				// new default goes out with another one: say where the author's went.
				showToast(
					row.plainTextOverride?.trim()
						? t('dashboard.send.emails.detail.settings.toasts.defaultLanguageUpdatedTextKept', {
								language: getLanguageNativeLabel(row.defaultLanguage || 'en'),
							})
						: t('dashboard.send.emails.detail.settings.toasts.defaultLanguageUpdated')
				);
				return true;
			case 'saved':
				if (form.type !== persistedType.value) {
					if (!(await changeTemplateType({ templateId: templateId.value, type: form.type })).ok) {
						return false;
					}
					persistedType.value = form.type;
				}
				// A save without translations may have relabelled the default.
				persistedDefaultLanguage.value = form.defaultLanguage;
				markClean();
				showToast(t('dashboard.send.emails.detail.settings.toasts.saved'));
				return true;
		}
		return false;
	} finally {
		isSaving.value = false;
	}
};

// Navigation; `router.push` trips the unsaved-changes route guard when dirty.
const handleBack = () => {
	router.push(`/dashboard/send/emails/${templateId.value}/edit`);
};
</script>

<template>
	<div class="h-[calc(100dvh-var(--titlebar-h,0px)-64px)] flex flex-col bg-bg-base">
		<!-- Header. Its content sits in the same centred column as the form,
		     so Save stays next to what it saves on a wide screen. -->
		<div class="shrink-0 h-14 border-b border-border-subtle bg-bg-elevated px-4">
			<div class="mx-auto flex h-full w-full max-w-3xl items-center justify-between gap-3">
				<div class="flex min-w-0 items-center gap-2 sm:gap-4">
					<button
						type="button"
						class="shrink-0 p-2 rounded-lg text-text-secondary hover:text-text-primary hover:bg-bg-surface transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
						@click="handleBack"
						:aria-label="t('common.back')"
					>
						<ArrowLeftIcon class="w-5 h-5" />
					</button>

					<div class="flex min-w-0 items-center gap-2">
						<SettingsIcon class="w-5 h-5 shrink-0 text-text-tertiary max-sm:hidden" />
						<!-- Names the email, so the page says which one is being configured. -->
						<h1 class="truncate text-text-primary font-medium" :title="template?.name || undefined">
							{{
								template?.name
									? t('dashboard.send.emails.detail.settings.titleNamed', { name: template.name })
									: t('dashboard.send.emails.detail.settings.title')
							}}
						</h1>
					</div>
				</div>

				<div class="flex shrink-0 items-center gap-3">
					<span v-if="hasChanges" class="text-sm text-warning flex items-center gap-1.5">
						<CircleWarningIcon class="w-4 h-4" />
						<span class="max-sm:sr-only">{{
							t('dashboard.send.emails.detail.settings.unsavedChanges')
						}}</span>
					</span>
					<UiButton
						:loading="isSaving"
						:disabled="!hasChanges || storedTranslationsUnreadable"
						@click="handleSave"
					>
						<template #iconLeft>
							<CheckIcon v-if="!isSaving" class="w-4 h-4" />
						</template>
						{{
							isSaving ? t('common.saving') : t('dashboard.send.emails.detail.settings.saveChanges')
						}}
					</UiButton>
				</div>
			</div>
		</div>

		<UiQueryBoundary
			:loading="templateLoading"
			:error="templateError"
			:error-title="t('dashboard.send.emails.detail.settings.loadError')"
			@retry="refetchTemplate"
		>
			<template #loading>
				<div class="flex-1 flex items-center justify-center">
					<div class="flex flex-col items-center gap-3">
						<UiSpinner />
						<p class="text-text-secondary text-sm">
							{{ t('dashboard.send.emails.detail.settings.loading') }}
						</p>
					</div>
				</div>
			</template>

			<!-- Not Found State -->
			<div v-if="!template" class="flex-1 flex items-center justify-center">
				<div class="text-center">
					<CircleWarningIcon
						class="w-12 h-12 text-error mx-auto mb-4"
						:stroke-width="1.5"
						aria-hidden="true"
					/>
					<h2 class="text-lg font-medium text-text-primary mb-2">
						{{ t('dashboard.send.emails.detail.settings.notFound.title') }}
					</h2>
					<p class="text-text-secondary mb-6">
						{{ t('dashboard.send.emails.detail.settings.notFound.description') }}
					</p>
					<UiButton @click="router.push('/dashboard/send')">
						{{ t('dashboard.send.emails.detail.settings.backToTemplates') }}
					</UiButton>
				</div>
			</div>

			<!-- Settings Content -->
			<div v-else class="flex-1 overflow-y-auto p-6 lg:p-8">
				<div class="max-w-3xl mx-auto space-y-8">
					<UiCard v-if="storedTranslationsUnreadable" variant="error" role="alert">
						<div class="flex gap-3">
							<TriangleWarningIcon class="w-5 h-5 text-error shrink-0 mt-0.5" />
							<div class="text-sm">
								<p class="text-text-primary font-medium mb-1">
									{{ t('dashboard.send.emails.detail.settings.unreadableTranslations.title') }}
								</p>
								<p class="text-text-secondary">
									{{ t('dashboard.send.emails.detail.settings.unreadableTranslations.body') }}
								</p>
							</div>
						</div>
					</UiCard>

					<EmailSubjectSettingsCard
						v-model:email-type="form.type"
						v-model:default-language="form.defaultLanguage"
						v-model:subject="form.subject"
						v-model:preview-text="form.previewText"
						:published="template.status === 'published'"
					/>

					<UiCard>
						<EmailLightOnlySelect v-model="form.isLightOnly" />
					</UiCard>

					<EmailTranslationsCard
						v-model:translations="translations"
						:supported-languages="form.supportedLanguages"
						:default-language="form.defaultLanguage"
						@add-language="addLanguage"
						@remove-language="removeLanguage"
					/>

					<!-- Info Card -->
					<UiCard variant="info">
						<div class="flex gap-3">
							<GlobeIcon class="w-5 h-5 text-brand shrink-0 mt-0.5" />
							<div class="text-sm">
								<p class="text-text-primary font-medium mb-1">
									{{ t('dashboard.send.emails.detail.settings.info.title') }}
								</p>
								<p class="text-text-secondary">
									{{ t('dashboard.send.emails.detail.settings.info.body') }}
								</p>
							</div>
						</div>
					</UiCard>
				</div>
			</div>
		</UiQueryBoundary>

		<!-- Unsaved Changes Dialog -->
		<UiUnsavedChangesDialog
			:show="showUnsavedDialog"
			:saving="isSavingBeforeLeave"
			@close="cancelNavigation"
			@discard="confirmDiscard"
			@save="confirmSave"
		/>
	</div>
</template>
