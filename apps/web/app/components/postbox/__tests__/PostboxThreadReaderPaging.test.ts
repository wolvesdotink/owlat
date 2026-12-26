/**
 * Plan 3.3: a long conversation reads in pages. The newest messages come with
 * their bodies, older ones render as collapsed envelopes that load their body
 * when expanded, and "Load earlier" at the top reads the page before them.
 *
 * Mounted in the Postbox a11y harness (real Postbox composables, inert shell
 * stubs); the thread and body queries answer per args.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { computed, defineComponent, h, reactive, ref, useId } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { getFunctionName } from 'convex/server';
import { dashboardShellStubs, installNuxtStubs, paginatedResult } from '~/__tests__/a11y';
import { createTestI18n, i18nStubs } from '~/__tests__/i18n';
import { useClickOutside } from '~/composables/useClickOutside';
import { useLocalStorage } from '~/composables/useLocalStorage';
import { useConvexQueryMap } from '~/composables/useConvexQueryMap';
import { earlierThreadPageArgs, threadPageArgs } from '~/composables/postbox/postboxThreadPage';

import PostboxThreadReader, { type PostboxReaderMessage } from '../PostboxThreadReader.vue';
import PostboxReaderMessageCard from '../PostboxReaderMessage.vue';
import PostboxThreadChatItem from '../PostboxThreadChatItem.vue';
import PostboxThreadReaderOverlays from '../PostboxThreadReaderOverlays.vue';
import PostboxThreadEarlier from '../PostboxThreadEarlier.vue';
import PostboxThreadFindBar from '../PostboxThreadFindBar.vue';

const THREAD = 'mail/mailbox/messages:listThreadMessages';
const BODY = 'mail/mailbox/messages:getMessageInlineBody';

/** Postbox's own composables and pure helpers, at their real implementations. */
function autoImportedHelpers(): Record<string, unknown> {
	const modules = {
		...import.meta.glob('../../../composables/postbox/*.ts', { eager: true }),
		...import.meta.glob('../../../utils/postbox*.ts', { eager: true }),
	};
	const helpers: Record<string, unknown> = {};
	for (const module of Object.values(modules)) {
		for (const [name, value] of Object.entries(module as Record<string, unknown>)) {
			if (typeof value === 'function') helpers[name] = value;
		}
	}
	return helpers;
}

const keyOf = (name: string, args: unknown) => `${name}|${JSON.stringify(args)}`;
const answers = reactive(new Map<string, unknown>());
/** Args of every subscription the reader opened, skipped ones excluded. */
let opened: Array<{ name: string; args: unknown }>;

beforeEach(() => {
	answers.clear();
	opened = [];
	installNuxtStubs({
		...i18nStubs,
		...dashboardShellStubs(),
		...autoImportedHelpers(),
		useId,
		useClickOutside,
		useClickOutsideSelector: useClickOutside,
		useLocalStorage,
		useConvexQueryMap,
		usePaginatedQuery: () => paginatedResult([]),
		useOperationErrorToast: () => ({ showOperationError: vi.fn() }),
		registerCommandPaletteProvider: vi.fn(),
		unregisterCommandPaletteProvider: vi.fn(),
		useRoute: () => ({ path: '/dashboard/postbox/inbox/m9', params: {}, query: {}, meta: {} }),
		// Find in conversation reads the bodies it searches through the client.
		requireConvex: () => ({
			query: async (query: unknown, args: unknown) =>
				answers.get(keyOf(getFunctionName(query as never), args)) ?? null,
			action: async () => null,
		}),
		useConvexQuery: (query: unknown, args: unknown) => {
			const name = getFunctionName(query as never);
			const resolved = computed(() => (typeof args === 'function' ? args() : args));
			const key = computed(() => {
				const value = resolved.value;
				if (value === 'skip' || value === undefined) return null;
				opened.push({ name, args: value });
				return keyOf(name, value);
			});
			return {
				data: computed(() => (key.value ? answers.get(key.value) : undefined)),
				isLoading: computed(() => !key.value || !answers.has(key.value)),
				isRefetching: ref(false),
				error: ref(null),
				refetch: vi.fn(),
				reset: vi.fn(),
			};
		},
	});
});

function row(id: string, receivedAt: number, extra: Partial<PostboxReaderMessage> = {}) {
	return {
		_id: id,
		mailboxId: 'mbx1',
		threadId: 't1',
		fromAddress: 'ines@example.com',
		fromName: `Sender ${id}`,
		toAddresses: ['ada@example.com'],
		ccAddresses: [],
		subject: 'Quarterly numbers',
		snippet: `Snippet ${id}`,
		receivedAt,
		hasAttachments: false,
		attachments: [],
		flagSeen: true,
		...extra,
	};
}

const passThrough = defineComponent({
	name: 'PostboxLazyBody',
	setup:
		(_p, { slots }) =>
		() =>
			h('div', slots.default?.()),
});
/** Shows which body the card handed the body component. */
const bodyProbe = defineComponent({
	name: 'PostboxMessageBody',
	props: {
		message: { type: Object, required: true },
		find: { type: Object, default: null },
	},
	setup: (props) => () =>
		h('div', {
			'data-testid': 'body',
			'data-id': props.message['_id'],
			'data-pending': String(props.message['bodyPending'] === true),
			'data-text': props.message['textBodyInline'] ?? '',
			'data-find-active': props.find ? String(props.find['active']) : undefined,
		}),
});
const marker = (name: string) =>
	defineComponent({ name, setup: () => () => h('div', { 'data-testid': name }) });

/** Reader and card chrome this suite does not look into. */
const CHROME = [
	'LazyChatLinkEmailDialog',
	'LazyPostboxShareImageDialog',
	'LazyPostboxNeverSpamDialog',
	'LazyPostboxSpamBar',
	'UiAvatar',
	'PostboxThreadCiteNote',
	'PostboxReaderStrip',
	'PostboxReaderNotice',
	'PostboxAiStrip',
	'PostboxReaderTranslation',
	'PostboxBriefSheet',
	'PostboxReaderDetails',
	'PostboxAttachmentLightbox',
	'PostboxCrossSurfaceStrip',
	'PostboxDeliveryStrip',
	'PostboxInviteCard',
	'PostboxKeyChangeBanner',
	'PostboxLabelPickerDialog',
	'PostboxMessageAttachments',
	'PostboxMessageDetails',
	'PostboxMovePickerDialog',
	'PostboxOverflowMenu',
	'PostboxReaderMessageActions',
	'PostboxReaderSkeleton',
	'PostboxReplyGuard',
	'PostboxSchedulingChip',
	'PostboxSecurityBadge',
	'PostboxSenderProfile',
	'PostboxSnoozeDialog',
	'PostboxThreadDiscussion',
	'PostboxThreadDiscussionToggle',
	'PostboxThreadFindBar',
	'PostboxThreadFindButton',
	'PostboxThreadChatToggle',
	'PostboxChatBubble',
	'PostboxThreadHeader',
	'PostboxTriageSuggestion',
	'PostboxTeamComposer',
	'PostboxTeamInterlude',
	'TeamPinnedItems',
	'PostboxTrustChip',
	'PostboxUnsubscribeChip',
];

function mountReader(components: Record<string, unknown> = {}) {
	return mount(PostboxThreadReader, {
		props: { message: row('m9', 9), folderRole: 'inbox' },
		attachTo: document.body,
		global: {
			plugins: [createTestI18n()],
			mocks: autoImportedHelpers(),
			components: {
				...Object.fromEntries(CHROME.map((name) => [name, marker(name)])),
				PostboxReaderMessage: PostboxReaderMessageCard,
				// Real: with the chat layout off it renders the card above.
				PostboxThreadChatItem,
				// Real, so the pickers and dialogs it hosts resolve to the markers above.
				PostboxThreadReaderOverlays,
				PostboxThreadEarlier,
				PostboxLazyBody: passThrough,
				PostboxMessageBody: bodyProbe,
				...components,
			},
		},
	});
}

/** A 60-message thread whose newest page holds three of them. */
function answerNewestPage() {
	answers.set(keyOf(THREAD, threadPageArgs('m9')), {
		thread: { _id: 't1', messageCount: 60, unreadCount: 0 },
		labels: [],
		messages: [row('m9', 9, { textBodyInline: 'The newest message' })],
		envelopes: [row('m7', 7), row('m8', 8)],
		olderCursor: 'c1',
	});
}

const bodies = (w: ReturnType<typeof mountReader>) =>
	w.findAll('[data-testid="body"]').map((b) => b.attributes('data-id'));

describe('PostboxThreadReader on a long thread', () => {
	it('renders the newest message with its body and the older ones as envelopes', async () => {
		answerNewestPage();
		const w = mountReader();
		await flushPromises();

		expect(bodies(w)).toEqual(['m9']);
		expect(w.text()).toContain('Snippet m7');
		expect(w.text()).toContain('Snippet m8');
		// The thread holds 60 messages; three are loaded.
		expect(w.text()).toContain('Load 57 earlier messages');
		expect(opened.filter((s) => s.name === BODY)).toEqual([]);
	});

	it('loads an envelope body when it is expanded', async () => {
		answerNewestPage();
		const w = mountReader();
		await flushPromises();

		const m8 = w.findAll('button').find((b) => b.text().includes('Sender m8'));
		await m8?.trigger('click');
		await flushPromises();
		expect(opened.filter((s) => s.name === BODY).map((s) => s.args)).toContainEqual({
			messageId: 'm8',
		});
		const pending = w.find('[data-id="m8"]');
		expect(pending.attributes('data-pending')).toBe('true');

		answers.set(keyOf(BODY, { messageId: 'm8' }), {
			htmlInline: null,
			textInline: 'An older message',
			hasHtmlBlob: false,
			hasTextBlob: false,
		});
		await flushPromises();
		const body = w.get('[data-id="m8"]');
		expect(body.attributes('data-pending')).toBe('false');
		expect(body.attributes('data-text')).toBe('An older message');
	});

	it('reads the page before the loaded ones from "Load earlier"', async () => {
		answerNewestPage();
		const w = mountReader();
		await flushPromises();

		const load = w.findAll('button').find((b) => b.text().includes('earlier messages'));
		await load?.trigger('click');
		await flushPromises();
		expect(opened.map((s) => s.args)).toContainEqual(earlierThreadPageArgs('m9', 'c1'));

		answers.set(keyOf(THREAD, earlierThreadPageArgs('m9', 'c1')), {
			thread: { _id: 't1', messageCount: 60, unreadCount: 0 },
			labels: [],
			messages: [],
			envelopes: [row('m1', 1)],
			olderCursor: null,
		});
		await flushPromises();
		expect(w.text()).toContain('Snippet m1');
		expect(w.text()).not.toContain('earlier message');
		// The earlier page arrives collapsed: no body loads for it.
		expect(bodies(w)).toEqual(['m9']);
	});

	it('keeps an earlier page on screen while a new reply moves its cursor', async () => {
		answerNewestPage();
		const w = mountReader();
		await flushPromises();
		await w
			.findAll('button')
			.find((b) => b.text().includes('earlier messages'))
			?.trigger('click');
		answers.set(keyOf(THREAD, earlierThreadPageArgs('m9', 'c1')), {
			thread: { _id: 't1', messageCount: 60, unreadCount: 0 },
			labels: [],
			messages: [],
			envelopes: [row('m1', 1)],
			olderCursor: null,
		});
		await flushPromises();
		expect(w.text()).toContain('Snippet m1');

		// A reply lands: the newest page re-reads with a new cursor, and the
		// earlier page re-reads from it. Until it answers, its rows stay.
		answers.set(keyOf(THREAD, threadPageArgs('m9')), {
			thread: { _id: 't1', messageCount: 61, unreadCount: 0 },
			labels: [],
			messages: [row('m10', 10, { textBodyInline: 'A new reply' })],
			envelopes: [row('m8', 8), row('m9', 9)],
			olderCursor: 'c2',
		});
		await flushPromises();
		expect(opened.map((sub) => sub.args)).toContainEqual(earlierThreadPageArgs('m9', 'c2'));
		expect(w.text()).toContain('Snippet m1');
	});
});

describe('PostboxThreadReader find in conversation', () => {
	const inlineBody = (html: string) => ({
		htmlInline: html,
		textInline: null,
		hasHtmlBlob: false,
		hasTextBlob: false,
	});
	const pressFind = () =>
		document.body.dispatchEvent(
			new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true })
		);

	it('finds a word in a collapsed envelope, opens it and marks it there', async () => {
		answerNewestPage();
		answers.set(keyOf(BODY, { messageId: 'm7' }), inlineBody('<p>The invoice is attached.</p>'));
		const w = mountReader({ PostboxThreadFindBar });
		await flushPromises();
		expect(bodies(w)).toEqual(['m9']);

		pressFind();
		await flushPromises();
		await w.get('[data-testid="thread-find-input"]').setValue('Invoice');
		await flushPromises();

		expect(w.get('[data-testid="thread-find-count"]').text()).toBe('1 of 1');
		// The envelope opened, its body subscription answered, and it marks the match.
		expect(bodies(w)).toEqual(['m7', 'm9']);
		expect(w.get('[data-id="m7"]').attributes('data-find-active')).toBe('0');
		expect(w.get('[data-id="m9"]').attributes('data-find-active')).toBeUndefined();
	});

	it('searches an earlier page asked for from the bar, keeping the active match', async () => {
		answerNewestPage();
		answers.set(keyOf(BODY, { messageId: 'm7' }), inlineBody('<p>invoice</p>'));
		answers.set(keyOf(BODY, { messageId: 'm8' }), inlineBody('<p>nothing</p>'));
		answers.set(keyOf(BODY, { messageId: 'm1' }), inlineBody('<p>The first invoice.</p>'));
		const w = mountReader({ PostboxThreadFindBar });
		await flushPromises();
		pressFind();
		await flushPromises();
		await w.get('[data-testid="thread-find-input"]').setValue('invoice');
		await flushPromises();
		expect(w.get('[data-testid="thread-find-count"]').text()).toBe('1 of 1');
		expect(w.get('[data-testid="thread-find-coverage"]').text()).toContain(
			'Only the loaded part of the conversation is searched.'
		);

		await w.get('[data-testid="thread-find-earlier"]').trigger('click');
		await flushPromises();
		expect(opened.map((sub) => sub.args)).toContainEqual(earlierThreadPageArgs('m9', 'c1'));
		answers.set(keyOf(THREAD, earlierThreadPageArgs('m9', 'c1')), {
			thread: { _id: 't1', messageCount: 60, unreadCount: 0 },
			labels: [],
			messages: [],
			envelopes: [row('m1', 1)],
			olderCursor: null,
		});
		await flushPromises();

		// The earlier match counts first; the active one stays where it was.
		expect(w.get('[data-testid="thread-find-count"]').text()).toBe('2 of 2');
		expect(w.get('[data-testid="reader-message-find-count"]').text()).toBe('1 match');
		expect(w.find('[data-testid="thread-find-coverage"]').exists()).toBe(false);
	});
});

describe('PostboxThreadReader render work', () => {
	it('re-renders only the card whose message changed', async () => {
		const inlineBody = (text: string) => ({
			htmlInline: null,
			textInline: text,
			hasHtmlBlob: false,
			hasTextBlob: false,
		});
		const ids = Array.from({ length: 30 }, (_, i) => `m${i + 1}`);
		answers.set(keyOf(THREAD, threadPageArgs('m9')), {
			thread: { _id: 't1', messageCount: 30, unreadCount: 0 },
			labels: [],
			messages: [],
			envelopes: ids.map((id, i) => row(id, i + 1)),
			olderCursor: null,
		});
		for (const id of ids) answers.set(keyOf(BODY, { messageId: id }), inlineBody(`Body ${id}`));

		const updated: string[] = [];
		const w = mountReader({
			PostboxReaderMessage: defineComponent({
				...PostboxReaderMessageCard,
				updated(this: { $props: { message: PostboxReaderMessage } }) {
					updated.push(this.$props.message._id);
				},
			} as never),
		});
		await flushPromises();
		const expand = async (id: string) => {
			const header = w.findAll('button').find((b) => b.text().includes(`Snippet ${id}`));
			expect(header).toBeDefined();
			await header?.trigger('click');
			await flushPromises();
		};
		await expand('m3');
		await expand('m4');
		updated.length = 0;

		// Expanding one more leaves every other card, expanded or not, alone.
		await expand('m5');
		expect(w.get('[data-id="m5"]').attributes('data-text')).toBe('Body m5');
		expect([...new Set(updated)]).toEqual(['m5']);
	});
});
