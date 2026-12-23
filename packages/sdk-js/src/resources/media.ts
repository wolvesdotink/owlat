import { BaseResource } from './base';
import type { ApiResponse, CursorPaginatedResponse } from '../types/common';
import type { ListMediaParams, MediaAsset, UploadMediaRequest } from '../types/media';
import type { DeletedResource } from '../types/templates';
import { pagePath } from '../utils/content';

const BASE_PATH = '/api/v1/media';

/**
 * Resource for the media library, whose images email blocks show. Reads need
 * the `media:read` scope, writes `media:write`.
 */
export class MediaResource extends BaseResource {
	/**
	 * List the files, newest first, a page at a time. A page can hold fewer
	 * entries than the limit: stop once `pagination.isDone` is true.
	 */
	async list(params?: ListMediaParams): Promise<CursorPaginatedResponse<MediaAsset>> {
		const response = await this.http.get<CursorPaginatedResponse<MediaAsset>>(
			pagePath(BASE_PATH, params)
		);
		return response.data;
	}

	/**
	 * Upload a PNG, JPEG, GIF or WebP image of at most 5 MB. Its `url` is what
	 * an image block's `src` takes.
	 *
	 * @throws {ValidationError} If the bytes are not that kind of image (reason `invalid_image`)
	 */
	async upload(params: UploadMediaRequest): Promise<MediaAsset> {
		const response = await this.http.post<ApiResponse<MediaAsset>>(BASE_PATH, params);
		return response.data.data;
	}

	/**
	 * Delete a file for good.
	 *
	 * @throws {InvalidStateError} If something still shows it (reason `media_in_use`)
	 */
	async delete(id: string): Promise<DeletedResource> {
		const response = await this.http.delete<ApiResponse<DeletedResource>>(
			`${BASE_PATH}/${encodeURIComponent(id)}`
		);
		return response.data.data;
	}
}
