package com.owlat.sdk.model.template;

import com.fasterxml.jackson.annotation.JsonCreator;
import com.fasterxml.jackson.annotation.JsonProperty;
import java.util.List;

/** A marketing template in a list: everything but its content. */
public class TemplateSummary {

    private final String id;
    private final String name;
    private final String type;
    private final String status;
    private final String subject;
    private final String previewText;
    private final String defaultLanguage;
    private final List<String> languages;
    private final int revision;
    private final String publishedAt;
    private final String createdAt;
    private final String updatedAt;

    @JsonCreator
    public TemplateSummary(
            @JsonProperty("id") String id,
            @JsonProperty("name") String name,
            @JsonProperty("type") String type,
            @JsonProperty("status") String status,
            @JsonProperty("subject") String subject,
            @JsonProperty("previewText") String previewText,
            @JsonProperty("defaultLanguage") String defaultLanguage,
            @JsonProperty("languages") List<String> languages,
            @JsonProperty("revision") int revision,
            @JsonProperty("publishedAt") String publishedAt,
            @JsonProperty("createdAt") String createdAt,
            @JsonProperty("updatedAt") String updatedAt) {
        this.id = id;
        this.name = name;
        this.type = type;
        this.status = status;
        this.subject = subject;
        this.previewText = previewText;
        this.defaultLanguage = defaultLanguage;
        this.languages = languages;
        this.revision = revision;
        this.publishedAt = publishedAt;
        this.createdAt = createdAt;
        this.updatedAt = updatedAt;
    }

    public String getId() {
        return id;
    }

    public String getName() {
        return name;
    }

    /** {@code marketing} or {@code transactional}. */
    public String getType() {
        return type;
    }

    /** {@code draft} or {@code published}. */
    public String getStatus() {
        return status;
    }

    /** The default-language subject. A campaign can override it. */
    public String getSubject() {
        return subject;
    }

    /** The text an inbox shows after the subject. */
    public String getPreviewText() {
        return previewText;
    }

    public String getDefaultLanguage() {
        return defaultLanguage;
    }

    /** Every language the template has, the default language first. */
    public List<String> getLanguages() {
        return languages;
    }

    /** The content revision, for {@link TemplateWriteOptions#ifRevision(int)}. */
    public int getRevision() {
        return revision;
    }

    /** ISO 8601 timestamp of the last publish, or {@code null} while not published. */
    public String getPublishedAt() {
        return publishedAt;
    }

    public String getCreatedAt() {
        return createdAt;
    }

    public String getUpdatedAt() {
        return updatedAt;
    }
}
