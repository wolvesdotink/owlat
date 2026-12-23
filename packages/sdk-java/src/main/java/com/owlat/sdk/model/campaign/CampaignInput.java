package com.owlat.sdk.model.campaign;

import com.fasterxml.jackson.annotation.JsonValue;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;

/**
 * The fields of a campaign to set. On an update, a field the builder does not
 * name keeps its value and one set to {@code null} is cleared.
 */
public class CampaignInput {

    /** Keeps {@code null} fields, which the SDK's own mapper leaves out. */
    private static final ObjectMapper MAPPER = new ObjectMapper();

    private final ObjectNode fields;

    private CampaignInput(ObjectNode fields) {
        this.fields = fields;
    }

    @JsonValue
    private JsonNode toJson() {
        return fields;
    }

    /** The fields of a new campaign, which needs a name. */
    public static Builder builder(String name) {
        return new Builder().name(name);
    }

    /** The fields an update changes. */
    public static Builder builder() {
        return new Builder();
    }

    public static class Builder {
        private final ObjectNode fields = MAPPER.createObjectNode();

        private Builder() {
        }

        public Builder name(String name) {
            fields.put("name", name);
            return this;
        }

        /** The template it sends. {@code null} clears it. */
        public Builder templateId(String templateId) {
            fields.put("templateId", templateId);
            return this;
        }

        /** Replaces the template's subject. {@code null} clears it. */
        public Builder subject(String subject) {
            fields.put("subject", subject);
            return this;
        }

        /** The sender name recipients see. {@code null} clears it. */
        public Builder fromName(String fromName) {
            fields.put("fromName", fromName);
            return this;
        }

        /** An address the workspace allows as a campaign sender. {@code null} clears it. */
        public Builder fromEmail(String fromEmail) {
            fields.put("fromEmail", fromEmail);
            return this;
        }

        /** Where replies go. {@code null} clears it. */
        public Builder replyTo(String replyTo) {
            fields.put("replyTo", replyTo);
            return this;
        }

        /** Who it goes to. {@code null} clears it. */
        public Builder audience(CampaignAudience audience) {
            if (audience == null) {
                fields.putNull("audience");
                return this;
            }
            ObjectNode node = fields.putObject("audience").put("kind", audience.getKind());
            if (audience.getTopicId() != null) node.put("topicId", audience.getTopicId());
            if (audience.getSegmentId() != null) node.put("segmentId", audience.getSegmentId());
            return this;
        }

        public CampaignInput build() {
            return new CampaignInput(fields.deepCopy());
        }
    }
}
