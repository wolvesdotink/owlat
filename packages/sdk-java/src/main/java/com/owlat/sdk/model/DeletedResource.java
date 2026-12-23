package com.owlat.sdk.model;

import com.fasterxml.jackson.annotation.JsonCreator;
import com.fasterxml.jackson.annotation.JsonProperty;

/** What a delete answers. */
public class DeletedResource {

    private final String id;
    private final boolean deleted;

    @JsonCreator
    public DeletedResource(
            @JsonProperty("id") String id,
            @JsonProperty("deleted") boolean deleted) {
        this.id = id;
        this.deleted = deleted;
    }

    /** The deleted item's ID. */
    public String getId() {
        return id;
    }

    public boolean isDeleted() {
        return deleted;
    }
}
