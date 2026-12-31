/**
 * The dialog that connects an AI client or changes one: it starts read-only,
 * offers "without asking" only where an admin allowed it, and keeps security
 * and encrypted mail closed until the member ticks them.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { createTestI18n, i18nStubs } from '~/__tests__/i18n';
import type { McpClient } from '~/composables/useMcpClients';
import PreferencesMcpClientDialog from '../PreferencesMcpClientDialog.vue';
import PreferencesMcpPermissionFields from '../PreferencesMcpPermissionFields.vue';

const mailboxes = ref([{ mailboxId: 'box-1', label: 'Me', address: 'me@owlat.test' }]);
let isUnattendedAllowed = false;

beforeAll(() => {
	vi.stubGlobal('useI18n', i18nStubs.useI18n);
	vi.stubGlobal('useFeatureFlag', () => ({ isEnabled: () => isUnattendedAllowed }));
	vi.stubGlobal('useConvexQuery', () => ({
		data: mailboxes,
		isLoading: ref(false),
		error: ref(null),
		refetch: vi.fn(),
	}));
});

beforeEach(() => {
	isUnattendedAllowed = false;
});

const ItemStub = {
	props: ['label', 'value', 'type', 'modelValue'],
	emits: ['update:modelValue'],
	template:
		'<button type="button" class="item" @click="$emit(\'update:modelValue\', type === \'radio\' ? value : !modelValue)">{{ label }}</button>',
};
const SelectStub = {
	props: ['options', 'modelValue', 'disabled', 'ariaLabel'],
	emits: ['update:modelValue'],
	template: `<select :aria-label="ariaLabel" :disabled="disabled" :value="modelValue"
		@change="$emit('update:modelValue', $event.target.value)"><option v-for="o in options" :key="o.value" :value="o.value">{{ o.label }}</option></select>`,
};

function mountDialog(client: McpClient | null = null) {
	return mount(PreferencesMcpClientDialog, {
		props: { busy: false, client },
		global: {
			plugins: [createTestI18n()],
			components: { PreferencesMcpPermissionFields },
			stubs: {
				UiModal: {
					props: ['title'],
					template: '<div><h2>{{ title }}</h2><slot /><slot name="footer" /></div>',
				},
				UiSelectableListItem: ItemStub,
				UiSelect: SelectStub,
				UiQueryBoundary: true,
				UiButton: {
					props: ['disabled'],
					template: '<button :disabled="disabled"><slot /></button>',
				},
			},
		},
	});
}

type Dialog = ReturnType<typeof mountDialog>;
const item = (wrapper: Dialog, label: string) =>
	wrapper.findAll('.item').find((button) => button.text() === label);
const labels = (wrapper: Dialog) => wrapper.findAll('.item').map((button) => button.text());
async function submit(wrapper: Dialog) {
	await wrapper.get('form').trigger('submit');
	return wrapper.emitted('submit')?.at(-1)?.[0];
}

describe('connecting an AI client', () => {
	it('starts with reading only, in the one mailbox there is', async () => {
		const wrapper = mountDialog();
		await wrapper.get('#mcp-client-label').setValue('Claude');
		expect(await submit(wrapper)).toEqual({
			label: 'Claude',
			mailboxIds: ['box-1'],
			scopes: ['postbox:read'],
			unattendedScopes: [],
			expiresAt: null,
		});
	});

	it('offers nothing without asking until an admin allowed it', async () => {
		const wrapper = mountDialog();
		expect(labels(wrapper)).not.toContain('Inbox manager');
		await item(wrapper, 'Custom')!.trigger('click');
		expect(wrapper.text()).not.toContain('Without asking');
		expect(wrapper.text()).toContain('Every change waits for your approval');
	});

	it('takes one kind of change at a time, and warns before sending without asking', async () => {
		isUnattendedAllowed = true;
		const wrapper = mountDialog();
		await wrapper.get('#mcp-client-label').setValue('Claude');
		await item(wrapper, 'Custom')!.trigger('click');
		const send = wrapper.get('select[aria-label="Send"]');
		expect(send.attributes('disabled')).toBeDefined();
		await wrapper.get('select[aria-label="Organize"]').setValue('unattended');
		await wrapper.get('select[aria-label="Drafts"]').setValue('ask');
		expect(send.attributes('disabled')).toBeUndefined();
		expect(send.findAll('option').map((option) => option.text())).toEqual([
			'Not allowed',
			'Ask me first',
			'Without asking',
		]);
		expect(wrapper.find('[data-test="sends-unattended"]').exists()).toBe(false);
		await send.setValue('unattended');
		expect(wrapper.find('[data-test="sends-unattended"]').exists()).toBe(true);
		await item(wrapper, 'End-to-end encrypted mail')!.trigger('click');
		expect(await submit(wrapper)).toMatchObject({
			scopes: [
				'postbox:read',
				'postbox:sealed-mail',
				'postbox:organize',
				'postbox:draft',
				'postbox:send',
			],
			unattendedScopes: ['postbox:organize', 'postbox:send'],
		});
	});
});

describe('changing an AI client', () => {
	it('shows what it has, and keeps an end date that already passed', async () => {
		const expiresAt = Date.UTC(2020, 0, 1);
		const wrapper = mountDialog({
			_id: 'client-1',
			label: 'Cursor',
			mailboxes: [{ mailboxId: 'box-1', address: 'me@owlat.test', isAvailable: true }],
			scopes: ['postbox:read', 'postbox:organize', 'postbox:security-mail'],
			unattendedScopes: [],
			expiresAt,
		} as unknown as McpClient);
		expect(wrapper.get('h2').text()).toBe('Change Cursor');
		expect((wrapper.get('select[aria-label="Organize"]').element as HTMLSelectElement).value).toBe(
			'ask'
		);
		await wrapper.get('#mcp-client-label').setValue('Editor');
		expect(await submit(wrapper)).toEqual({
			label: 'Editor',
			mailboxIds: ['box-1'],
			scopes: ['postbox:read', 'postbox:security-mail', 'postbox:organize'],
			unattendedScopes: [],
			expiresAt,
		});
	});

	it('refuses to save a new end date in the past', async () => {
		const wrapper = mountDialog();
		await wrapper.get('#mcp-client-label').setValue('Claude');
		await wrapper.get('#mcp-client-end').setValue('2020-01-01');
		expect(await submit(wrapper)).toBeUndefined();
		expect(wrapper.text()).toContain('Choose today or a later day.');
	});
});
