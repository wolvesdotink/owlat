import { pictureIdentityKeys } from '@owlat/shared/blockPictures';
import type { PropertyField } from '../schema/types';
import type { ImageUploadResult } from '../types';

type PictureField = Pick<PropertyField, 'key' | 'descriptor'>;

/** The address of `field` and the fields that name its library file, always written together. */
function pictureContent(
	field: PictureField,
	address: string,
	picture?: ImageUploadResult
): Record<string, unknown> {
	const identity = pictureIdentityKeys(field.key);
	return {
		[field.key]: address,
		...(identity && {
			[identity.storageId]: picture?.storageId,
			[identity.mediaAssetId]: picture?.mediaAssetId,
		}),
	};
}

/** What to write for an uploaded picture or one picked from the library. */
export function pickedPicture(
	field: PictureField,
	picture: ImageUploadResult
): Record<string, unknown> {
	const { url } = picture;
	return pictureContent(field, field.descriptor ? `${url} ${field.descriptor}` : url, picture);
}

/** What to write for a typed address: it no longer is the library file picked before. */
export function typedPicture(field: PictureField, address: string): Record<string, unknown> {
	return pictureContent(field, address);
}
