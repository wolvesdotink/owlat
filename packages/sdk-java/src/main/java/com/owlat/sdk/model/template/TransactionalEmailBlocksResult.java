package com.owlat.sdk.model.template;

import com.fasterxml.jackson.annotation.JsonCreator;
import com.fasterxml.jackson.annotation.JsonProperty;
import java.util.List;

/** What a block edit of a transactional email answers. */
public class TransactionalEmailBlocksResult {

    private final TransactionalEmail email;
    private final List<ContentIssue> issues;
    private final List<BlockOperationResult> operations;

    @JsonCreator
    public TransactionalEmailBlocksResult(
            @JsonProperty("email") TransactionalEmail email,
            @JsonProperty("issues") List<ContentIssue> issues,
            @JsonProperty("operations") List<BlockOperationResult> operations) {
        this.email = email;
        this.issues = issues;
        this.operations = operations;
    }

    public TransactionalEmail getEmail() {
        return email;
    }

    public List<ContentIssue> getIssues() {
        return issues;
    }

    /** One entry per operation, in order. */
    public List<BlockOperationResult> getOperations() {
        return operations;
    }
}
