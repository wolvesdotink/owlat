package com.owlat.sdk.model.template;

import com.fasterxml.jackson.annotation.JsonIgnore;
import com.fasterxml.jackson.annotation.JsonProperty;
import com.fasterxml.jackson.annotation.JsonRawValue;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.BooleanNode;
import com.fasterxml.jackson.databind.node.NullNode;
import java.util.List;
import java.util.Map;

/**
 * The editable fields of a transactional email. A write replaces all of them:
 * a field left {@code null} takes its default (no variables, no translations,
 * {@code en}, no unsubscribe link). Fields the API does not carry (sender,
 * attachments, the text/plain override) keep their value, and so do the
 * example values when {@link Builder#dataVariableExamples} is left
 * {@code null} and the light-only choice when {@link Builder#isLightOnly} is not
 * called.
 */
public class TransactionalEmailInput {

    /**
     * Writes the example values with their {@code null} fields. The SDK's mapper leaves nulls out,
     * and a list entry that loses one is a different list to a condition that compares it as JSON.
     */
    private static final ObjectMapper EXAMPLES_MAPPER = new ObjectMapper();

    private final String slug;
    private final String name;
    private final String subject;
    private final List<Map<String, Object>> blocks;
    private final Map<String, EmailTranslation> translations;
    private final Map<String, String> dataVariablesSchema;
    private final Map<String, Object> dataVariableExamples;
    private final String defaultLanguage;
    private final Boolean showUnsubscribe;
    private final JsonNode isLightOnly;

    private TransactionalEmailInput(Builder builder) {
        this.slug = builder.slug;
        this.name = builder.name;
        this.subject = builder.subject;
        this.blocks = builder.blocks;
        this.translations = builder.translations;
        this.dataVariablesSchema = builder.dataVariablesSchema;
        this.dataVariableExamples = builder.dataVariableExamples;
        this.defaultLanguage = builder.defaultLanguage;
        this.showUnsubscribe = builder.showUnsubscribe;
        this.isLightOnly = builder.isLightOnly;
    }

    /** Required on create; on an upsert, the slug in the path when given. */
    public String getSlug() {
        return slug;
    }

    public String getName() {
        return name;
    }

    public String getSubject() {
        return subject;
    }

    public List<Map<String, Object>> getBlocks() {
        return blocks;
    }

    public Map<String, EmailTranslation> getTranslations() {
        return translations;
    }

    public Map<String, String> getDataVariablesSchema() {
        return dataVariablesSchema;
    }

    @JsonIgnore
    public Map<String, Object> getDataVariableExamples() {
        return dataVariableExamples;
    }

    @JsonProperty("dataVariableExamples")
    @JsonRawValue
    private String dataVariableExamplesJson() throws JsonProcessingException {
        return dataVariableExamples == null ? null : EXAMPLES_MAPPER.writeValueAsString(dataVariableExamples);
    }

    public String getDefaultLanguage() {
        return defaultLanguage;
    }

    public Boolean getShowUnsubscribe() {
        return showUnsubscribe;
    }

    /** {@code null} when left out, and when it follows the brand kit. */
    @JsonIgnore
    public Boolean getLightOnly() {
        return isLightOnly == null || isLightOnly.isNull() ? null : isLightOnly.booleanValue();
    }

    /** A JSON null, unlike a Java one, is written: it makes the email follow the brand kit. */
    @JsonProperty("isLightOnly")
    private JsonNode lightOnlyJson() {
        return isLightOnly;
    }

    public static Builder builder(String name) {
        return new Builder(name);
    }

    public static class Builder {
        private final String name;
        private String slug;
        private String subject;
        private List<Map<String, Object>> blocks = List.of();
        private Map<String, EmailTranslation> translations;
        private Map<String, String> dataVariablesSchema;
        private Map<String, Object> dataVariableExamples;
        private String defaultLanguage;
        private Boolean showUnsubscribe;
        private JsonNode isLightOnly;

        private Builder(String name) {
            this.name = name;
        }

        public Builder slug(String slug) {
            this.slug = slug;
            return this;
        }

        public Builder subject(String subject) {
            this.subject = subject;
            return this;
        }

        /** The blocks exactly as the editor stores them. */
        public Builder blocks(List<Map<String, Object>> blocks) {
            this.blocks = blocks;
            return this;
        }

        public Builder translations(Map<String, EmailTranslation> translations) {
            this.translations = translations;
            return this;
        }

        /** Variable name to type: {@code string}, {@code number}, {@code boolean}, {@code date} or {@code array}. */
        public Builder dataVariablesSchema(Map<String, String> dataVariablesSchema) {
            this.dataVariablesSchema = dataVariablesSchema;
            return this;
        }

        /**
         * Variable name to example value, each matching the variable's type: sample data for the
         * editor preview and test sends, never a real recipient's and never used by a real send.
         * Left {@code null}, each stored example stays while it still matches its variable's type; an
         * empty map clears them.
         */
        public Builder dataVariableExamples(Map<String, Object> dataVariableExamples) {
            this.dataVariableExamples = dataVariableExamples;
            return this;
        }

        public Builder defaultLanguage(String defaultLanguage) {
            this.defaultLanguage = defaultLanguage;
            return this;
        }

        public Builder showUnsubscribe(boolean showUnsubscribe) {
            this.showUnsubscribe = showUnsubscribe;
            return this;
        }

        /**
         * {@code true} sends it without dark-mode styles, {@code false} with them, {@code null} as the
         * brand kit says. Not called, the stored choice stays.
         */
        public Builder isLightOnly(Boolean isLightOnly) {
            this.isLightOnly = isLightOnly == null ? NullNode.getInstance() : BooleanNode.valueOf(isLightOnly);
            return this;
        }

        public TransactionalEmailInput build() {
            return new TransactionalEmailInput(this);
        }
    }
}
