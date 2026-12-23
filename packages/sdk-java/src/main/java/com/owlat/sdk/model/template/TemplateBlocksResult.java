package com.owlat.sdk.model.template;

import com.fasterxml.jackson.annotation.JsonCreator;
import com.fasterxml.jackson.annotation.JsonProperty;
import java.util.List;

/** What a block edit of a template answers. */
public class TemplateBlocksResult {

    private final Template template;
    private final List<ContentIssue> issues;
    private final List<BlockOperationResult> operations;

    @JsonCreator
    public TemplateBlocksResult(
            @JsonProperty("template") Template template,
            @JsonProperty("issues") List<ContentIssue> issues,
            @JsonProperty("operations") List<BlockOperationResult> operations) {
        this.template = template;
        this.issues = issues;
        this.operations = operations;
    }

    public Template getTemplate() {
        return template;
    }

    public List<ContentIssue> getIssues() {
        return issues;
    }

    /** One entry per operation, in order. */
    public List<BlockOperationResult> getOperations() {
        return operations;
    }
}
