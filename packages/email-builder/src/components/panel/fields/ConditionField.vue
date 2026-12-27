<script setup lang="ts">
/**
 * "Show Only If" of a Block: the variable it asks about, how, and what happens
 * to someone the email has no value for.
 */
import { computed, inject, ref } from 'vue';
import type { BlockCondition, EditorBlock } from '../../../types';
import {
	CONDITION_CONTEXT_KEY,
	DEFAULT_CONDITION_OPERATOR,
	conditionNeedsValue,
	conditionOf,
	conditionOperatorOptions,
	normalizeCondition,
	showsWithoutValue,
	type ConditionOperator,
	type ProvidedConditionContext,
} from '../../../utils/blockCondition';
import { useBuilderI18n } from '../../../i18n/useBuilderI18n';
import FieldLabel from '../../ui/FieldLabel.vue';
import SelectField from './SelectField.vue';
import TextField from './TextField.vue';
import VariablePicker from './VariablePicker.vue';

const props = defineProps<{ block: EditorBlock }>();
const emit = defineEmits<{ (e: 'update', value: BlockCondition | undefined): void }>();

const { t, label } = useBuilderI18n();
const context = inject<ProvidedConditionContext | undefined>(CONDITION_CONTEXT_KEY, undefined);

const condition = computed(() => conditionOf(props.block));
const isHonoured = computed(() => context?.value.isHonoured(props.block.id) ?? false);
const known = computed(() =>
	context?.value.variables.find(({ key }) => key === condition.value?.variable)
);

const hasVariables = computed(
	() => !!context?.value.allowsOther || !!context?.value.variables.length || !!condition.value
);

const operatorOptions = computed(() =>
	conditionOperatorOptions.map((option) => ({ ...option, label: label(option.label) }))
);
const operator = computed(() => condition.value?.operator ?? DEFAULT_CONDITION_OPERATOR);
const needsValue = computed(() => conditionNeedsValue(operator.value));

const variableName = computed(() => known.value?.label ?? condition.value?.variable ?? '');
const isUnknown = computed(() => !!condition.value && !known.value && !context?.value.allowsOther);
const outcome = computed(() => {
	if (!condition.value?.variable) return '';
	// Without a value to compare with, a missing and an empty one differ.
	if (needsValue.value && !condition.value.value) return t('builder.condition.unfinished');
	return t(
		showsWithoutValue(condition.value)
			? 'builder.condition.missingShows'
			: 'builder.condition.missingHides',
		{ variable: variableName.value }
	);
});

function update(patch: Partial<BlockCondition>) {
	emit('update', normalizeCondition(condition.value, patch));
}

/** A condition without a name would hide the Block from everyone. */
function pickVariable(variable: string | undefined) {
	if (variable) update({ variable });
	else emit('update', undefined);
}

const removals = ref(0);
function remove() {
	removals.value++;
	emit('update', undefined);
}
</script>

<template>
	<div class="flex flex-col gap-[14px]" data-testid="condition-field">
		<p v-if="!isHonoured" class="text-caption leading-[1.4] text-text-secondary m-0">
			{{ t('builder.condition.ignoredHere') }}
		</p>

		<p v-else-if="!hasVariables" class="text-caption leading-[1.4] text-text-secondary m-0">
			{{ t('builder.condition.noVariables') }}
		</p>

		<template v-else>
			<VariablePicker
				:key="`${block.id} ${removals}`"
				:label="t('builder.condition.variable')"
				:value="condition?.variable"
				:variables="context?.variables ?? []"
				:allows-other="!!context?.allowsOther"
				:other-label="t('builder.condition.otherVariable')"
				:placeholder="t('builder.condition.always')"
				@pick="pickVariable"
			/>

			<div v-if="condition" class="flex flex-col gap-[5px]">
				<FieldLabel>{{ t('builder.condition.operator') }}</FieldLabel>
				<SelectField
					:label="t('builder.condition.operator')"
					:value="operator"
					:options="operatorOptions"
					@update="(value) => update({ operator: value as ConditionOperator })"
				/>
				<template v-if="needsValue">
					<TextField
						:label="t('builder.condition.value')"
						:value="condition.value ?? ''"
						:placeholder="
							known?.type === 'boolean'
								? t('builder.condition.booleanValue')
								: t('builder.condition.value')
						"
						@update="(value) => update({ value })"
					/>
					<p class="text-2xs leading-[1.4] text-text-tertiary m-0">
						{{ t('builder.condition.caseCounts') }}
					</p>
				</template>
			</div>
		</template>

		<template v-if="condition">
			<p
				v-if="isHonoured && isUnknown"
				role="status"
				class="text-caption leading-[1.4] text-text-primary m-0"
			>
				{{ t('builder.condition.unknown', { variable: condition.variable }) }}
			</p>
			<p
				v-if="isHonoured && outcome"
				role="status"
				class="text-caption leading-[1.4] text-text-secondary m-0"
			>
				{{ outcome }}
			</p>
			<button
				type="button"
				class="self-start p-0 bg-transparent border-none text-caption font-medium text-brand cursor-pointer hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
				@click="remove"
			>
				{{ t('builder.condition.remove') }}
			</button>
		</template>
	</div>
</template>
