<script setup lang="ts">
import { ref, computed, watch, onBeforeUnmount, nextTick, toRef } from 'vue';
import { FileCodeIcon } from '@coolicons/vue';
import type { EditorBlock, EmailTheme } from '../../../types';
import { useBlockRenderer } from '../../../composables/useBlockRenderer';
import { getBlock } from '../../../registry';
import { useBuilderI18n } from '../../../i18n/useBuilderI18n';

const { t, label } = useBuilderI18n();

const props = defineProps<{
	block: EditorBlock;
	theme: Required<EmailTheme>;
}>();

const iframeRef = ref<HTMLIFrameElement | null>(null);
const iframeHeight = ref(60);

const blockRef = toRef(props, 'block');
const { html: renderedHtml } = useBlockRenderer(blockRef, {
	theme: toRef(props, 'theme'),
	debounceMs: 100,
});

// The renderer skips content-less blocks entirely (a video without a URL, a
// carousel without images, raw HTML that is only a comment render to '').
// That is correct for the sent email, but on the canvas it left an invisible,
// unclickable sliver — show a labelled placeholder instead so the block stays
// discoverable and configurable.
const isEmpty = computed(() => {
	const html = renderedHtml.value?.trim() ?? '';
	if (!html) return true;
	// Wrapper-only output (e.g. rawHtml holding just a comment): no text and no
	// visible elements inside.
	const stripped = html
		.replace(/<!--[\s\S]*?-->/g, '')
		.replace(/<\/?(?:table|tbody|tr|td|div|center)[^>]*>/gi, '')
		.trim();
	return stripped === '';
});

const blockLabel = computed(() => label(getBlock(props.block.type)?.label ?? props.block.type));

// A block's own HTML is what clients without its head CSS show, which for a
// carousel means no dots or thumbnails. Show them here, on the first slide, so
// the author sees what their size and colour settings do.
const CAROUSEL_CONTROLS_CSS =
	'.owlat-car-nav { display: block !important; } .owlat-car-c0 { border-color: currentColor !important; }';

const srcdoc = computed(() => {
	return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<style>
body { margin: 0; padding: 0; overflow: hidden; }
* { box-sizing: border-box; }
${CAROUSEL_CONTROLS_CSS}
</style>
</head>
<body>${renderedHtml.value}</body>
</html>`;
});

function resizeIframe() {
	if (!iframeRef.value) return;
	try {
		const body = iframeRef.value.contentDocument?.body;
		if (body) {
			iframeHeight.value = Math.max(body.scrollHeight, 20);
		}
	} catch {
		// cross-origin safety
	}
}

watch(srcdoc, () => {
	nextTick(() => {
		setTimeout(resizeIframe, 50);
	});
});

// Bound on the element (not once in onMounted, when an empty block has no
// iframe yet), and followed by a size observer on the frame's body: images
// that load after the document would otherwise grow past the fixed height,
// with scrolling off, and be clipped.
let bodyObserver: ResizeObserver | null = null;

function handleLoad() {
	resizeIframe();
	bodyObserver?.disconnect();
	bodyObserver = null;
	try {
		const doc = iframeRef.value?.contentDocument;
		if (!doc?.body) return;
		doc.addEventListener('load', resizeIframe, true);
		if (typeof ResizeObserver !== 'undefined') {
			bodyObserver = new ResizeObserver(resizeIframe);
			bodyObserver.observe(doc.body);
		}
	} catch {
		// cross-origin safety
	}
}

onBeforeUnmount(() => {
	bodyObserver?.disconnect();
	bodyObserver = null;
});
</script>

<template>
	<div class="relative">
		<div
			v-if="isEmpty"
			class="flex flex-col items-center justify-center gap-2 h-[120px] m-2 bg-bg-surface border-2 border-dashed border-border-subtle rounded-lg text-text-tertiary"
		>
			<FileCodeIcon :size="24" />
			<span class="text-xs">{{
				t('builder.canvas.preview.configure', { block: blockLabel })
			}}</span>
		</div>
		<iframe
			v-else
			ref="iframeRef"
			class="block w-full border-none pointer-events-none"
			:srcdoc="srcdoc"
			sandbox="allow-same-origin"
			:style="{ height: `${iframeHeight}px` }"
			:title="t('builder.canvas.preview.frameTitle', { block: blockLabel })"
			frameborder="0"
			scrolling="no"
			@load="handleLoad"
		/>
	</div>
</template>
