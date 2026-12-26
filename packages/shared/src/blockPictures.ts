/**
 * The block content fields that hold a picture's address, and where the media
 * library's identity of that picture sits next to it.
 *
 * The address of a library picture is for showing it: only the storage id and
 * the asset id say which file it is. Every reader and writer of these fields
 * (the builder's picture field, the account export) goes through this map, so a
 * new picture field is added here and to the block types.
 */

export interface PictureIdentityKeys {
	/** The field with the file's storage id. */
	storageId: string;
	/** The field with the media library asset's id. */
	mediaAssetId: string;
}

export const PICTURE_FIELDS = {
	src: { storageId: 'storageId', mediaAssetId: 'mediaAssetId' },
	darkSrc: { storageId: 'darkStorageId', mediaAssetId: 'darkMediaAssetId' },
	srcset: { storageId: 'srcsetStorageId', mediaAssetId: 'srcsetMediaAssetId' },
	backgroundImage: {
		storageId: 'backgroundImageStorageId',
		mediaAssetId: 'backgroundImageMediaAssetId',
	},
	thumbnailSrc: { storageId: 'thumbnailStorageId', mediaAssetId: 'thumbnailMediaAssetId' },
	thumbnailUrl: { storageId: 'thumbnailStorageId', mediaAssetId: 'thumbnailMediaAssetId' },
	iconUrl: { storageId: 'iconStorageId', mediaAssetId: 'iconMediaAssetId' },
	darkIconUrl: { storageId: 'darkIconStorageId', mediaAssetId: 'darkIconMediaAssetId' },
} as const satisfies Record<string, PictureIdentityKeys>;

const IDENTITY_BY_FIELD: ReadonlyMap<string, PictureIdentityKeys> = new Map(
	Object.entries(PICTURE_FIELDS)
);

/** The identity fields of the picture in `sourceKey`, or `undefined` for any other field. */
export function pictureIdentityKeys(sourceKey: string): PictureIdentityKeys | undefined {
	return IDENTITY_BY_FIELD.get(sourceKey);
}
