/**
 * What the reader says about a message in Spam, the dialog that keeps its
 * sender out, and the list of those senders in the filter settings.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick, ref } from 'vue';
import { mount } from '@vue/test-utils';
import { installNuxtStubs } from '~/__tests__/a11y';
import { createTestI18n, i18nStubs } from '~/__tests__/i18n';
import type { MailFilterCondition } from '~/composables/postbox/usePostboxFilters';
import { readerContextProvide } from './readerContextFixture';
import PostboxNeverSpamDialog from '../PostboxNeverSpamDialog.vue';
import PostboxNeverSpamSenders from '../PostboxNeverSpamSenders.vue';
import PostboxSpamBar from '../PostboxSpamBar.vue';

vi.mock('@owlat/api', () => {
	const anyPath: unknown = new Proxy(function () {}, { get: () => anyPath });
	return { api: anyPath };
});

const VIEW = {
	address: 'news@shop.example',
	domain: 'shop.example' as string | null,
	canTrust: true,
	isConnected: false,
	trustedAs: null as string | null,
	isBlocked: false,
	hold: null as string | null,
};
const view = ref<typeof VIEW>();
const run = vi.fn();
const showToast = vi.fn();
const spam = {
	isInSpam: vi.fn(() => true),
	notSpamMessage: vi.fn(),
	neverSpamSenderOf: vi.fn(),
};

beforeEach(() => {
	vi.clearAllMocks();
	view.value = { ...VIEW };
	run.mockResolvedValue({
		ok: true,
		result: { sender: 'news@shop.example', isBlockRemoved: false },
	});
	installNuxtStubs({
		...i18nStubs,
		useToast: () => ({ showToast }),
		useConvexQuery: () => ({ data: view, error: ref(null), refetch: vi.fn() }),
		useBackendOperation: () => ({ run, isLoading: ref(false) }),
		usePostboxFolders: () => ({ folders: ref([{ _id: 'spam', role: 'spam' }]) }),
	});
});

const stubs = {
	UiButton: { template: '<button :type="$attrs.type"><slot /></button>' },
	UiModal: { template: '<div role="dialog"><slot /></div>' },
	UiBadge: { template: '<span class="badge"><slot /></span>' },
	UiQueryBoundary: true,
	UiSelectableListItem: {
		props: ['value', 'label'],
		emits: ['update:modelValue'],
		template:
			'<button type="button" @click="$emit(\'update:modelValue\', value)">{{ label }}</button>',
	},
	PostboxFilterRunControl: true,
};

describe('PostboxSpamBar', () => {
	const bar = (over: Partial<typeof VIEW> = {}) => {
		view.value = { ...VIEW, ...over };
		return mount(PostboxSpamBar, {
			props: { messageId: 'm1' as never },
			global: { plugins: [createTestI18n()], provide: readerContextProvide({ spam }), stubs },
		});
	};

	it('offers both ways out', async () => {
		const wrapper = bar();
		const [notSpam, never] = wrapper.findAll('button');
		await notSpam!.trigger('click');
		await never!.trigger('click');
		expect(spam.notSpamMessage).toHaveBeenCalledWith('m1');
		expect(spam.neverSpamSenderOf).toHaveBeenCalledWith('m1');
	});

	it.each([
		['unproven', 'The address may be forged'],
		['malware', 'contains malware'],
		['attachment', 'could be dangerous'],
		['quarantined', 'quarantined it'],
		['phishing', 'signs of phishing'],
	])('says why mail of a trusted sender stayed: %s', (hold, reason) => {
		const wrapper = bar({ trustedAs: 'shop.example', hold });
		expect(wrapper.text()).toContain('Mail from shop.example never goes to Spam');
		expect(wrapper.text()).toContain(reason);
		expect(wrapper.findAll('button')).toHaveLength(1);
	});

	it('says that a block wins over the rule', () => {
		expect(bar({ trustedAs: 'shop.example', isBlocked: true }).text()).toContain('The block wins');
	});

	it('sends a connected mailbox to its provider and offers no rule', () => {
		const wrapper = bar({ isConnected: true, canTrust: false });
		expect(wrapper.text()).toContain('your provider, which decides what is spam');
		expect(wrapper.findAll('button')).toHaveLength(1);
	});
});

describe('PostboxNeverSpamDialog', () => {
	const dialog = (over: Partial<typeof VIEW> = {}) => {
		view.value = { ...VIEW, ...over };
		return mount(PostboxNeverSpamDialog, {
			props: { messageId: 'm1', spam },
			global: { plugins: [createTestI18n()], stubs },
		});
	};

	it('writes the rule for the domain and brings the message back', async () => {
		const wrapper = dialog();
		await wrapper
			.findAll('button')
			.find((b) => b.text() === 'shop.example')!
			.trigger('click');
		await wrapper.get('form').trigger('submit');
		await nextTick();
		expect(run).toHaveBeenCalledWith({ messageId: 'm1', scope: 'domain' });
		expect(wrapper.emitted('close')).toHaveLength(1);
		expect(spam.notSpamMessage).toHaveBeenCalledWith('m1');
	});

	it('leaves a message in Spam that is not proven, and says so', async () => {
		const wrapper = dialog({ hold: 'unproven' });
		expect(wrapper.get('[data-testid="never-spam-hold"]').text()).toContain('forged');
		await wrapper.get('form').trigger('submit');
		await nextTick();
		expect(run).toHaveBeenCalledWith({ messageId: 'm1', scope: 'address' });
		expect(spam.notSpamMessage).not.toHaveBeenCalled();
	});

	it('offers only the address at a shared mailbox domain', () => {
		const wrapper = dialog({ address: 'someone@gmail.com', domain: null });
		expect(wrapper.text()).toContain('Anyone can get an address at this domain');
		expect(wrapper.findAll('fieldset')).toHaveLength(0);
	});

	it('says before and after that a block goes', async () => {
		run.mockResolvedValue({
			ok: true,
			result: { sender: 'news@shop.example', isBlockRemoved: true },
		});
		const wrapper = dialog({ isBlocked: true });
		expect(wrapper.get('[data-testid="never-spam-block"]').text()).toContain('removes that block');
		await wrapper.get('form').trigger('submit');
		await nextTick();
		expect(showToast.mock.calls[0]![0]).toContain('The block of this sender was removed');
	});

	it('keeps the dialog open when the server refuses', async () => {
		run.mockResolvedValue({ ok: false });
		const wrapper = dialog();
		await wrapper.get('form').trigger('submit');
		await nextTick();
		expect(wrapper.emitted('close')).toBeUndefined();
		expect(spam.notSpamMessage).not.toHaveBeenCalled();
	});

	it('explains itself to a member who may not write the rule', () => {
		const wrapper = dialog({ canTrust: false });
		expect(wrapper.text()).toContain('Only an owner');
		expect(wrapper.find('form').exists()).toBe(false);
	});
});

describe('PostboxNeverSpamSenders', () => {
	const from = (op: MailFilterCondition['op'], value: string): MailFilterCondition => ({
		field: 'from',
		op,
		value,
	});
	const never = (id: string, condition: MailFilterCondition) => ({
		_id: id as never,
		isEnabled: true,
		conditions: [condition],
		actions: [{ type: 'neverSpam' as const }],
	});
	const list = (filters: InstanceType<typeof PostboxNeverSpamSenders>['$props']['filters']) =>
		mount(PostboxNeverSpamSenders, {
			props: { mailboxId: 'mb' as never, filters },
			global: { plugins: [createTestI18n()], stubs },
		});

	it('lists each sender with a way to remove it, and marks one that is also blocked', async () => {
		const wrapper = list([
			never('f1', from('equals', 'news@shop.example')),
			never('f2', from('domainIs', 'other.example')),
			{
				_id: 'f3' as never,
				isEnabled: true,
				conditions: [from('contains', 'news@shop.example')],
				actions: [{ type: 'moveToFolder', folderId: 'spam' as never }],
			},
		]);
		const rows = wrapper.findAll('li');
		expect(rows).toHaveLength(2);
		expect(rows[0]!.text()).toContain('the block wins');
		expect(rows[1]!.text()).toContain('Whole domain');
		expect(rows[1]!.text()).not.toContain('Blocked');
		await rows[1]!.get('button').trigger('click');
		expect(wrapper.emitted('remove')).toEqual([['f2']]);
	});

	it('says how to add the first one', () => {
		expect(list([]).text()).toContain('Open a message in Spam');
	});
});
