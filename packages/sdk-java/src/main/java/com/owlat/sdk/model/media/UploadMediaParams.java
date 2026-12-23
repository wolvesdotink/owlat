package com.owlat.sdk.model.media;

import java.util.Base64;

/** An image to upload: a PNG, JPEG, GIF or WebP of at most 5 MB. */
public class UploadMediaParams {

    private final String filename;
    private final String contentType;
    private final String contentBase64;
    private final String alt;

    /**
     * @param filename    a plain file name whose ending fits the type, such as {@code hero.png}
     * @param contentType {@code image/png}, {@code image/jpeg}, {@code image/gif} or {@code image/webp}
     * @param content     the file's bytes
     * @param alt         a description for people who cannot see the image, or {@code null}
     */
    public UploadMediaParams(String filename, String contentType, byte[] content, String alt) {
        this.filename = filename;
        this.contentType = contentType;
        this.contentBase64 = Base64.getEncoder().encodeToString(content);
        this.alt = alt;
    }

    public String getFilename() {
        return filename;
    }

    public String getContentType() {
        return contentType;
    }

    public String getContentBase64() {
        return contentBase64;
    }

    public String getAlt() {
        return alt;
    }
}
