// @vitest-environment happy-dom
//
// "Send test" hands the host the variable values set in the preview and never
// the preview's HTML, which has every token filled and may show dark mode.
import { expect, it } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import EmailBuilder from '../EmailBuilder.vue';
import RenderOptionsPanel from '../../preview/components/RenderOptionsPanel.vue';
import { createBlock } from '../../utils/blocks';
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

it('keeps the brand width in the preview when another render option changes', async () => {
	const wrapper = mount(EmailBuilder, {
		props: {
			blocks: [createBlock('text')],
			subject: 'Subject',
			name: 'Name',
			variables: [],
			config: { theme: { baseWidth: 700 }, assetBaseUrl: undefined },
		},
		global: {
			provide: { [EmailBuilderHandlersKey as symbol]: {} },
			stubs: { EditorHeader: true, PreviewPanel: true, FloatingBlockSidebar: true },
		},
	});
	await flushPromises();
	wrapper.findComponent({ name: 'EditorHeader' }).vm.$emit('toggle-preview');
	await flushPromises();

	const preview = wrapper.findComponent({ name: 'PreviewPanel' });
	const panel = mount(RenderOptionsPanel, { props: { options: preview.props('renderOptions') } });
	expect(panel.find<HTMLInputElement>('input[type="number"]').element.value).toBe('700');
	await panel.findAll('[role="switch"]')[0]!.trigger('click');
	preview.vm.$emit('update:render-options', panel.emitted('update:options')!.at(-1)![0]);
	await flushPromises();

	expect(preview.props('html')).toContain('max-width:700px');
	expect(preview.props('html')).not.toContain('max-width:600px');
	panel.unmount();
	wrapper.unmount();
});
