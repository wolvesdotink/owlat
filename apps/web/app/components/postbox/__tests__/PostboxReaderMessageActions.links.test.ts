/**
 * The message card's ⋯ menu offers "Copy link" and, while chat is on, "Share in
 * chat…"; each hands its verb back to the reader and closes the menu.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { installNuxtStubs } from '~/__tests__/a11y';
import { createTestI18n, i18nStubs } from '~/__tests__/i18n';
import { readerContextProvide } from './readerContextFixture';
import PostboxReaderMessageActions from '../PostboxReaderMessageActions.vue';

const flags = { chat: true };
const close = vi.fn();

beforeEach(() => {
	flags.chat = true;
	close.mockClear();
	installNuxtStubs({
		...i18nStubs,
		useToast: () => ({ showToast: vi.fn() }),
		useFeatureFlag: () => ({ isEnabled: (flag: string) => flag !== 'chat' || flags.chat }),
	});
});

function mountActions(provide: Record<symbol, unknown> = {}) {
	return mount(PostboxReaderMessageActions, {
		props: { messageId: 'm1', starred: false, showReplyAll: false },
		global: {
			provide,
			plugins: [createTestI18n()],
			stubs: {
				UiButton: { template: '<button type="button"><slot /></button>' },
				PostboxOverflowMenu: {
					setup: () => ({ close }),
					template: '<div role="menu"><slot :close="close" /></div>',
				},
			},
		},
	});
}

const item = (wrapper: ReturnType<typeof mountActions>, label: string) =>
	wrapper.findAll('[role="menuitem"]').find((button) => button.text() === label);

describe('PostboxReaderMessageActions link verbs', () => {
	it('copies the link and shares it in chat from the ⋯ menu', async () => {
		const wrapper = mountActions();
		const labels = wrapper.findAll('[role="menuitem"]').map((button) => button.text());
		expect(labels.slice(0, 2)).toEqual(['Copy link', 'Share in chat…']);

		await item(wrapper, 'Copy link')!.trigger('click');
		await item(wrapper, 'Share in chat…')!.trigger('click');
		expect(wrapper.emitted('copy-link')).toHaveLength(1);
		expect(wrapper.emitted('share-in-chat')).toHaveLength(1);
		expect(close).toHaveBeenCalledTimes(2);
	});

	it('offers no chat sharing while chat is off', () => {
		flags.chat = false;
		const wrapper = mountActions();
		expect(item(wrapper, 'Copy link')).toBeDefined();
		expect(item(wrapper, 'Share in chat…')).toBeUndefined();
	});
});

describe('PostboxReaderMessageActions on a message in Spam', () => {
	const mountIn = (isInSpam: boolean) => {
		const spam = {
			isInSpam: () => isInSpam,
			notSpamMessage: vi.fn(),
			neverSpamSenderOf: vi.fn(),
		};
		return { spam, wrapper: mountActions(readerContextProvide({ spam })) };
	};

	it('offers the two ways out in place of a second report', async () => {
		const { spam, wrapper } = mountIn(true);
		expect(item(wrapper, 'Report spam')).toBeUndefined();
		await item(wrapper, 'Not spam')!.trigger('click');
		await item(wrapper, 'Never send to Spam…')!.trigger('click');
		expect(spam.notSpamMessage).toHaveBeenCalledWith('m1');
		expect(spam.neverSpamSenderOf).toHaveBeenCalledWith('m1');
		expect(close).toHaveBeenCalledTimes(2);
	});

	it('offers only the report anywhere else', () => {
		const { wrapper } = mountIn(false);
		expect(item(wrapper, 'Report spam')).toBeDefined();
		expect(item(wrapper, 'Not spam')).toBeUndefined();
	});
});

describe('PostboxReaderMessageActions in compact density', () => {
	// The row hides Reply all and Forward until hover there, so the ⋯ carries
	// them; it renders its items when it opens, as the real menu does.
	function mountInDensity(density: 'compact' | 'comfortable') {
		const host = document.createElement('div');
		host.setAttribute('data-density', density);
		document.body.appendChild(host);
		return mount(PostboxReaderMessageActions, {
			attachTo: host,
			props: { messageId: 'm1', starred: false, showReplyAll: true },
			global: {
				plugins: [createTestI18n()],
				stubs: {
					UiButton: { template: '<button type="button"><slot /></button>' },
					PostboxOverflowMenu: {
						data: () => ({ open: false }),
						setup: () => ({ close }),
						template:
							'<div><button data-testid="open" @click="open = true" /><div v-if="open" role="menu"><slot :close="close" /></div></div>',
					},
				},
			},
		});
	}

	it('offers Reply all and Forward from the ⋯ menu', async () => {
		const wrapper = mountInDensity('compact');
		await wrapper.get('[data-testid="open"]').trigger('click');
		await item(wrapper, 'Reply all')!.trigger('click');
		await item(wrapper, 'Forward')!.trigger('click');
		expect(wrapper.emitted('reply-all')).toHaveLength(1);
		expect(wrapper.emitted('forward')).toHaveLength(1);
		wrapper.unmount();
	});

	it('leaves them out of the menu at the comfortable default, where the row shows them', async () => {
		const wrapper = mountInDensity('comfortable');
		await wrapper.get('[data-testid="open"]').trigger('click');
		expect(item(wrapper, 'Reply all')).toBeUndefined();
		expect(item(wrapper, 'Forward')).toBeUndefined();
		wrapper.unmount();
	});
});
