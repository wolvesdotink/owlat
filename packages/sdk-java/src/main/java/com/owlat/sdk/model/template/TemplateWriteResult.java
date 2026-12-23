package com.owlat.sdk.model.template;

import com.fasterxml.jackson.annotation.JsonCreator;
import com.fasterxml.jackson.annotation.JsonProperty;
import java.util.List;

/** What a create or update of a template answers. */
public class TemplateWriteResult {

    private final Template template;
    private final List<ContentIssue> issues;

    @JsonCreator
    public TemplateWriteResult(
            @JsonProperty("template") Template template,
            @JsonProperty("issues") List<ContentIssue> issues) {
        this.template = template;
        this.issues = issues;
    }

    public Template getTemplate() {
        return template;
    }

    /** Warnings and notes about the stored content. Errors refuse the write instead. */
    public List<ContentIssue> getIssues() {
        return issues;
    }
}
