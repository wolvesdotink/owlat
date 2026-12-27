<script setup lang="ts">
/**
 * One input per environment variable, and a button that saves them. Emits the
 * values and holds no opinion on how they are stored.
 *
 * Not a <form>: some hosts already sit inside one, and Enter here must not
 * submit theirs.
 */
import { serverSettingField } from '~/utils/serverSettingFields';

const props = defineProps<{
	variables: readonly string[];
	/** Labels the page knows better, by variable name; plain text. */
	labels?: Readonly<Record<string, string>>;
	/** Values the page built itself: nothing left to type, only to save. */
	values?: Readonly<Record<string, string>>;
	isSaving: boolean;
}>();
const emit = defineEmits<{ save: [values: Record<string, string>] }>();

const { t } = useI18n();

const entered = reactive<Record<string, string>>({});
const wasSubmitted = ref(false);

const fields = computed(() =>
	props.variables
		.filter((variable) => props.values?.[variable] === undefined)
		.map((variable) => {
			const field = serverSettingField(variable);
			const label = props.labels?.[variable] ?? (field.label ? t(field.label) : variable);
			return { ...field, variable, label, value: (entered[variable] ?? '').trim() };
		})
);

function submit() {
	wasSubmitted.value = true;
	if (props.isSaving || fields.value.some(({ value }) => value === '')) return;
	emit('save', {
		...Object.fromEntries(fields.value.map(({ variable, value }) => [variable, value])),
		...props.values,
	});
}
</script>

<template>
	<div class="space-y-4" data-testid="env-setup-form">
		<UiInput
			v-for="field in fields"
			:key="field.variable"
			:model-value="entered[field.variable] ?? ''"
			:label="field.label"
			:type="field.isSecret ? 'password' : 'text'"
			:placeholder="field.placeholder"
			:help-text="field.label === field.variable ? undefined : field.variable"
			:error="
				wasSubmitted && field.value === ''
					? t('components.delivery.envSetupSteps.required')
					: undefined
			"
			:data-testid="`env-setup-input-${field.variable}`"
			autocomplete="off"
			@update:model-value="entered[field.variable] = String($event)"
			@keydown.enter.prevent="submit"
		/>
		<UiButton size="sm" :loading="isSaving" data-testid="env-setup-save" @click="submit">
			{{ t('components.delivery.envSetupSteps.save') }}
		</UiButton>
	</div>
</template>
