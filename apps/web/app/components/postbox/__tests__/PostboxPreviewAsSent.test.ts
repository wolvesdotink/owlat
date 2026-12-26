/**
 * "Preview as sent" shows a pasted image from the URL the editor has for the
 * draft's part. The body keeps such an image as `<img data-inline-cid>`
 * with no src, and the renderer drops the marker, so without the composer's
 * URLs the preview frame had only a broken image to show.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createTestI18n, i18nStubs } from '~/__tests__/i18n';
import * as postboxRenderer from '~/lib/postboxRenderer';
import PostboxPreviewAsSent from '../PostboxPreviewAsSent.vue';

const loadRenderer = vi.hoisted(() => vi.fn<() => Promise<unknown>>());
vi.mock('~/composables/postbox/usePostboxChunkWarmup', async (importOriginal) => ({
	...(await importOriginal<object>()),
	loadPostboxRenderer: loadRenderer,
}));

const URL_LOGO = 'https://api.owlat.example/sealed-blob?id=s1&exp=1&sig=x';

/** What the component left for the browser's next idle moment. */
let idle: Array<() => void> = [];

beforeEach(() => {
	idle = [];
	vi.stubGlobal('useI18n', i18nStubs.useI18n);
	vi.stubGlobal('useEmailTheme', () => ({
		emailTheme: ref({}),
		renderSettings: ref({ theme: {}, assetBaseUrl: undefined }),
	}));
	vi.stubGlobal('requestIdleCallback', (callback: () => void) => idle.push(callback));
	loadRenderer.mockReset().mockResolvedValue(postboxRenderer);
});

function mountPreview({
	open = true,
	inlineImageSources,
}: {
	open?: boolean;
	inlineImageSources?: { scope: string; urls: Map<string, string> };
} = {}) {
	return mount(PostboxPreviewAsSent, {
		props: {
			open,
			subject: 'Our logo',
			bodyHtml: '<p>Logo:</p><p><img data-inline-cid="logo@owlat" alt="logo.png"></p>',
			bodyBlocks: [],
			composerMode: 'simple',
			inlineImageSources,
		},
		global: {
			plugins: [createTestI18n()],
			stubs: {
				UiModal: { props: ['open'], template: '<div v-if="open"><slot /></div>' },
				UiButton: { template: '<button><slot /></button>' },
				UiSpinner: { template: '<span data-testid="spinner" />' },
				UiSegmentedControl: {
					props: ['options', 'modelValue'],
					template: '<div role="tablist" />',
				},
			},
		},
	});
}

async function srcdocOf(inlineImageSources?: { scope: string; urls: Map<string, string> }) {
	const wrapper = mountPreview({ inlineImageSources });
	await flushPromises();
	const srcdoc = wrapper.get('iframe').attributes('srcdoc') ?? '';
	wrapper.unmount();
	return srcdoc;
}

describe('PostboxPreviewAsSent', () => {
	it("shows a pasted image from the composer's URL for its part", async () => {
		const srcdoc = await srcdocOf({ scope: 'c1', urls: new Map([['logo@owlat', URL_LOGO]]) });
		expect(srcdoc).toContain(`src="${URL_LOGO.replace(/&/g, '&amp;')}"`);
	});

	it('shows it without a src while its URL is not known', async () => {
		const img = /<img\b[^>]*>/.exec(await srcdocOf())?.[0] ?? '';
		expect(img).toContain('alt="logo.png"');
		expect(img).not.toContain('src=');
	});

	it('fetches the renderer when idle, so the dialog opens drawn', async () => {
		const wrapper = mountPreview({ open: false });
		expect(loadRenderer).not.toHaveBeenCalled();
		for (const run of idle) run();
		await flushPromises();
		expect(loadRenderer).toHaveBeenCalledTimes(1);

		await wrapper.setProps({ open: true });
		expect(wrapper.find('iframe').exists()).toBe(true);
		expect(loadRenderer).toHaveBeenCalledTimes(1);
	});

	it('says so when the renderer cannot be loaded, and loads it on another try', async () => {
		loadRenderer.mockRejectedValueOnce(new Error('Failed to fetch dynamically imported module'));
		const wrapper = mountPreview();
		expect(wrapper.find('[data-testid="spinner"]').exists()).toBe(true);
		await flushPromises();
		expect(wrapper.get('[data-testid="preview-load-failed"]').attributes('role')).toBe('alert');
		expect(wrapper.find('iframe').exists()).toBe(false);

		await wrapper.get('[data-testid="preview-retry"]').trigger('click');
		await flushPromises();
		expect(wrapper.find('[data-testid="preview-load-failed"]').exists()).toBe(false);
		expect(wrapper.find('iframe').exists()).toBe(true);
	});
});
