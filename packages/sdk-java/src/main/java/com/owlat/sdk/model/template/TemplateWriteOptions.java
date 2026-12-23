package com.owlat.sdk.model.template;

/** Options of a write to a marketing template. */
public class TemplateWriteOptions {

    private final Integer ifRevision;
    private final boolean whilePublished;

    private TemplateWriteOptions(Integer ifRevision, boolean whilePublished) {
        this.ifRevision = ifRevision;
        this.whilePublished = whilePublished;
    }

    /**
     * Refuse the write with a {@code ConflictException} (reason
     * {@code revision_mismatch}) when the template is no longer at {@code revision},
     * the revision a read returned.
     */
    public static TemplateWriteOptions ifRevision(int revision) {
        return new TemplateWriteOptions(revision, false);
    }

    /**
     * Change a published template in place, which needs the
     * {@code templates:publish} scope. Without it a published template is refused with an
     * {@code InvalidStateException} (reason {@code email_published}).
     */
    public TemplateWriteOptions whilePublished() {
        return new TemplateWriteOptions(ifRevision, true);
    }

    /** No revision check, and a published template is refused. */
    public static TemplateWriteOptions none() {
        return new TemplateWriteOptions(null, false);
    }

    public Integer getIfRevision() {
        return ifRevision;
    }

    public boolean isWhilePublished() {
        return whilePublished;
    }
}
