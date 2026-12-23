package com.owlat.sdk.model.template;

import com.fasterxml.jackson.annotation.JsonCreator;
import com.fasterxml.jackson.annotation.JsonProperty;
import java.util.List;

/** What one operation of a block edit did. */
public class BlockOperationResult {

    private final String op;
    private final List<String> blockIds;

    @JsonCreator
    public BlockOperationResult(
            @JsonProperty("op") String op,
            @JsonProperty("blockIds") List<String> blockIds) {
        this.op = op;
        this.blockIds = blockIds;
    }

    public String getOp() {
        return op;
    }

    /** The ids of the blocks it changed, added, moved or removed. */
    public List<String> getBlockIds() {
        return blockIds;
    }
}
