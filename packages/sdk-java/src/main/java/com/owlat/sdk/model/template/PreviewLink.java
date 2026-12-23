package com.owlat.sdk.model.template;

import com.fasterxml.jackson.annotation.JsonCreator;
import com.fasterxml.jackson.annotation.JsonProperty;

/** A public page that shows an email as it was when the link was made. */
public class PreviewLink {

    private final String url;
    private final String expiresAt;

    @JsonCreator
    public PreviewLink(
            @JsonProperty("url") String url,
            @JsonProperty("expiresAt") String expiresAt) {
        this.url = url;
        this.expiresAt = expiresAt;
    }

    /** Anyone with this address can open the page until it expires. */
    public String getUrl() {
        return url;
    }

    /** ISO 8601 timestamp. */
    public String getExpiresAt() {
        return expiresAt;
    }
}
