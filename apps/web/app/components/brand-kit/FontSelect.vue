<script setup lang="ts">
/**
 * A brand font: the email-safe stacks first, then the web fonts, each web
 * font falling back to the safe font its stack names. A stored stack that is
 * not on the list (written before the brand kit, or through the API) stays
 * selectable so opening the page does not change it.
 */
import { BRAND_FONTS, brandFontByStack, fontName, type BrandFont } from '@owlat/shared/brandKit';
import SettingsResetToDefault from '~/components/settings/ResetToDefault.vue';

defineProps<{
	id: string;
	label: string;
	disabled?: boolean;
	/** Differs from the brand kit default; shows the reset marker. */
	changed?: boolean;
}>();
const emit = defineEmits<{ reset: [] }>();

const stack = defineModel<string>({ required: true });
const { t } = useI18n();

const safeFonts = BRAND_FONTS.filter((font) => !font.webFontUrl);
const webFonts = BRAND_FONTS.filter((font) => font.webFontUrl);
const isUnlisted = computed(() => !brandFontByStack(stack.value));
const fontLabel = (font: BrandFont) =>
	font.id === 'systemDefault'
		? t('dashboard.admin.instance.brandKit.typography.systemDefault')
		: fontName(font.stack);
</script>

<template>
	<div>
		<div class="mb-2 flex items-center justify-between gap-2">
			<label :for="id" class="label mb-0">{{ label }}</label>
			<SettingsResetToDefault
				:changed="changed === true"
				:label="label"
				:disabled="disabled"
				@reset="emit('reset')"
			/>
		</div>
		<select :id="id" v-model="stack" class="input" :disabled="disabled">
			<option v-if="isUnlisted" :value="stack">
				{{ t('dashboard.admin.instance.brandKit.typography.otherFont', { stack }) }}
			</option>
			<optgroup :label="t('dashboard.admin.instance.brandKit.typography.groupSafe')">
				<option v-for="font in safeFonts" :key="font.id" :value="font.stack">
					{{ fontLabel(font) }}
				</option>
			</optgroup>
			<optgroup :label="t('dashboard.admin.instance.brandKit.typography.groupWeb')">
				<option v-for="font in webFonts" :key="font.id" :value="font.stack">
					{{ fontLabel(font) }}
				</option>
			</optgroup>
		</select>
	</div>
</template>
