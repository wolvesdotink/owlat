<script setup lang="ts">
import UiTooltip from '@owlat/ui/components/ui/Tooltip.vue';
import { colorFromInput, normalizeCssColor, parseCssColor, toCss } from '@owlat/shared/cssColor';
import { computed, inject, ref, useId, watch, type Ref } from 'vue';
import { EyedropperIcon } from '@coolicons/vue';
import ColorSwatch from '../../ui/ColorSwatch.vue';
import { BRAND_SWATCHES_KEY } from '../../../composables/useBrandKit';
import { useBuilderI18n } from '../../../i18n/useBuilderI18n';

const { t } = useBuilderI18n();

const props = defineProps<{
	value: string;
	placeholder?: string;
	/** Names the control for assistive tech; the visible label sits outside this component. */
	label?: string;
}>();

const emit = defineEmits<{
	(e: 'update', value: string): void;
}>();

const colorInputRef = ref<HTMLInputElement | null>(null);
const recentColors = inject<Ref<string[]>>('recentColors', ref([]));
// The organization's brand kit colours (useBrandKit), offered before anything else.
const brandSwatches = inject<Ref<string[]>>(BRAND_SWATCHES_KEY, ref([]));
const addRecentColor = inject<(color: string) => void>('addRecentColor', () => {});

const presetSwatches = ['#000000', '#ffffff', '#333333', '#666666', '#c4785a', 'transparent'];

function openColorPicker() {
	colorInputRef.value?.click();
}

/** `<input type="color">` only takes #rrggbb. */
const pickerValue = computed(() => {
	const color = parseCssColor(props.value ?? '');
	return color && color.a > 0 ? toCss(color) : '#000000';
});

const isSelected = (color: string): boolean => {
	const current = normalizeCssColor(props.value ?? '');
	return current !== null && current === normalizeCssColor(color);
};

/**
 * The text being edited, or null while the field shows its value. Text that is
 * no colour stays here and never becomes the value.
 */
const draft = ref<{ text: string; valueBefore: string; isRefused: boolean } | null>(null);
let lastTyped: string | undefined;

function handleTextInput(event: Event) {
	const text = (event.target as HTMLInputElement).value;
	const valueBefore = draft.value ? draft.value.valueBefore : props.value;
	draft.value = { text, valueBefore, isRefused: false };
	// Half-typed text can be another colour ("#fff" of "#fff000"), so text that
	// is none goes back to the value from before the edit.
	lastTyped = text.trim() === '' ? '' : (colorFromInput(text) ?? valueBefore);
	if (lastTyped !== props.value) emit('update', lastTyped);
}

function handleTextChange() {
	if (!draft.value) return;
	const { text } = draft.value;
	const color = colorFromInput(text);
	if (color === null && text.trim() !== '') {
		draft.value = { ...draft.value, isRefused: true };
		return;
	}
	draft.value = null;
	if (color && color !== 'transparent') addRecentColor(color);
}

watch(
	() => props.value,
	(value) => {
		if (value !== lastTyped) draft.value = null;
	}
);

const messageId = useId();
const message = computed(() => {
	if (draft.value) return draft.value.isRefused ? t('builder.panel.color.invalid') : '';
	const isStoredInvalid = !!props.value && normalizeCssColor(props.value) === null;
	return isStoredInvalid ? t('builder.panel.color.invalidStored') : '';
});

function handleNativeColor(event: Event) {
	selectSwatch((event.target as HTMLInputElement).value);
}

function selectSwatch(color: string) {
	draft.value = null;
	emit('update', color);
	if (color !== 'transparent') {
		addRecentColor(color);
	}
}
</script>

<template>
	<div class="flex flex-col gap-2">
		<!-- Main: swatch + hex input + picker button -->
		<div
			class="flex items-center gap-0 border border-border-strong rounded-lg overflow-hidden bg-bg-surface eb-input-ring"
		>
			<UiTooltip :text="t('builder.panel.color.open')">
				<button
					class="w-[34px] h-[34px] border-none border-r border-r-border-subtle cursor-pointer shrink-0 p-0 transition-opacity duration-(--motion-fast) hover:opacity-85"
					:class="{ 'bg-checker': !value || value === 'transparent' }"
					:style="value && value !== 'transparent' ? { backgroundColor: value } : undefined"
					type="button"
					:aria-label="
						label
							? t('builder.panel.color.openFor', { field: label })
							: t('builder.panel.color.open')
					"
					@click="openColorPicker"
				/>
			</UiTooltip>
			<input
				type="text"
				:aria-label="
					label ? t('builder.panel.color.hexFor', { field: label }) : t('builder.panel.color.hex')
				"
				class="flex-1 py-2 px-2 text-caption pointer-coarse:text-base font-mono border-none bg-transparent text-text-primary outline-none min-w-0"
				:value="draft ? draft.text : value"
				:placeholder="placeholder ?? '#000000'"
				:aria-invalid="message !== ''"
				:aria-describedby="message ? messageId : undefined"
				spellcheck="false"
				@input="handleTextInput"
				@change="handleTextChange"
				@blur="handleTextChange"
			/>
			<UiTooltip :text="t('builder.panel.color.pick')">
				<button
					class="flex items-center justify-center w-8 h-[34px] border-none border-l border-l-border-subtle bg-transparent text-text-tertiary cursor-pointer shrink-0 transition-[background-color,color] duration-(--motion-fast) hover:bg-bg-surface-hover hover:text-text-secondary"
					type="button"
					:aria-label="
						label
							? t('builder.panel.color.pickFor', { field: label })
							: t('builder.panel.color.pick')
					"
					@click="openColorPicker"
				>
					<EyedropperIcon :size="13" />
				</button>
			</UiTooltip>
			<input
				ref="colorInputRef"
				type="color"
				tabindex="-1"
				aria-hidden="true"
				class="absolute w-0 h-0 opacity-0 pointer-events-none"
				:value="pickerValue"
				@input="handleNativeColor"
			/>
		</div>

		<p v-if="message" :id="messageId" role="alert" class="text-2xs text-error">{{ message }}</p>

		<!-- Brand kit colours first, in their own row -->
		<div
			v-if="brandSwatches.length > 0"
			class="flex items-center gap-[5px] flex-wrap"
			role="group"
			:aria-label="t('builder.panel.color.brandColors')"
			data-testid="brand-swatches"
		>
			<span class="text-2xs font-medium uppercase tracking-wide text-text-tertiary mr-0.5">
				{{ t('builder.panel.color.brand') }}
			</span>
			<ColorSwatch
				v-for="color in brandSwatches"
				:key="'b-' + color"
				:color="color"
				:label="t('builder.panel.color.brandColor', { color })"
				:selected="isSelected(color)"
				@click="selectSwatch(color)"
			/>
		</div>

		<!-- Swatches: presets, then recent colors in one row -->
		<div class="flex items-center gap-[5px] flex-wrap">
			<ColorSwatch
				v-for="color in presetSwatches"
				:key="'p-' + color"
				:color="color"
				:selected="isSelected(color)"
				@click="selectSwatch(color)"
			/>
			<template v-if="recentColors.length > 0">
				<span class="w-px h-4 bg-border-subtle mx-0.5 shrink-0" />
				<ColorSwatch
					v-for="color in recentColors.slice(0, 5)"
					:key="'r-' + color"
					:color="color"
					:selected="isSelected(color)"
					@click="selectSwatch(color)"
				/>
			</template>
		</div>
	</div>
</template>
