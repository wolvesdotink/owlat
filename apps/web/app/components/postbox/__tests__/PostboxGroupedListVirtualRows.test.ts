/**
 * The grouped renderers (conversation view, smart-inbox categories) window their
 * rows with fixed-height arithmetic: rows are positioned by
 * POSTBOX_ROW_HEIGHT[density] against a translateY offset (conversations) or
 * padTop/padBottom spacers (categories), and section headers are charged a flat
 * POSTBOX_SECTION_HEADER_HEIGHT.
 *
 * That math only holds if the painted boxes are those exact heights. A row left
 * at its natural height is off by the divider hairline (divide-y / border-b) and
 * by whatever the padding actually resolves to — small per row, but it
 * accumulates with the window's start index until the rows no longer line up
 * with the offset they were positioned by. So: the pinning class has to be on
 * the row (and the header) whenever the list is virtualizing, and must NOT be
 * there when it isn't — a small list keeps its natural, content-sized rows.
 */
import { afterEach, describe, it, expect, vi, beforeAll } from 'vitest';
import { mount } from '@vue/test-utils';
import { defineComponent, h, nextTick, ref, shallowRef, type Component } from 'vue';
import { createTestI18n, i18nStubs } from '~/__tests__/i18n';

import PostboxThreadGroupList from '../PostboxThreadGroupList.vue';
import PostboxThreadCategoryList from '../PostboxThreadCategoryList.vue';
import PostboxSectionedThreadList from '../PostboxSectionedThreadList.vue';
import PostboxConversationRow from '../PostboxConversationRow.vue';
import PostboxThreadListSkeleton from '../PostboxThreadListSkeleton.vue';
import PostboxEmptyState from '../PostboxEmptyState.vue';
import { UserIcon } from '@coolicons/vue';
import { POSTBOX_ROW_HEIGHT } from '~/utils/postboxDensity';
import { providePostboxListMailbox } from '~/composables/postbox/usePostboxMessageDrag';

// Both renderers virtualize above 100 rows; these bracket that threshold.
const SMALL = 5;
const LARGE = 150;

beforeAll(() => {
	vi.stubGlobal('useI18n', i18nStubs.useI18n);
	vi.stubGlobal('usePostboxSettings', () => ({ density: ref('compact') }));
	vi.stubGlobal('usePostboxListKeyboard', () => ({
		focusedIndex: ref(-1),
		activeId: ref(undefined),
		onKeydown: vi.fn(),
	}));
	vi.stubGlobal('navigateTo', vi.fn());
});

function makeThread(i: number) {
	return {
		_id: `thread-${i}`,
		latestMessageId: `msg-${i}`,
		latestFromAddress: `sender${i}@example.com`,
		latestSubject: `Subject ${i}`,
		latestSnippet: `Snippet ${i}`,
		lastMessageAt: 1_700_000_000_000 - i * 60_000,
		messageCount: 1,
		unreadCount: 0,
		hasFlagged: false,
		hasAttachments: false,
	};
}

const globalOptions = {
	plugins: [createTestI18n()],
	components: {
		PostboxThreadListSkeleton,
		PostboxEmptyState,
		PostboxSectionedThreadList,
		PostboxConversationRow,
	},
	stubs: {
		NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' },
		UiModal: { template: '<span />' },
		UiSkeleton: { template: '<span />' },
	},
};

function mountGroupList(count: number) {
	return mount(PostboxThreadGroupList, {
		props: {
			threads: Array.from({ length: count }, (_, i) => makeThread(i)),
			loading: false,
			folderRole: 'inbox',
		},
		global: globalOptions,
	});
}

function mountCategoryList(count: number) {
	return mount(PostboxThreadCategoryList, {
		props: {
			sections: [
				{
					key: 'person' as const,
					label: 'shared.mailCategory.person',
					icon: UserIcon,
					threads: Array.from({ length: count }, (_, i) => makeThread(i)),
				},
			],
			collapsed: {},
			loading: false,
			folderRole: 'inbox',
		},
		global: globalOptions,
	});
}

describe('PostboxThreadGroupList windowed rows', () => {
	it('pins every mounted row to the height the window math assumes', () => {
		const rows = mountGroupList(LARGE).findAll('li');
		expect(rows.length).toBeGreaterThan(0);
		// Every row, not just some: one unpinned row shifts all of its successors.
		expect(rows.every((li) => li.classes().includes('pbx-virtual-row'))).toBe(true);
	});

	it('leaves a small list at its natural row height', () => {
		const rows = mountGroupList(SMALL).findAll('li');
		expect(rows).toHaveLength(SMALL);
		expect(rows.some((li) => li.classes().includes('pbx-virtual-row'))).toBe(false);
	});

	it('mounts only a window of a large list, not every row', () => {
		expect(mountGroupList(LARGE).findAll('li').length).toBeLessThan(LARGE);
	});
});

describe('PostboxThreadCategoryList windowed rows', () => {
	const rowsOf = (w: ReturnType<typeof mountCategoryList>) =>
		w.findAll('li').filter((li) => li.find('a').exists());

	it('pins every mounted row to the height the spacer math assumes', () => {
		const rows = rowsOf(mountCategoryList(LARGE));
		expect(rows.length).toBeGreaterThan(0);
		expect(rows.every((li) => li.classes().includes('pbx-virtual-row'))).toBe(true);
	});

	it('pins the sticky section header to its charged constant', () => {
		const header = mountCategoryList(LARGE).find('li.sticky');
		expect(header.classes()).toContain('pbx-section-header');
	});

	it('leaves a small list — rows and header — at natural height', () => {
		const w = mountCategoryList(SMALL);
		expect(rowsOf(w)).toHaveLength(SMALL);
		expect(rowsOf(w).some((li) => li.classes().includes('pbx-virtual-row'))).toBe(false);
		expect(w.find('li.sticky').classes()).not.toContain('pbx-section-header');
	});
});

describe('render work while a long list scrolls or receives mail', () => {
	const ROW = POSTBOX_ROW_HEIGHT.compact;
	/** Updates per component name since the last reset. */
	const updates = new Map<string, number>();
	const updatesOf = (name: string) => updates.get(name) ?? 0;

	afterEach(() => vi.stubGlobal('requestAnimationFrame', undefined));

	const views = [
		{
			name: 'PostboxThreadGroupList',
			list: PostboxThreadGroupList as Component,
			listProps: (threads: ReturnType<typeof makeThread>[]) => ({ threads }),
		},
		{
			name: 'PostboxSectionedThreadList',
			list: PostboxThreadCategoryList as Component,
			listProps: (threads: ReturnType<typeof makeThread>[]) => ({
				sections: [{ key: 'person', label: 'shared.mailCategory.person', icon: UserIcon, threads }],
				collapsed: {},
			}),
		},
	];

	function mountIn(view: (typeof views)[number], threads: ReturnType<typeof makeThread>[]) {
		// Scroll handling runs straight through without animation frames.
		vi.stubGlobal('requestAnimationFrame', undefined);
		const current = shallowRef(threads);
		// The layout provides the mailbox, which is what makes rows draggable.
		const Host = defineComponent({
			setup() {
				providePostboxListMailbox(ref('mbx1') as never);
				return () =>
					h(view.list, {
						...view.listProps(current.value),
						loading: false,
						folderRole: 'inbox',
					});
			},
		});
		const wrapper = mount(Host, {
			global: {
				...globalOptions,
				mixins: [
					{
						updated(this: { $options: { __name?: string } }) {
							const name = this.$options.__name ?? '';
							updates.set(name, updatesOf(name) + 1);
						},
					},
				],
			},
		});
		updates.clear();
		const scroller = wrapper.find('.overflow-auto');
		async function scrollTo(top: number) {
			scroller.element.scrollTop = top;
			await scroller.trigger('scroll');
			await nextTick();
		}
		return { wrapper, current, scrollTo };
	}

	const manyThreads = () => Array.from({ length: 1000 }, (_, i) => makeThread(i));

	it.each(views)('$name renders once per row boundary, not per frame', async (view) => {
		const { scrollTo } = mountIn(view, manyThreads());
		await scrollTo(100 * ROW + 1);
		updates.clear();

		// Twenty frames inside the same row mount the same slice.
		for (let px = 2; px <= 21; px++) await scrollTo(100 * ROW + px);
		expect(updatesOf(view.name)).toBe(0);

		await scrollTo(101 * ROW + 1);
		expect(updatesOf(view.name)).toBe(1);
	});

	it.each(views)('$name leaves the rows that stay mounted alone', async (view) => {
		const { wrapper, current, scrollTo } = mountIn(view, manyThreads());
		await scrollTo(100 * ROW + 1);
		expect(wrapper.find('a[draggable="true"]').exists()).toBe(true);
		updates.clear();

		await scrollTo(101 * ROW + 1);
		expect(updatesOf('PostboxConversationRow')).toBe(0);

		const changed = [...current.value];
		changed[100] = { ...changed[100]!, latestSubject: 'Edited' };
		current.value = changed;
		await nextTick();
		expect(updatesOf('PostboxConversationRow')).toBe(1);
		expect(wrapper.text()).toContain('Edited');
	});
});
