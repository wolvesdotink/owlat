// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { renderEmailHtml } from '@owlat/email-renderer';
import type { EditorBlock } from '../../../types';
import EmailPreviewer from '../EmailPreviewer.vue';

/** With a client selected, the frame shows the email as that client gets it. */
let wrapper: VueWrapper | null = null;
afterEach(() => {
	wrapper?.unmount();
	wrapper = null;
});

const blocks = [
	{
		id: 't',
		type: 'text',
		content: { html: 'Hello', blockType: 'paragraph', fontSize: 16, textColor: '#333333' },
	},
] as EditorBlock[];

const previewAs = async (client: string, props: Record<string, unknown>) => {
	const w = mount(EmailPreviewer, { props: { html: '', autoAnalyze: false, ...props } });
	wrapper = w;
	await w.findAll('.ep-selector-button')[0]!.trigger('click');
	// The client list loads with its first opening (lazyPanels.ts).
	await vi.dynamicImportSettled();
	await flushPromises();
	await w
		.findAll('.ep-client-item')
		.find((item) => item.text().includes(client))!
		.trigger('click');
	return w;
};
const frame = (w: VueWrapper) => w.find('iframe').attributes('srcdoc') ?? '';

describe('EmailPreviewer — client simulation', () => {
	it('shows Gmail the light email while the dark-mode preview is on', async () => {
		const w = await previewAs('Gmail (Web)', {
			html: renderEmailHtml(blocks, { darkMode: true }),
			sentHtml: renderEmailHtml(blocks),
			darkMode: true,
		});
		expect(frame(w)).toContain('Hello');
		expect(frame(w)).not.toContain('#121212');
	});

	it.each([
		['.a{color:red', 'syntax'],
		[`.a{color:red}/*${'x'.repeat(17_000)}*/`, '16,384'],
	])('says why Gmail ignores the custom CSS', async (customCss, reason) => {
		const w = await previewAs('Gmail (Web)', { html: renderEmailHtml(blocks, { customCss }) });
		expect(w.find('.ep-client-banner').text()).toContain('Gmail (Web) ignores the custom CSS');
		expect(w.find('.ep-client-banner').text()).toContain(reason);
		expect(frame(w)).not.toContain('.a{');
	});

	it('says nothing about styles when the client follows them', async () => {
		const w = await previewAs('Gmail (Web)', { html: renderEmailHtml(blocks) });
		expect(w.find('.ep-client-banner').text()).not.toContain('ignores the custom CSS');
	});
});
