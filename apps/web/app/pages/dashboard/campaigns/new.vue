<script setup lang="ts">
import type { Id } from '@owlat/api/dataModel';
import type { Audience } from '@owlat/shared';
import { api } from '@owlat/api';
import { isTransientQueryError } from '~/lib/queryRetry';
import { isLowerBoundCount, useRecipientCount } from '~/composables/useRecipientCount';
import {
	campaignReviewPath,
	emailEditorPath,
	readReviewSchedule,
	templateHasBody,
	type ReviewSchedule,
} from '~/lib/campaignCompose';
import { generationEntry, warmEmailGeneratePanel } from '~/lib/emailGenerationEntry';
import type { GenerationResult } from '~/composables/useEmailGeneration';
import { ArrowLeftIcon, SparklesIcon } from '@coolicons/vue';

const { t } = useI18n();

useHead({ title: () => t('dashboard.campaigns.new.pageTitle') });

definePageMeta({
	layout: 'dashboard',
	middleware: 'auth',
});

const route = useRoute();
const router = useRouter();
useOrganizationContext();

// Wizard steps — a simple campaign is three screens. The A/B test lives inside
// the Setup step as an optional expander, so it is never seen unless added.
type Step = 'setup' | 'content' | 'review';
type EmailTemplateSummary = {
	_id: Id<'emailTemplates'>;
	name: string;
	subject: string;
};

// The step list carries message KEYS; the rendered copy is derived below so it
// follows a locale switch instead of freezing at setup.
const steps = [
	{ id: 'setup' as Step, label: 'dashboard.campaigns.new.steps.setup', number: 1 },
	{ id: 'content' as Step, label: 'dashboard.campaigns.new.steps.content', number: 2 },
	{ id: 'review' as Step, label: 'dashboard.campaigns.new.steps.review', number: 3 },
];

const displaySteps = computed(() => steps.map((step) => ({ ...step, label: t(step.label) })));

// Campaign state. The draft id rides in the URL alongside the step, so a
// refresh, a Back or a shared link reopens the same half-built campaign
// instead of stranding the row the wizard already created.
const initialCampaignId = route.query['id'];
const campaignId = ref<Id<'campaigns'> | null>(
	typeof initialCampaignId === 'string' && initialCampaignId
		? (initialCampaignId as Id<'campaigns'>)
		: null
);

const rememberCampaign = async (id: Id<'campaigns'> | null) => {
	campaignId.value = id;
	const query = { ...route.query };
	if (id) query['id'] = id;
	else delete query['id'];
	await router.replace({ query });
};

type SetupStepExpose = {
	form?: {
		campaignName?: string;
		fromName?: string;
		fromEmail?: string;
		replyTo?: string;
	};
	audience?: Audience | null;
	audienceCount?: { eligible: number; total: number; completeness?: string } | null;
	selectedTopicName?: string | null;
	selectedSegment?: { name: string } | null;
	abTestEnabled?: boolean;
	abTestType?: 'subject' | 'content';
	abVariantBSubject?: string;
	abVariantBTemplateId?: Id<'emailTemplates'> | null;
	abSplitPercentage?: number;
	abWinnerCriteria?: 'open_rate' | 'click_rate' | 'manual';
	abTestDuration?: number;
};

type ContentStepExpose = {
	campaignSubject?: string;
	selectedTemplate?: EmailTemplateSummary | null;
};

const setupStepRef = ref<SetupStepExpose | null>(null);
const contentStepRef = ref<ContentStepExpose | null>(null);

// The step components are wrapped in <KeepAlive>, so their instances survive
// step navigation (typed values and the A/B expander persist). A deactivated
// step's template ref is still nulled, so the review summary falls back to the
// canonical campaign persisted on each step's Next.
//
// KeepAlive only keeps unsaved typing across step changes inside the page.
// A step that mounts fresh (a refresh, or the return from the email editor)
// fills itself from the persisted campaign, so it never depends on the cache.
const { data: campaignDetails, error: campaignError } = useConvexQuery(
	api.campaigns.campaigns.getWithRelations,
	() => (campaignId.value ? { campaignId: campaignId.value } : 'skip')
);

// An `?id=` that does not resolve (deleted draft, hand-edited link, another
// org's campaign) leaves the wizard pointing at nothing: drop it and let the
// step validation below fall back to Setup. A read that merely timed out says
// nothing about the draft, so it keeps the pointer.
watch(campaignError, (error) => {
	if (error && !isTransientQueryError(error)) void rememberCampaign(null);
});
const recipientCount = useRecipientCount(() => campaignDetails.value?.audience);
const persistedTemplate = computed(() => campaignDetails.value?.emailTemplate ?? null);
// The attached email's languages, default first, so the Review step's test send
// can offer them like the campaign editor does.
const templateDefaultLanguage = computed(() => persistedTemplate.value?.defaultLanguage ?? 'en');
const templateLanguages = computed(() => {
	const template = persistedTemplate.value;
	if (!template) return [];
	const langs = [templateDefaultLanguage.value];
	for (const lang of template.supportedLanguages ?? []) {
		if (!langs.includes(lang)) langs.push(lang);
	}
	return langs;
});

// Templates power the review step's A/B variant-B name lookup.
const {
	results: emailTemplates,
	error: emailTemplatesError,
	refetch: refetchEmailTemplates,
} = useOrganizationPaginatedQuery(
	api.emailTemplates.emails.list,
	{ type: 'marketing' as const },
	{ initialNumItems: 100 }
);

// A step is reachable once the one before it has been persisted: Setup ends by
// creating the campaign row, Content ends by attaching an email WITH a body (an
// attached but empty template is not content yet). That is what a pasted or
// stale `?step=` is measured against.
const isStepComplete = (step: Step) => {
	if (step === 'setup') return campaignId.value !== null;
	if (step === 'content') {
		const details = campaignDetails.value;
		return Boolean(details?.emailTemplateId) && templateHasBody(details?.emailTemplate);
	}
	return false;
};

// …but only once the draft behind `?id=` has actually arrived. Judging a link
// against a query that has not resolved yet would rewrite `?step=review` to
// Setup in the first frame after a refresh.
const isWizardReady = () =>
	campaignId.value === null || campaignDetails.value !== undefined || campaignError.value !== null;

const { currentStep, getStepStatus, isConnectorHighlighted, goToStep, goToNext, goToPrevious } =
	useWizard(steps, { syncQuery: true, isStepComplete, isReady: isWizardReady });

// "Draft the whole campaign with AI": creates the draft campaign with its email
// attached, then the wizard picks it up on Setup, where the sender and the
// audience stay the author's to choose. `?draft=ai` (quick create, the command
// palette) opens it on arrival.
const { isEnabled: isFeatureEnabled } = useFeatureFlag();
const { can } = usePermissions();
const { showToast } = useToast();
const aiEntry = computed(() => generationEntry('campaign', { isFeatureEnabled, can }));
const isAiDialogOpen = ref(route.query['draft'] === 'ai' && campaignId.value === null);
watch(isAiDialogOpen, (isOpen) => {
	if (isOpen || route.query['draft'] === undefined) return;
	const query = { ...route.query };
	delete query['draft'];
	void router.replace({ query });
});
const handleAiDraft = async (result: GenerationResult) => {
	if (result.kind !== 'campaign') return;
	await rememberCampaign(result.campaignId);
	goToStep('setup');
	showToast(t('components.ai.emailGenerate.campaignReady'));
};

// Handle step submissions
const handleSetupSubmit = async (newCampaignId: Id<'campaigns'>) => {
	// Awaited so the id is in the query before the step push copies it forward.
	await rememberCampaign(newCampaignId);
	goToNext();
};

// The indicator ticks off every step behind the current one; Content keeps its
// number instead while the attached email has no body, so Review never shows an
// empty email as finished content.
const stepStatus = (step: string) => {
	const status = getStepStatus(step as Step);
	const emptyContent =
		step === 'content' && campaignDetails.value != null && !isStepComplete('content');
	return status === 'completed' && emptyContent ? 'upcoming' : status;
};

const handleContentSubmit = () => {
	goToNext();
};

const handleCancel = () => {
	router.push('/dashboard/campaigns');
};

const handleEditStep = (step: string) => {
	goToStep(step as Step);
};

// Leaving mid-wizard drops whatever the current step has not persisted yet, so
// it asks first — the same guard the editors use, armed the moment there is
// something to lose and disarmed the moment the campaign goes out.
const {
	showDialog: showLeaveDialog,
	confirmDiscard,
	cancelNavigation,
	setHasChanges,
} = useUnsavedChanges();

const isCampaignSent = ref(false);

const hasSetupInput = computed(() => {
	const form = setupStepRef.value?.form;
	if (!form) return false;
	return Boolean(
		form.campaignName?.trim() ||
		form.fromName?.trim() ||
		form.fromEmail?.trim() ||
		form.replyTo?.trim()
	);
});

const hasWizardProgress = computed(
	() => !isCampaignSent.value && (campaignId.value !== null || hasSetupInput.value)
);

watch(hasWizardProgress, (value) => setHasChanges(value), { immediate: true });

// The email editor round trip. Everything the wizard shows is already
// persisted except Review's schedule choice, which rides in the return link, so
// the leave guard has nothing to protect on the way out. It re-arms if the
// navigation does not happen.
const initialReviewSchedule = readReviewSchedule(route.query);

const openEmailEditor = async (
	templateId: Id<'emailTemplates'> | undefined,
	schedule: ReviewSchedule | null = null,
	blockId?: string
) => {
	const id = campaignId.value;
	if (!id || !templateId) return;
	setHasChanges(false);
	const failure = await router.push(
		emailEditorPath(templateId, campaignReviewPath(id, schedule), blockId)
	);
	if (failure) setHasChanges(hasWizardProgress.value);
};

const handleComplete = () => {
	// Campaign sent/scheduled successfully, will redirect via ReviewStep — the
	// wizard has nothing left to protect.
	isCampaignSent.value = true;
	setHasChanges(false);
};

// Computed data for review step. Step refs win when their step is still mounted
// (so live edits show), but everything falls back to the persisted campaign so
// the summary is populated at review time when the sibling steps are deactivated.
const reviewData = computed(() => {
	const setup = setupStepRef.value;
	const content = contentStepRef.value;
	const shownCount = setup?.audienceCount ?? recipientCount.value;
	const c = campaignDetails.value;
	const cfg = c?.abTestConfig;

	let audienceDisplayText = t('dashboard.campaigns.new.audience.notConfigured');
	if (setup?.audience?.kind === 'topic' && setup.selectedTopicName) {
		audienceDisplayText = t('dashboard.campaigns.new.audience.topic', {
			name: setup.selectedTopicName,
		});
	} else if (setup?.audience?.kind === 'segment' && setup.selectedSegment) {
		audienceDisplayText = t('dashboard.campaigns.new.audience.segment', {
			name: setup.selectedSegment.name,
		});
	} else if (c?.topic) {
		audienceDisplayText = t('dashboard.campaigns.new.audience.topic', { name: c.topic.name });
	} else if (c?.segment) {
		audienceDisplayText = t('dashboard.campaigns.new.audience.segment', { name: c.segment.name });
	}

	return {
		campaignId: campaignId.value!,
		campaignName: setup?.form?.campaignName ?? c?.name ?? '',
		fromName: setup?.form?.fromName ?? c?.fromName ?? '',
		fromEmail: setup?.form?.fromEmail ?? c?.fromEmail ?? '',
		replyTo: setup?.form?.replyTo ?? c?.replyTo ?? '',
		audienceDisplayText,
		audienceCount: shownCount?.eligible ?? 0,
		audienceCountAtLeast: isLowerBoundCount(shownCount),
		campaignSubject: content?.campaignSubject ?? c?.subject ?? '',
		selectedTemplate: content?.selectedTemplate ?? persistedTemplate.value,
		// Read off the persisted row: it is what the send will use, and it updates
		// live when the editor saves.
		emailBodyHtml:
			c === undefined
				? undefined
				: templateHasBody(persistedTemplate.value)
					? persistedTemplate.value!.htmlContent!
					: null,
		emailContent: persistedTemplate.value?.content,
		emailLightOnly: persistedTemplate.value?.lightOnly,
		abTestEnabled: setup?.abTestEnabled ?? !!cfg,
		abTestType: setup?.abTestType ?? cfg?.testType ?? 'subject',
		abVariantBSubject: setup?.abVariantBSubject ?? cfg?.variantBSubject ?? '',
		abVariantBTemplateId:
			setup?.abVariantBTemplateId ??
			(cfg?.variantBTemplateId as Id<'emailTemplates'> | undefined) ??
			null,
		abSplitPercentage: setup?.abSplitPercentage ?? cfg?.splitPercentage ?? 20,
		abWinnerCriteria: setup?.abWinnerCriteria ?? cfg?.winnerCriteria ?? 'open_rate',
		abTestDuration: setup?.abTestDuration ?? cfg?.testDuration ?? 4,
		templates: emailTemplates.value ?? [],
		templatesLoadFailed: emailTemplatesError.value !== null,
	};
});
</script>

<template>
	<div class="min-h-full bg-bg-base">
		<!-- Header -->
		<div class="bg-bg-elevated border-b border-border-subtle">
			<div class="max-w-4xl mx-auto px-6 py-4">
				<div class="flex items-center gap-4">
					<button
						type="button"
						class="p-2 rounded-lg text-text-tertiary hover:text-text-primary hover:bg-bg-surface transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
						:aria-label="t('common.back')"
						@click="handleCancel"
					>
						<ArrowLeftIcon class="w-5 h-5" />
					</button>
					<div>
						<h1 class="text-lg font-medium text-text-primary">
							{{ t('dashboard.campaigns.new.title') }}
						</h1>
						<p class="text-sm text-text-secondary">
							{{ t('dashboard.campaigns.new.subtitle') }}
						</p>
					</div>
				</div>
			</div>
		</div>

		<!-- Step Indicator -->
		<div class="bg-bg-elevated border-b border-border-subtle">
			<div class="max-w-4xl mx-auto px-6 py-4">
				<UiStepIndicator
					:steps="displaySteps"
					:get-step-status="stepStatus"
					:is-connector-highlighted="isConnectorHighlighted"
				/>
			</div>
		</div>

		<!-- Content -->
		<div class="max-w-4xl mx-auto px-6 py-8">
			<template v-if="currentStep === 'setup' && campaignId === null">
				<button
					v-if="aiEntry === 'show'"
					type="button"
					class="mb-6 flex w-full items-center gap-4 rounded-xl border border-brand/30 bg-brand/5 p-4 text-left transition-[border-color,box-shadow] hover:border-brand hover:shadow-surface-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
					data-testid="campaign-ai-draft"
					@pointerenter="warmEmailGeneratePanel"
					@focus="warmEmailGeneratePanel"
					@click="isAiDialogOpen = true"
				>
					<span
						class="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-brand/10 text-brand"
					>
						<SparklesIcon class="h-5 w-5" aria-hidden="true" />
					</span>
					<span class="min-w-0">
						<span class="block font-medium text-text-primary">
							{{ t('components.ai.emailGenerate.entry.campaignTitle') }}
						</span>
						<span class="block text-sm text-text-secondary">
							{{ t('components.ai.emailGenerate.entry.campaign') }}
						</span>
					</span>
				</button>
				<p
					v-else-if="aiEntry === 'enable_hint'"
					class="mb-6 flex items-center gap-2 text-sm text-text-tertiary"
				>
					<SparklesIcon class="h-4 w-4 shrink-0" aria-hidden="true" />
					<span>
						{{ t('components.ai.emailGenerate.enableHint') }}
						<NuxtLink to="/dashboard/admin/instance/features" class="text-brand hover:underline">
							{{ t('components.ai.emailGenerate.openFeatures') }}
						</NuxtLink>
					</span>
				</p>
			</template>
			<AiEmailGenerateDialog
				v-if="aiEntry === 'show'"
				v-model:open="isAiDialogOpen"
				kind="campaign"
				@created="handleAiDraft"
			/>

			<KeepAlive>
				<CampaignsStepsSetupStep
					v-if="currentStep === 'setup'"
					ref="setupStepRef"
					:campaign-id="campaignId"
					@submit="handleSetupSubmit"
					@cancel="handleCancel"
				/>

				<CampaignsStepsContentStep
					v-else-if="currentStep === 'content' && campaignId"
					ref="contentStepRef"
					:campaign-id="campaignId"
					@submit="handleContentSubmit"
					@compose="openEmailEditor"
					@back="goToPrevious"
				/>

				<CampaignsStepsReviewStep
					v-else-if="currentStep === 'review' && campaignId"
					:data="reviewData"
					:initial-schedule="initialReviewSchedule"
					:template-languages="templateLanguages"
					:template-default-language="templateDefaultLanguage"
					@back="goToPrevious"
					@edit-step="handleEditStep"
					@complete="handleComplete"
					@retry-templates="refetchEmailTemplates"
					@edit-email="
						(schedule, blockId) =>
							openEmailEditor(campaignDetails?.emailTemplateId, schedule, blockId)
					"
				/>
			</KeepAlive>
		</div>

		<UiConfirmationDialog
			:open="showLeaveDialog"
			:title="t('dashboard.campaigns.new.leaveDialog.title')"
			:description="t('dashboard.campaigns.new.leaveDialog.description')"
			:confirm-text="t('dashboard.campaigns.new.leaveDialog.confirm')"
			:cancel-text="t('dashboard.campaigns.new.leaveDialog.cancel')"
			@update:open="cancelNavigation"
			@confirm="confirmDiscard"
		/>
	</div>
</template>
