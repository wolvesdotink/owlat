import type { ListQuery } from '@owlat/public-contract';

export type { MediaAsset, MediaUploadType, UploadMediaRequest } from '@owlat/public-contract';

/** Page size and cursor for listing the media library. */
export type ListMediaParams = Omit<ListQuery, 'search'>;
