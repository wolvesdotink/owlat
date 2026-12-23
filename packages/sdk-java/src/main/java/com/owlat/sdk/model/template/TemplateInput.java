package com.owlat.sdk.model.template;

import java.util.List;
import java.util.Map;

/** The editable fields of a marketing template. A write replaces all of them: a field left out takes its default. */
public class TemplateInput {

    private final String name;
    private final String subject;
    private final String previewText;
    private final List<Map<String, Object>> blocks;
    private final Map<String, TemplateTranslation> translations;
    private final String defaultLanguage;

    private TemplateInput(Builder builder) {
        this.name = builder.name;
        this.subject = builder.subject;
        this.previewText = builder.previewText;
        this.blocks = builder.blocks;
        this.translations = builder.translations;
        this.defaultLanguage = builder.defaultLanguage;
    }

    public String getName() {
        return name;
    }

    public String getSubject() {
        return subject;
    }

    public String getPreviewText() {
        return previewText;
    }

    public List<Map<String, Object>> getBlocks() {
        return blocks;
    }

    public Map<String, TemplateTranslation> getTranslations() {
        return translations;
    }

    public String getDefaultLanguage() {
        return defaultLanguage;
    }

    public static Builder builder(String name) {
        return new Builder(name);
    }

    public static class Builder {
        private final String name;
        private String subject;
        private String previewText;
        private List<Map<String, Object>> blocks = List.of();
        private Map<String, TemplateTranslation> translations;
        private String defaultLanguage;

        private Builder(String name) {
            this.name = name;
        }

        /** Defaults to empty. */
        public Builder subject(String subject) {
            this.subject = subject;
            return this;
        }

        /** The text an inbox shows after the subject. Defaults to empty. */
        public Builder previewText(String previewText) {
            this.previewText = previewText;
            return this;
        }

        /** The blocks exactly as the editor stores them. */
        public Builder blocks(List<Map<String, Object>> blocks) {
            this.blocks = blocks;
            return this;
        }

        /** The other languages, keyed by language code. */
        public Builder translations(Map<String, TemplateTranslation> translations) {
            this.translations = translations;
            return this;
        }

        /** Defaults to {@code en}. Cannot change while the template has translations. */
        public Builder defaultLanguage(String defaultLanguage) {
            this.defaultLanguage = defaultLanguage;
            return this;
        }

        public TemplateInput build() {
            return new TemplateInput(this);
        }
    }
}
