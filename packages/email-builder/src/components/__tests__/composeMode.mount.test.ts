// @vitest-environment happy-dom
//
// In a composer the message around the builder has the subject, the sending and
// the leaving, so compose mode drops the controls that stand for them. The
// other modes keep every one.
import { afterEach, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import EmailBuilder from '../EmailBuilder.vue';
import { EmailBuilderHandlersKey } from '../../composables/useEmailBuilderHandlers';
import { HISTORY_DEBOUNCE_MS } from '../../constants';
import type { EmailBuilderMode } from '../../types';

async function mountBuilder(mode: EmailBuilderMode, options: { showSendTest?: boolean } = {}) {
	const wrapper = mount(EmailBuilder, {
		props: {
			blocks: [],
			subject: 'Subject',
			name: 'Name',
			variables: [],
			config: { mode, assetBaseUrl: undefined, ...options },
		},
		global: {
			provide: { [EmailBuilderHandlersKey as symbol]: {} },
			stubs: { PreviewPanel: true, FloatingBlockSidebar: true, KeyboardShortcutsDialog: true },
		},
	});
	await flushPromises();
	return wrapper;
}

afterEach(() => {
	vi.useRealTimers();
});

it.each([
	['compose', false],
	['email', true],
] as const)('%s mode offers focus mode and test sends: %s', async (mode, offered) => {
	const wrapper = await mountBuilder(mode);
	const header = wrapper.findComponent({ name: 'EditorHeader' });

	expect(wrapper.findComponent({ name: 'KeyboardShortcutsDialog' }).props('hasFocusMode')).toBe(
		offered
	);
	document.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, shiftKey: true }));
	await flushPromises();
	expect(header.props('isFocusMode')).toBe(offered);

	header.vm.$emit('toggle-preview');
	await flushPromises();
	expect(wrapper.findComponent({ name: 'PreviewPanel' }).props('showSendTest')).toBe(offered);
	wrapper.unmount();
});

it.each([
	['compose', false],
	['email', true],
] as const)('%s mode counts a new subject as an edit to undo: %s', async (mode, undoable) => {
	const wrapper = await mountBuilder(mode);
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
	await wrapper.setProps({ subject: 'Team lunch' });
	await nextTick();
	vi.advanceTimersByTime(HISTORY_DEBOUNCE_MS);
	await nextTick();
	expect(wrapper.findComponent({ name: 'EditorHeader' }).props('canUndo')).toBe(undoable);
	wrapper.unmount();
});

it('leaves the test send out for a host that says the person may not send one', async () => {
	const wrapper = await mountBuilder('email', { showSendTest: false });
	wrapper.findComponent({ name: 'EditorHeader' }).vm.$emit('toggle-preview');
	await flushPromises();
	expect(wrapper.findComponent({ name: 'PreviewPanel' }).props('showSendTest')).toBe(false);
	wrapper.unmount();
});
