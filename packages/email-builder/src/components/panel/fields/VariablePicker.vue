<script setup lang="ts">
/**
 * Picks one of the values the email knows, or takes the name of another. Keyed
 * by its Block, so a new pick starts with the list.
 */
import { computed, ref } from 'vue';
import type { Variable } from '../../../types';
import { useBuilderI18n } from '../../../i18n/useBuilderI18n';
import FieldLabel from '../../ui/FieldLabel.vue';
import SelectField from './SelectField.vue';
import TextField from './TextField.vue';

const props = defineProps<{
	label: string;
	/** The name of the picked variable. */
	value: string | undefined;
	variables: readonly Variable[];
	/** Whether a name outside `variables` can be right. */
	allowsOther: boolean;
	otherLabel: string;
	/** Shown while nothing is picked. */
	placeholder: string;
}>();
/** `undefined` for a name cleared in the text field. */
const emit = defineEmits<{ (e: 'pick', variable: string | undefined): void }>();

const { t } = useBuilderI18n();

/** Never a variable's name: a name holds no spaces. */
const OTHER = 'other variable';

const isKnown = computed(() => props.variables.some(({ key }) => key === props.value));

// The free text field stays while its text is being typed, also when that text
// is a listed name for a moment.
const isTyping = ref(false);
const showsName = computed(
	() => props.allowsOther && (isTyping.value || (!!props.value && !isKnown.value))
);

const options = computed(() => {
	const known = props.variables.map(({ key, label }) => ({ label, value: key }));
	if (props.allowsOther) return [...known, { label: props.otherLabel, value: OTHER }];
	return props.value && !isKnown.value
		? [...known, { label: props.value, value: props.value }]
		: known;
});

function pick(value: string) {
	isTyping.value = value === OTHER;
	if (value !== OTHER) emit('pick', value);
}

function typeName(name: string) {
	isTyping.value = true;
	emit('pick', name.trim() || undefined);
}
</script>

<template>
	<div class="flex flex-col gap-[5px]">
		<FieldLabel>{{ label }}</FieldLabel>
		<SelectField
			:label="label"
			:value="showsName ? OTHER : value"
			:options="options"
			:placeholder="placeholder"
			@update="(picked) => pick(picked as string)"
		/>
		<TextField
			v-if="showsName"
			:label="t('builder.condition.variableName')"
			:value="value ?? ''"
			:placeholder="t('builder.condition.variableName')"
			@update="typeName"
		/>
	</div>
</template>
