<script setup lang="ts">
/**
 * One email's choice between light only and dark styles. `null` follows the
 * brand kit, and that option says what the brand kit does right now.
 */
import {
	LIGHT_ONLY_BY_OPTION,
	lightOnlyOption,
	type LightOnlyOption,
} from '~/utils/lightOnlyOption';

const isLightOnly = defineModel<boolean | null>({ required: true });

const { t } = useI18n();
const { emailTheme } = useEmailTheme();

const KEY = 'components.email.lightOnlySelect';

const choice = computed<LightOnlyOption | null>({
	get: () => lightOnlyOption(isLightOnly.value),
	set: (option) => {
		isLightOnly.value = option === null ? null : LIGHT_ONLY_BY_OPTION[option];
	},
});

const options = computed<{ value: LightOnlyOption; label: string }[]>(() => [
	{
		value: 'brandKit',
		label: t(`${KEY}.${emailTheme.value.isLightOnly ? 'brandKitLight' : 'brandKitDark'}`),
	},
	{ value: 'light', label: t(`${KEY}.light`) },
	{ value: 'dark', label: t(`${KEY}.dark`) },
]);
</script>

<template>
	<div data-testid="email-light-only">
		<UiSelect v-model="choice" :label="t(`${KEY}.label`)" :options="options" />
		<p class="mt-1.5 text-sm text-text-tertiary">{{ t(`${KEY}.help`) }}</p>
	</div>
</template>
