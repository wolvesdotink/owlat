<script setup lang="ts">
/**
 * A provider's credentials, saved without making it the default provider: the
 * same fields and checks as "Change provider", for a provider that is only a
 * fallback or one entry of a route.
 */
import { transportCredentialEnv } from '~/composables/setupWizardCredentials';
import { validateEmailStep } from '~/composables/setupWizardValidation';
import type { ProviderChoice } from '~/composables/useSetupWizard';
import { useRelayCredentialDraft } from '~/composables/useRelayCredentialDraft';
import { redactSecrets } from '~/utils/redactSecrets';
import TransportCredentialFields from './TransportCredentialFields.vue';

const props = defineProps<{ kind: string; isSaving: boolean }>();
const emit = defineEmits<{ save: [values: Record<string, string>] }>();

const { t } = useI18n();

const { provider, credentialValues, preset, presetOptions, enteredSecrets, validateLive } =
	useRelayCredentialDraft(props.kind as ProviderChoice);

const wasSubmitted = ref(false);
const isChecking = ref(false);
const checkError = ref('');

const incomplete = computed(
	() =>
		validateEmailStep({
			provider: provider.value,
			requiresProvider: true,
			credentials: credentialValues,
			fromEmail: '',
			fromName: '',
		}).credentials
);
const fieldError = computed(() =>
	wasSubmitted.value && incomplete.value
		? t(incomplete.value.key, { field: t(incomplete.value.field) })
		: undefined
);

async function submit() {
	wasSubmitted.value = true;
	checkError.value = '';
	if (props.isSaving || isChecking.value || incomplete.value) return;
	isChecking.value = true;
	try {
		const checked = await validateLive();
		if (checked && !checked.ok) {
			checkError.value = redactSecrets(checked.message, enteredSecrets.value);
			return;
		}
	} catch (error) {
		checkError.value = redactSecrets((error as Error).message, enteredSecrets.value);
		return;
	} finally {
		isChecking.value = false;
	}
	// A blank optional field keeps what the server has, which this form cannot show.
	const values = Object.entries(transportCredentialEnv(props.kind, credentialValues)).filter(
		([, value]) => value !== ''
	);
	emit('save', Object.fromEntries(values));
}

/** Enter in a field saves, and never submits a form this one sits in. */
function onEnter(event: KeyboardEvent) {
	if (!(event.target instanceof HTMLInputElement)) return;
	event.preventDefault();
	void submit();
}
</script>

<template>
	<div class="space-y-4" data-testid="env-setup-form" @keydown.enter="onEnter">
		<TransportCredentialFields
			:kind="kind"
			:values="credentialValues"
			:preset="preset"
			:preset-options="presetOptions"
			:error="fieldError"
			@update:preset="preset = $event"
		/>
		<UiErrorAlert
			v-if="checkError"
			variant="error"
			:title="t('components.delivery.transportCredentialsStep.testFailedTitle')"
			:message="checkError"
		/>
		<UiButton
			size="sm"
			:loading="isSaving || isChecking"
			data-testid="env-setup-save"
			@click="submit"
		>
			{{ t('components.delivery.envSetupSteps.save') }}
		</UiButton>
	</div>
</template>
