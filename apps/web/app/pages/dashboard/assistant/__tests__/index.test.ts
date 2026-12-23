/**
 * The Assistant page's conversation list, question field and feed wiring.
 *
 * Each conversation is a real selection button (current one marked with
 * `aria-current`), Rename and Delete sit behind a More actions button beside
 * it rather than inside it, the question field has a name that outlives its
 * placeholder, and closing the phone drawer puts focus in the question field.
 *
 * The page feeds streamed content to useFollowLatest, so a reader who
 * scrolled up sees the Jump to latest pill instead of being pulled down.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { defineComponent, h, inject, nextTick, provide, ref, type Component } from 'vue';
import UiDropdownMenu from '@owlat/ui/components/ui/DropdownMenu.vue';
import UiDropdownMenuItem from '@owlat/ui/components/ui/DropdownMenuItem.vue';
import AssistantComposer from '~/components/assistant/AssistantComposer.vue';
import { createTestI18n, i18nStubs } from '~/__tests__/i18n';
import AssistantPage from '../index.vue';

type Message = {
	_id: string;
	role: 'user' | 'assistant';
	text: string;
	status: string;
	toolCalls: { status: string }[];
};

const conversations = ref([
	{
		_id: 'conv_1',
		title: 'Campaign recap for the October launch',
		lastMessageAt: 1_700_000_000_000,
	},
	{ _id: 'conv_2', title: 'Re-engagement ideas', lastMessageAt: 1_699_000_000_000 },
]);
let flags: Set<string>;
const activeId = ref<string | null>('conv_1');
const messages = ref<Message[]>([]);
const promptHistory = ref([{ id: 'msg_u1', prompt: 'What did the October launch earn?' }]);
const selectConversation = vi.fn((id: string) => {
	activeId.value = id;
});

// The drawer is a plain wrapper with the same v-model:open contract; its
// off-canvas mechanics have their own suite.
const RailDrawerStub = defineComponent({
	props: { open: Boolean, navigationTitle: String },
	emits: ['update:open'],
	setup:
		(_props, { slots }) =>
		() =>
			h('div', { 'data-testid': 'rail' }, slots.default?.()),
});

beforeEach(() => {
	flags = new Set(['postbox', 'campaigns']);
	activeId.value = 'conv_1';
	messages.value = [];
	selectConversation.mockClear();
	Object.assign(globalThis, {
		// The dropdown's auto-imports.
		provide,
		inject,
		useI18n: i18nStubs.useI18n,
		useHead: vi.fn(),
		definePageMeta: vi.fn(),
		useFeatureFlag: () => ({ isEnabled: (flag: string) => flags.has(flag) }),
		useAssistant: () => ({
			activeId,
			conversations,
			conversationsLoading: ref(false),
			conversationsError: ref(null),
			refetchConversations: vi.fn(),
			messages,
			messagesError: ref(null),
			refetchMessages: vi.fn(),
			promptHistory,
			activeConversation: ref(conversations.value[0]),
			streaming: ref(false),
			selectConversation,
			newConversation: vi.fn(),
			send: vi.fn(async () => ({ ok: true })),
			stop: vi.fn(),
			rename: vi.fn(),
			remove: vi.fn(),
		}),
	});
});

function mountPage(options: { attachTo?: HTMLElement; composer?: Component } = {}): VueWrapper {
	return mount(AssistantPage, {
		attachTo: options.attachTo,
		global: {
			plugins: [createTestI18n()],
			components: {
				UiDropdownMenu,
				UiDropdownMenuItem,
				AssistantComposer: options.composer ?? AssistantComposer,
			},
			stubs: {
				UiRailDrawer: RailDrawerStub,
				UiConfirmationDialog: true,
				AssistantMessage: true,
			},
		},
	}) as VueWrapper;
}

const rowButtons = (w: VueWrapper) => w.findAll('[data-testid="assistant-conversation"]');

describe('Assistant conversation list (#1051)', () => {
	it('makes every conversation a selection button, the open one marked current', async () => {
		const w = mountPage();
		const rows = rowButtons(w);
		expect(rows.map((b) => b.attributes('title'))).toEqual([
			'Campaign recap for the October launch',
			'Re-engagement ideas',
		]);
		expect(rows.map((b) => b.attributes('aria-current'))).toEqual(['page', undefined]);
		expect(rows[0]!.text()).toContain('Campaign recap for the October launch');

		await rows[1]!.trigger('click');
		expect(selectConversation).toHaveBeenCalledWith('conv_2');
		w.unmount();
	});

	it('keeps Rename and Delete out of the selection button, behind a named More actions button', async () => {
		const w = mountPage();
		for (const row of rowButtons(w)) {
			expect(row.findAll('button, input, a, [role="button"]')).toHaveLength(0);
		}
		const more = w.findAll('[data-testid="assistant-conversation-actions"]');
		expect(more).toHaveLength(2);
		expect(more[0]!.attributes('aria-label')).toBe(
			'More actions for Campaign recap for the October launch'
		);
		expect(more[0]!.classes()).toEqual(expect.arrayContaining(['w-8', 'h-8']));

		await more[0]!.trigger('click');
		await flushPromises();
		const items = Array.from(document.body.querySelectorAll('[role="menuitem"]')).map((el) =>
			el.textContent?.trim()
		);
		expect(items).toEqual(['Rename conversation', 'Delete conversation']);
		w.unmount();
	});

	it('shows the More actions button without hover on touch screens', () => {
		const w = mountPage();
		const menu = w
			.find('[data-testid="assistant-conversation-actions"]')
			.element.closest('.relative.inline-block');
		expect(menu?.className).toContain('[@media(hover:none)]:opacity-100');
		w.unmount();
	});
});

describe('Assistant question field (#1051)', () => {
	it('has a label that outlives the placeholder and is described by the hint', () => {
		const w = mountPage();
		const textarea = w.get('textarea');
		const label = w.get(`label[for="${textarea.attributes('id')}"]`);
		expect(label.text()).toBe('Question for the assistant');
		expect(label.classes()).toContain('sr-only');
		const hint = w.get(`#${CSS.escape(textarea.attributes('aria-describedby')!)}`);
		expect(hint.text()).toContain('Shift+Enter');
		w.unmount();
	});

	it('moves focus to the question field when the phone drawer closes', async () => {
		const w = mountPage({ attachTo: document.body });
		const drawer = w.findComponent(RailDrawerStub);
		drawer.vm.$emit('update:open', true);
		await nextTick();
		drawer.vm.$emit('update:open', false);
		await flushPromises();

		expect(document.activeElement).toBe(w.get('textarea').element);
		w.unmount();
	});
});

describe('Assistant example questions', () => {
	const examples = () => {
		activeId.value = null;
		const w = mountPage();
		return w.findAll('[data-testid="assistant-example"]').map((b) => b.text());
	};

	it('leads with mail and only suggests what the workspace has switched on', () => {
		expect(examples()).toEqual([
			'What did people last write to me about an invoice?',
			'Draft a friendly reply that moves a meeting to next week.',
			'How did our most recent campaign do?',
		]);
		flags = new Set();
		expect(examples()).toEqual([
			'Draft a friendly reply that moves a meeting to next week.',
			'Is our email sending healthy?',
		]);
	});
});

describe('Assistant feed follows only a reader at the end (#1050)', () => {
	function geometry(el: HTMLElement) {
		const box = { scrollHeight: 2000, clientHeight: 500, scrollTop: 1500 };
		Object.defineProperty(el, 'scrollHeight', { get: () => box.scrollHeight });
		Object.defineProperty(el, 'clientHeight', { get: () => box.clientHeight });
		Object.defineProperty(el, 'scrollTop', {
			get: () => box.scrollTop,
			set: (v: number) => {
				box.scrollTop = v;
			},
		});
		(el as unknown as { scrollTo: (o: ScrollToOptions) => void }).scrollTo = (o) => {
			box.scrollTop = Math.min(o.top ?? 0, box.scrollHeight - box.clientHeight);
		};
		return box;
	}

	it('raises Jump to latest instead of scrolling a reader who scrolled up', async () => {
		messages.value = [
			{ _id: 'm1', role: 'user', text: 'Hi', status: 'done', toolCalls: [] },
			{ _id: 'm2', role: 'assistant', text: 'Hel', status: 'streaming', toolCalls: [] },
		];
		const w = mountPage();
		await flushPromises();
		const feed = w.get('.overflow-y-auto.px-4').element as HTMLElement;
		const box = geometry(feed);
		await w.get('.overflow-y-auto.px-4').trigger('scroll');
		box.scrollTop = 300;
		await w.get('.overflow-y-auto.px-4').trigger('scroll');

		box.scrollHeight = 2400;
		messages.value = [
			messages.value[0]!,
			{ ...messages.value[1]!, text: 'Hello, here is a long answer' },
		];
		await flushPromises();

		expect(box.scrollTop).toBe(300);
		const pill = w.get('[data-testid="assistant-jump-latest"]');
		expect(pill.text()).toContain('Jump to latest');

		await pill.trigger('click');
		await flushPromises();
		expect(box.scrollTop).toBe(1900);
		expect(w.find('[data-testid="assistant-jump-latest"]').exists()).toBe(false);
		w.unmount();
	});
});

describe('Assistant composer boundary', () => {
	it('clears a failed composer when another chat opens, though the route stays the same', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const composerFails = ref(true);
		const FlakyComposer = defineComponent({
			setup: () => () => {
				if (composerFails.value) throw new Error('composer could not render');
				return h('div', { 'data-testid': 'composer' });
			},
		});
		const w = mountPage({ composer: FlakyComposer });
		await nextTick();
		expect(w.find('[role="alert"]').text()).toContain("The composer couldn't be displayed.");

		composerFails.value = false;
		await rowButtons(w)[1]!.trigger('click');
		await nextTick();

		expect(selectConversation).toHaveBeenCalledWith('conv_2');
		expect(w.find('[role="alert"]').exists()).toBe(false);
		expect(w.find('[data-testid="composer"]').exists()).toBe(true);
		w.unmount();
	});
});

describe('Assistant question recall', () => {
	it('hands the open conversation and its questions to the composer for ↑', async () => {
		const w = mountPage({ attachTo: document.body });
		const composer = w.getComponent(AssistantComposer);
		expect(composer.props('historyKey')).toBe('conv_1');
		expect(composer.props('promptHistory')).toEqual(promptHistory.value);

		const field = w.get('textarea');
		await field.trigger('keydown', { key: 'ArrowUp' });
		await flushPromises();
		expect((field.element as HTMLTextAreaElement).value).toBe('What did the October launch earn?');
		w.unmount();
	});
});
