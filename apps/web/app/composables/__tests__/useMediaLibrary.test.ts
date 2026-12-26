import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { withSetup } from '~/__tests__/withSetup';
import { createTestI18n } from '~/__tests__/i18n';

vi.mock('@owlat/api', () => ({
	api: {
		storage: { files: { generateUploadUrl: 'generateUploadUrl' } },
		workspaces: {
			mediaAssets: {
				list: 'list',
				getStats: 'getStats',
				listTags: 'listTags',
				create: 'create',
				update: 'update',
				bulkDelete: 'bulkDelete',
			},
		},
	},
}));
vi.mock('~/utils/getImageDimensions', () => ({ getImageDimensions: async () => null }));

import { useMediaLibrary } from '../useMediaLibrary';

const i18n = createTestI18n();
const addEmailCopies = vi.fn();
const uploadFileToStorage = vi.fn();

beforeEach(() => {
	addEmailCopies.mockReset().mockResolvedValue(undefined);
	uploadFileToStorage
		.mockReset()
		.mockImplementation(async (file: File) =>
			file.name === 'broken.webp'
				? { ok: false, reason: 'upload-failed' }
				: { ok: true, storageId: `stored ${file.name}` }
		);
	vi.stubGlobal('useI18n', () => i18n.global);
	vi.stubGlobal('useToast', () => ({ showToast: vi.fn() }));
	vi.stubGlobal('useDebouncedSearch', () => ({
		searchQuery: ref(''),
		debouncedSearch: ref(''),
	}));
	vi.stubGlobal('usePaginatedQuery', () => ({ results: ref([]), status: ref('Exhausted') }));
	vi.stubGlobal('useConvexQuery', () => ({ data: ref(undefined) }));
	vi.stubGlobal('useBackendOperation', () => ({
		run: async (args: { filename?: string }) => ({ ok: true, result: `asset ${args.filename}` }),
	}));
	vi.stubGlobal('uploadFileToStorage', uploadFileToStorage);
	vi.stubGlobal('useEmailImageCopy', () => ({ addEmailCopies }));
});

describe('useMediaLibrary uploads', () => {
	it('hands the uploaded files over for their email copies together, after the uploads', async () => {
		const file = (name: string) => new File(['x'], name, { type: 'image/webp' });
		const { result } = withSetup(() => useMediaLibrary());
		const [a, broken, b] = [file('a.webp'), file('broken.webp'), file('b.webp')];
		await result.uploadFiles([a, broken, b]);

		expect(addEmailCopies).toHaveBeenCalledTimes(1);
		expect(addEmailCopies.mock.calls[0]![0]).toMatchObject([
			{ picture: { mediaAssetId: 'asset a.webp', storageId: 'stored a.webp' }, source: a },
			{ picture: { mediaAssetId: 'asset b.webp', storageId: 'stored b.webp' }, source: b },
		]);
		expect(result.isUploading.value).toBe(false);
	});
});
