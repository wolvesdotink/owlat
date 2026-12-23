package com.owlat.sdk.model.campaign;

import com.fasterxml.jackson.annotation.JsonCreator;
import com.fasterxml.jackson.annotation.JsonProperty;

/** Who a campaign goes to: the subscribers of a topic, or the contacts a segment matches. */
public class CampaignAudience {

    private final String kind;
    private final String topicId;
    private final String segmentId;

    @JsonCreator
    CampaignAudience(
            @JsonProperty("kind") String kind,
            @JsonProperty("topicId") String topicId,
            @JsonProperty("segmentId") String segmentId) {
        this.kind = kind;
        this.topicId = topicId;
        this.segmentId = segmentId;
    }

    /** The subscribers of a topic. */
    public static CampaignAudience topic(String topicId) {
        return new CampaignAudience("topic", topicId, null);
    }

    /** The contacts a segment matches. */
    public static CampaignAudience segment(String segmentId) {
        return new CampaignAudience("segment", null, segmentId);
    }

    /** {@code topic} or {@code segment}. */
    public String getKind() {
        return kind;
    }

    public String getTopicId() {
        return topicId;
    }

    public String getSegmentId() {
        return segmentId;
    }
}
