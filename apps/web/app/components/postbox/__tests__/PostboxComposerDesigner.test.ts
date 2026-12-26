/** PostboxComposerDesigner: the builder previews a design the way it is sent. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { defineAsyncComponent, defineComponent, h, ref } from 'vue';
import PostboxComposerDesigner from '../PostboxComposerDesigner.vue';
import { createTestI18n, i18nStubs } from '~/__tests__/i18n';

const builder = vi.hoisted(() => ({ configs: [] as Array<{ theme?: unknown }> }));

vi.mock('@owlat/email-builder', () => ({
	EmailBuilder: defineComponent({
		props: ['blocks', 'subject', 'name', 'variables', 'config'],
		setup: (props) => () => {
			builder.configs.push(props['config']);
			return h('div');
		},
	}),
}));
vi.mock('~/composables/emailEditorHandlers', () => ({
	provideEmailEditorHandlers: () => ({ showMediaPicker: ref(false), onMediaPickerSelect: vi.fn() }),
}));
vi.mock('~/composables/postbox/usePostboxChunkWarmup', () => ({
	loadPostboxRenderer: async () => ({ createDesignSync: () => (state: unknown) => state }),
}));

const emailTheme = ref<{ isLightOnly?: boolean; primaryColor?: string }>({});

beforeEach(() => {
	builder.configs = [];
	vi.stubGlobal('useI18n', i18nStubs.useI18n);
	vi.stubGlobal('defineAsyncComponent', defineAsyncComponent);
	vi.stubGlobal('useEmailBuilderViewport', () => ref(true));
	vi.stubGlobal('useEmailTheme', () => ({ emailTheme }));
});

describe('PostboxComposerDesigner', () => {
	it("follows the brand kit's light-only setting and nothing else of it", async () => {
		emailTheme.value = { primaryColor: '#ff0000' };
		mount(PostboxComposerDesigner, {
			props: {
				inlineImageSources: { urls: new Map() } as never,
				blocks: [],
				bodyHtml: '',
				subject: '',
			},
			global: {
				plugins: [createTestI18n()],
				stubs: { MediaPickerModal: true, EmailBuilderViewportGate: true },
			},
		});
		await vi.waitFor(() => expect(builder.configs.at(-1)?.theme).toEqual({ isLightOnly: false }));

		emailTheme.value = { primaryColor: '#ff0000', isLightOnly: true };
		await flushPromises();
		expect(builder.configs.at(-1)?.theme).toEqual({ isLightOnly: true });
	});
});
