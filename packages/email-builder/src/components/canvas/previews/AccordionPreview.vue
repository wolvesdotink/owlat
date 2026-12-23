<script setup lang="ts">
import { computed, defineAsyncComponent, ref, watch } from 'vue';
import type { EditorBlock, EmailTheme, AccordionBlockContent, Variable } from '../../../types';
import { EDITABLE_MARK, slotAtMark } from '../../../utils/canvasFragment';
import { listStandIn, useCanvasBlock } from '../../../composables/useCanvasBlock';
import { useBuilderI18n } from '../../../i18n/useBuilderI18n';
import RenderedBlock from '../RenderedBlock.vue';
import BlockEmptyState from './BlockEmptyState.vue';

const { t } = useBuilderI18n();

// Lazy import to break the circular dependency, as NestedBlockList does.
const DocumentBlock = defineAsyncComponent(() => import('../DocumentBlock.vue'));

const props = defineProps<{
	block: EditorBlock;
	theme: Required<EmailTheme>;
	variables?: Variable[];
}>();

const content = computed(() => props.block.content as AccordionBlockContent);

// Which section the canvas shows open. Canvas-only state: the sent email's
// initial section stays `initialExpanded`, but the author can open any section
// here to see what it holds. Its Blocks are edited through the Content panel.
const expandedIndex = ref(content.value.initialExpanded ?? 0);
watch(
	() => content.value.initialExpanded,
	(initial) => {
		expandedIndex.value = initial ?? 0;
	}
);

function sectionContentId(sectionId: string): string {
	return `eb-accordion-${props.block.id}-${sectionId}`;
}

const rendered = useCanvasBlock(() => ({
	block: {
		...props.block,
		content: {
			...content.value,
			sections: content.value.sections.map((section, i) => ({
				...section,
				title: EDITABLE_MARK,
				items: [listStandIn(`section-${i}`)],
			})),
		},
	} as EditorBlock,
	theme: props.theme,
}));

// The email's head CSS closes sections and shows the arrows where a client can
// toggle them. It works on form controls the canvas does not have, so its
// effect is applied here for the section that is open.
const showSections = computed(() => {
	const open = expandedIndex.value;
	return (root: DocumentFragment) => {
		const headers = Array.from(root.querySelectorAll<HTMLElement>('label'));
		const bodies = Array.from(root.querySelectorAll<HTMLElement>('.owlat-acc-content'));
		for (const [i, header] of headers.entries()) {
			slotAtMark(header, `title-${i}`);
			header.style.cursor = 'pointer';
			const icon = header.querySelector<HTMLElement>('.owlat-acc-icon');
			if (icon) {
				icon.style.display = 'inline-block';
				icon.style.transform = i === open ? 'rotate(180deg)' : '';
			}
			if (i !== open && bodies[i]) bodies[i].style.display = 'none';
		}
	};
});

/** The header's padding opens the section too, as the label does in the email. */
function handleClick(event: MouseEvent) {
	const header = event
		.composedPath()
		.find((node): node is Element => node instanceof Element && node.localName === 'label');
	const root = header?.getRootNode();
	if (!header || !(root instanceof ShadowRoot)) return;
	expandedIndex.value = Array.from(root.querySelectorAll('label')).indexOf(
		header as HTMLLabelElement
	);
}
</script>

<template>
	<BlockEmptyState v-if="!rendered.html" :type="block.type" />
	<RenderedBlock
		v-else
		:html="rendered.html"
		:theme="theme"
		:decorate="showSections"
		@click="handleClick"
	>
		<template v-for="(section, idx) in content.sections" :key="section.id">
			<button
				:slot="`title-${idx}`"
				type="button"
				class="m-0 max-w-[calc(100%-28px)] cursor-pointer border-0 bg-transparent p-0 text-left [color:inherit] [font:inherit]"
				:aria-expanded="idx === expandedIndex"
				:aria-controls="idx === expandedIndex ? sectionContentId(section.id) : undefined"
				@click="expandedIndex = idx"
			>
				{{ section.title || t('builder.canvas.preview.untitledSection') }}
			</button>
			<div v-if="idx === expandedIndex" :id="sectionContentId(section.id)" :slot="`section-${idx}`">
				<span
					v-if="section.items.length === 0"
					data-canvas-only
					class="font-sans text-sm text-text-tertiary"
					>{{ t('builder.canvas.preview.sectionPlaceholder') }}</span
				>
				<DocumentBlock
					v-for="item in section.items"
					:key="item.id"
					:block="{ id: item.id, type: item.type, content: item.content } as EditorBlock"
					:theme="theme"
					:frame="rendered.frames[`section-${idx}`]"
					:variables="variables"
				/>
			</div>
		</template>
	</RenderedBlock>
</template>
