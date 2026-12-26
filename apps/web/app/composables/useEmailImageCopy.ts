/**
 * The file of a media library picture that goes into emails: the picture
 * itself when every mail app shows its format, and its PNG or JPEG copy
 * otherwise. The copy is made in the browser the first time one is needed and
 * stored on the picture (`workspaces/mediaAssets.setEmailCopy`), so using a
 * picture in five emails converts it once.
 *
 * A picture that cannot be converted goes into the email as it is, and the
 * person who picked it is told. The pre-send check names it again.
 */
import { api } from '@owlat/api';
import { unsafeEmailImageFormat } from '@owlat/shared/emailImageFormats';
import type { StoredMediaReference } from '~/utils/mediaAssetReference';
import { uploadFileToStorage } from '~/utils/storageUpload';

export interface LibraryPicture extends StoredMediaReference {
	filename: string;
	mimeType: string;
	emailCopy?: Pick<StoredMediaReference, 'url' | 'storageId'>;
}

/** `refused`: the server could not be reached or said no, so trying the next one is no use. */
type NoCopyReason = 'animated' | 'unreadable' | 'refused';
interface NotConverted {
	filename: string;
	reason: NoCopyReason;
}

export function useEmailImageCopy() {
	const { t } = useI18n();
	const { showToast } = useToast();
	const { can } = usePermissions();
	const { run: generateUploadUrl } = useBackendOperation(api.storage.files.generateUploadUrl, {
		label: () => t('shared.useEmailImageCopy.getUploadUrlOperation'),
	});
	const { run: setEmailCopy } = useBackendOperation(api.workspaces.mediaAssets.setEmailCopy, {
		label: () => t('shared.useEmailImageCopy.saveOperation'),
	});

	/** Whether {@link toEmailPicture} has to convert the picture first. */
	const needsConversion = (picture: Pick<LibraryPicture, 'mimeType' | 'emailCopy'>) =>
		!picture.emailCopy && unsafeEmailImageFormat(picture.mimeType) !== null;

	/** Convert `picture` and store the copy, or say why there is none. */
	async function convert(
		picture: LibraryPicture,
		source?: Blob
	): Promise<StoredMediaReference | NoCopyReason> {
		// Only who may change the library may add a file to one of its pictures.
		if (!can('media:manage')) return 'refused';
		let failure: NoCopyReason = 'unreadable';
		try {
			const original = source ?? (await fetchPicture(picture));
			if (!original) return 'unreadable';
			// Loaded on demand: most pictures never need it.
			const { toEmailImage } = await import('~/utils/emailImage');
			const image = await toEmailImage(original, picture.filename);
			if (!image.ok) return image.reason;
			failure = 'refused';
			const upload = await uploadFileToStorage(image.file, () => generateUploadUrl({}));
			if (!upload.ok) return failure;
			const saved = await setEmailCopy({
				assetId: picture.mediaAssetId,
				storageId: upload.storageId,
				mimeType: image.mimeType,
				width: image.width,
				height: image.height,
			});
			return saved.ok ? { ...saved.result, mediaAssetId: picture.mediaAssetId } : failure;
		} catch {
			return failure;
		}
	}

	/**
	 * What to put into an email for `picture`. `source` saves fetching the bytes
	 * back when the caller has just uploaded them. Never rejects.
	 */
	async function toEmailPicture(
		picture: LibraryPicture,
		source?: Blob
	): Promise<StoredMediaReference> {
		const { url, storageId, mediaAssetId } = picture;
		if (picture.emailCopy) {
			return {
				url: picture.emailCopy.url,
				storageId: picture.emailCopy.storageId,
				mediaAssetId,
			};
		}
		if (!needsConversion(picture)) return { url, storageId, mediaAssetId };
		const copy = await convert(picture, source);
		if (typeof copy !== 'string') return copy;
		sayNotConverted([{ filename: picture.filename, reason: copy }]);
		return { url, storageId, mediaAssetId };
	}

	/**
	 * Give each of `pictures` that needs one its copy. One at a time, since a
	 * large picture takes a lot of memory to draw, and with one message for all
	 * that have none. A refusal (the upload limit, a lost connection) would meet
	 * the rest too, so it ends the round. They get their copy when picked.
	 */
	async function addEmailCopies(
		pictures: readonly { picture: LibraryPicture; source?: Blob }[]
	): Promise<void> {
		const waiting = pictures.filter(({ picture }) => needsConversion(picture));
		const without: NotConverted[] = [];
		for (const [index, { picture, source }] of waiting.entries()) {
			const copy = await convert(picture, source);
			if (copy === 'refused') {
				for (const rest of waiting.slice(index)) {
					without.push({ filename: rest.picture.filename, reason: copy });
				}
				break;
			}
			if (typeof copy === 'string') without.push({ filename: picture.filename, reason: copy });
		}
		if (without.length > 0) sayNotConverted(without);
	}

	function sayNotConverted(pictures: readonly NotConverted[]) {
		const [first] = pictures;
		const message =
			pictures.length > 1
				? 'notConvertedMany'
				: first?.reason === 'animated'
					? 'animated'
					: 'notConverted';
		showToast(
			t(`shared.useEmailImageCopy.${message}`, {
				filename: first?.filename ?? '',
				count: pictures.length,
			}),
			'warning'
		);
	}

	return { needsConversion, toEmailPicture, addEmailCopies };
}

/** The stored bytes, under the library's content type, which names the format. */
async function fetchPicture(picture: LibraryPicture): Promise<Blob | null> {
	const response = await fetch(picture.url);
	if (!response.ok) return null;
	return new Blob([await response.arrayBuffer()], { type: picture.mimeType });
}
