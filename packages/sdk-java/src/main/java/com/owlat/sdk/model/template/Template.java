package com.owlat.sdk.model.template;

import com.fasterxml.jackson.annotation.JsonCreator;
import com.fasterxml.jackson.annotation.JsonProperty;
import java.util.List;
import java.util.Map;

/** A marketing template with its content. Its {@link #toInput()} is what an update accepts. */
public class Template {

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
    private final List<Map<String, Object>> blocks;
    private final Map<String, TemplateTranslation> translations;
    private final Boolean isLightOnly;

    /** A template without a light-only choice, as releases before it answered. */
    public Template(
            String id,
            String name,
            String type,
            String status,
            String subject,
            String previewText,
            String defaultLanguage,
            List<String> languages,
            int revision,
            String publishedAt,
            String createdAt,
            String updatedAt,
            List<Map<String, Object>> blocks,
            Map<String, TemplateTranslation> translations) {
        this(id, name, type, status, subject, previewText, defaultLanguage, languages, revision, publishedAt,
                createdAt, updatedAt, blocks, translations, null);
    }

    @JsonCreator
    public Template(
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
            @JsonProperty("updatedAt") String updatedAt,
            @JsonProperty("blocks") List<Map<String, Object>> blocks,
            @JsonProperty("translations") Map<String, TemplateTranslation> translations,
            @JsonProperty("isLightOnly") Boolean isLightOnly) {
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
        this.blocks = blocks;
        this.translations = translations;
        this.isLightOnly = isLightOnly;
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

    /** The blocks exactly as the editor stores them. */
    public List<Map<String, Object>> getBlocks() {
        return blocks;
    }

    /** The other languages, keyed by language code. */
    public Map<String, TemplateTranslation> getTranslations() {
        return translations;
    }

    /**
     * {@code true} goes out without dark-mode styles, {@code false} with them. {@code null} follows
     * the brand kit's {@code isLightOnly}.
     */
    @JsonProperty("isLightOnly")
    public Boolean getLightOnly() {
        return isLightOnly;
    }

    /** This template's editable fields, to write back changed or unchanged. */
    public TemplateInput toInput() {
        return TemplateInput.builder(name)
                .subject(subject)
                .previewText(previewText)
                .blocks(blocks)
                .translations(translations)
                .defaultLanguage(defaultLanguage)
                .isLightOnly(isLightOnly)
                .build();
    }
}
