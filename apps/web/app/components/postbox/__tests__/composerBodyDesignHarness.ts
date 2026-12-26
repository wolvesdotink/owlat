/**
 * Mounts the composer body in Designer mode with the REAL email builder. The
 * builder injects its handlers from an ancestor and throws without them, which
 * a stubbed builder never shows.
 */
import { vi } from 'vitest';
import { defineAsyncComponent, defineComponent, h, onErrorCaptured, ref } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { createBlock, defaultTheme, type EditorBlock } from '@owlat/email-builder';
import UiIconBox from '@owlat/ui/components/ui/IconBox.vue';
import UiInput from '@owlat/ui/components/ui/Input.vue';
import UiTabs from '@owlat/ui/components/ui/Tabs.vue';
import { hasPermission, type Permission } from '@owlat/shared/organizationPermissions';
import { createTestI18n, i18nStubs } from '~/__tests__/i18n';
import { useEmailImageCopy } from '~/composables/useEmailImageCopy';
import type { ComposerMode } from '~/composables/postbox/usePostboxCompose';
import EmailBuilderViewportGate from '~/components/email/EmailBuilderViewportGate.vue';
import MediaPickerModal from '~/components/MediaPickerModal.vue';
import PostboxComposerBody from '../PostboxComposerBody.vue';

export const role = ref<'owner' | 'admin' | 'editor'>('owner');
export const builderFits = ref(true);
const query = vi.fn(async (): Promise<unknown> => []);
export const showToast = vi.fn();

export const ASSET = {
	_id: 'asset-1',
	url: 'https://files.example.com/team.png',
	storageId: 'storage-1',
	filename: 'team.png',
	mimeType: 'image/png',
	fileSize: 10,
};

/** What the builder and its host expect around them; call it in `beforeEach`. */
export function stubDesignHost() {
	role.value = 'owner';
	builderFits.value = true;
	query.mockReset().mockResolvedValue([]);
	showToast.mockReset();
	vi.stubGlobal('defineAsyncComponent', defineAsyncComponent);
	vi.stubGlobal('useI18n', i18nStubs.useI18n);
	vi.stubGlobal('usePostboxGhostGate', () => ({ ghostSuggestionsEnabled: ref(false) }));
	vi.stubGlobal('usePermissions', () => ({
		can: (permission: Permission) => hasPermission(role.value, permission),
	}));
	vi.stubGlobal('useEmailBuilderViewport', () => builderFits);
	vi.stubGlobal('useOrganizationQuery', () => ({ data: ref(null) }));
	vi.stubGlobal('useToast', () => ({ showToast }));
	vi.stubGlobal('useEmailImageCopy', useEmailImageCopy);
	vi.stubGlobal('useBackendOperation', () => ({
		run: vi.fn(async () => ({ ok: true, result: 'id-1' })),
	}));
	vi.stubGlobal('requireConvex', () => ({ query }));
	vi.stubGlobal('useDebouncedSearch', () => ({ searchQuery: ref(''), debouncedSearch: ref('') }));
	vi.stubGlobal('usePaginatedQuery', () => ({
		results: ref([ASSET]),
		status: ref('Exhausted'),
		loadMore: vi.fn(),
		isLoading: ref(false),
	}));
	vi.stubGlobal('useDropZone', () => ({
		isDragOver: ref(false),
		handleDragOver: vi.fn(),
		handleDragLeave: vi.fn(),
		handleDrop: vi.fn(),
	}));
}

export function text(id: string, html: string): EditorBlock {
	const block = createBlock('text', defaultTheme);
	return { ...block, id, content: { ...block.content, html } } as EditorBlock;
}

/** The composer around the body: it owns the mode and the blocks. */
export async function mountBody(
	blocks: EditorBlock[] = [],
	startMode: ComposerMode = 'full',
	startBody = ''
) {
	const bodyBlocks = ref<EditorBlock[]>(blocks);
	const bodyHtml = ref(startBody);
	const imageUrls = ref(new Map<string, string>());
	const mode = ref<ComposerMode>(startMode);
	const errors: string[] = [];
	const wrapper = mount(
		defineComponent({
			setup() {
				onErrorCaptured((error) => {
					errors.push(error.message);
					return false;
				});
				return () =>
					h(PostboxComposerBody, {
						mailboxId: 'mbx-1' as never,
						composerMode: mode.value,
						bodyPending: false,
						inlineImageSources: { scope: 'draft-1', urls: imageUrls.value },
						persistentToolbar: false,
						rewriteEnabled: false,
						embedImage: async () => null,
						onRemoveEmbeddedImage: () => {},
						bindEditor: () => {},
						bodyHtml: bodyHtml.value,
						'onUpdate:bodyHtml': (next: string) => (bodyHtml.value = next),
						subject: 'Team lunch',
						'onUpdate:subject': () => {},
						bodyBlocks: bodyBlocks.value,
						'onUpdate:bodyBlocks': (next: EditorBlock[]) => (bodyBlocks.value = next),
						onReturnToWriting: () => (mode.value = 'simple'),
					});
			},
		}),
		{
			attachTo: document.body,
			global: {
				plugins: [createTestI18n()],
				components: { EmailBuilderViewportGate, MediaPickerModal, UiIconBox, UiInput, UiTabs },
				stubs: { PostboxBasicEditor: true },
				mocks: { formatCompactFileSize: (bytes: number) => `${bytes} B` },
			},
		}
	);
	await vi.dynamicImportSettled();
	await flushPromises();
	return { wrapper, bodyBlocks, bodyHtml, imageUrls, mode, errors };
}

/** A button by its accessible name, wherever it is (teleported toolbars included). */
export function button(name: string): HTMLButtonElement | undefined {
	return [...document.querySelectorAll('button')].find(
		(el) => (el.getAttribute('aria-label') ?? el.textContent ?? '').trim() === name
	);
}
