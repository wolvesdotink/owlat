import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { ref } from 'vue';
import MediaPickerModal from '../MediaPickerModal.vue';
import UiTabs from '@owlat/ui/components/ui/Tabs.vue';
import { createTestI18n, i18nStubs } from '~/__tests__/i18n';
import {
	EPISODE_QUIET_MS,
	onSlowEpisodeEnd,
	resetPendingOperations,
	SLOW_OPERATION_MS,
	trackPendingOperation,
	type SlowEpisodeOutcome,
} from '~/lib/pendingOperations';

const generateUploadUrl = vi.fn();
const createMediaAsset = vi.fn();
const getStorageUrl = vi.fn();
const uploadFileToStorage = vi.fn();
const toEmailPicture = vi.fn();
const libraryAssets = ref<Record<string, unknown>[]>([]);

beforeEach(() => {
	generateUploadUrl.mockReset().mockResolvedValue({ ok: true, result: 'https://upload.example' });
	createMediaAsset.mockReset().mockResolvedValue({ ok: true, result: 'media-uploaded' });
	getStorageUrl.mockReset().mockResolvedValue('https://files.example/uploaded');
	uploadFileToStorage.mockReset().mockResolvedValue({
		ok: true,
		storageId: 'storage-uploaded',
	});

	libraryAssets.value = [];
	toEmailPicture.mockReset();
	vi.stubGlobal('useEmailImageCopy', () => ({
		needsConversion: () => true,
		toEmailPicture,
	}));
	vi.stubGlobal('useDebouncedSearch', () => ({
		searchQuery: ref(''),
		debouncedSearch: ref(''),
	}));
	vi.stubGlobal('usePaginatedQuery', () => ({
		results: libraryAssets,
		status: ref('Exhausted'),
		loadMore: vi.fn(),
		isLoading: ref(false),
	}));
	// `useI18n` is an auto-import in the app; it resolves against the instance
	// `global.plugins` installs.
	vi.stubGlobal('useI18n', i18nStubs.useI18n);
	// The operation labels are messages now, so they arrive as getters (a plain
	// `t()` would freeze the label at the locale that was active at setup).
	vi.stubGlobal('useBackendOperation', (_operation: unknown, options: { label: () => string }) => ({
		run: options.label() === 'Upload media' ? createMediaAsset : generateUploadUrl,
	}));
	vi.stubGlobal('useDropZone', () => ({
		isDragOver: ref(false),
		handleDragOver: vi.fn(),
		handleDragLeave: vi.fn(),
		handleDrop: vi.fn(),
	}));
	vi.stubGlobal('uploadFileToStorage', uploadFileToStorage);
	vi.stubGlobal('requireConvex', () => ({ query: getStorageUrl }));
	vi.stubGlobal('usePermissions', () => ({ can: () => true }));
	vi.stubGlobal('formatCompactFileSize', (bytes: number) => `${bytes} B`);
});

describe('MediaPickerModal upload provenance', () => {
	it('emits the registered media and storage identities with the guarded URL', async () => {
		const wrapper = mount(MediaPickerModal, {
			props: { open: true, allowAllFiles: true },
			global: {
				plugins: [createTestI18n()],
				components: { UiTabs },
				stubs: {
					UiInput: true,
					UiSpinner: true,
					UiModal: { template: '<div><slot /></div>' },
					UiButton: { template: '<button><slot /></button>' },
				},
			},
		});
		const uploadTab = wrapper.findAll('button').find((button) => button.text() === 'Upload');
		expect(uploadTab).toBeDefined();
		await uploadTab!.trigger('click');

		const file = new File(['document'], 'terms.pdf', { type: 'application/pdf' });
		const input = wrapper.get('input[type="file"]');
		Object.defineProperty(input.element, 'files', {
			configurable: true,
			value: [file],
		});
		await input.trigger('change');
		await flushPromises();

		expect(wrapper.emitted('select')?.at(-1)?.[0]).toMatchObject({
			url: 'https://files.example/uploaded',
			storageId: 'storage-uploaded',
			mediaAssetId: 'media-uploaded',
			filename: 'terms.pdf',
		});
	});
});

describe('MediaPickerModal and the slow-save episode', () => {
	afterEach(() => {
		resetPendingOperations();
		vi.useRealTimers();
	});

	it('confirms nothing until the picked file is registered and handed over', async () => {
		vi.useFakeTimers();
		const outcomes: SlowEpisodeOutcome[] = [];
		const stop = onSlowEpisodeEnd((outcome) => outcomes.push(outcome));
		let resolveUrl!: (url: string) => void;
		getStorageUrl.mockReset().mockReturnValue(new Promise((resolve) => (resolveUrl = resolve)));
		const wrapper = mount(MediaPickerModal, {
			props: { open: true, allowAllFiles: true },
			global: {
				plugins: [createTestI18n()],
				components: { UiTabs },
				stubs: {
					UiInput: true,
					UiSpinner: true,
					UiModal: { template: '<div><slot /></div>' },
					UiButton: { template: '<button><slot /></button>' },
				},
			},
		});
		await wrapper
			.findAll('button')
			.find((button) => button.text() === 'Upload')!
			.trigger('click');

		const slowWrite = trackPendingOperation(() => 'Archive');
		vi.advanceTimersByTime(SLOW_OPERATION_MS);
		const input = wrapper.get('input[type="file"]');
		Object.defineProperty(input.element, 'files', {
			configurable: true,
			value: [new File(['document'], 'terms.pdf', { type: 'application/pdf' })],
		});
		await input.trigger('change');
		await vi.advanceTimersByTimeAsync(0);
		expect(getStorageUrl).toHaveBeenCalled();

		slowWrite(true);
		await vi.advanceTimersByTimeAsync(EPISODE_QUIET_MS * 3);
		expect(outcomes).toEqual([]);

		resolveUrl('https://files.example/uploaded');
		await vi.advanceTimersByTimeAsync(0);
		expect(wrapper.emitted('select')).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(EPISODE_QUIET_MS);
		expect(outcomes).toEqual(['saved']);
		stop();
	});

	it('offers a member who may not add to the library only its images', () => {
		vi.stubGlobal('usePermissions', () => ({
			can: (permission: string) => permission !== 'media:manage',
		}));
		const wrapper = mount(MediaPickerModal, {
			props: { open: true },
			global: {
				plugins: [createTestI18n()],
				components: { UiTabs },
				stubs: {
					UiInput: true,
					UiSpinner: true,
					UiModal: { template: '<div><slot /></div>' },
					UiButton: { template: '<button><slot /></button>' },
				},
			},
		});
		expect(wrapper.findAll('[role="tab"]')).toHaveLength(0);
		expect(wrapper.text()).toContain('Owners and admins can add to the media library.');
	});
});

describe('MediaPickerModal and pictures some mail apps do not show', () => {
	const COPY = { url: 'https://files.example/copy', storageId: 'copy', mediaAssetId: 'logo' };
	const logo = {
		_id: 'logo',
		url: 'https://files.example/logo',
		storageId: 'original',
		filename: 'logo.svg',
		mimeType: 'image/svg+xml',
		fileSize: 9,
	};

	function mountPicker(props: { allowAllFiles?: boolean } = {}) {
		libraryAssets.value = [logo, { ...logo, _id: 'other', filename: 'other.svg' }];
		const wrapper = mount(MediaPickerModal, {
			props: { open: true, ...props },
			global: {
				plugins: [createTestI18n()],
				components: { UiTabs },
				mocks: { formatCompactFileSize: (bytes: number) => `${bytes} B` },
				stubs: {
					UiInput: true,
					UiSpinner: { template: '<i class="spinner" />' },
					UiModal: { template: '<div><slot /></div>' },
					UiButton: { template: '<button><slot /></button>' },
				},
			},
		});
		const tiles = () => wrapper.findAll('button.aspect-square');
		return { wrapper, tiles };
	}

	it('hands over the converted picture, and holds the grid while converting', async () => {
		let finish!: (reference: typeof COPY) => void;
		toEmailPicture.mockReturnValue(new Promise((resolve) => (finish = resolve)));
		const { wrapper, tiles } = mountPicker();

		await tiles()[0]!.trigger('click');
		expect(toEmailPicture).toHaveBeenCalledWith(expect.objectContaining(logo));
		expect(tiles()[0]!.find('.spinner').exists()).toBe(true);
		expect(tiles()[1]!.attributes('disabled')).toBeDefined();
		expect(wrapper.emitted('select')).toBeUndefined();

		finish(COPY);
		await flushPromises();
		expect(wrapper.emitted('select')).toEqual([[expect.objectContaining(COPY)]]);
		expect(tiles()[1]!.attributes('disabled')).toBeUndefined();
	});

	it('hands over nothing when it was closed while converting', async () => {
		let finish!: (reference: typeof COPY) => void;
		toEmailPicture.mockReturnValue(new Promise((resolve) => (finish = resolve)));
		const { wrapper, tiles } = mountPicker();

		await tiles()[0]!.trigger('click');
		await wrapper.setProps({ open: false });
		finish(COPY);
		await flushPromises();
		expect(wrapper.emitted('select')).toBeUndefined();
	});

	it('hands over nothing when it was closed and opened again while converting', async () => {
		let finish!: (reference: typeof COPY) => void;
		toEmailPicture.mockReturnValue(new Promise((resolve) => (finish = resolve)));
		const { wrapper, tiles } = mountPicker();

		await tiles()[0]!.trigger('click');
		await wrapper.setProps({ open: false });
		await wrapper.setProps({ open: true });
		// The picker now serves another picture field, which can pick at once.
		expect(tiles()[1]!.attributes('disabled')).toBeUndefined();
		finish(COPY);
		await flushPromises();
		expect(wrapper.emitted('select')).toBeUndefined();
		expect(wrapper.emitted('update:open')).toBeUndefined();
	});

	it.each([true, false])(
		'hands over no upload to a picker opened again since (still open: %s)',
		async (stillOpen) => {
			let finish!: (reference: typeof COPY) => void;
			toEmailPicture.mockReturnValue(new Promise((resolve) => (finish = resolve)));
			const { wrapper } = mountPicker();
			await wrapper.findAll('[role="tab"]')[1]!.trigger('click');
			const input = wrapper.get('input[type="file"]');
			Object.defineProperty(input.element, 'files', {
				configurable: true,
				value: [new File(['<svg/>'], 'logo.svg', { type: 'image/svg+xml' })],
			});
			await input.trigger('change');
			await vi.waitFor(() => expect(toEmailPicture).toHaveBeenCalled());

			await wrapper.setProps({ open: false });
			await wrapper.setProps({ open: true });
			await wrapper.setProps({ open: stillOpen });
			finish(COPY);
			await flushPromises();
			expect(wrapper.emitted('select')).toBeUndefined();
			expect(wrapper.emitted('update:open')).toBeUndefined();
		}
	);

	it('still attaches an upload when the attachment picker was opened again meanwhile', async () => {
		let finish!: () => void;
		uploadFileToStorage.mockReturnValue(
			new Promise((resolve) => (finish = () => resolve({ ok: true, storageId: 'terms' })))
		);
		const { wrapper } = mountPicker({ allowAllFiles: true });
		await wrapper.findAll('[role="tab"]')[1]!.trigger('click');
		const input = wrapper.get('input[type="file"]');
		Object.defineProperty(input.element, 'files', {
			configurable: true,
			value: [new File(['terms'], 'terms.pdf', { type: 'application/pdf' })],
		});
		await input.trigger('change');
		await wrapper.setProps({ open: false });
		await wrapper.setProps({ open: true });
		finish();
		await flushPromises();
		expect(wrapper.emitted('select')).toEqual([[expect.objectContaining({ storageId: 'terms' })]]);
	});

	it('hands over the file itself when it is picked as an attachment', async () => {
		const { wrapper, tiles } = mountPicker({ allowAllFiles: true });
		await tiles()[0]!.trigger('click');
		expect(toEmailPicture).not.toHaveBeenCalled();
		expect(wrapper.emitted('select')).toEqual([
			[expect.objectContaining({ url: logo.url, storageId: 'original' })],
		]);
	});
});
