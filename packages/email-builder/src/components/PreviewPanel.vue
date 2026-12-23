<script setup lang="ts">
import { SpinnerIcon } from '@owlat/ui/icons/SpinnerIcon';
import EmailPreviewer from '../preview/components/EmailPreviewer.vue';
import type {
	PreviewEmailAnalysis,
	PreviewHealthScore,
	PreviewValidationIssue,
	PreviewEmailDiff,
	PreviewRenderOptions,
} from '../preview/types';
import { useBuilderI18n } from '../i18n/useBuilderI18n';

const { t } = useBuilderI18n();

const props = defineProps<{
	html: string;
	/** The email as sent; see EmailPreviewer's `sentHtml`. */
	sentHtml?: string;
	subject?: string;
	/** The inbox preview line shown next to the subject. */
	preheader?: string;
	isGenerating?: boolean;
	plainText?: string;
	/** Generated body without preview variable substitution — seeds a new override. */
	plainTextSource?: string;
	plainTextOverride?: string;
	allowPlainTextOverride?: boolean;
	ampHtml?: string;
	/** AMP is rendered on request; see EmailPreviewer's `ampAvailable`. */
	ampAvailable?: boolean;
	renderWarnings?: string[];
	emailAnalysis?: PreviewEmailAnalysis | null;
	healthScore?: PreviewHealthScore | null;
	validationIssues?: PreviewValidationIssue[];
	emailDiff?: PreviewEmailDiff | null;
	/** The diff is computed on request; see EmailPreviewer's `diffAvailable`. */
	diffAvailable?: boolean;
	renderOptions?: Partial<PreviewRenderOptions>;
	darkMode?: boolean;
}>();

const emit = defineEmits<{
	(e: 'send-test'): void;
	(e: 'update:render-options', options: Partial<PreviewRenderOptions>): void;
	(e: 'update:dark-mode', value: boolean): void;
	(e: 'update:plain-text-override', value: string): void;
	(e: 'update:amp-requested', value: boolean): void;
	(e: 'update:diff-requested', value: boolean): void;
}>();
</script>

<template>
	<div class="flex flex-col h-full bg-bg-deep">
		<div
			v-if="props.isGenerating"
			class="flex items-center justify-center gap-2 flex-1 text-text-secondary text-sm"
		>
			<SpinnerIcon class="w-[18px] h-[18px]" />
			<span>{{ t('builder.preview.generating') }}</span>
		</div>

		<EmailPreviewer
			v-else
			:html="props.html"
			:sent-html="props.sentHtml"
			:subject="props.subject"
			:preheader="props.preheader"
			:plain-text="props.plainText"
			:plain-text-source="props.plainTextSource"
			:plain-text-override="props.plainTextOverride"
			:allow-plain-text-override="props.allowPlainTextOverride"
			:amp-html="props.ampHtml"
			:amp-available="props.ampAvailable"
			:render-warnings="props.renderWarnings"
			:email-analysis="props.emailAnalysis"
			:health-score="props.healthScore"
			:validation-issues="props.validationIssues"
			:email-diff="props.emailDiff"
			:diff-available="props.diffAvailable"
			:render-options="props.renderOptions"
			:dark-mode="props.darkMode"
			:show-compatibility="true"
			:show-device-controls="true"
			:show-code-view="true"
			:auto-analyze="true"
			:show-send-test="true"
			:show-render-options="true"
			class="flex-1 min-h-0"
			@send-test="emit('send-test')"
			@update:render-options="emit('update:render-options', $event)"
			@update:dark-mode="emit('update:dark-mode', $event)"
			@update:plain-text-override="emit('update:plain-text-override', $event)"
			@update:amp-requested="emit('update:amp-requested', $event)"
			@update:diff-requested="emit('update:diff-requested', $event)"
		/>
	</div>
</template>
