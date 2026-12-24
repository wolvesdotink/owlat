// @vitest-environment happy-dom
//
// "Send test" hands the host the variable values set in the preview and never
// the preview's HTML, which has every token filled and may show dark mode.
import { expect, it } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import EmailBuilder from '../EmailBuilder.vue';
import { EmailBuilderHandlersKey } from '../../composables/useEmailBuilderHandlers';

it('emits the preview variable values with send-test, not HTML', async () => {
	const wrapper = mount(EmailBuilder, {
		props: { blocks: [], subject: 'Subject', name: 'Name', variables: [] },
		global: {
			provide: {
				[EmailBuilderHandlersKey as symbol]: {
					uploadImage: async () => ({ url: '', storageId: '' }),
				},
			},
			stubs: { EditorHeader: true, PreviewPanel: true, FloatingBlockSidebar: true },
		},
	});
	await flushPromises();
	wrapper.findComponent({ name: 'EditorHeader' }).vm.$emit('toggle-preview');
	await flushPromises();

	const panel = wrapper.findComponent({ name: 'PreviewPanel' });
	panel.vm.$emit('update:render-options', { variableValues: { company: 'Example GmbH' } });
	await flushPromises();
	panel.vm.$emit('send-test');

	expect(wrapper.emitted('send-test')).toEqual([[{ company: 'Example GmbH' }]]);
});
