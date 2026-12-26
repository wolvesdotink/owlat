<script setup lang="ts">
import { computed } from 'vue';
import { TriangleWarningIcon } from '@coolicons/vue';
import { GMAIL_CLIP_BYTES } from '@owlat/shared/emailLimits';
import type { PreviewEmailAnalysis } from '../../types';
import AnalysisEmpty from './AnalysisEmpty.vue';
import { meterFillStyle } from '@owlat/ui/utils/meterFill';
import { useBuilderI18n } from '../../../i18n/useBuilderI18n';

const { t } = useBuilderI18n();

const props = defineProps<{
	emailAnalysis: PreviewEmailAnalysis | null;
}>();

const sizePercentage = computed(() => {
	if (!props.emailAnalysis) return 0;
	return Math.min(100, (props.emailAnalysis.htmlSizeBytes / GMAIL_CLIP_BYTES) * 100);
});

const formattedSize = computed(() => {
	if (!props.emailAnalysis) return '0 KB';
	const kb = props.emailAnalysis.htmlSizeBytes / 1024;
	return `${kb.toFixed(1)} KB`;
});

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	return `${(bytes / 1024).toFixed(1)} KB`;
}
</script>

<template>
	<template v-if="emailAnalysis">
		<!-- Total size vs Gmail threshold -->
		<div class="ep-size-total">
			<div class="ep-size-total-header">
				<span>{{ t('builder.analysis.size.total') }}</span>
				<span :class="{ 'ep-size-danger': emailAnalysis.exceedsGmailClip }">
					{{ formattedSize }} / 102 KB
				</span>
			</div>
			<div class="ep-size-bar-track">
				<div
					class="ep-size-bar-fill"
					:class="{ 'ep-size-bar-danger': emailAnalysis.exceedsGmailClip }"
					:style="meterFillStyle(sizePercentage)"
				></div>
			</div>
			<div v-if="emailAnalysis.exceedsGmailClip" class="ep-size-warning">
				<TriangleWarningIcon class="ep-size-warning-icon" />
				{{ t('builder.analysis.size.gmailClip') }}
			</div>
		</div>

		<!-- CSS size warning -->
		<div v-if="emailAnalysis.exceedsGmailCssLimit" class="ep-size-css-warning">
			<TriangleWarningIcon class="ep-size-warning-icon" />
			{{ t('builder.analysis.size.cssLimit') }}
			<span v-if="emailAnalysis.styleBlockSizeBytes" class="ep-size-css-value">
				({{ formatBytes(emailAnalysis.styleBlockSizeBytes) }})
			</span>
		</div>

		<!-- Quick stats -->
		<div class="ep-size-stats">
			<div class="ep-size-stat">
				<span class="ep-size-stat-label">{{ t('builder.analysis.size.images') }}</span>
				<span class="ep-size-stat-value">{{ emailAnalysis.imageCount }}</span>
			</div>
			<div class="ep-size-stat">
				<span class="ep-size-stat-label">{{ t('builder.analysis.size.links') }}</span>
				<span class="ep-size-stat-value">{{ emailAnalysis.linkCount }}</span>
			</div>
			<div class="ep-size-stat">
				<span class="ep-size-stat-label">{{ t('builder.analysis.size.textToImage') }}</span>
				<span class="ep-size-stat-value">{{ emailAnalysis.textToImageRatio.toFixed(1) }}</span>
			</div>
			<div class="ep-size-stat">
				<span class="ep-size-stat-label">{{ t('builder.analysis.size.tableDepth') }}</span>
				<span class="ep-size-stat-value">{{ emailAnalysis.tableNestingDepth }}</span>
			</div>
		</div>
	</template>
	<AnalysisEmpty v-else>{{ t('builder.analysis.size.empty') }}</AnalysisEmpty>
</template>

<style scoped>
.ep-size-total {
	margin-bottom: 16px;
}

.ep-size-total-header {
	display: flex;
	justify-content: space-between;
	font-size: 12px;
	color: var(--ep-text-secondary);
	margin-bottom: 6px;
}

.ep-size-danger {
	color: var(--ep-error);
	font-weight: 600;
}

.ep-size-bar-track {
	height: 6px;
	background: var(--ep-bg-overlay);
	border-radius: 3px;
	overflow: hidden;
}

/* Full-width fills slid in from the left (the `.ui-meter-fill` recipe): a new
 * analysis moves composited layers instead of re-laying-out the panel. */
.ep-size-bar-fill {
	height: 100%;
	width: 100%;
	transform: translateX(calc(var(--ui-meter-value, 0) * 1% - 100%));
	transition: transform var(--motion-moderate, 160ms)
		var(--ease-spring, cubic-bezier(0.25, 1, 0.5, 1));
}

.ep-size-bar-fill {
	border-radius: 3px;
	background: var(--ep-success);
}

.ep-size-bar-danger {
	background: var(--ep-error);
}

.ep-size-warning,
.ep-size-css-warning {
	display: flex;
	align-items: center;
	gap: 6px;
	margin-top: 8px;
	padding: 6px 8px;
	border-radius: 6px;
	background: var(--ep-error-subtle);
	color: var(--ep-error);
	font-size: 11px;
}

.ep-size-css-warning {
	background: var(--ep-warning-subtle);
	color: var(--ep-warning);
	margin-bottom: 12px;
}

.ep-size-warning-icon {
	width: 12px;
	height: 12px;
	flex-shrink: 0;
}

.ep-size-css-value {
	color: var(--ep-text-tertiary);
}

.ep-size-stats {
	display: grid;
	grid-template-columns: repeat(4, 1fr);
	gap: 8px;
	margin-bottom: 16px;
}

.ep-size-stat {
	display: flex;
	flex-direction: column;
	align-items: center;
	padding: 8px;
	background: var(--ep-bg-elevated);
	border-radius: 6px;
}

.ep-size-stat-label {
	font-size: 10px;
	color: var(--ep-text-tertiary);
	text-transform: uppercase;
}

.ep-size-stat-value {
	font-size: 16px;
	font-weight: 600;
	color: var(--ep-text-primary);
}
</style>
