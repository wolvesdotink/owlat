/**
 * "Check email" of the transactional editor: every snapshot is checked once, and
 * the findings are the ones of a transactional email.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { defineComponent, h, ref } from 'vue';
import { DEFAULT_EMAIL_THEME } from '@owlat/shared/emailDefaults';
import { usePresendChecks, type PresendSource } from '~/composables/usePresendChecks';
import type { PresendCheck } from '~/lib/presendChecks/types';
import { createTestI18n, i18nStubs } from '~/__tests__/i18n';
import TransactionalCheckDialog from '../TransactionalCheckDialog.vue';

vi.mock('@owlat/api', () => ({
	api: { emailTemplates: { presendChecksActions: { run: 'presend.run' } } },
}));

const action = vi.fn();
let wrapper: VueWrapper | undefined;

const Panel = defineComponent({
	name: 'PanelStub',
	props: { checks: { type: Array, required: true } },
	emits: ['retry', 'showBlock'],
	setup: () => () => h('div'),
});
const Modal = defineComponent({
	name: 'ModalStub',
	props: { open: Boolean, title: String },
	emits: ['update:open'],
	setup:
		(_, { slots }) =>
		() =>
			h('div', slots['default']?.()),
});

const source = (text: string): PresendSource => ({
	transactional: { showUnsubscribe: false },
	html: `<html><body><p>${text}</p></body></html>`,
	blocks: [],
	subject: 'Your order',
});

beforeEach(() => {
	action.mockReset().mockResolvedValue({
		links: [],
		images: [],
		screening: { status: 'unavailable' },
	});
	vi.stubGlobal('useI18n', i18nStubs.useI18n);
	vi.stubGlobal('useConvex', () => ({ action }));
	vi.stubGlobal('usePresendChecks', usePresendChecks);
	vi.stubGlobal('useEmailTheme', () => ({
		emailTheme: ref(DEFAULT_EMAIL_THEME),
		senderAddress: ref(undefined),
	}));
	wrapper = mount(TransactionalCheckDialog, {
		props: { source: source('one') },
		global: {
			plugins: [createTestI18n()],
			stubs: { UiModal: Modal, CampaignsPresendChecksPanel: Panel },
		},
	});
});

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
});

describe('TransactionalCheckDialog', () => {
	it('checks the snapshot it opens with, and each new one', async () => {
		await flushPromises();
		expect(action).toHaveBeenCalledTimes(1);
		const checks = wrapper!.getComponent(Panel).props('checks') as PresendCheck[];
		expect(checks.map((check) => check.id)).not.toContain('unsubscribe');

		await wrapper!.setProps({ source: source('two') });
		await flushPromises();
		expect(action).toHaveBeenCalledTimes(2);
		expect(action.mock.calls[1]![1].screening.html).toContain('two');
	});

	it('asks the editor for a new snapshot, and hands over the block and the close', () => {
		const panel = wrapper!.getComponent(Panel);
		panel.vm.$emit('retry');
		panel.vm.$emit('showBlock', 'block_1');
		wrapper!.getComponent(Modal).vm.$emit('update:open', false);
		expect(wrapper!.emitted()).toMatchObject({
			recheck: [[]],
			showBlock: [['block_1']],
			close: [[]],
		});
	});
});
