import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import { ref } from 'vue';
import { withSetup } from '~/__tests__/withSetup';
import { createTestI18n } from '~/__tests__/i18n';

/**
 * A pasted image whose upload finishes after its composer closed is not
 * attached to that composer's draft. The upload stays an unbound receipt,
 * which expires and is deleted by the abandoned-uploads sweep
 * (`storage/uploads.ts` `cleanup`), so nothing is left on any draft.
 */

const toEmailImage = vi.hoisted(() => vi.fn());
vi.mock('~/utils/emailImage', () => ({ toEmailImage }));

const downscaleImageFile = vi.hoisted(() => vi.fn(async (file: File) => file));
vi.mock('../postboxInlineImage', async (original) => ({
	...(await original<object>()),
	downscaleImageFile,
}));

const i18n = createTestI18n();
const showToast = vi.fn();

vi.mock('@owlat/api', () => ({
	api: {
		storage: { files: { generateUploadUrl: 'storage.files.generateUploadUrl' } },
		mail: {
			drafts: {
				get: 'drafts.get',
				addAttachment: 'drafts.addAttachment',
				removeAttachment: 'drafts.removeAttachment',
			},
			draftExpectedAttachments: { remove: 'expected.remove' },
			draftExpectedAttachmentsFulfil: { fulfil: 'expected.fulfil' },
			attachmentSharesActions: {
				shareDraftAttachment: 'attachmentSharesActions.shareDraftAttachment',
			},
		},
	},
}));

let addAttachment: ReturnType<typeof vi.fn>;
let finishUpload: () => void;
const originalFetch = globalThis.fetch;

beforeEach(() => {
	addAttachment = vi.fn(async () => ({ ok: true, result: { ok: true } }));
	const ops: Record<string, (args: never) => Promise<unknown>> = {
		'storage.files.generateUploadUrl': () =>
			Promise.resolve({ ok: true, result: 'https://upload.example' }),
		'drafts.addAttachment': addAttachment as never,
	};
	vi.stubGlobal('useBackendOperation', (name: string) => ({
		run: ops[name] ?? vi.fn(async () => ({ ok: false })),
		isLoading: ref(false),
	}));
	showToast.mockReset();
	downscaleImageFile.mockClear();
	vi.stubGlobal('useToast', () => ({ showToast }));
	vi.stubGlobal('useI18n', () => i18n.global);
	vi.stubGlobal('usePostboxPendingAttachments', () => ({ take: () => null }));
	vi.stubGlobal('useConvexQuery', () => ({ data: ref(undefined) }));
	// The upload POST answers only when the test lets it.
	globalThis.fetch = vi.fn(
		() =>
			new Promise<Response>((resolve) => {
				finishUpload = () =>
					resolve(new Response(JSON.stringify({ storageId: 'storage_late' }), { status: 200 }));
			})
	) as unknown as typeof fetch;
});

afterEach(() => {
	globalThis.fetch = originalFetch;
});

const flush = async () => {
	for (let i = 0; i < 5; i += 1) await new Promise<void>((r) => setTimeout(r, 0));
};

describe('usePostboxComposeAttachments: an inline image upload that outlives its composer', () => {
	it('attaches nothing once the composer has closed', async () => {
		const { usePostboxComposeAttachments } = await import('../usePostboxComposeAttachments');
		const { result: composer, unmount } = withSetup(() =>
			usePostboxComposeAttachments({
				ensureDraft: async () => 'draft-a' as never,
				draftId: ref('draft-a' as never),
			})
		);

		const pending = composer.addInlineImage(
			new File([new Uint8Array([1, 2, 3])], 'chart.png', { type: 'image/png' })
		);
		await flush();
		unmount();
		finishUpload();

		expect(await pending).toBeNull();
		expect(addAttachment).not.toHaveBeenCalled();
	});

	it.each([
		['a non-string storage id', JSON.stringify({ storageId: 42 })],
		['an empty storage id', JSON.stringify({ storageId: '' })],
		['a body that is not JSON', 'Bad gateway'],
	])('attaches nothing for an upload response with %s', async (_case, body) => {
		globalThis.fetch = vi.fn(
			async () => new Response(body, { status: 200 })
		) as unknown as typeof fetch;
		const { usePostboxComposeAttachments } = await import('../usePostboxComposeAttachments');
		const { result: composer } = withSetup(() =>
			usePostboxComposeAttachments({
				ensureDraft: async () => 'draft-a' as never,
				draftId: ref('draft-a' as never),
			})
		);

		const added = await composer.addInlineImage(
			new File([new Uint8Array([1, 2, 3])], 'chart.png', { type: 'image/png' })
		);

		expect(added).toBeNull();
		expect(addAttachment).not.toHaveBeenCalled();
	});

	it('still attaches an upload that finishes while the composer is open', async () => {
		const { usePostboxComposeAttachments } = await import('../usePostboxComposeAttachments');
		const { result: composer } = withSetup(() =>
			usePostboxComposeAttachments({
				ensureDraft: async () => 'draft-a' as never,
				draftId: ref('draft-a' as never),
			})
		);
		vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:chart' }));

		const pending = composer.addInlineImage(
			new File([new Uint8Array([1, 2, 3])], 'chart.png', { type: 'image/png' })
		);
		await flush();
		finishUpload();

		expect((await pending)?.previewUrl).toBe('blob:chart');
		expect(addAttachment).toHaveBeenCalledWith(
			expect.objectContaining({ draftId: 'draft-a', storageId: 'storage_late', isInline: true })
		);
	});
});

describe('usePostboxComposeAttachments: an inline image some mail apps do not show', () => {
	async function embed(file: File) {
		globalThis.fetch = vi.fn(
			async () => new Response(JSON.stringify({ storageId: 'stored' }), { status: 200 })
		) as unknown as typeof fetch;
		const { usePostboxComposeAttachments } = await import('../usePostboxComposeAttachments');
		const { result: composer } = withSetup(() =>
			usePostboxComposeAttachments({
				ensureDraft: async () => 'draft-a' as never,
				draftId: ref('draft-a' as never),
			})
		);
		await composer.addInlineImage(file);
	}
	const webp = () => new File(['webp'], 'photo.webp', { type: 'image/webp' });

	it('is attached as the PNG or JPEG made of it', async () => {
		const file = new File(['jpeg'], 'photo.jpg', { type: 'image/jpeg' });
		toEmailImage.mockResolvedValue({ ok: true, file });
		await embed(webp());
		expect(addAttachment).toHaveBeenCalledWith(
			expect.objectContaining({ filename: 'photo.jpg', contentType: 'image/jpeg', isInline: true })
		);
		expect(showToast).not.toHaveBeenCalled();
	});

	it('is attached as it is, with a warning, when it cannot be converted', async () => {
		toEmailImage.mockResolvedValue({ ok: false, reason: 'animated' });
		await embed(webp());
		expect(addAttachment).toHaveBeenCalledWith(
			expect.objectContaining({ filename: 'photo.webp', contentType: 'image/webp' })
		);
		expect(showToast).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('GIF'), 'warning');
		// Redrawing it smaller would make it the still picture nobody asked for.
		expect(downscaleImageFile).not.toHaveBeenCalled();
	});
});
