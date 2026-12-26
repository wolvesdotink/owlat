<script setup lang="ts">
import {
	EmailBuilder,
	UnsavedChangesDialog,
	useFocusMode,
	parseStoredBlocks,
	type HistoryState,
} from '@owlat/email-builder';
import { api } from '@owlat/api';
import { plainClone } from '@owlat/email-builder/plain-clone';
import { campaignReturnTarget } from '~/lib/campaignCompose';
import { emailThemeWithChoice } from '~/composables/useEmailTheme';
import type { PresendSource } from '~/composables/usePresendChecks';
import { useRecordPaletteObjectOpen } from '~/composables/useCommandPaletteObjectRecents';
import { ArrowLeftIcon, CircleWarningIcon, ListChecklistIcon, TranslateIcon } from '@coolicons/vue';

const { t } = useI18n();
// The server takes a test of the canvas from the people who may save it.
const { can } = usePermissions();

useHead({ title: () => t('dashboard.send.emails.detail.edit.pageTitle') });

definePageMeta({
	layout: 'dashboard',
	middleware: 'auth',
});

const router = useRouter();
const route = useRoute();
const templateId = useRouteId<'emailTemplates'>();
const { hasActiveOrganization } = useOrganizationContext();
const { isFocusMode } = useFocusMode();
const { isEnabled } = useFeatureFlag();
const builderFits = useEmailBuilderViewport();

// Fetch template data
const {
	data: template,
	isLoading: templateLoading,
	error: templateError,
	refetch: refetchTemplate,
} = useConvexQuery(api.emailTemplates.emails.get, () => ({ templateId: templateId.value }));
useRecordPaletteObjectOpen(() =>
	template.value?.name
		? { kind: 'template', id: templateId.value, title: template.value.name }
		: null
);

// Mutations. The save rejects on failure (StaleDraftError for a stale
// revision, which the bridge turns into the conflict dialog).
const commitTemplate = useEditorSaveOperation(api.emailTemplates.emails.update, {
	label: () => t('dashboard.send.emails.detail.edit.operations.save'),
});
const isDraft = computed(() => template.value?.status === 'draft');

// Organization email theme (incl. baseWidth) from the shared source.
const { emailTheme, renderSettings, brand, senderAddress } = useEmailTheme();

// Personalization variables: built-in contact fields plus custom properties.
const variables = usePersonalizationVariables();

// The author's manual text/plain body ('' = ship the generated one). Edited in
// the builder's Text view; dirty-tracked and saved with the rest of the email.
const plainTextOverride = ref('');

// Email editor bridge — owns the handler set, the load→dirty→save loop, and the
// media-picker / test-email plumbing. The template editor supplies only its own
// parse + publishable save.
const {
	blocks,
	subject,
	name,
	isSaving,
	hasChanges,
	showUnsavedChangesDialog,
	isSavingBeforeLeave,
	confirmDiscard,
	confirmSave,
	cancelNavigation,
	showMediaPicker,
	onMediaPickerSelect: handleMediaPickerSelect,
	showTestEmailModal,
	testVariableValues,
	onSendTest: handleSendTest,
	requestSave,
	builderRef,
	conflict,
	isResolvingConflict,
	keepMyVersion,
	loadLatestVersion,
	dismissConflict,
	coediting,
	isConnecting,
	onCollabFocus,
	autosave: drafts,
} = useEmailEditorBridge({
	source: template,
	revision: (row) => row.contentRevision ?? 0,
	extraWatch: [plainTextOverride],
	// Everyone with the template open edits it together (campaign content too).
	coedit: {
		target: () => ({ type: 'emailTemplate', id: templateId.value }),
		fields: { plainTextOverride },
	},
	canKeepDraft: sameDefaultLanguage,
	// A draft saves itself; a published one keeps Save (it refuses edits until unpublished).
	autosave: { enabled: () => isDraft.value },
	initialize: (t, ctx) => {
		ctx.name.value = t.name;
		ctx.subject.value = t.subject;
		plainTextOverride.value = t.plainTextOverride ?? '';
		ctx.blocks.value = parseStoredBlocks(t.content);
	},
	save: async (ctx, base) => {
		// Everything is read here, before the first await; the payload is built
		// from this snapshot and the row the draft was loaded from.
		const id = templateId.value;
		return await publishableEmailSave({
			draft: {
				name: ctx.name.value,
				subject: ctx.subject.value,
				previewText: base.source?.previewText,
				blocks: ctx.blocks.value,
				plainTextOverride: plainTextOverride.value,
			},
			base: {
				supportedLanguages: base.source?.supportedLanguages ?? [],
				defaultLanguage: base.source?.defaultLanguage ?? 'en',
				translations: base.source?.translations,
				revision: base.revision,
			},
			renderOptions: {
				organization: renderSettings.value,
				variableType: 'personalization',
				isLightOnly: base.source?.isLightOnly,
			},
			commit: async (payload) =>
				(
					await commitTemplate(
						{
							templateId: id,
							...payload,
							coeditVersion: base.coeditVersion,
							autosave: base.autosave,
						},
						{ quiet: base.autosave }
					)
				).contentRevision,
		});
	},
});

// Version history restore: push the snapshot through the builder's explicit
// load path. Assigning `blocks` alone is not enough — a restore keeps the block
// ids and changes only their content, which the builder's prop watcher cannot
// tell apart from the live query echoing the saved document back, so it drops
// it. `loadState` re-seeds the canvas and emits back into these refs, which
// marks the editor dirty and records the restore as one more undoable step.
// A draft then saves it like any edit; a published template waits for Save.
const handleRestoreVersion = (state: HistoryState) => {
	blocks.value = state.blocks;
	name.value = state.name;
	subject.value = state.subject;
	builderRef.value?.loadState(state);
};

// History "Compare": the canvas as it is now, unsaved edits included, copied
// so the comparison holds still while editing goes on.
const readCurrentState = (): HistoryState => ({
	blocks: plainClone(blocks.value),
	name: name.value,
	subject: subject.value,
});

// "Check email": the campaign pre-send checks on the canvas as it is now,
// saved or not. The HTML is rendered once per click (the canvas keeps moving
// while the dialog is open, the snapshot does not); "Show me" closes the
// dialog and selects the Block in place.
const { renderBlocksToHtml } = useEmailHtmlRendering();
const presendSnapshot = shallowRef<PresendSource | null>(null);
const isPresendOpen = ref(false);
const {
	checks: presendChecks,
	summary: presendSummary,
	isChecking: isPresendChecking,
	run: runPresendChecks,
} = usePresendChecks(() => presendSnapshot.value);

function checkEmail() {
	const snapshot = plainClone(blocks.value);
	presendSnapshot.value = {
		html: renderBlocksToHtml(snapshot, {
			organization: renderSettings.value,
			variableType: 'personalization',
			language: template.value?.defaultLanguage,
			previewText: template.value?.previewText,
			isLightOnly: template.value?.isLightOnly,
		}),
		blocks: snapshot,
		subject: subject.value,
	};
	isPresendOpen.value = true;
	void runPresendChecks();
}

function showPresendBlock(blockId: string) {
	isPresendOpen.value = false;
	builderRef.value?.selectBlock?.(blockId);
}

// Opened from "Show me" on the campaign Review step (`?block=`): select that
// Block once the canvas holds it.
const pendingBlock = ref(typeof route.query['block'] === 'string' ? route.query['block'] : null);
watch(
	[builderRef, blocks],
	() => {
		const blockId = pendingBlock.value;
		if (!blockId || !builderRef.value || blocks.value.length === 0) return;
		if (builderRef.value.selectBlock?.(blockId)) pendingBlock.value = null;
	},
	{ flush: 'post' }
);

// Opened from the campaign wizard (`?returnTo=`), every way back leads to that
// campaign instead of the email list, so the draft picks up where it left off.
const campaignReturn = computed(() => campaignReturnTarget(route.query['returnTo']));
const backLabel = computed(() =>
	campaignReturn.value
		? t('dashboard.send.emails.detail.edit.backToCampaign')
		: t('dashboard.send.emails.detail.edit.backToTemplates')
);

// Back handler
const handleBack = () => {
	router.push(campaignReturn.value ?? '/dashboard/send');
};

// Settings handler
const handleSettings = () => {
	router.push(`/dashboard/send/emails/${templateId.value}/settings`);
};

// Translations handler
const handleTranslations = () => {
	router.push(`/dashboard/send/emails/${templateId.value}/translations`);
};

// Publish and unpublish; a draft saves what is pending through its queue first.
const { isPublished, isChangingPublication, togglePublication } = useTemplatePublication({
	templateId,
	template,
	hasChanges,
	draft: () => (isDraft.value ? (drafts?.autosave ?? null) : null),
});
</script>

<template>
	<div
		class="flex flex-col"
		:class="
			isFocusMode
				? 'h-[calc(100dvh-var(--titlebar-h,0px))]'
				: 'h-[calc(100dvh-var(--titlebar-h,0px)-64px)]'
		"
	>
		<!--
			Opened from the campaign wizard: a strip above the builder, not one more
			toolbar button, because the toolbar is already full at laptop widths.
		-->
		<div
			v-if="campaignReturn"
			class="shrink-0 flex items-center justify-between gap-3 border-b border-border-subtle bg-bg-surface px-4 py-2"
			data-testid="editor-campaign-return"
		>
			<p class="min-w-0 text-sm text-text-secondary">
				{{ t('dashboard.send.emails.detail.edit.campaignReturnHint') }}
			</p>
			<UiButton variant="secondary" size="sm" class="shrink-0" @click="handleBack">
				<template #iconLeft><ArrowLeftIcon class="w-4 h-4" /></template>
				{{ backLabel }}
			</UiButton>
		</div>

		<div class="min-h-0 flex-1">
			<UiQueryBoundary
				:loading="templateLoading || isConnecting"
				:error="templateError"
				:error-title="t('dashboard.send.emails.detail.edit.loadError')"
				@retry="refetchTemplate"
			>
				<template #loading>
					<div class="h-full flex items-center justify-center bg-bg-deep">
						<div class="flex flex-col items-center gap-3">
							<UiSpinner />
							<p class="text-text-secondary text-sm">
								{{ t('dashboard.send.emails.detail.edit.loading') }}
							</p>
						</div>
					</div>
				</template>

				<!-- Not Found State -->
				<div v-if="!template" class="h-full flex items-center justify-center bg-bg-deep">
					<div class="text-center">
						<CircleWarningIcon
							class="w-12 h-12 text-error mx-auto mb-4"
							:stroke-width="1.5"
							aria-hidden="true"
						/>
						<h2 class="text-lg font-medium text-text-primary mb-2">
							{{ t('dashboard.send.emails.detail.edit.notFound.title') }}
						</h2>
						<p class="text-text-secondary mb-6">
							{{ t('dashboard.send.emails.detail.edit.notFound.description') }}
						</p>
						<UiButton @click="handleBack">{{ backLabel }}</UiButton>
					</div>
				</div>

				<!-- Too narrow for the canvas — an honest gate beats a broken editor. -->
				<EmailBuilderViewportGate v-else-if="!builderFits">
					<template #action>
						<UiButton variant="secondary" @click="handleBack">
							{{ backLabel }}
						</UiButton>
					</template>
				</EmailBuilderViewportGate>

				<!-- Email Builder -->
				<UiErrorBoundary
					v-else
					:fallback-message="t('dashboard.send.emails.detail.edit.builderError')"
				>
					<EmailBuilder
						ref="builderRef"
						v-model:blocks="blocks"
						v-model:subject="subject"
						v-model:name="name"
						:variables="variables"
						:config="{
							variableType: 'personalization',
							theme: emailThemeWithChoice(emailTheme, template?.isLightOnly),
							assetBaseUrl: renderSettings.assetBaseUrl,
							brand,
							showMandatoryUnsubscribeFooter: true,
							senderAddress,
							showViewInBrowser: isEnabled('campaigns.archive'),
							showSettings: true,
							showSendTest: can('templates:manage'),
						}"
						:language="template?.defaultLanguage"
						:preview-text="template?.previewText"
						:is-saving="isSaving"
						:plain-text-override="plainTextOverride"
						:allow-plain-text-override="true"
						:remote-marks="coediting?.remoteMarks.value"
						@update:plain-text-override="plainTextOverride = $event"
						@collab-focus="onCollabFocus"
						@save="requestSave"
						@back="handleBack"
						@settings="handleSettings"
						@send-test="handleSendTest"
					>
						<!-- A draft saves itself: its save state stands where Save was. -->
						<template v-if="isDraft && drafts" #save-status>
							<DraftSaveStatus :autosave="drafts.autosave" />
						</template>
						<!-- Toolbar actions -->
						<template #toolbar-actions>
							<EmailEditorPresence
								v-if="coediting"
								:people="coediting.people.value"
								:is-offline="coediting.isOffline.value"
							/>
							<EmailTemplatePublishButton
								:is-published="isPublished"
								:has-changes="isDraft && drafts ? false : hasChanges"
								:has-stored-html="Boolean(template?.htmlContent)"
								:loading="isChangingPublication"
								@toggle="togglePublication"
							/>
							<EmailTemplateHistoryPanel
								:template-id="templateId"
								:has-unsaved-changes="hasChanges"
								:language="template?.defaultLanguage"
								:is-light-only="template?.isLightOnly ?? null"
								:autosaves="isDraft && !!drafts"
								:read-current="readCurrentState"
								@restore="handleRestoreVersion"
							/>
							<ShareLinksPopover
								:email-template-id="templateId"
								:has-unsaved-changes="hasChanges"
							/>
							<UiTooltip :text="t('dashboard.send.emails.detail.edit.checkEmail')">
								<UiButton
									variant="outline"
									size="sm"
									data-testid="editor-check-email"
									@click="checkEmail"
								>
									<template #iconLeft>
										<ListChecklistIcon class="w-4 h-4" />
									</template>
									<!-- Icon-only below 2xl, where the toolbar is short of room. -->
									<span class="max-2xl:sr-only">{{
										t('dashboard.send.emails.detail.edit.checkEmail')
									}}</span>
								</UiButton>
							</UiTooltip>
							<UiTooltip :text="t('dashboard.send.emails.detail.edit.manageTranslations')">
								<UiButton variant="outline" size="sm" @click="handleTranslations">
									<template #iconLeft>
										<TranslateIcon class="w-4 h-4" />
									</template>
									<!-- Icon-only below 2xl, where the toolbar is short of room. -->
									<span class="max-2xl:sr-only">{{
										t('dashboard.send.emails.detail.edit.translations')
									}}</span>
								</UiButton>
							</UiTooltip>
						</template>
					</EmailBuilder>
				</UiErrorBoundary>
			</UiQueryBoundary>
		</div>

		<!-- Media Picker Modal -->
		<MediaPickerModal
			:open="showMediaPicker"
			@update:open="showMediaPicker = $event"
			@select="handleMediaPickerSelect"
		/>

		<!-- Unsaved Changes Dialog -->
		<UnsavedChangesDialog
			:show="showUnsavedChangesDialog"
			:saving="isSavingBeforeLeave"
			@close="cancelNavigation"
			@discard="confirmDiscard"
			@save="confirmSave"
		/>

		<EmailCoeditNotices
			v-if="coediting"
			:notices="coediting.notices.value"
			has-version-history
			@restore="coediting.restoreNotice"
			@dismiss="coediting.dismissNotice"
		/>

		<EmailEditorConflictDialog
			:open="conflict !== null"
			:is-resolving="isResolvingConflict"
			:must-reload="conflict?.mustReload === true"
			@keep="keepMyVersion"
			@load="loadLatestVersion"
			@close="dismissConflict"
		/>

		<UiModal
			v-model:open="isPresendOpen"
			size="2xl"
			:title="t('dashboard.send.emails.detail.edit.checkEmailTitle')"
		>
			<CampaignsPresendChecksPanel
				embedded
				:checks="presendChecks"
				:summary="presendSummary"
				:is-checking="isPresendChecking"
				@retry="checkEmail"
				@show-block="showPresendBlock"
			/>
		</UiModal>

		<!-- Send Test Email Modal -->
		<LazySendTestEmailModal
			v-if="hasActiveOrganization"
			v-model:open="showTestEmailModal"
			:blocks="blocks"
			:plain-text-override="plainTextOverride"
			:variable-values="testVariableValues"
			:subject="subject"
			:template-id="templateId"
			:languages="template?.supportedLanguages"
			:default-language="template?.defaultLanguage"
			:variables="variables"
		/>
	</div>
</template>
