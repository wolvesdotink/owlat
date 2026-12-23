<script setup lang="ts">
import { computed } from 'vue';
import { sanitizeUrl, socialIconUrl, socialTextColor } from '@owlat/email-renderer';
import { SOCIAL_PLATFORMS } from '@owlat/shared';
import type {
	EditorBlock,
	EmailTheme,
	SocialBlockContent,
	SocialLink,
	SocialPlatform,
} from '../../../types';
import { blockBoxStyle } from '../../../utils/blocks';
import { useBuilderI18n } from '../../../i18n/useBuilderI18n';

const { t } = useBuilderI18n();

const props = defineProps<{
	block: EditorBlock;
	theme: Required<EmailTheme>;
}>();

const content = computed(() => props.block.content as SocialBlockContent);

const wrapperStyles = computed(() => ({
	textAlign: content.value.align || ('center' as const),
	...blockBoxStyle(props.block),
}));

const enabledLinks = computed(() => (content.value.links || []).filter((l) => l.enabled !== false));

// The renderer only emits icons that have BOTH enabled and a URL — an icon
// without a link would be dead weight in the sent email. Dim those here so
// the canvas doesn't promise icons the email won't contain.
const hasUnlinkedIcons = computed(() => enabledLinks.value.some((l) => !l.url));

const iconSize = computed(() => content.value.iconSize ?? 64);
const nameOf = (platform: SocialPlatform) => SOCIAL_PLATFORMS[platform]?.label ?? platform;
const labelColor = computed(() => socialTextColor(content.value, props.theme.bodyTextColor));
const iconOf = (link: SocialLink) => sanitizeUrl(socialIconUrl(link));
</script>

<template>
	<div :style="wrapperStyles">
		<div
			class="inline-flex"
			:style="{
				gap: `${content.iconSpacing ?? 12}px`,
				flexDirection: content.mode === 'vertical' ? 'column' : 'row',
				flexWrap: content.mode === 'vertical' ? undefined : 'wrap',
				justifyContent: content.mode === 'vertical' ? undefined : content.align || 'center',
			}"
		>
			<div
				v-for="(link, index) in enabledLinks"
				:key="index"
				class="flex items-center gap-2"
				:style="{ opacity: link.url ? undefined : 0.35 }"
				:title="link.url ? link.url : t('builder.canvas.preview.socialNoUrl')"
			>
				<img
					:src="iconOf(link)"
					:alt="content.showLabels ? '' : nameOf(link.platform)"
					class="shrink-0 max-w-none"
					:style="{ width: `${iconSize}px`, height: `${iconSize}px` }"
				/>
				<span
					v-if="content.showLabels"
					class="whitespace-nowrap"
					:style="{ fontSize: '14px', lineHeight: '20px', color: labelColor }"
					>{{ nameOf(link.platform) }}</span
				>
			</div>
		</div>
		<div v-if="hasUnlinkedIcons" class="mt-1.5 text-2xs text-text-tertiary">
			{{ t('builder.canvas.preview.socialDimmed') }}
		</div>
	</div>
</template>
