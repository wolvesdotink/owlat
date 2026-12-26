<script setup lang="ts">
/**
 * "Connect an email provider" — the guided four-step transport wizard.
 *
 * An OFFER, never a to-do item. It renders collapsed as a plain
 * surface card; nothing about it is a warning, an error or a "setup incomplete"
 * badge, and abandoning it half way leaves the deployment exactly as it was.
 *
 * Everything it does is the SHIPPED path:
 *   1. credentials → `TransportCredentialsStep.vue`, which drives the sealed
 *      `/api/delivery/apply-transport` env patch (no second credential
 *      model). The shell learns only WHETHER the step settled — a secret never
 *      reaches this component at all.
 *   2. live send test → the shipped `DeliveryTestSendCard`, mounted here rather
 *      than reimplemented, advancing the step from its `result` event.
 *   3. alignment → the shipped dual-transport pre-flight run against live DNS,
 *      which runs the shipped SPF-coexistence detector (RFC 7208 10-lookup
 *      accounting included). Every failure names the exact DNS change to make.
 *   4. return path → the recorded capability. Informational, never blocking.
 *
 * The DECISION logic is pure and lives in `~/utils/transportWizard`; the DNS
 * lookups run in `delivery.alignmentPreflightGather.checkAlignmentNow`. This
 * file is the shell: the step rail, focus management and the call to that check.
 *
 * Accessibility: one `<h3>` per step, focused on every transition so a screen
 * reader lands on the new step; an `aria-live` position announcement; the step
 * rail marked with `aria-current="step"`; every input labelled; every error in a
 * `role="alert"` region.
 */
import { computed, nextTick, ref, useId, watch } from 'vue';
import { api } from '@owlat/api';
import type { AlignmentArm, ReferenceArmInput } from '@owlat/shared/deliverabilityAlignment';
import {
	RETURN_PATH_NO_REFERENCE_NOTE,
	RETURN_PATH_SETTLES_NOTE,
	TRANSPORT_WIZARD_ENTRY,
	TRANSPORT_WIZARD_STEPS,
	advanceStep,
	alignmentFindings,
	alignmentStepStatus,
	alignmentVerdictSummary,
	canAdvance,
	canGoBack,
	createTransportWizardState,
	goBackStep,
	isLastStep,
	returnPathFinding,
	returnPathStepStatus,
	setStepStatus,
	skippingWizardImpact,
	stepById,
	type ReturnPathCapabilityValue,
	type TransportWizardStepId,
	type WizardFinding,
	type WizardStepStatus,
} from '~/utils/transportWizard';
// Imported rather than left to Nuxt's component auto-import: these two are the
// step's content, and a mount that silently resolves them to nothing renders a
// wizard with no step 1 and no findings.
import TransportCredentialsStep from './TransportCredentialsStep.vue';
import WizardFindingRow from './WizardFindingRow.vue';
import { CheckIcon, CloseIcon, PlugIcon } from '@coolicons/vue';

const props = defineProps<{
	/**
	 * The two arms for the sending domain being checked, from
	 * `delivery.alignmentPreflight.getAlignmentArms`.
	 *
	 * `undefined` and `null` are DIFFERENT answers and must not be collapsed:
	 * `undefined` is the read still in flight, `null` is the resolved "no
	 * verified sending domain has an own-MTA signing identity". Rendering the
	 * second while the first is true states a negative finding about a question
	 * nobody has answered yet.
	 */
	alignmentArms?: { domain: string; ownArm: AlignmentArm; reference: ReferenceArmInput } | null;
	/**
	 * The REFERENCE transport step 4 describes, from
	 * `delivery.relayReturnPath.getReturnPathReadiness`. `undefined` is the read
	 * in flight; `null` is the resolved answer "there is no single second arm",
	 * which is a supported configuration, not a fault.
	 */
	returnPathTransportId?: string | null;
	/** The recorded posture for the reference transport; undefined while loading. */
	returnPathCapability?: ReturnPathCapabilityValue | null;
	/** Whether a test send is possible at all (a transport is configured). */
	canSend?: boolean;
	/**
	 * CHECKS ONLY: the provider is already connected (through "Change provider",
	 * the page's one door for changing it), so the credentials step is skipped and
	 * the wizard is the follow-up — live send test, alignment, return path. The
	 * transport page mounts it this way so there is exactly one place to change
	 * the provider and one place to check it.
	 */
	checksOnly?: boolean;
}>();

const emit = defineEmits<{ applied: [] }>();

const { t } = useI18n();

const isOpen = ref(false);
const skipImpact = skippingWizardImpact();

/**
 * In checks-only mode the credentials step is already behind the operator: it
 * starts PASSED (the provider is connected — that is why this card exists) and
 * is neither drawn on the rail nor reachable with Back.
 */
function initialState() {
	const fresh = createTransportWizardState();
	if (!props.checksOnly) return fresh;
	return setStepStatus({ ...fresh, current: 'test_send' }, 'credentials', 'passed');
}
const state = ref(initialState());

const steps = computed(() =>
	props.checksOnly
		? TRANSPORT_WIZARD_STEPS.filter((step) => step.id !== 'credentials')
		: TRANSPORT_WIZARD_STEPS
);
const firstStepId = computed(() => steps.value[0]?.id ?? 'credentials');
const canStepBack = computed(
	() => canGoBack(state.value) && state.value.current !== firstStepId.value
);
const entryCopy = computed(() =>
	props.checksOnly
		? {
				title: 'components.delivery.transportConnectionWizard.checks.title',
				body: 'components.delivery.transportConnectionWizard.checks.body',
				actionLabel: 'components.delivery.transportConnectionWizard.checks.actionLabel',
			}
		: TRANSPORT_WIZARD_ENTRY
);
const currentIndex = computed(() =>
	steps.value.findIndex((step) => step.id === state.value.current)
);
const currentStep = computed(() => stepById(state.value.current));
const nextHintId = useId();
/** A step's settled outcome for the rail; anything unsettled shows its number. */
function railStatus(id: (typeof steps.value)[number]['id']): 'passed' | 'failed' | null {
	const status = state.value.statuses[id];
	return status === 'passed' || status === 'failed' ? status : null;
}
const positionLabel = computed(() =>
	t('components.delivery.transportConnectionWizard.position', {
		index: currentIndex.value + 1,
		total: steps.value.length,
		title: t(currentStep.value.title),
	})
);

function setStatus(id: TransportWizardStepId, status: WizardStepStatus) {
	state.value = setStepStatus(state.value, id, status);
}

// ── Focus management ─────────────────────────────────────────────────────────
// Every transition — including opening and dismissing, which destroy the button
// that was just activated — moves focus somewhere deliberate. Without that, a
// keyboard or screen-reader user is dropped on `<body>` with no announcement.
const headingRef = ref<HTMLElement | null>(null);
const entryActionRef = ref<HTMLElement | { $el?: unknown } | null>(null);

async function focusHeading(): Promise<void> {
	await nextTick();
	headingRef.value?.focus();
}

/** The entry button is a UI-kit component, so its element is behind `$el`. */
function focusEntryAction(): void {
	const target = entryActionRef.value;
	const element: unknown = target instanceof HTMLElement ? target : (target?.$el ?? null);
	if (element instanceof HTMLElement) element.focus();
}

watch(() => state.value.current, focusHeading);

function goNext() {
	state.value = advanceStep(state.value);
}
function goBack() {
	if (!canStepBack.value) return;
	state.value = goBackStep(state.value);
}

async function open() {
	isOpen.value = true;
	// `current` is unchanged, so the step watcher does not fire — focus the first
	// step's heading here or focus falls to `<body>`.
	await focusHeading();
}

async function dismiss() {
	isOpen.value = false;
	// The whole panel (including the button that was focused) is torn down, so
	// hand focus back to the entry action that replaces it.
	await nextTick();
	focusEntryAction();
}

// ── Step 1: credentials (its own component) ──────────────────────────────────
function onCredentialsSettled(result: { ok: boolean }) {
	setStatus('credentials', result.ok ? 'passed' : 'failed');
}

// ── Step 2: live send test (the shipped card) ────────────────────────────────
function onTestResult(result: { success: boolean }) {
	setStatus('test_send', result.success ? 'passed' : 'failed');
}

// ── Step 3: alignment against live DNS ───────────────────────────────────────
const alignmentChecking = ref(false);
const alignmentFindingRows = ref<WizardFinding[]>([]);
const alignmentSummary = ref('');
const alignmentDegradedReason = ref('');

const { run: checkAlignmentNow } = useBackendOperation(
	api.delivery.alignmentPreflightGather.checkAlignmentNow,
	{
		label: () => t('components.delivery.transportConnectionWizard.checkAlignment'),
		type: 'action',
		// The step reports the outcome itself, in its own live region.
		announce: false,
		onError: () => true,
	}
);

async function checkAlignment() {
	const arms = props.alignmentArms;
	if (!arms) return;
	alignmentChecking.value = true;
	setStatus('alignment', 'running');
	alignmentFindingRows.value = [];
	alignmentDegradedReason.value = '';
	// Cleared with the findings it summarises — a stale summary must never outlive
	// them and describe a result that is no longer on screen.
	alignmentSummary.value = '';
	try {
		const checked = await checkAlignmentNow({ domain: arms.domain });
		const result = checked.ok ? checked.result : null;
		if (result === null) {
			alignmentSummary.value = t('components.delivery.transportConnectionWizard.checkFailed');
			setStatus('alignment', 'unknown');
			return;
		}
		alignmentFindingRows.value = alignmentFindings(result);
		alignmentDegradedReason.value = result.measurementDegradedReason ?? '';
		alignmentSummary.value = t(alignmentVerdictSummary(result));
		setStatus('alignment', alignmentStepStatus(result));
	} catch {
		// A throw here (a malformed arm, an unexpected evaluator shape) must not
		// pin the step at `running` — a blocking step that is neither passed nor
		// resolvable strands the operator with no message and no way forward.
		// `unknown` is the honest verdict: we could not find out.
		alignmentSummary.value = t('components.delivery.transportConnectionWizard.checkFailed');
		setStatus('alignment', 'unknown');
	} finally {
		alignmentChecking.value = false;
	}
}

// ── Step 4: return-path capability ───────────────────────────────────────────
/**
 * The resolved answer "there is no single second arm" — no relay configured, or
 * more than one. Distinct from the read still being in flight, so the step never
 * promises a bounce-settled verdict for a provider that does not exist.
 */
const hasNoReferenceTransport = computed(() => props.returnPathTransportId === null);

const returnPathRow = computed<WizardFinding | null>(() =>
	props.returnPathCapability ? returnPathFinding(props.returnPathCapability) : null
);

watch(
	() => props.returnPathCapability,
	(capability) => {
		if (capability) setStatus('return_path', returnPathStepStatus(capability));
	},
	{ immediate: true }
);
</script>

<template>
	<UiCard padding="none" overflow="hidden">
		<template #header>
			<div class="flex items-center justify-between gap-3">
				<div class="flex items-center gap-3">
					<UiIconBox :icon="PlugIcon" size="sm" variant="surface" rounded="lg" />
					<div>
						<h2 class="text-base font-medium text-text-primary">
							{{ t(entryCopy.title) }}
							<span v-if="!checksOnly" class="text-sm font-normal text-text-tertiary">
								{{ t('components.delivery.transportConnectionWizard.optionalSuffix') }}
							</span>
						</h2>
						<p class="text-sm text-text-secondary">{{ t(entryCopy.body) }}</p>
					</div>
				</div>
				<!-- `shrink-0 whitespace-nowrap`: the title + body block beside it is
				     long enough to squeeze this pill until "Connect a provider" wrapped
				     to three lines and the full radius rounded it into a blob. -->
				<UiButton
					v-if="!isOpen"
					ref="entryActionRef"
					variant="secondary"
					size="sm"
					class="shrink-0 whitespace-nowrap"
					@click="open"
				>
					{{ t(entryCopy.actionLabel) }}
				</UiButton>
			</div>
		</template>

		<div v-if="!isOpen && !checksOnly" class="px-6 py-5">
			<p class="text-sm text-text-secondary">{{ t(skipImpact.note) }}</p>
		</div>

		<div v-else-if="isOpen" class="p-6 space-y-6">
			<!-- Step rail -->
			<ol
				class="flex flex-wrap gap-x-6 gap-y-2"
				:aria-label="t('components.delivery.transportConnectionWizard.stepsLabel')"
			>
				<li
					v-for="(step, index) in steps"
					:key="step.id"
					class="flex items-center gap-2 text-sm"
					:aria-current="step.id === state.current ? 'step' : undefined"
					:class="
						step.id === state.current ? 'text-text-primary font-medium' : 'text-text-tertiary'
					"
				>
					<!-- A settled step shows its outcome, so after Back/Next the rail
					     still says what already worked. -->
					<span
						class="inline-flex h-5 w-5 items-center justify-center rounded-full border text-xs"
						:class="
							railStatus(step.id) === 'passed'
								? 'border-success/40 bg-success/10 text-success'
								: railStatus(step.id) === 'failed'
									? 'border-error/40 bg-error/10 text-error'
									: step.id === state.current
										? 'border-brand text-brand'
										: 'border-border-default text-text-tertiary'
						"
						aria-hidden="true"
					>
						<CheckIcon v-if="railStatus(step.id) === 'passed'" class="h-3 w-3" />
						<CloseIcon v-else-if="railStatus(step.id) === 'failed'" class="h-3 w-3" />
						<template v-else>{{ index + 1 }}</template>
					</span>
					{{ t(step.title)
					}}<span v-if="railStatus(step.id)" class="sr-only"
						>,
						{{
							railStatus(step.id) === 'passed'
								? t('components.delivery.transportConnectionWizard.stepPassed')
								: t('components.delivery.transportConnectionWizard.stepFailed')
						}}</span
					>
				</li>
			</ol>

			<p class="sr-only" aria-live="polite">{{ positionLabel }}</p>

			<div>
				<h3
					ref="headingRef"
					tabindex="-1"
					class="text-sm font-medium text-text-primary outline-none"
				>
					{{ t(currentStep.title) }}
				</h3>
				<p class="text-sm text-text-secondary">{{ t(currentStep.description) }}</p>
			</div>

			<!-- Step 1: credentials — its own component; the shell never sees a secret -->
			<TransportCredentialsStep
				v-if="state.current === 'credentials'"
				@settled="onCredentialsSettled"
				@applied="emit('applied')"
			/>

			<!-- Step 2: live send test — the shipped card, not a second one -->
			<div v-if="state.current === 'test_send'">
				<DeliveryTestSendCard :can-send="canSend === true" @result="onTestResult" />
			</div>

			<!-- Step 3: alignment -->
			<div v-if="state.current === 'alignment'" class="space-y-4">
				<p v-if="alignmentArms === undefined" class="text-sm text-text-secondary">
					{{ t('components.delivery.transportConnectionWizard.readingDomain') }}
				</p>
				<p v-else-if="alignmentArms === null" class="text-sm text-text-secondary">
					{{ t('components.delivery.transportConnectionWizard.noSendingDomain') }}
				</p>
				<template v-else>
					<UiButton
						variant="secondary"
						:loading="alignmentChecking"
						:disabled="alignmentChecking"
						@click="checkAlignment"
					>
						{{
							alignmentChecking
								? t('components.delivery.transportConnectionWizard.checkingDns')
								: t('components.delivery.transportConnectionWizard.checkAlignment')
						}}
					</UiButton>
					<p v-if="alignmentSummary" class="text-sm text-text-secondary" aria-live="polite">
						{{ alignmentSummary }}
					</p>
					<ul v-if="alignmentFindingRows.length" class="space-y-3">
						<li v-for="finding in alignmentFindingRows" :key="finding.id">
							<WizardFindingRow :finding="finding" />
						</li>
					</ul>
					<p v-if="alignmentDegradedReason" class="text-sm text-text-secondary">
						{{ alignmentDegradedReason }}
					</p>
				</template>
			</div>

			<!-- Step 4: return-path capability -->
			<div v-if="state.current === 'return_path'" class="space-y-3">
				<p v-if="hasNoReferenceTransport" class="text-sm text-text-secondary">
					{{ t(RETURN_PATH_NO_REFERENCE_NOTE) }}
				</p>
				<template v-else>
					<p v-if="!returnPathRow" class="text-sm text-text-secondary">
						{{ t('components.delivery.transportConnectionWizard.readingReturnPath') }}
					</p>
					<WizardFindingRow v-else :finding="returnPathRow" />
					<p class="text-sm text-text-secondary">{{ t(RETURN_PATH_SETTLES_NOTE) }}</p>
				</template>
			</div>

			<!-- Navigation -->
			<div class="flex flex-wrap items-center gap-3 border-t border-border-subtle pt-5">
				<UiButton variant="ghost" :disabled="!canStepBack" @click="goBack">
					{{ t('common.back') }}
				</UiButton>
				<UiButton
					v-if="!isLastStep(state)"
					:disabled="!canAdvance(state)"
					:aria-describedby="!canAdvance(state) ? nextHintId : undefined"
					@click="goNext"
				>
					{{ t('common.next') }}
				</UiButton>
				<UiButton variant="ghost" @click="dismiss">
					{{ isLastStep(state) ? t('common.done') : t(TRANSPORT_WIZARD_ENTRY.dismissLabel) }}
				</UiButton>
				<p
					v-if="!isLastStep(state) && !canAdvance(state)"
					:id="nextHintId"
					class="text-xs text-text-tertiary"
				>
					{{ t('components.delivery.transportConnectionWizard.nextHint') }}
				</p>
			</div>
		</div>
	</UiCard>
</template>
