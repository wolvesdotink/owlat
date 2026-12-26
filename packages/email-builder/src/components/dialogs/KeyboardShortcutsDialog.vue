<script setup lang="ts">
import { computed } from 'vue';
import UiModal from '@owlat/ui/components/ui/Modal.vue';
import {
	EDITOR_SHORTCUTS,
	EDITOR_SHORTCUT_GROUPS,
	formatShortcutKeys,
	useApplePlatform,
} from '../../composables/editorShortcuts';
import { useBuilderI18n } from '../../i18n/useBuilderI18n';

const { t, label } = useBuilderI18n();

const props = defineProps<{
	show: boolean;
	/** The editor has a focus mode to toggle. */
	hasFocusMode?: boolean;
}>();

const emit = defineEmits<{
	(e: 'close'): void;
}>();

// Post-mount platform ref, so the server and the first client render agree on
// the modifier chip (⌘ vs Ctrl) instead of tripping a hydration mismatch.
const isApplePlatform = useApplePlatform();

const sections = computed(() =>
	EDITOR_SHORTCUT_GROUPS.map((group) => ({
		group,
		shortcuts: EDITOR_SHORTCUTS.filter(
			(shortcut) =>
				shortcut.group === group &&
				(props.hasFocusMode || shortcut.description !== 'Toggle focus mode')
		).map((shortcut) => ({
			...shortcut,
			keys: formatShortcutKeys(shortcut.keys, isApplePlatform.value).map((key) => label(key)),
		})),
	})).filter((section) => section.shortcuts.length > 0)
);
</script>

<template>
	<UiModal
		color-scheme="light"
		:open="show"
		:title="t('builder.shortcuts.title')"
		size="lg"
		@update:open="emit('close')"
	>
		<div class="flex flex-col gap-5">
			<section v-for="section in sections" :key="section.group" class="flex flex-col gap-2">
				<h3 class="text-2xs font-semibold uppercase tracking-[0.08em] text-text-tertiary m-0">
					{{ label(section.group) }}
				</h3>
				<div
					v-for="shortcut in section.shortcuts"
					:key="shortcut.description"
					class="flex items-center justify-between gap-4"
				>
					<span class="text-caption text-text-secondary">{{ label(shortcut.description) }}</span>
					<span class="flex items-center gap-1 shrink-0">
						<kbd
							v-for="key in shortcut.keys"
							:key="key"
							class="inline-block py-0.5 px-[7px] rounded bg-bg-surface text-text-primary font-mono text-2xs font-medium border border-border-subtle"
							>{{ key }}</kbd
						>
					</span>
				</div>
			</section>
		</div>
	</UiModal>
</template>
