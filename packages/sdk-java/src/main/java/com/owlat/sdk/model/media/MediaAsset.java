package com.owlat.sdk.model.media;

import com.fasterxml.jackson.annotation.JsonCreator;
import com.fasterxml.jackson.annotation.JsonProperty;

/** A file in the media library. */
public class MediaAsset {

    private final String id;
    private final String filename;
    private final String contentType;
    private final int size;
    private final String url;
    private final String alt;
    private final String createdAt;

    @JsonCreator
    public MediaAsset(
            @JsonProperty("id") String id,
            @JsonProperty("filename") String filename,
            @JsonProperty("contentType") String contentType,
            @JsonProperty("size") int size,
            @JsonProperty("url") String url,
            @JsonProperty("alt") String alt,
            @JsonProperty("createdAt") String createdAt) {
        this.id = id;
        this.filename = filename;
        this.contentType = contentType;
        this.size = size;
        this.url = url;
        this.alt = alt;
        this.createdAt = createdAt;
    }

    public String getId() {
        return id;
    }

    public String getFilename() {
        return filename;
    }

    public String getContentType() {
        return contentType;
    }

    /** Size in bytes. */
    public int getSize() {
        return size;
    }

    /**
     * The public address an image block's {@code src} takes. For an image that not every mail app
     * shows, such as WebP, this is the PNG or JPEG copy made for emails, once the app has made one.
     * The content type and the size describe the same file.
     */
    public String getUrl() {
        return url;
    }

    /** Description for people who cannot see the image, or {@code null}. */
    public String getAlt() {
        return alt;
    }

    public String getCreatedAt() {
        return createdAt;
    }
}
