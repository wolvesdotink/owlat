package com.owlat.sdk.model.template;

import com.fasterxml.jackson.annotation.JsonCreator;
import com.fasterxml.jackson.annotation.JsonProperty;
import java.util.Map;

/** One language of a template: its subject, preview text and the translated text of each block. */
public class TemplateTranslation {

    private final String subject;
    private final String previewText;
    private final Map<String, TranslatedBlockText> blocks;

    @JsonCreator
    public TemplateTranslation(
            @JsonProperty("subject") String subject,
            @JsonProperty("previewText") String previewText,
            @JsonProperty("blocks") Map<String, TranslatedBlockText> blocks) {
        this.subject = subject;
        this.previewText = previewText;
        this.blocks = blocks;
    }

    /** The subject in this language, or {@code null} to use the default subject. */
    public String getSubject() {
        return subject;
    }

    /** The preview text in this language, or {@code null} to use the default one. */
    public String getPreviewText() {
        return previewText;
    }

    /** Each block's translated text, keyed by the block's id. */
    public Map<String, TranslatedBlockText> getBlocks() {
        return blocks;
    }
}
