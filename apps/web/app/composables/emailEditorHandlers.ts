import { ref } from 'vue';
import type {
	EditorBlock,
	EmailBuilderHandlers,
	ImageUploadResult,
	SavedBlock,
} from '@owlat/email-builder';
// The leaf, not the barrel: the composer's designer loads the builder on its own.
import { provideEmailBuilderHandlers } from '@owlat/email-builder/handlers';
import { api } from '@owlat/api';
import { getImageDimensions } from '~/utils/getImageDimensions';
import { uploadedStorageId } from '~/utils/storageUpload';
import { SurfacedOperationError } from '~/lib/operationError';
import { withPendingHold } from '~/lib/pendingOperations';
import type { BackendOperationResult } from './useBackendOperation';
import { useEmailImageCopy, type LibraryPicture } from './useEmailImageCopy';
import {
	registerUploadedMediaReference,
	type MediaAssetReferenceDeps,
	type StoredMediaReference,
} from '~/utils/mediaAssetReference';

/**
 * The EmailBuilder handlers a host of the builder provides: the email editor
 * bridge (useEmailEditorBridge.ts) for the editor pages, and the Postbox
 * composer's designer (PostboxComposerDesigner.vue). The two factories are pure
 * functions of their injected mutations, so they are testable without mounting
 * a page.
 */

// uploadImage pipeline: the four steps, the three error modes, and the
// media-library side effect.

export interface UploadImageDeps extends MediaAssetReferenceDeps {
	/** Mint a one-shot upload URL (Convex `storage.generateUploadUrl`). */
	generateUploadUrl: () => Promise<string | null | undefined>;
	/** Measure the image client-side for the media-library record. */
	getImageDimensions: (file: File) => Promise<{ width: number; height: number } | null>;
	/** The file of the new library picture that goes into the email (useEmailImageCopy.ts). */
	toEmailPicture: (picture: LibraryPicture, source: Blob) => Promise<StoredMediaReference>;
}

/**
 * Build the `uploadImage` handler the EmailBuilder injects:
 * `generateUploadUrl` → POST the file → measure dimensions → `workspaces/mediaAssets.create`
 * → `storage/files.getUrl` → the copy for emails, where the format needs one.
 * Every uploaded image is auto-registered to the media library (the easy-to-miss
 * side effect). The whole pipeline is one save, so it holds any slow-save
 * episode open until the image is registered.
 */
export function createUploadImageHandler(
	deps: UploadImageDeps
): (file: File) => Promise<ImageUploadResult> {
	return (file: File) => withPendingHold(() => uploadImage(deps, file));
}

async function uploadImage(deps: UploadImageDeps, file: File): Promise<ImageUploadResult> {
	const uploadUrl = await deps.generateUploadUrl();
	if (!uploadUrl) {
		throw new Error('Failed to get upload URL');
	}

	const response = await fetch(uploadUrl, {
		method: 'POST',
		headers: { 'Content-Type': file.type },
		body: file,
	});

	if (!response.ok) {
		throw new Error('Failed to upload image');
	}

	const storageId = uploadedStorageId(await response.json().catch(() => undefined));
	if (storageId === null) {
		throw new Error('Image upload did not return a storage ID');
	}

	// Auto-save to media library FIRST: `storage/files.getUrl` only resolves blobs
	// backed by a `mediaAssets` row (cross-resource IDOR guard), so the asset
	// must exist before we can mint its URL.
	const dimensions = await deps.getImageDimensions(file);
	const registered = await registerUploadedMediaReference(deps, {
		storageId,
		filename: file.name,
		mimeType: file.type,
		fileSize: file.size,
		width: dimensions?.width,
		height: dimensions?.height,
	});
	if (!registered.ok && registered.reason === 'media-registration-failed') {
		throw new Error('Image upload did not create a media asset');
	}
	if (!registered.ok) {
		throw new Error('Failed to get image URL');
	}

	return await deps.toEmailPicture(
		{ ...registered.reference, filename: file.name, mimeType: file.type },
		file
	);
}

/**
 * Build the `savedBlocks.save` handler from the `emailBlocks.blocks.create`
 * operation. The operation resolves `{ ok: false }` on failure (it never
 * throws), but the builder's contract is promise-shaped: it keeps its save
 * dialog open, name intact, only when the handler rejects. So a failed result
 * must become a rejection — marked as already surfaced, because the operation
 * module has toasted it.
 */
export function createSavedBlockSaveHandler(
	createEmailBlock: (args: {
		name: string;
		content: string;
	}) => Promise<BackendOperationResult<unknown>>
): (block: { name: string; content: EditorBlock[] }) => Promise<void> {
	return async (block) => {
		const created = await createEmailBlock({
			name: block.name,
			content: JSON.stringify(block.content),
		});
		if (!created.ok) throw new SurfacedOperationError('Saving the block failed');
	};
}

/**
 * Produce the EmailBuilderHandlers the builder injects (zero config: every
 * editor page shares this rather than its own copy) and the media-picker state
 * its "pick from library" opens. The caller renders the picker.
 *
 * `uploadPastedImages: false` leaves an image pasted on the canvas to the host.
 * Uploading one puts it in the media library, which every member can browse.
 */
export function provideEmailEditorHandlers(
	options: {
		uploadPastedImages?: boolean;
		imageUrl?: EmailBuilderHandlers['imageUrl'];
	} = {}
) {
	const { t } = useI18n();
	const { can } = usePermissions();
	const { showToast } = useToast();
	const { run: generateUploadUrl } = useBackendOperation(api.storage.files.generateUploadUrl, {
		label: () => t('shared.useEmailEditorBridge.getUploadUrlOperation'),
	});
	const { run: createMediaAsset } = useBackendOperation(api.workspaces.mediaAssets.create, {
		label: () => t('shared.useEmailEditorBridge.saveMediaAssetOperation'),
	});
	const { run: createEmailBlock } = useBackendOperation(api.emailBlocks.blocks.create, {
		label: () => t('shared.useEmailEditorBridge.saveBlockOperation'),
	});

	const { toEmailPicture } = useEmailImageCopy();

	// Media-picker plumbing.
	const showMediaPicker = ref(false);
	let mediaPickerCallback: ((result: ImageUploadResult) => void) | null = null;
	const onMediaPickerSelect = (result: ImageUploadResult) => {
		mediaPickerCallback?.(result);
		mediaPickerCallback = null;
		showMediaPicker.value = false;
	};

	const uploadToLibrary = createUploadImageHandler({
		generateUploadUrl: async () => {
			const minted = await generateUploadUrl({});
			return minted.ok ? minted.result : null;
		},
		getUrl: (storageId) => requireConvex().query(api.storage.files.getUrl, { storageId }),
		createMediaAsset: async (asset) => {
			const created = await createMediaAsset(asset);
			return created.ok ? created.result : undefined;
		},
		getImageDimensions,
		toEmailPicture,
	});
	const saveBlock = createSavedBlockSaveHandler(createEmailBlock);

	provideEmailBuilderHandlers({
		onError: (message) => showToast(message, 'warning'),
		uploadImage: options.uploadPastedImages === false ? undefined : uploadToLibrary,
		imageUrl: options.imageUrl,
		pickFromMediaLibrary: (onSelect) => {
			mediaPickerCallback = onSelect;
			showMediaPicker.value = true;
		},
		savedBlocks: {
			fetch: async (params) => {
				const result = await requireConvex().query(api.emailBlocks.blocks.list, {
					search: params?.search,
				});
				return (result ?? []) as SavedBlock[];
			},
			// Every member inserts saved blocks; `emailBlocks.blocks.create` refuses
			// one without this permission. A getter: the role loads after setup.
			get save() {
				return can('templates:manage') ? saveBlock : undefined;
			},
		},
	});

	return { showMediaPicker, onMediaPickerSelect };
}
