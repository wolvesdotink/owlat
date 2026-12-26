<script setup lang="ts">
import { formatLanguageLabel, languageOptions } from '~/data/languageOptions';

const props = defineProps<{
	/** The languages the email has, its default included; a second one shows the picker. */
	languages: string[];
	defaultLanguage: string;
	disabled?: boolean;
}>();

/** The translation to test; undefined is the default version. */
const language = defineModel<string>();

const { t } = useI18n();
const selectId = useId();

const translatedLanguages = computed(() =>
	props.languages.filter((code) => code !== props.defaultLanguage)
);

function languageName(code: string): string {
	const option = languageOptions.find((entry) => entry.value === code);
	return option ? formatLanguageLabel({ ...option, label: t(option.label) }) : code;
}
</script>

<template>
	<div v-if="translatedLanguages.length > 0">
		<label :for="selectId" class="label">
			{{ t('components.campaigns.testEmailModal.languageLabel') }}
		</label>
		<select :id="selectId" v-model="language" class="input mt-1.5" :disabled="disabled">
			<option :value="undefined">
				{{
					t('components.campaigns.testEmailModal.languageDefault', {
						language: languageName(defaultLanguage),
					})
				}}
			</option>
			<option v-for="code in translatedLanguages" :key="code" :value="code">
				{{ languageName(code) }}
			</option>
		</select>
	</div>
</template>
