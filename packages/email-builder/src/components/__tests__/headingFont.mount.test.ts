// @vitest-environment happy-dom
//
// The canvas and the email get their heading font from the same theme. The
// builder fills an incomplete one with its own defaults, which name a heading
// font the email does not know of.
import { expect, it } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import EmailBuilder from '../EmailBuilder.vue';
import { EmailBuilderHandlersKey } from '../../composables/useEmailBuilderHandlers';
import type { EmailTheme } from '../../types';

async function canvasTheme(theme: EmailTheme | undefined): Promise<EmailTheme> {
	const wrapper = mount(EmailBuilder, {
		props: {
			blocks: [],
			subject: 'Subject',
			name: 'Name',
			variables: [],
			config: { theme, assetBaseUrl: undefined },
		},
		global: {
			provide: { [EmailBuilderHandlersKey as symbol]: {} },
			stubs: { PreviewPanel: true, FloatingBlockSidebar: true },
		},
	});
	await flushPromises();
	const shown = wrapper.findComponent({ name: 'DocumentCanvas' }).props('theme') as EmailTheme;
	wrapper.unmount();
	return shown;
}

const GEORGIA = 'Georgia, serif';
const LORA = "'Lora', Georgia, serif";

it.each<[string, EmailTheme | undefined, string]>([
	['the heading font', { fontFamily: GEORGIA, headingFontFamily: LORA }, LORA],
	['the body font without one', { fontFamily: GEORGIA }, GEORGIA],
	['the default without a theme', undefined, 'Arial, sans-serif'],
])('headings on the canvas use %s', async (_name, theme, font) => {
	expect((await canvasTheme(theme)).headingFontFamily).toBe(font);
});

// Nothing stores a background per email: the brand kit's is the one that is sent.
it('the canvas is painted in the theme background, also when the theme loads late', async () => {
	const wrapper = mount(EmailBuilder, {
		props: { blocks: [], subject: 'Subject', name: 'Name', variables: [] },
		global: {
			provide: { [EmailBuilderHandlersKey as symbol]: {} },
			stubs: { PreviewPanel: true, FloatingBlockSidebar: true },
		},
	});
	await flushPromises();
	await wrapper.setProps({
		config: { theme: { backgroundColor: '#eef2ff' }, assetBaseUrl: undefined },
	});

	const sheet = wrapper.find<HTMLElement>('.document-canvas__inner > div');
	expect(sheet.element.style.backgroundColor).toBe('#eef2ff');
	expect(sheet.findAll('button').map((button) => button.text())).not.toContain('Background');
	wrapper.unmount();
});
