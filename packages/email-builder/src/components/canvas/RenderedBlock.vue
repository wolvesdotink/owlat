<script setup lang="ts">
/**
 * Shows a Block's email HTML on the canvas, in a shadow root: the page's
 * styles cannot change the email's, and the email's cannot change the page's.
 * Default-slot children stay in the page, so Vue, drag and drop and the caret
 * work on them; they show wherever the HTML has a `<slot>`.
 */
import { computed, inject, onMounted, ref, watch } from 'vue';
import { canvasBlockStyles } from '@owlat/email-renderer';
import type { EmailTheme } from '../../types';
import { LINK_ATTRIBUTE, parseCanvasFragment, patchChildren } from '../../utils/canvasFragment';
import { showHostImages } from '../../utils/hostImages';
import { EmailBuilderHandlersKey } from '../../composables/useEmailBuilderHandlers';
import variableTagCss from '../../styles/variable-tag.css?raw';

const props = defineProps<{
	html: string;
	theme: Required<EmailTheme>;
	/** Editor-only changes to the parsed HTML, after it was made safe. */
	decorate?: (root: DocumentFragment) => void;
}>();

const host = ref<HTMLElement | null>(null);
const handlers = inject(EmailBuilderHandlersKey, null);
const shownHtml = computed(() => showHostImages(props.html, handlers?.imageUrl));

// `all:initial` stops what the page would pass down (its font, colour, dark
// colour scheme); what remains is what an email's body passes down. A link
// without its address loses the browser's underline, so it is put back.
const css = computed(
	() =>
		`:host{all:initial;display:block;cursor:inherit}\na[${LINK_ATTRIBUTE}]{text-decoration:underline}\n${canvasBlockStyles(props.theme)}\n${variableTagCss}`
);

let style: HTMLStyleElement | null = null;
let body: HTMLElement | null = null;

function paint() {
	if (!host.value) return;
	if (!style || !body) {
		const root = host.value.shadowRoot ?? host.value.attachShadow({ mode: 'open' });
		style = document.createElement('style');
		body = document.createElement('div');
		root.replaceChildren(style, body);
	}
	if (style.textContent !== css.value) style.textContent = css.value;
	// The section cell of a root Block passes this font to the nested ones.
	body.style.fontFamily = props.theme.fontFamily;
	const fragment = parseCanvasFragment(shownHtml.value);
	props.decorate?.(fragment);
	patchChildren(body, fragment);
}

onMounted(paint);
watch([shownHtml, css, () => props.theme.fontFamily, () => props.decorate], paint);
</script>

<template>
	<div ref="host" data-rendered-block><slot /></div>
</template>
