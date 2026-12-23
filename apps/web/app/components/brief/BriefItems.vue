<script setup lang="ts">
/**
 * A list of items under its heading: "For you", "Waiting on others" or
 * "Unclear who should act".
 *
 * The empty "For you" says so only when the brief is complete AND every item
 * page is in: an incomplete brief never claims there is nothing to do (plan
 * §8). The heading counts come from the thread's maintained counters
 * (`total`, tracked items only: unconfirmed proposals are compared apart), not
 * from the items loaded so far; while more pages are on their way, or the walk
 * was cut, the list says so. The empty assurance needs every page in.
 *
 * Several unconfirmed proposals (meeting notes, a forwarded thread) fold into
 * one line under the tracked items; a single one stays in the list.
 */
import type { BriefItemView } from '../../../../api/convex/mail/interpret/briefShape';
import type { BriefAction } from '~/utils/threadBriefItems';
import type { BriefItemsState } from '~/utils/threadBriefPages';
import BriefItem from './BriefItem.vue';
import BriefSection from './BriefSection.vue';

const props = defineProps<{
	kind: 'forYou' | 'forTeam' | 'waiting' | 'unclear';
	items: readonly BriefItemView[];
	/** Show the empty state (For you only); `incomplete` picks its wording. */
	showEmpty?: boolean;
	incomplete?: boolean;
	selectable?: boolean;
	selected?: ReadonlySet<string>;
	compact?: boolean;
	/** Items an unsent draft covers. */
	addressed?: ReadonlySet<string>;
	hideActions?: boolean;
	/** Open items of this list per the maintained counters (the heading count). */
	total?: number;
	/** Whether every item page is in. */
	itemsState?: BriefItemsState;
}>();

const emit = defineEmits<{
	react: [item: BriefItemView, action: BriefAction];
	'toggle-select': [item: BriefItemView];
}>();

const { t } = useI18n();

const title = computed(() => t(`components.brief.items.${props.kind}`));
const proposals = computed(() =>
	props.items.filter((i) => i.status === 'open' && i.verify === 'proposal')
);
/** Picking items for an answer needs every row on screen. */
const isFolding = computed(() => !props.selectable && proposals.value.length > 1);
const listed = computed(() =>
	isFolding.value ? props.items.filter((i) => !proposals.value.includes(i)) : props.items
);
const isProposalsShown = ref(false);
/** Open TRACKED items on screen: the counters (`total`) count tracked items only. */
const loadedTracked = computed(
	() => props.items.filter((i) => i.status === 'open' && i.verify !== 'proposal').length
);
const openCount = computed(() => props.total ?? loadedTracked.value);
const state = computed<BriefItemsState>(() => props.itemsState ?? 'complete');
/** Open items the counters know of that are not on screen yet. */
const isShort = computed(() => state.value !== 'complete' && loadedTracked.value < openCount.value);
const note = computed(() =>
	props.kind === 'forYou' || props.kind === 'forTeam'
		? t('components.brief.items.openCount', { count: openCount.value }, openCount.value)
		: openCount.value > 0
			? String(openCount.value)
			: ''
);
</script>

<template>
	<BriefSection
		v-if="items.length > 0 || showEmpty || isShort"
		:title="title"
		:note="items.length > 0 || isShort ? note : undefined"
		:heading-id="`brief-${kind}`"
	>
		<ul v-if="listed.length > 0" :data-testid="`brief-items-${kind}`">
			<BriefItem
				v-for="item in listed"
				:key="item.id"
				:item="item"
				:selectable="selectable"
				:selected="selected?.has(item.id)"
				:compact="compact"
				:addressed-in-draft="addressed?.has(item.id)"
				:hide-actions="hideActions"
				@react="(action) => emit('react', item, action)"
				@toggle-select="emit('toggle-select', item)"
			/>
		</ul>
		<UiDisclosure
			v-if="isFolding"
			v-model="isProposalsShown"
			:class="{ 'mt-2': listed.length > 0 }"
			:label="t('components.brief.items.proposals', { count: proposals.length }, proposals.length)"
			:data-testid="`brief-items-${kind}-proposals`"
		>
			<ul>
				<BriefItem
					v-for="item in proposals"
					:key="item.id"
					:item="item"
					:compact="compact"
					:addressed-in-draft="addressed?.has(item.id)"
					:hide-actions="hideActions"
					@react="(action) => emit('react', item, action)"
				/>
			</ul>
		</UiDisclosure>
		<p
			v-if="isShort"
			class="text-sm text-text-secondary"
			role="status"
			:data-testid="`brief-items-${kind}-more`"
		>
			{{
				state === 'loading'
					? t('components.brief.items.loadingMore')
					: t('components.brief.items.truncated')
			}}
		</p>
		<p
			v-else-if="items.length === 0 && state === 'complete'"
			class="text-sm text-text-secondary"
			:data-testid="`brief-items-${kind}-empty`"
		>
			{{
				incomplete
					? t('components.brief.items.emptyIncomplete')
					: kind === 'forTeam'
						? t('components.brief.items.emptyTeam')
						: t('components.brief.items.empty')
			}}
		</p>
	</BriefSection>
</template>
