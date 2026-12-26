/**
 * "Connect your ESP" — the transport connection wizard's PURE core.
 *
 * Four steps, in the only order that makes sense:
 *
 *  1. CREDENTIALS — entered through the SHIPPED transport editor path
 *     (`useSetupWizard`'s validators + `buildProviderEnv` + the sealed
 *     `/api/delivery/apply-transport` endpoint). No second credential model,
 *     and no secret ever comes back out.
 *  2. LIVE SEND TEST — the SHIPPED `DeliveryTestSendCard` machinery, mounted
 *     inside the step rather than reimplemented beside it.
 *  3. ALIGNMENT — the SHIPPED dual-transport pre-flight
 *     (`@owlat/shared/deliverabilityAlignment`) run against LIVE DNS, which in
 *     turn runs the SHIPPED SPF coexistence detector including its RFC 7208
 *     10-lookup accounting. The two arms must be indistinguishable to the
 *     receiver in everything except the sending infrastructure.
 *  4. RETURN-PATH PROBE — the recorded capability. Informational by
 *     construction: an ESP that cannot carry our VERP return path lowers
 *     measurement confidence and NOTHING else.
 *
 * THE ADDITIVE-ONLY THIRD-PARTY RULE. This whole flow is an OFFER. Never
 * starting it, or abandoning it half way, leaves the deployment fully functional
 * in standalone mode: no warning, no error, no "setup incomplete" state anywhere
 * in the delivery UI. That is what {@link TRANSPORT_WIZARD_ENTRY} and {@link
 * skippingWizardImpact} exist to state in one place a test can hold the UI to.
 *
 * Pure: no clock, no DNS, no Convex, no Vue. Every input is a parameter,
 * every transition returns a NEW state. The live-DNS check is
 * `delivery.alignmentPreflightGather.checkAlignmentNow`; the rendering is
 * `components/delivery/TransportConnectionWizard.vue`.
 */

import type { FunctionReturnType } from 'convex/server';
// Type-only: the generated API module is referenced solely inside a
// `FunctionReturnType<typeof api…>` position, so it must not be pulled into the
// bundle graph.
import type { api } from '@owlat/api';
import type {
	AlignmentCheckId,
	AlignmentCheckResult,
	AlignmentPreflightResult,
} from '@owlat/shared/deliverabilityAlignment';
import {
	CircleCheckIcon,
	CircleCloseIcon,
	CircleHelpIcon,
	CircleInfoIcon,
	type IconComponent,
} from '@coolicons/vue';

const TRANSPORT_WIZARD_STEP_IDS = ['credentials', 'test_send', 'alignment', 'return_path'] as const;

export type TransportWizardStepId = (typeof TRANSPORT_WIZARD_STEP_IDS)[number];

/**
 * A step's status. `unknown` is the DNS-could-not-answer state carried up from
 * the alignment pre-flight — it is neither a pass nor a failure, and it must
 * never be laundered into either (the pre-flight's whole point).
 */
export type WizardStepStatus = 'not_started' | 'running' | 'passed' | 'failed' | 'unknown';

interface TransportWizardStep {
	readonly id: TransportWizardStepId;
	/** i18n key — this module is module scope, so it never calls `useI18n`. */
	readonly title: string;
	/** i18n key for one line of step-level copy, in the delivery screens' voice. */
	readonly description: string;
	/**
	 * Whether a non-passing result stops the operator moving on. Only the first
	 * three are: the return-path probe RECORDS a capability, and a relay that
	 * cannot carry our return path is a supported configuration with coarser
	 * bounce attribution, not a failure to fix.
	 */
	readonly blocking: boolean;
}

export const TRANSPORT_WIZARD_STEPS: readonly TransportWizardStep[] = [
	{
		id: 'credentials',
		title: 'shared.transportWizard.steps.credentials.title',
		description: 'shared.transportWizard.steps.credentials.description',
		blocking: true,
	},
	{
		id: 'test_send',
		title: 'shared.transportWizard.steps.testSend.title',
		description: 'shared.transportWizard.steps.testSend.description',
		blocking: true,
	},
	{
		id: 'alignment',
		title: 'shared.transportWizard.steps.alignment.title',
		description: 'shared.transportWizard.steps.alignment.description',
		blocking: true,
	},
	{
		id: 'return_path',
		title: 'shared.transportWizard.steps.returnPath.title',
		description: 'shared.transportWizard.steps.returnPath.description',
		blocking: false,
	},
];

export interface TransportWizardState {
	readonly current: TransportWizardStepId;
	readonly statuses: Readonly<Record<TransportWizardStepId, WizardStepStatus>>;
}

const FIRST_STEP_ID: TransportWizardStepId = 'credentials';

export function createTransportWizardState(): TransportWizardState {
	return {
		current: FIRST_STEP_ID,
		statuses: {
			credentials: 'not_started',
			test_send: 'not_started',
			alignment: 'not_started',
			return_path: 'not_started',
		},
	};
}

export function stepIndex(id: TransportWizardStepId): number {
	return TRANSPORT_WIZARD_STEPS.findIndex((step) => step.id === id);
}

export function stepAt(index: number): TransportWizardStep | null {
	return TRANSPORT_WIZARD_STEPS[index] ?? null;
}

/**
 * The step for an id — TOTAL, unlike an array index. Exported because the shell
 * renders the current step's title and description, and a `| undefined` there
 * spreads optional chaining through the template for a case that cannot happen.
 */
export function stepById(id: TransportWizardStepId): TransportWizardStep {
	const step = TRANSPORT_WIZARD_STEPS.find((candidate) => candidate.id === id);
	// The id is a member of the literal union the array is built from, so this is
	// unreachable; it exists because the array lookup is still `| undefined`.
	if (step === undefined) throw new Error(`Unknown wizard step: ${id}`);
	return step;
}

export function isLastStep(state: TransportWizardState): boolean {
	return stepIndex(state.current) === TRANSPORT_WIZARD_STEPS.length - 1;
}

/**
 * May the operator move forward? A blocking step must have PASSED; a
 * non-blocking one only has to have finished running. `unknown` on a blocking
 * step holds — the same rule the ramp's alignment gate applies, so the UI and
 * the controller can never tell the operator two different stories.
 */
export function canAdvance(state: TransportWizardState): boolean {
	if (isLastStep(state)) return false;
	const status = state.statuses[state.current];
	if (stepById(state.current).blocking) return status === 'passed';
	return status !== 'not_started' && status !== 'running';
}

/** Going BACK is always allowed except from the first step — never destructive. */
export function canGoBack(state: TransportWizardState): boolean {
	return stepIndex(state.current) > 0;
}

export function advanceStep(state: TransportWizardState): TransportWizardState {
	if (!canAdvance(state)) return state;
	const next = stepAt(stepIndex(state.current) + 1);
	return next === null ? state : { ...state, current: next.id };
}

/**
 * Step back. Statuses are DELIBERATELY preserved: an operator re-reading the
 * alignment findings must not have to re-run the live send test to get back to
 * where they were.
 */
export function goBackStep(state: TransportWizardState): TransportWizardState {
	if (!canGoBack(state)) return state;
	const previous = stepAt(stepIndex(state.current) - 1);
	return previous === null ? state : { ...state, current: previous.id };
}

export function setStepStatus(
	state: TransportWizardState,
	id: TransportWizardStepId,
	status: WizardStepStatus
): TransportWizardState {
	return { ...state, statuses: { ...state.statuses, [id]: status } };
}

/**
 * One actionable line of the results list. `remedy` is null ONLY when there is
 * nothing to do — a passing check never carries advice, and a failing one always
 * names the exact change to make (the copy comes from the shipped
 * `ALIGNMENT_REMEDIES` table, so the wizard and the readiness card say the same
 * words).
 */
export interface WizardFinding {
	readonly id: string;
	/** i18n key. */
	readonly label: string;
	readonly status: 'pass' | 'fail' | 'unknown' | 'info';
	/** i18n key. */
	readonly detail: string;
	/** i18n key, or null when there is nothing to do. */
	readonly remedy: string | null;
}

/**
 * How one finding status PRESENTS — icon, colour and the word a screen reader
 * hears. One map rather than three parallel ones keyed by the same union: a
 * status added to {@link WizardFinding} then fails to compile until all three
 * are answered, and no use site can index two maps out of step.
 *
 * `srLabel` is not decoration. Without it the status is carried by a glyph and a
 * colour alone, so a screen-reader user hears "SPF" plus the detail and cannot
 * tell a pass from a failure.
 */
export interface FindingPresentation {
	readonly icon: IconComponent;
	readonly class: string;
	/** i18n key. */
	readonly srLabel: string;
}

export const FINDING_PRESENTATION: Readonly<Record<WizardFinding['status'], FindingPresentation>> =
	{
		pass: {
			icon: CircleCheckIcon,
			class: 'text-success',
			srLabel: 'shared.transportWizard.findingStatus.pass',
		},
		fail: {
			icon: CircleCloseIcon,
			class: 'text-error',
			srLabel: 'shared.transportWizard.findingStatus.fail',
		},
		unknown: {
			icon: CircleHelpIcon,
			class: 'text-text-tertiary',
			srLabel: 'shared.transportWizard.findingStatus.unknown',
		},
		info: {
			icon: CircleInfoIcon,
			class: 'text-text-secondary',
			srLabel: 'shared.transportWizard.findingStatus.info',
		},
	};

const ALIGNMENT_CHECK_LABELS: Readonly<Record<AlignmentCheckId, string>> = {
	from_domain: 'shared.transportWizard.checks.fromDomain',
	spf: 'shared.transportWizard.checks.spf',
	dkim: 'shared.transportWizard.checks.dkim',
	dmarc: 'shared.transportWizard.checks.dmarc',
};

function toFinding(check: AlignmentCheckResult): WizardFinding {
	return {
		id: check.id,
		label: ALIGNMENT_CHECK_LABELS[check.id],
		status: check.status,
		detail: check.detail,
		remedy: check.remedy === '' ? null : check.remedy,
	};
}

/** The four alignment checks as result rows, in the pre-flight's own order. */
export function alignmentFindings(result: AlignmentPreflightResult): WizardFinding[] {
	return result.checks.map(toFinding);
}

/**
 * What each pre-flight verdict MEANS to the wizard: the step status it implies
 * and the message key for the sentence shown above the findings.
 *
 * ONE table rather than two parallel switches over the same four literals (a
 * second one lived in the component, where no unit test could reach the copy).
 * A fifth verdict added to the evaluator fails to typecheck here, once.
 *
 * `single_arm` — no reference transport at all — is a PASS with plain copy, not
 * a warning. It is reachable when an operator opens the wizard and walks to
 * step 3 without connecting anything.
 */
export const ALIGNMENT_VERDICT_PRESENTATION: Readonly<
	Record<AlignmentPreflightResult['verdict'], { status: WizardStepStatus; summary: string }>
> = Object.freeze({
	aligned: {
		status: 'passed',
		summary: 'shared.transportWizard.verdict.aligned',
	},
	single_arm: {
		status: 'passed',
		summary: 'shared.transportWizard.verdict.singleArm',
	},
	blocked: {
		status: 'failed',
		summary: 'shared.transportWizard.verdict.blocked',
	},
	unknown: {
		status: 'unknown',
		summary: 'shared.transportWizard.verdict.unknown',
	},
});

/** The step status a pre-flight verdict implies. */
export function alignmentStepStatus(result: AlignmentPreflightResult): WizardStepStatus {
	return ALIGNMENT_VERDICT_PRESENTATION[result.verdict].status;
}

/** The message key for the sentence shown above the findings for a verdict. */
export function alignmentVerdictSummary(result: AlignmentPreflightResult): string {
	return ALIGNMENT_VERDICT_PRESENTATION[result.verdict].summary;
}

/**
 * The return-path posture the wizard records, DERIVED from the query that
 * answers it rather than re-declared. A fourth posture added to the resolver
 * then breaks {@link returnPathFinding}'s exhaustive switch at compile time,
 * which is the point — a hand-copied union would compile and silently render
 * nothing for it.
 */
export type ReturnPathCapabilityValue = FunctionReturnType<
	typeof api.delivery.relayReturnPath.getReturnPathReadiness
>['capability'];

/**
 * The return-path result row. NEVER a failure: the three postures are
 * "comparable measurement", "coarser measurement" and "not known yet", and each
 * one is a supported configuration. The wizard says which, plainly, and moves on.
 */
export function returnPathFinding(capability: ReturnPathCapabilityValue): WizardFinding {
	switch (capability) {
		case 'supported':
			return {
				id: 'return_path',
				label: 'shared.transportWizard.returnPath.label',
				status: 'pass',
				detail: 'shared.transportWizard.returnPath.supported',
				remedy: null,
			};
		case 'unsupported':
			return {
				id: 'return_path',
				label: 'shared.transportWizard.returnPath.label',
				status: 'info',
				detail: 'shared.transportWizard.returnPath.unsupported',
				remedy: null,
			};
		case 'unknown':
			return {
				id: 'return_path',
				label: 'shared.transportWizard.returnPath.label',
				status: 'info',
				detail: 'shared.transportWizard.returnPath.unknown',
				remedy: null,
			};
	}
}

/**
 * WHEN this step's answer arrives, said plainly.
 *
 * The posture is OBSERVED, not asked for: the probe settles it the first time a
 * real bounce comes back through the provider. A transport connected a minute
 * ago therefore reads "not known yet" here, every time, and pretending otherwise
 * would make the step look broken. Nothing waits on it.
 */
export const RETURN_PATH_SETTLES_NOTE = 'shared.transportWizard.returnPath.settlesNote';

/**
 * What step 4 says when there is no REFERENCE transport to describe —
 * `getReturnPathReadiness` answered `transportId: null` because none is
 * configured, or because more than one is and there is no single second arm.
 *
 * The capability that comes back with it is `unknown`, but rendering the
 * settles-after-a-bounce copy for a deployment that has no provider at all would
 * describe a wait that will never end. Naming the actual situation is both
 * honest and not a fault: standalone is a supported configuration.
 */
export const RETURN_PATH_NO_REFERENCE_NOTE = 'shared.transportWizard.returnPath.noReferenceNote';

/** The probe never blocks: any resolved posture finishes the step. */
export function returnPathStepStatus(capability: ReturnPathCapabilityValue): WizardStepStatus {
	return capability === 'unknown' ? 'unknown' : 'passed';
}

/**
 * The entry-point copy, in ONE place so the "offer, never a nag" rule is
 * testable rather than a convention. `tone: 'offer'` is load-bearing: the
 * card renders in the neutral surface style, never the warning one.
 */
export const TRANSPORT_WIZARD_ENTRY = {
	tone: 'offer',
	isOptional: true,
	title: 'shared.transportWizard.entry.title',
	body: 'shared.transportWizard.entry.body',
	actionLabel: 'shared.transportWizard.entry.actionLabel',
	dismissLabel: 'shared.transportWizard.entry.dismissLabel',
} as const;

/**
 * What NOT connecting a provider does to the deployment: nothing. This is the
 * additive-only contract as a value, so `wizardOptional.test.ts` asserts against a single
 * source rather than against prose scattered through templates.
 */
interface WizardSkipImpact {
	readonly blocksSend: boolean;
	readonly blocksPhasePromotion: boolean;
	readonly rendersError: boolean;
	readonly rendersWarning: boolean;
	readonly marksSetupIncomplete: boolean;
	/** i18n key for the plain, non-alarming line the delivery screens may show. Never a nag. */
	readonly note: string;
}

/** What a redacted credential reads as. Short, and obviously not a value. */
export const REDACTED_PLACEHOLDER = '[redacted]';

/**
 * Strip any entered credential out of a string before it is rendered, toasted
 * or logged.
 *
 * The credential itself never leaves the sealed apply/validate request — but a
 * provider's own error message can quote back the key it rejected, and an
 * unhandled `Error` can carry a request body in its message. That is the one
 * path by which a secret could reach a screen or a console, so every operator-
 * facing string in the wizard goes through here first. Shortest secrets are
 * replaced LAST so a value that contains another one is not half-redacted.
 */
export function redactSecrets(message: string, secrets: readonly string[]): string {
	const values = [...new Set(secrets.map((secret) => secret.trim()).filter((s) => s.length >= 4))];
	values.sort((a, b) => b.length - a.length);
	let redacted = message;
	for (const value of values) redacted = redacted.split(value).join(REDACTED_PLACEHOLDER);
	return redacted;
}

export function skippingWizardImpact(): WizardSkipImpact {
	return {
		blocksSend: false,
		blocksPhasePromotion: false,
		rendersError: false,
		rendersWarning: false,
		marksSetupIncomplete: false,
		note: 'shared.transportWizard.skipNote',
	};
}
