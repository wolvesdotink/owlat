<script setup lang="ts">
/**
 * "Repeat For Each" of a Block: the list it goes through, how the Block names an
 * entry, and what an empty list means.
 */
import { computed, inject, ref } from 'vue';
import { MAX_REPEAT_ITEMS } from '@owlat/shared/sendRegions';
import type { BlockRepeat, EditorBlock } from '../../../types';
import {
	CONDITION_CONTEXT_KEY,
	type ProvidedConditionContext,
} from '../../../utils/blockCondition';
import {
	DEFAULT_ITEM_ALIAS,
	entryTokens,
	normalizeRepeat,
	repeatOf,
} from '../../../utils/blockRepeat';
import { useBuilderI18n } from '../../../i18n/useBuilderI18n';
import FieldLabel from '../../ui/FieldLabel.vue';
import TextField from './TextField.vue';
import VariablePicker from './VariablePicker.vue';

const props = defineProps<{ block: EditorBlock }>();
const emit = defineEmits<{ (e: 'update', value: BlockRepeat | undefined): void }>();

const { t } = useBuilderI18n();
const context = inject<ProvidedConditionContext | undefined>(CONDITION_CONTEXT_KEY, undefined);

const repeat = computed(() => repeatOf(props.block));
const known = computed(() =>
	context?.value.lists.find(({ key }) => key === repeat.value?.variable)
);

/** Why the Block cannot be repeated here, or `null` when it can. */
const obstacle = computed(() => {
	if (!context?.value.isHonoured(props.block.id)) return t('builder.repeat.ignoredHere');
	if (!context.value.sendsLists) return t('builder.repeat.leftOutHere');
	if (!context.value.allowsOther && !context.value.lists.length && !repeat.value) {
		return t('builder.repeat.noLists');
	}
	return null;
});
const listName = computed(() => known.value?.label ?? repeat.value?.variable ?? '');
const isUnknown = computed(() => !!repeat.value && !known.value && !context?.value.allowsOther);

const alias = computed(() => repeat.value?.itemAlias || DEFAULT_ITEM_ALIAS);
// Built here: braces inside a template interpolation end it.
const tokens = computed(() => {
	const fromExample = entryTokens(known.value, alias.value);
	return fromExample.length > 0 ? fromExample : [`{{${alias.value}.name}}`];
});

function update(patch: Partial<BlockRepeat>) {
	emit('update', normalizeRepeat(repeat.value, patch));
}

function pickList(variable: string | undefined) {
	if (variable) update({ variable });
	else emit('update', undefined);
}

/** What the name field holds while it is edited: an empty one stands for the default. */
const aliasDraft = ref<string>();
function updateAlias(itemAlias: string) {
	aliasDraft.value = itemAlias;
	update({ itemAlias });
}

function updateMaxItems(raw: string) {
	const parsed = Number.parseInt(raw.trim(), 10);
	update({ maxItems: Number.isFinite(parsed) ? parsed : undefined });
}

const removals = ref(0);
function remove() {
	removals.value++;
	emit('update', undefined);
}
</script>

<template>
	<div class="flex flex-col gap-[14px]" data-testid="repeat-field">
		<p v-if="obstacle" class="text-caption leading-[1.4] text-text-secondary m-0">{{ obstacle }}</p>

		<VariablePicker
			v-else
			:key="`${block.id} ${removals}`"
			:label="t('builder.repeat.list')"
			:value="repeat?.variable"
			:variables="context?.lists ?? []"
			:allows-other="!!context?.allowsOther"
			:other-label="t('builder.repeat.otherList')"
			:placeholder="t('builder.repeat.never')"
			@pick="pickList"
		/>

		<template v-if="repeat">
			<template v-if="!obstacle">
				<p v-if="isUnknown" role="status" class="text-caption leading-[1.4] text-text-primary m-0">
					{{ t('builder.repeat.unknown', { list: repeat.variable }) }}
				</p>
				<p role="status" class="text-caption leading-[1.4] text-text-secondary m-0">
					{{ t('builder.repeat.outcome', { list: listName }) }}
					<template v-if="context?.allowsOther">{{ t('builder.repeat.savedBlock') }}</template>
				</p>
				<div class="flex flex-col gap-[5px]">
					<p class="text-caption leading-[1.4] text-text-secondary m-0">
						{{ t('builder.repeat.tokens') }}
					</p>
					<div class="flex flex-wrap gap-1">
						<code
							v-for="token in tokens"
							:key="token"
							class="rounded bg-bg-surface px-1.5 py-0.5 text-2xs text-text-primary select-all break-all"
							>{{ token }}</code
						>
					</div>
				</div>
				<div class="flex flex-col gap-[5px]" @focusout="aliasDraft = undefined">
					<FieldLabel>{{ t('builder.repeat.alias') }}</FieldLabel>
					<TextField
						:label="t('builder.repeat.alias')"
						:value="aliasDraft ?? repeat.itemAlias"
						:placeholder="DEFAULT_ITEM_ALIAS"
						@update="updateAlias"
					/>
				</div>
				<div class="flex flex-col gap-[5px]">
					<FieldLabel>{{ t('builder.repeat.maxItems') }}</FieldLabel>
					<input
						type="number"
						:aria-label="t('builder.repeat.maxItems')"
						min="1"
						:max="MAX_REPEAT_ITEMS"
						step="1"
						class="w-full py-2 px-2.5 text-caption pointer-coarse:text-base border border-border-strong rounded-lg bg-bg-surface text-text-primary outline-none eb-input-ring placeholder:text-text-tertiary appearance-number-plain"
						:value="repeat.maxItems ?? ''"
						:placeholder="t('builder.repeat.every')"
						@input="(event) => updateMaxItems((event.target as HTMLInputElement).value)"
					/>
				</div>
			</template>
			<button
				type="button"
				class="self-start p-0 bg-transparent border-none text-caption font-medium text-brand cursor-pointer hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
				@click="remove"
			>
				{{ t('builder.repeat.remove') }}
			</button>
		</template>
	</div>
</template>
