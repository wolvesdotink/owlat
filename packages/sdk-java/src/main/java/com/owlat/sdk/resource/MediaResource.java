package com.owlat.sdk.resource;

import com.fasterxml.jackson.core.type.TypeReference;
import com.owlat.sdk.internal.HttpClient;
import com.owlat.sdk.model.ApiResponse;
import com.owlat.sdk.model.CursorPaginatedResponse;
import com.owlat.sdk.model.DeletedResource;
import com.owlat.sdk.model.PaginationParams;
import com.owlat.sdk.model.media.MediaAsset;
import com.owlat.sdk.model.media.UploadMediaParams;

import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;

/**
 * The media library, whose images email blocks show. Reads need the
 * {@code media:read} scope, writes {@code media:write}.
 */
public class MediaResource extends BaseResource {

    private static final String BASE_PATH = "/api/v1/media";

    public MediaResource(HttpClient httpClient) {
        super(httpClient);
    }

    private static String assetPath(String id) {
        return BASE_PATH + "/" + URLEncoder.encode(id, StandardCharsets.UTF_8);
    }

    /** {@link #list(PaginationParams)} from the start. */
    public CursorPaginatedResponse<MediaAsset> list() {
        return list(null);
    }

    /**
     * List the files, newest first, a page at a time. A page can hold fewer
     * entries than the limit: stop once the pagination says it is done.
     */
    public CursorPaginatedResponse<MediaAsset> list(PaginationParams params) {
        String path = BASE_PATH + (params == null ? "" : params.toQueryString());
        return httpClient.get(path, new TypeReference<CursorPaginatedResponse<MediaAsset>>() {});
    }

    /**
     * Upload an image. Its URL is what an image block's {@code src} takes.
     *
     * @throws com.owlat.sdk.exception.ValidationException if the bytes are not that
     *         kind of image (reason {@code invalid_image})
     */
    public MediaAsset upload(UploadMediaParams params) {
        return httpClient.post(BASE_PATH, params,
                new TypeReference<ApiResponse<MediaAsset>>() {}).getData();
    }

    /**
     * Delete a file for good.
     *
     * @throws com.owlat.sdk.exception.InvalidStateException if something still
     *         shows it (reason {@code media_in_use})
     */
    public DeletedResource delete(String id) {
        return httpClient.delete(assetPath(id),
                new TypeReference<ApiResponse<DeletedResource>>() {}).getData();
    }
}
