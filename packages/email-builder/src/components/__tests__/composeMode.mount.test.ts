// @vitest-environment happy-dom
//
// In a composer the message around the builder has the subject, the sending and
// the leaving, so compose mode drops the controls that stand for them. The
// other modes keep every one.
import { expect, it } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import EmailBuilder from '../EmailBuilder.vue';
import { EmailBuilderHandlersKey } from '../../composables/useEmailBuilderHandlers';
import type { EmailBuilderMode } from '../../types';

async function mountBuilder(mode: EmailBuilderMode) {
	const wrapper = mount(EmailBuilder, {
		props: { blocks: [], subject: 'Subject', name: 'Name', variables: [], config: { mode } },
		global: {
			provide: { [EmailBuilderHandlersKey as symbol]: {} },
			stubs: { PreviewPanel: true, FloatingBlockSidebar: true, KeyboardShortcutsDialog: true },
		},
	});
	await flushPromises();
	return wrapper;
}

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
