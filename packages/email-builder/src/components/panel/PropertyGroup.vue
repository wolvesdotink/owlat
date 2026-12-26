<script setup lang="ts">
import { nextTick, ref } from 'vue';
import type { PropertyGroup } from '../../schema/types';
import type { EditorBlock, Variable, EmailTheme } from '../../types';
import PropertyField from './PropertyField.vue';
import { ChevronDownIcon } from '@coolicons/vue';
import { resolveGroupIcon } from '../../schema/groupIcons';
import { getByPath } from '../../utils/propertyPath';
import { useBuilderI18n } from '../../i18n/useBuilderI18n';

const { label } = useBuilderI18n();

const props = defineProps<{
	group: PropertyGroup;
	block: EditorBlock;
	theme: Required<EmailTheme>;
	variables?: Variable[];
	/** Hide the collapsible header (used when the parent already shows the group title) */
	hideHeader?: boolean;
}>();

const emit = defineEmits<{
	(e: 'update', key: string, value: unknown): void;
}>();

const isCollapsed = ref(props.group.collapsed ?? false);

const groupIcon = resolveGroupIcon(props.group);

const root = ref<HTMLElement | null>(null);

/** The last group of a panel opens below the edge of the scrolled area. */
function toggleCollapse() {
	isCollapsed.value = !isCollapsed.value;
	if (!isCollapsed.value) nextTick(() => root.value?.scrollIntoView?.({ block: 'nearest' }));
}

function getFieldValue(key: string): unknown {
	// Support dot notation (e.g. 'labels.days')
	return getByPath(props.block.content, key);
}

function isFieldVisible(field: { showWhen?: { key: string; value: unknown } }): boolean {
	if (!field.showWhen) return true;
	const val = getFieldValue(field.showWhen.key);
	// For truthy checks (showWhen: { key: 'x', value: true }), check truthiness
	if (field.showWhen.value === true) return !!val;
	return val === field.showWhen.value;
}
</script>

<template>
	<div ref="root" class="border-b border-border-subtle transition-colors duration-(--motion-fast)">
		<button
			v-if="!hideHeader"
			class="flex items-center justify-between w-full py-2.5 pr-4 pl-4 bg-none border-none cursor-pointer select-none transition-colors duration-(--motion-fast) hover:bg-bg-surface-hover active:bg-bg-surface-hover"
			type="button"
			:aria-expanded="!isCollapsed"
			@click="toggleCollapse"
		>
			<div class="flex items-center gap-1.5">
				<component
					:is="groupIcon"
					:size="11"
					class="shrink-0 transition-colors duration-(--motion-fast)"
					:class="!isCollapsed && !hideHeader ? 'text-text-secondary' : 'text-text-tertiary'"
				/>
				<span
					class="text-2xs font-semibold uppercase tracking-[0.08em]"
					:class="!isCollapsed && !hideHeader ? 'text-text-secondary' : 'text-text-tertiary'"
					>{{ label(group.label) }}</span
				>
			</div>
			<ChevronDownIcon
				class="text-text-tertiary transition-transform duration-(--motion-moderate) ease-spring"
				:class="{ '-rotate-90': isCollapsed }"
				:size="12"
			/>
		</button>

		<div v-show="hideHeader || !isCollapsed">
			<div class="px-4 pb-4 flex flex-col gap-[14px]" :class="hideHeader ? 'pt-3' : 'pt-0.5'">
				<template v-for="field in group.fields" :key="field.key">
					<PropertyField
						v-if="isFieldVisible(field)"
						:field="field"
						:value="getFieldValue(field.key)"
						:block="block"
						:theme="theme"
						:variables="variables"
						@update="(value) => emit('update', field.key, value)"
						@update-keyed="(key, value) => emit('update', key, value)"
					/>
				</template>
			</div>
		</div>
	</div>
</template>
